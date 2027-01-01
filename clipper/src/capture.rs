use super::*;
use axum::{extract::Path, http::header};
use serde::Deserialize;
use std::time::Duration;
use tempfile::TempDir;

const WINDOW_MS: i64 = 3_600_000;
const WINDOW_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_SOURCES: usize = 16;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub source_id: String,
    pub name: String,
    pub source_type: String,
    pub room_id: Option<String>,
    pub url: String,
    pub quality_label: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub room_id: String,
    pub at: i64,
    pub text: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Control {
    Sources {
        sources: Vec<Input>,
        #[serde(default, rename = "budgetGiB")]
        budget: Option<u64>,
        #[serde(default, rename = "maxSources")]
        limit: Option<usize>,
        #[serde(default, rename = "preferRelay")]
        prefer_relay: bool,
    },
    Comments {
        comments: Vec<Comment>,
    },
}

pub struct Segment {
    pub path: PathBuf,
    pub start: i64,
    pub end: i64,
    pub index: u64,
    pub lead: i64,
    bytes: u64,
    pub peaks: tokio::sync::OnceCell<Vec<f32>>,
    pub _dir: Arc<TempDir>,
}
impl Drop for Segment {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
pub struct Source {
    pub input: Input,
    pub session: String,
    pub segments: VecDeque<Arc<Segment>>,
    pub comments: VecDeque<(i64, String)>,
    pub audio: bool,
    pub copy: bool,
    shared: bool,
    bytes: u64,
    limit: u64,
    pub port: relay::Port,
    ended: bool,
    stop: CancellationToken,
}
impl Drop for Source {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}
impl Source {
    pub fn range(&self, start: i64, end: i64) -> Result<Vec<Arc<Segment>>> {
        if start >= end {
            return Err(BAD);
        }
        let first = self.segments.front().ok_or(EXPIRED)?;
        let last = self.segments.back().ok_or(EXPIRED)?;
        if start < first.start || end > last.end {
            return Err(EXPIRED);
        }
        Ok(self
            .segments
            .iter()
            .filter(|s| s.end > start && s.start < end)
            .cloned()
            .collect())
    }
    fn append(&mut self, s: Segment) {
        self.bytes += s.bytes;
        let edge = s.end;
        self.segments.push_back(Arc::new(s));
        self.trim();
        while self
            .comments
            .front()
            .is_some_and(|(at, _)| *at < edge - WINDOW_MS)
        {
            self.comments.pop_front();
        }
    }
    fn trim(&mut self) {
        let Some(edge) = self.segments.back().map(|s| s.end) else {
            return;
        };
        while self
            .segments
            .front()
            .is_some_and(|f| edge - f.start > WINDOW_MS || self.bytes > self.limit)
        {
            self.bytes -= self.segments.pop_front().unwrap().bytes;
        }
    }
}

pub fn control(app: &Shared, msg: Control) {
    let mut map = app.sources.lock().unwrap();
    match msg {
        Control::Comments { comments } => {
            for c in comments {
                for s in map
                    .values_mut()
                    .filter(|s| s.input.room_id.as_ref() == Some(&c.room_id))
                {
                    if s.comments.len() >= 20_000 {
                        s.comments.pop_front();
                    }
                    s.comments
                        .push_back((c.at, c.text.chars().take(200).collect()));
                }
            }
        }
        Control::Sources {
            sources,
            budget,
            limit,
            prefer_relay,
        } => {
            let capacity = match limit {
                Some(8) => 8,
                Some(16) => MAX_SOURCES,
                _ => 4,
            };
            let bytes = budget
                .map(|g| (g.clamp(1, 128) << 30) / capacity as u64)
                .unwrap_or(WINDOW_BYTES);
            let selected: Vec<_> = sources
                .into_iter()
                .filter(|s| {
                    !s.source_id.is_empty()
                        && s.url.len() < 16384
                        && (s.url.starts_with("https://")
                            || s.url.starts_with("http://")
                            || std::path::Path::new(&s.url).is_absolute())
                })
                .take(capacity)
                .collect();
            // Save renewed signed URLs for the next connection without
            // discarding the active stream or its currently playable window.
            map.retain(|key, s| {
                s.limit = bytes;
                s.trim();
                if let Some(next) = selected.iter().find(|n| &n.source_id == key) {
                    if next.source_type == "bilibili"
                        && s.input.source_type == "bilibili"
                        && next.room_id == s.input.room_id
                        && (s.shared || next.quality_label == s.input.quality_label)
                    {
                        s.input = next.clone();
                    }
                    return &s.input == next;
                }
                false
            });
            for input in selected {
                let key = input.source_id.clone();
                if map.contains_key(&key) {
                    continue;
                }
                let stop = app.shutdown.child_token();
                let (port, feeds) = relay::channel();
                map.insert(
                    key,
                    Source {
                        input: input.clone(),
                        session: id(),
                        segments: VecDeque::new(),
                        bytes: 0,
                        limit: bytes,
                        port,
                        comments: VecDeque::new(),
                        audio: false,
                        copy: false,
                        shared: false,
                        ended: false,
                        stop: stop.clone(),
                    },
                );
                let app = app.clone();
                tokio::spawn(async move { record(&app, &input, &stop, feeds, prefer_relay).await });
            }
        }
    }
}

fn report(input: &Input, state: &str) {
    if input.source_type == "bilibili" && env::var_os("DD_CLIP_EVENTS").is_some() {
        println!("{}", json!({"room":input.room_id,"state":state}));
    }
}

async fn record(
    app: &Shared,
    input: &Input,
    stop: &CancellationToken,
    mut feeds: tokio::sync::mpsc::Receiver<relay::Feed>,
    prefer_relay: bool,
) {
    let bili = input.source_type == "bilibili";
    let mut delay = 2;
    let mut feed = if bili && prefer_relay {
        tokio::select! {
            _ = stop.cancelled() => return,
            result = tokio::time::timeout(Duration::from_secs(6), feeds.recv()) => result.ok().flatten(),
        }
    } else {
        None
    };
    while !stop.is_cancelled() {
        let session = id();
        let (current, limit) = {
            let map = app.sources.lock().unwrap();
            let Some(s) = map.get(&input.source_id) else {
                return;
            };
            (s.input.clone(), s.limit)
        };
        let shared = feed.is_some();
        // Hold the child's working directory across cancellation. On Windows
        // kill_on_drop requests termination but does not wait for handle release.
        let mut running = None;
        let result = tokio::select! {
            biased;
            _ = stop.cancelled() => None,
            Some(next) = feeds.recv(), if bili => {
                feed = Some(next);
                None
            }
            result = ingest(app, &current, &session, stop, feed.take(), limit, &mut running) => Some(result),
        };
        if let Some((mut child, _dir)) = running {
            // kill() also reaps the process. Already waited at normal EOF.
            if !matches!(child.try_wait(), Ok(Some(_))) {
                let _ = child.kill().await;
            }
        }
        {
            let mut map = app.sources.lock().unwrap();
            let Some(s) = map
                .get_mut(&input.source_id)
                .filter(|_| !stop.is_cancelled())
            else {
                return;
            };
            // A new seq=0 can be admitted while the previous child exits.
            // Check under the same lock as Port::push before resetting it.
            if bili && feed.is_none() {
                feed = feeds.try_recv().ok();
            }
            if feed.is_some() {
                s.ended = true;
                continue;
            }
            let Some(result) = result else { return };
            if s.session == session {
                s.ended = true;
                if result.is_ok() && !bili {
                    return;
                }
                delay = 2;
            }
            if shared {
                s.port.reset();
                report(input, "fallback");
                continue;
            }
            report(input, "failed");
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            Some(next) = feeds.recv(), if bili => feed = Some(next),
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
        }
        // Allow a slow account playInfo refresh (10s deadline) before exhausting retries.
        delay = if bili && env::var_os("DD_CLIP_EVENTS").is_some() {
            10
        } else {
            (delay * 2).min(60)
        };
    }
}

fn session_dir(root: Option<&std::path::Path>) -> io::Result<TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("dd-dvr-");
    let Some(root) = root else {
        return builder.tempdir();
    };
    // Create only on first use. Never redirect a failed capture to another drive.
    std::fs::create_dir_all(root)?;
    builder.tempdir_in(root)
}

// The CSV muxer publishes each record only after the corresponding TS file
// is closed. Arc pins files during playback and queued exports, even on eviction.
async fn ingest(
    app: &Shared,
    input: &Input,
    session: &str,
    stop: &CancellationToken,
    feed: Option<relay::Feed>,
    limit: u64,
    running: &mut Option<(tokio::process::Child, Arc<TempDir>)>,
) -> io::Result<()> {
    use std::process::Stdio;
    let dir = Arc::new(session_dir(app.dvr_root.as_deref())?);
    let shared = feed.is_some();
    let mut cmd = media::command("ffmpeg");
    cmd.current_dir(dir.path())
        .args(["-nostdin", "-loglevel", "error"]);
    if input.source_type == "hls" {
        // Trusted HLS playlists may also contain an entire VOD.
        cmd.arg("-re");
    }
    if let Some(f) = &feed {
        cmd.stdin(Stdio::piped()).args([
            "-protocol_whitelist",
            "pipe",
            "-f",
            f.format,
            "-analyzeduration",
            "1000000",
            "-probesize",
            "1048576",
        ]);
    } else if input.url.starts_with("http") {
        cmd.args([
            "-protocol_whitelist",
            "http,https,tcp,tls,crypto",
            "-rw_timeout",
            "15000000",
        ]);
        if input.source_type == "bilibili" {
            cmd.args([
                "-referer",
                "https://live.bilibili.com/",
                "-user_agent",
                "Mozilla/5.0",
            ]);
            if input.url.contains(".m3u8") {
                cmd.args(["-live_start_index", "-2"]);
            }
        }
    } else {
        cmd.args(["-protocol_whitelist", "file,crypto"]);
    }
    let child = cmd
        .arg("-i")
        .arg(if shared { "pipe:0" } else { &input.url })
        .args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c",
            "copy",
            "-f",
            "segment",
            "-segment_time",
            "2",
            "-segment_format",
            "mpegts",
            "-segment_list_type",
            "csv",
            "-segment_list",
            "pipe:1",
            "%09d.ts",
        ])
        .stdout(Stdio::piped())
        .spawn()?;
    let (proc, _) = running.insert((child, dir.clone()));
    let pipe = proc.stdin.take();
    let writer = async {
        if let (Some(feed), Some(pipe)) = (feed, pipe) {
            feed.write(pipe).await
        } else {
            std::future::pending().await
        }
    };
    tokio::pin!(writer);
    let mut lines = BufReader::new(proc.stdout.take().unwrap()).lines();
    let mut anchor = None;
    let mut staged = VecDeque::new();
    let mut staged_bytes = 0;
    // Local files can be read much faster than wall time. Publish a complete
    // bounded snapshot at EOF, anchored at the final frame.
    let local = input.source_type == "local";
    let mut index = 0;
    loop {
        let line = tokio::select! {
            res = &mut writer => return res,
            line = tokio::time::timeout(Duration::from_secs(24), lines.next_line()) => line??,
        };
        let Some(line) = line else {
            break;
        };
        let fields: Vec<_> = line.split(',').collect();
        if fields.len() != 3 || fields[0] != format!("{index:09}.ts") {
            return Err(io::Error::other("segment index"));
        }
        let ms = |v: &str| {
            v.parse::<f64>()
                .map(|n| (1000. * n).round() as i64)
                .map_err(io::Error::other)
        };
        let (a, b) = (ms(fields[1])?, ms(fields[2])?);
        if a < 0 || b <= a || b - a > 60_000 {
            return Err(io::Error::other("invalid segment time"));
        }
        let base = *anchor.get_or_insert_with(|| now() - b);
        let path = dir.path().join(fields[0]);
        let bytes = tokio::fs::metadata(&path).await?.len();
        let info = if index == 0 {
            // A replacement may cancel ingest while ffprobe has the first
            // file open. Keep its directory pinned until that reader exits.
            let first = path.clone();
            let pin = dir.clone();
            let probe = tokio::spawn(async move {
                let _pin = pin;
                media::probe(&first).await
            });
            Some(probe.await.map_err(io::Error::other)??)
        } else {
            None
        };
        let mut map = app.sources.lock().unwrap();
        let Some(s) = map
            .get_mut(&input.source_id)
            .filter(|_| !stop.is_cancelled())
        else {
            return Ok(());
        };
        let lead = info.as_ref().map_or(0, |i| i.video_delay);
        if a + lead >= b {
            return Err(io::Error::other("empty video"));
        }
        if let Some(info) = info {
            s.session = session.to_owned();
            s.segments.clear();
            s.bytes = 0;
            s.ended = false;
            s.shared = shared;
            s.audio = info.audio;
            s.copy = info.copy;
        }
        let part = Segment {
            path,
            start: base + a + lead,
            end: base + b,
            index,
            bytes,
            lead,
            peaks: Default::default(),
            _dir: dir.clone(),
        };
        if local {
            staged_bytes += bytes;
            staged.push_back(part);
            while staged
                .front()
                .is_some_and(|p| base + b - p.start > WINDOW_MS || staged_bytes > limit)
            {
                staged_bytes -= staged.pop_front().unwrap().bytes;
            }
        } else {
            s.append(part);
            if index == 1 {
                report(input, if shared { "shared" } else { "direct" });
            }
        }
        index += 1;
    }
    if !proc.wait().await?.success() {
        return Err(io::Error::other("capture stopped"));
    }
    if local && let Some(last) = staged.back() {
        let delta = now() - last.end;
        let mut map = app.sources.lock().unwrap();
        if let Some(s) = map
            .get_mut(&input.source_id)
            .filter(|s| s.session == session)
        {
            for mut part in staged {
                part.start += delta;
                part.end += delta;
                s.append(part);
            }
        }
    }
    Ok(())
}

pub async fn sources(State(app): State<Shared>) -> Json<Value> {
    let map = app.sources.lock().unwrap();
    let mut items: Vec<_> = map
        .values()
        .filter_map(|s| {
            let first = s.segments.front()?;
            let last = s.segments.back()?;
            let input = &s.input;
            Some(json!({
                "sourceId": input.source_id,
                "sessionId": s.session,
                "name": input.name,
                "roomId": input.room_id,
                "sourceType": input.source_type,
                "qualityLabel": if s.shared { Some("跟随观看画质") } else { input.quality_label.as_deref() },
                "hasAudio": s.audio, "interrupted": s.ended && input.source_type == "bilibili",
                "canRemux": s.copy,
                "bufferStartMs": first.start,
                "liveEdgeMs": last.end,
                "playableUrl": format!("/api/dd/dvr/stream/{}/index.m3u8", s.session)
            }))
        })
        .collect();
    items.sort_by(|a, b| a["sourceId"].as_str().cmp(&b["sourceId"].as_str()));
    Json(
        json!({"capabilities":{"containers":["mp4","mov"],"supportsRemux":true,"supportsSideBySide":true,"supportsSidecarAss":true,"supportsDialogue":true,"supportsBurnIn":app.can_burn,"supportsRecut":true},"sources":items}),
    )
}

pub async fn stream(
    State(app): State<Shared>,
    Path((session, file)): Path<(String, String)>,
) -> Result<Response> {
    let seg = {
        let map = app.sources.lock().unwrap();
        let s = map.values().find(|s| s.session == session).ok_or(MISSING)?;
        let first = s.segments.front().ok_or(EXPIRED)?;
        if file == "index.m3u8" {
            let longest = s.segments.iter().map(|p| p.end - p.start).max().unwrap();
            let mut body = format!(
                "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:{}\n",
                (longest + 999) / 1000,
                first.index
            );
            for p in &s.segments {
                body += &format!(
                    "#EXTINF:{:.3},\n{}.ts\n",
                    (p.end - p.start) as f64 / 1000.,
                    p.index
                );
            }
            if s.ended {
                body += "#EXT-X-ENDLIST\n"
            }
            return Ok((
                [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
                body,
            )
                .into_response());
        }
        let n = file
            .strip_suffix(".ts")
            .and_then(|n| n.parse::<u64>().ok())
            .ok_or(MISSING)?;
        s.segments
            .iter()
            .find(|p| p.index == n)
            .cloned()
            .ok_or(EXPIRED)?
    };
    media::file(&seg.path, "video/mp2t", None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dvr_sessions_are_isolated_and_cleanup_preserves_siblings() -> io::Result<()> {
        let install = tempfile::tempdir()?;
        let cache = install.path().join("演示 DD").join("DVRCache");
        let first = session_dir(Some(&cache))?;
        let second = session_dir(Some(&cache))?;
        assert_eq!(first.path().parent(), Some(cache.as_path()));
        assert_eq!(second.path().parent(), Some(cache.as_path()));
        assert_ne!(first.path(), second.path());
        let file = first.path().join("000000000.ts");
        std::fs::write(&file, b"test")?;
        let other = cache.join("unrelated");
        std::fs::write(&other, b"keep")?;
        drop(first);
        assert!(!file.exists());
        assert!(second.path().is_dir());
        assert!(session_dir(Some(&other)).is_err());
        assert_eq!(std::fs::read(other)?, b"keep");
        Ok(())
    }

    #[test]
    fn queued_range_survives_eviction() {
        let dir = Arc::new(tempfile::tempdir().unwrap());
        let mut src = Source {
            input: Input {
                source_id: "a".into(),
                name: "test".into(),
                source_type: "local".into(),
                room_id: None,
                quality_label: None,
                url: String::new(),
            },
            session: id(),
            segments: VecDeque::new(),
            comments: VecDeque::new(),
            audio: true,
            copy: true,
            shared: false,
            bytes: 0,
            limit: WINDOW_BYTES,
            port: relay::channel().0,
            ended: false,
            stop: CancellationToken::new(),
        };
        let part = |index: u64, start: i64| {
            let path = dir.path().join(index.to_string());
            std::fs::write(&path, b"ts").unwrap();
            Segment {
                path,
                index,
                start,
                end: start + 2000,
                bytes: 2,
                lead: 0,
                peaks: Default::default(),
                _dir: dir.clone(),
            }
        };
        src.append(part(0, 0));
        src.append(part(1, 2000));
        let held = src.range(0, 2000).ok().unwrap();
        assert_eq!(held.len(), 1);
        src.append(part(2, WINDOW_MS));
        assert!(src.range(0, 2000).is_err());
        assert!(dir.path().join("0").exists());
        drop(held);
        assert!(!dir.path().join("0").exists());
        assert_eq!(src.bytes, 4);
        src.limit = 2;
        src.trim();
        assert_eq!(src.bytes, 2);
        assert_eq!(src.segments.len(), 1);
        assert_eq!(src.segments[0].index, 2);
    }
}
