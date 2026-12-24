pub mod offline;
mod playback;
mod render;
use super::*;
use axum::{
    extract::Path,
    response::sse::{Event, KeepAlive, Sse},
};
use capture::Segment;
use dialogue::Dialogue;
use futures_util::stream::{self, Stream};
use render::render;
use serde::{Deserialize, Serialize};
use std::{convert::Infallible, time::Duration};
use tokio::time::timeout;

#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Angle {
    source_id: String,
    session_id: String,
    role: String,
}
#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OutputRef {
    job_id: String,
    index: usize,
}
#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestBody {
    client_request_id: String,
    title: String,
    #[serde(default)]
    sources: Vec<Angle>,
    from_output: Option<OutputRef>,
    dialogue: Option<Dialogue>,
    in_ms: i64,
    out_ms: i64,
    container: String,
    mode: String,
    remux_only: bool,
    sidecar_ass: bool,
}
impl RequestBody {
    fn input_count(&self) -> usize {
        self.sources.len() + usize::from(self.from_output.is_some())
    }
    fn validate(&self) -> Result<()> {
        let count = self.input_count();
        if self.from_output.is_some()
            && (self.mode != "single"
                || !self.sources.is_empty()
                || self.remux_only
                || self.sidecar_ass)
        {
            return Err(Error(StatusCode::BAD_REQUEST, "INVALID_RECUT"));
        }
        if self.client_request_id.is_empty()
            || self.client_request_id.len() > 128
            || self.title.len() > 512
            || !matches!(self.container.as_str(), "mp4" | "mov")
            || !matches!(self.out_ms.checked_sub(self.in_ms), Some(1000..=1_800_000))
            || self.in_ms < 0
            || !match self.mode.as_str() {
                "single" => count == 1,
                "sync-multi-files" => (2..=capture::MAX_SOURCES).contains(&count),
                "side-by-side" => count == 2 && !self.remux_only,
                _ => false,
            }
        {
            return Err(BAD);
        }
        if let Some(d) = &self.dialogue {
            d.validate(self.out_ms - self.in_ms)?;
            if self.mode != "single" || (d.burn_in && self.remux_only) {
                return Err(Error(StatusCode::BAD_REQUEST, "INVALID_DIALOGUE_MODE"));
            }
        }
        for (i, s) in self.sources.iter().enumerate() {
            if s.role != if i == 0 { "primary" } else { "angle" }
                || self.sources[..i].iter().any(|p| p.source_id == s.source_id)
            {
                return Err(BAD);
            }
        }
        Ok(())
    }
}
enum Input {
    Live(Vec<Track>),
    Saved {
        path: PathBuf,
        source_id: String,
        audio: bool,
        burned_in: bool,
    },
}
struct Track {
    parts: Vec<Arc<Segment>>,
    audio: bool,
    comments: Vec<(i64, String)>,
}
pub struct Job {
    request: RequestBody,
    value: Value,
    cancel: CancellationToken,
    directory: Option<PathBuf>,
}
impl Job {
    fn active(&self) -> bool {
        matches!(self.value["status"].as_str(), Some("running" | "queued"))
    }
    fn publish(&self, app: &App) {
        let _ = app.updates.send(self.value.clone());
    }
}
fn safe_name(title: &str) -> String {
    let name: String = title
        .chars()
        .take(56)
        .map(|c| {
            if c.is_control() || "/\\:\"?*<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = name.trim_matches([' ', '.']);
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        return format!("_{name}");
    }
    if name.is_empty() {
        "clip".into()
    } else {
        name.into()
    }
}

pub async fn submit(
    State(app): State<Shared>,
    Json(mut req): Json<RequestBody>,
) -> Result<(StatusCode, Json<Value>)> {
    req.validate()?;
    req.title = safe_name(&req.title);
    let library_dir = env::var_os("DD_CLIP_LIBRARY").map(PathBuf::from);
    let output = match &library_dir {
        Some(data) => library::destination(data, &app.output).map_err(|_| IO)?,
        None => app.output.clone(),
    };
    let mut jobs = app.jobs.lock().unwrap();
    let reply = |job: &Job| (StatusCode::ACCEPTED, Json(json!({"job":job.value})));
    if let Some(job) = jobs
        .iter()
        .find(|j| j.request.client_request_id == req.client_request_id)
    {
        if job.request != req {
            return Err(Error(StatusCode::CONFLICT, "IDEMPOTENCY_CONFLICT"));
        }
        return Ok(reply(job));
    }
    if jobs.iter().filter(|j| j.active()).count() >= 4 {
        return Err(BUSY);
    }
    if req.dialogue.as_ref().is_some_and(|d| d.burn_in) && !app.can_burn {
        return Err(Error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "BURN_IN_UNAVAILABLE",
        ));
    }
    let input = if let Some(saved) = &req.from_output {
        let parent = jobs
            .iter()
            .find(|j| j.value["jobId"] == saved.job_id)
            .ok_or(MISSING)?;
        let dir = parent.directory.as_ref().ok_or(MISSING)?;
        let file = parent.value["outputs"].get(saved.index).ok_or(MISSING)?;
        if req.out_ms > file["durationMs"].as_i64().ok_or(MISSING)? {
            return Err(BAD);
        }
        if file["burnedIn"] == true && req.dialogue.is_some() {
            return Err(Error(StatusCode::BAD_REQUEST, "ALREADY_SUBTITLED"));
        }
        Input::Saved {
            path: dir.join(file["filename"].as_str().ok_or(MISSING)?),
            source_id: file["sourceId"].as_str().ok_or(MISSING)?.to_owned(),
            audio: file["hasAudio"].as_bool().ok_or(MISSING)?,
            burned_in: file["burnedIn"] == true,
        }
    } else {
        let mut tracks = Vec::new();
        let sources = app.sources.lock().unwrap();
        for angle in &req.sources {
            let s = sources
                .get(&angle.source_id)
                .filter(|s| s.session == angle.session_id)
                .ok_or(MISSING)?;
            if req.remux_only && !s.copy {
                return Err(Error(StatusCode::BAD_REQUEST, "UNSUPPORTED_REMUX"));
            }
            let parts = s.range(req.in_ms, req.out_ms)?;
            let comments = if req.sidecar_ass {
                s.comments
                    .iter()
                    .filter(|(t, _)| (req.in_ms..req.out_ms).contains(t))
                    .cloned()
                    .collect()
            } else {
                vec![]
            };
            tracks.push(Track {
                parts,
                audio: s.audio,
                comments,
            })
        }
        Input::Live(tracks)
    };
    let activity = library_dir
        .as_deref()
        .map(library::begin_export)
        .transpose()
        .map_err(|err| match err.kind() {
            io::ErrorKind::WouldBlock => BUSY,
            _ => IO,
        })?;
    if jobs.len() >= 50
        && let Some(i) = jobs.iter().rposition(|j| !j.active())
    {
        jobs.remove(i);
    }
    let jid = id();
    let cancel = app.shutdown.child_token();
    let mut job = Job {
        request: req.clone(),
        cancel: cancel.clone(),
        directory: None,
        value: json!({
            "jobId":jid,"clientRequestId":req.client_request_id,"title":req.title,"mode":req.mode,
            "container":req.container,"durationMs":req.out_ms-req.in_ms,"createdAt":now(),
            "sourceCount":req.input_count(),"status":"queued","progress":0,"outputs":[]
        }),
    };
    if let Some(parent) = &req.from_output {
        job.value["fromOutput"] = json!(parent);
    }
    let result = reply(&job);
    job.publish(&app);
    jobs.push_front(job);
    drop(jobs);
    tokio::spawn(async move {
        let _activity = activity;
        tokio::select! {
            biased;
            _=cancel.cancelled()=>{},
            _=worker(&app,&jid,&req,input, output, library_dir)=>{}
        }
    });
    Ok(result)
}

fn update(app: &App, jid: &str, change: impl FnOnce(&mut Job)) {
    let mut jobs = app.jobs.lock().unwrap();
    if let Some(j) = jobs
        .iter_mut()
        .find(|j| j.value["jobId"] == jid && !j.cancel.is_cancelled())
    {
        change(j);
        j.publish(app);
    }
}
async fn worker(
    app: &App,
    jid: &str,
    req: &RequestBody,
    input: Input,
    output: PathBuf,
    library_dir: Option<PathBuf>,
) {
    let Ok(_permit) = app.encoder.acquire().await else {
        return;
    };
    update(app, jid, |j| {
        j.value["status"] = json!("running");
        j.value["progress"] = json!(1);
    });
    let result = timeout(
        Duration::from_secs(3600),
        render(&output, jid, req, input, |pct| {
            update(app, jid, |j| j.value["progress"] = json!(pct))
        }),
    )
    .await;
    update(app, jid, |j| {
        let (code, message) = match result {
            Ok(Ok((stage, mut outputs))) => match publish(&output, req, jid, stage) {
                Ok(dir) => {
                    if let Some(data) = library_dir {
                        let entry = library::Entry {
                            job_id: jid.to_owned(),
                            directory: dir.clone(),
                            files: outputs
                                .iter()
                                .map(|o| o["filename"].as_str().unwrap_or_default().to_owned())
                                .collect(),
                            created_at: now(),
                        };
                        for file in &mut outputs {
                            if let Some(name) = file["filename"].as_str() {
                                file["path"] = json!(dir.join(name));
                            }
                        }
                        if library::record(&data, entry).is_err() {
                            j.value["historyError"] = json!(true);
                        }
                    }
                    j.directory = Some(dir);
                    j.value["outputs"] = Value::Array(outputs);
                    j.value["progress"] = json!(100);
                    j.value["status"] = json!("completed");
                    return;
                }
                Err(_) => (
                    "PUBLISH_FAILED",
                    "成片无法写入目标目录，请检查目录权限和磁盘空间",
                ),
            },
            Err(_) => ("EXPORT_TIMEOUT", "导出超时，请缩短选区后重试"),
            Ok(Err(err)) if err.kind() == io::ErrorKind::NotFound && req.from_output.is_some() => {
                ("CLIP_MISSING", "原片已移动或无法读取，请检查原片位置")
            }
            Ok(Err(err)) if err.kind() == io::ErrorKind::InvalidData => (
                "INVALID_OUTPUT",
                "导出音视频轨道或时长校验未通过，未发布成片",
            ),
            _ => (
                "EXPORT_FAILED",
                "导出失败，请检查磁盘空间、FFmpeg 编码器及源文件完整性",
            ),
        };
        j.value["status"] = json!("failed");
        j.value["error"] = json!({"code":code,"message":message});
    });
}

fn publish(
    output: &std::path::Path,
    req: &RequestBody,
    jid: &str,
    stage: tempfile::TempDir,
) -> io::Result<PathBuf> {
    let dir = output.join(format!("{}-{}", req.title, &jid[..12]));
    if dir.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    std::fs::rename(stage.path(), &dir)?;
    Ok(dir)
}

pub async fn list(State(app): State<Shared>) -> Json<Value> {
    Json(json!({"jobs":app.jobs.lock().unwrap().iter().map(|j|&j.value).collect::<Vec<_>>()}))
}
pub async fn events(
    State(app): State<Shared>,
) -> Sse<impl Stream<Item = std::result::Result<Event, Infallible>>> {
    let rx = app.updates.subscribe();
    // End a lagged connection; the client reconnects and fetches a full snapshot.
    Sse::new(stream::unfold(rx, |mut rx| async move {
        let job = rx.recv().await.ok()?;
        Some((
            Ok(Event::default().event("job-update").data(job.to_string())),
            rx,
        ))
    }))
    .keep_alive(
        KeepAlive::default()
            .interval(Duration::from_secs(15))
            .event(Event::default().event("pulse").data("{}")),
    )
}
pub async fn remove(State(app): State<Shared>, Path(id): Path<String>) -> Result<StatusCode> {
    let mut jobs = app.jobs.lock().unwrap();
    let Some(i) = jobs.iter().position(|j| j.value["jobId"] == id) else {
        return Ok(StatusCode::NO_CONTENT);
    };
    let mut job = jobs.remove(i).unwrap();
    job.cancel.cancel();
    if job.active() {
        job.value["status"] = json!("cancelled");
        job.publish(&app);
    }
    Ok(StatusCode::NO_CONTENT)
}
pub async fn download(
    State(app): State<Shared>,
    Path((id, file)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Response> {
    let (path, name, mime, inline) = {
        let jobs = app.jobs.lock().unwrap();
        let job = jobs
            .iter()
            .find(|j| j.value["jobId"] == id)
            .ok_or(MISSING)?;
        let dir = job.directory.as_ref().ok_or(MISSING)?;
        let (n, ext) = file.split_once('.').ok_or(MISSING)?;
        let item = job.value["outputs"]
            .get(n.parse::<usize>().map_err(|_| MISSING)?)
            .ok_or(MISSING)?;
        let inline = ext.strip_prefix("preview.");
        if inline.is_some_and(|ext| ext != job.request.container) {
            return Err(MISSING);
        }
        let (key, mime) = match inline.unwrap_or(ext) {
            "dialogue.ass" => ("dialogueAssPath", "text/plain; charset=utf-8"),
            "dialogue.srt" => ("dialogueSrtPath", "text/plain; charset=utf-8"),
            "ass" => ("sidecarAssPath", "text/plain; charset=utf-8"),
            "mp4" if job.request.container == "mp4" => ("filename", "video/mp4"),
            "mov" if job.request.container == "mov" => ("filename", "video/quicktime"),
            _ => return Err(MISSING),
        };
        let name = item[key].as_str().ok_or(MISSING)?.to_owned();
        (
            dir.join(&name),
            name.rsplit('/').next().unwrap().to_owned(),
            mime,
            inline.is_some(),
        )
    };
    if inline {
        return playback::play(&path, mime, headers.get(axum::http::header::RANGE)).await;
    }
    media::file(&path, mime, Some(&name)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_names() {
        for (raw, safe) in [
            ("..", "clip"),
            (" ../a:b/..", "_a_b_"),
            ("NUL.mp4", "_NUL.mp4"),
            ("lpt2", "_lpt2"),
            ("CONCERT", "CONCERT"),
            ("歌回 🐳", "歌回 🐳"),
        ] {
            assert_eq!(safe_name(raw), safe);
        }
        assert!(safe_name(&"🎵".repeat(100)).len() <= 224);
    }

    #[test]
    fn reject_overflow_duplicates_and_invalid_modes() {
        let mut req:RequestBody=serde_json::from_value(json!({
            "clientRequestId":"id","title":"test","sources":[{"sourceId":"a","sessionId":"s","role":"primary"}],
            "inMs":10,"outMs":1010,"mode":"single","container":"mp4","remuxOnly":true,"sidecarAss":false
        })).unwrap();
        assert!(req.validate().is_ok());
        req.out_ms = i64::MIN;
        assert!(req.validate().is_err());
        req.out_ms = 1800010;
        req.mode = "side-by-side".into();
        let mut other = req.sources[0].clone();
        other.role = "angle".into();
        req.sources.push(other);
        req.remux_only = false;
        assert!(req.validate().is_err());
        req.sources[1].source_id = "b".into();
        assert!(req.validate().is_ok());
        req.remux_only = true;
        assert!(req.validate().is_err());
        req.mode = "sync-multi-files".into();
        for i in 2..=16 {
            let mut angle = req.sources[1].clone();
            angle.source_id = i.to_string();
            req.sources.push(angle);
            assert_eq!(req.validate().is_ok(), i < 16);
        }
    }
}
