//! Standalone local entry point. Paths never cross the worker's HTTP boundary.
use super::*;
use std::path::Path;
use tokio::fs;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    title: String,
    in_ms: i64,
    out_ms: i64,
    dialogue: Option<Dialogue>,
}

pub(super) async fn save(dir: &Path, req: &RequestBody) -> io::Result<()> {
    let edit = Edit {
        title: req.title.clone(),
        in_ms: req.in_ms,
        out_ms: req.out_ms,
        dialogue: req.dialogue.clone(),
    };
    fs::write(dir.join("edit.json"), serde_json::to_vec_pretty(&edit)?).await
}

#[tokio::main(worker_threads = 2)]
pub async fn finish(input: PathBuf, edit: PathBuf) -> io::Result<()> {
    let input = fs::canonicalize(input).await?;
    if !input.is_file()
        || !input
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "mp4" | "mov"))
    {
        return Err(io::Error::other("expected a local MP4 or MOV"));
    }
    if fs::metadata(&edit).await?.len() > 512 * 1024 {
        return Err(io::Error::other("edit exceeds 512 KiB"));
    }
    let edit: Edit = serde_json::from_slice(&fs::read(edit).await?)?;
    let jid = id();
    let mut request = RequestBody {
        client_request_id: jid.clone(),
        title: edit.title,
        sources: vec![],
        from_output: Some(OutputRef {
            job_id: "offline".into(),
            index: 0,
        }),
        in_ms: edit.in_ms,
        out_ms: edit.out_ms,
        dialogue: edit.dialogue,
        container: "mp4".into(),
        mode: "single".into(),
        remux_only: false,
        sidecar_ass: false,
    };
    request.validate().map_err(|e| io::Error::other(e.1))?;
    request.title = safe_name(&request.title);
    if request.dialogue.as_ref().is_some_and(|d| d.burn_in) && !dialogue::can_burn().await {
        return Err(io::Error::other("BURN_IN_UNAVAILABLE"));
    }
    let info = media::probe(&input).await?;
    if request.out_ms > info.duration {
        return Err(io::Error::other("INVALID_RANGE"));
    }
    let output = env::var_os("DD_CLIP_OUTPUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| input.parent().unwrap().to_owned());
    let output = std::path::absolute(output)?;
    let saved = Input::Saved {
        path: input,
        source_id: "local".into(),
        audio: info.audio,
        burned_in: false,
    };
    let (stage, _) = render(&output, &jid, &request, saved, |pct| eprintln!("{pct}%")).await?;
    let dest = publish(&output, &request, &jid, stage)?;
    println!("{}", dest.join(format!("{}.mp4", request.title)).display());
    Ok(())
}
