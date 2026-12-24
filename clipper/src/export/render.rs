use super::*;
use dialogue::ass_time;
use std::process::Stdio;
use tokio::fs;

pub(super) async fn render(
    output: &std::path::Path,
    jid: &str,
    req: &RequestBody,
    input: Input,
    progress: impl Fn(i64),
) -> io::Result<(tempfile::TempDir, Vec<Value>)> {
    fs::create_dir_all(output).await?;
    let stage = tempfile::Builder::new()
        .prefix(".partial-")
        .tempdir_in(output)?;
    let side = req.mode == "side-by-side";
    let count = if side { 1 } else { req.input_count() };
    let mut outputs = vec![];
    let duration = req.out_ms - req.in_ms;
    for i in 0..count {
        let mut cmd = media::command("ffmpeg");
        cmd.args([
            "-nostdin",
            "-loglevel",
            "error",
            "-progress",
            "pipe:1",
            "-n",
            "-filter_complex_threads",
            "2",
        ]);
        let mut lists = vec![];
        let (source_id, audio, trim, comments, already_burned) = match &input {
            Input::Saved {
                path,
                source_id,
                audio,
                burned_in,
            } => {
                if !fs::symlink_metadata(path).await?.is_file()
                    || !fs::symlink_metadata(path.parent().unwrap()).await?.is_dir()
                {
                    return Err(io::ErrorKind::NotFound.into());
                }
                // Restrict even a locally replaced input to the exported container and file protocol.
                cmd.args([
                    "-ss",
                    &seconds(req.in_ms),
                    "-protocol_whitelist",
                    "file",
                    "-f",
                    "mov",
                    "-i",
                ])
                .arg(path)
                .args(["-map", "0:v:0"]);
                (source_id, *audio, 0, None, *burned_in)
            }
            Input::Live(tracks) => {
                let inputs = if side { &tracks[..] } else { &tracks[i..=i] };
                let trim = prepare_live(&mut cmd, inputs, req, &mut lists).await?;
                (
                    &req.sources[i].source_id,
                    inputs[0].audio,
                    trim,
                    Some(&inputs[0].comments),
                    false,
                )
            }
        };
        // The ASS filter sees pre-trim timestamps when -ss is an output option.
        // Never interpolate an output path, title or cue into a filter graph.
        let burn = req.dialogue.as_ref().filter(|d| d.burn_in);
        if let Some(d) = burn {
            fs::write(stage.path().join("burn.ass"), d.ass(trim)).await?;
            cmd.current_dir(stage.path()).args(["-vf", "ass=burn.ass"]);
        }
        if audio {
            cmd.args(["-map", "0:a:0"]);
        }
        if req.remux_only {
            cmd.args([
                "-c",
                "copy",
                "-avoid_negative_ts",
                "disabled",
                "-use_editlist",
                "1",
            ]);
        } else {
            cmd.args([
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
                "-threads", "4", "-c:a", "aac", "-b:a", "192k",
            ]);
        }
        let stem = if count == 1 {
            req.title.clone()
        } else {
            format!("{}-{:02}", req.title, i + 1)
        };
        let filename = format!("{}.{}", stem, req.container);
        let dest = stage.path().join(&filename);
        let mut child = cmd
            .args([
                "-t",
                &seconds(duration),
                "-movflags",
                "+faststart",
                "-map_metadata",
                "-1",
            ])
            .arg(&dest)
            .stdout(Stdio::piped())
            .spawn()?;
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        while let Some(line) = lines.next_line().await? {
            if let Some(us) = line
                .strip_prefix("out_time_us=")
                .and_then(|s| s.parse::<i64>().ok())
            {
                let pct = ((i as i64 * 100 + (us / 10 / duration).clamp(0, 100)) / count as i64)
                    .clamp(1, 99);
                progress(pct);
            }
        }
        if !child.wait().await?.success() {
            return Err(io::Error::other("ffmpeg"));
        }
        if burn.is_some() {
            fs::remove_file(stage.path().join("burn.ass")).await?;
        }
        let info = media::probe(&dest).await?;
        if info.duration < duration - 500
            || info.duration > duration + 500
            || info
                .bounds
                .iter()
                .any(|(start, len)| start.abs() > 150 || (start + len - duration).abs() > 250)
            || info.audio != audio
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid output"));
        }
        let mut out = json!({
            "sourceId": source_id,
            "hasAudio": audio,
            "burnedIn": already_burned || burn.is_some(),
            "filename": filename,
            "durationMs": info.duration,
            "previewUrl":format!("/api/dd/clips/files/{jid}/{i}.preview.{}",req.container),
            "sizeBytes": fs::metadata(&dest).await?.len(),
            "downloadUrl": format!("/api/dd/clips/files/{jid}/{i}.{}",req.container)
        });
        if let Some(comments) = comments.filter(|_| req.sidecar_ass) {
            let name = format!("{stem}.ass");
            fs::write(
                stage.path().join(&name),
                subtitles(comments, req.in_ms, req.out_ms),
            )
            .await?;
            out["sidecarAssPath"] = json!(name);
            out["sidecarAssUrl"] = json!(format!("/api/dd/clips/files/{jid}/{i}.ass"));
        }
        if let Some(d) = &req.dialogue {
            // Keep dialogue away from the movie basename so players cannot auto-load
            // it on top of the burned-in track or confuse it with the danmaku ASS.
            let dir = stage.path().join("dialogue");
            fs::create_dir(&dir).await?;
            for (ext, data, key) in [
                ("srt", d.srt(), "dialogueSrt"),
                ("ass", d.ass(0), "dialogueAss"),
            ] {
                let name = format!("{stem}.{ext}");
                fs::write(dir.join(&name), data).await?;
                out[format!("{key}Path")] = json!(format!("dialogue/{name}"));
                out[format!("{key}Url")] =
                    json!(format!("/api/dd/clips/files/{jid}/{i}.dialogue.{ext}"));
            }
        }
        if req.from_output.is_some() {
            offline::save(stage.path(), req).await?;
        }
        outputs.push(out)
    }
    Ok((stage, outputs))
}

async fn prepare_live(
    cmd: &mut tokio::process::Command,
    inputs: &[Track],
    req: &RequestBody,
    lists: &mut Vec<tempfile::NamedTempFile>,
) -> io::Result<i64> {
    let side = req.mode == "side-by-side";

    // Preserve keyframe preroll via container edit lists when copying.
    // When encoding, decode from the previous keyframe and trim on output.
    let mut offsets = Vec::new();
    for t in inputs {
        let first = &t.parts[0];
        // The TS muxer can put AAC packets before the first video PTS.
        let lead = if first.index == 0 {
            first.lead
        } else {
            media::probe(&first.path).await?.video_delay
        };
        offsets.push(req.in_ms - first.start + lead);
    }
    let trim = if req.remux_only {
        0
    } else {
        *offsets.iter().max().unwrap()
    };
    for (t, offset) in inputs.iter().zip(offsets) {
        let list = media::timeline(&t.parts).await?;
        cmd.args([
            "-itsoffset",
            &seconds(trim - offset),
            "-protocol_whitelist",
            "file",
            "-f",
            "hls",
            "-i",
        ])
        .arg(list.path());
        lists.push(list);
    }
    if trim > 0 {
        cmd.args(["-ss", &seconds(trim)]);
    }
    if side {
        cmd.args(["-filter_complex","[0:v]scale=-2:720,setsar=1[l];[1:v]scale=-2:720,setsar=1[r];[l][r]hstack=inputs=2:shortest=1[out]","-map","[out]"]);
    } else {
        cmd.args(["-map", "0:v:0"]);
    }
    Ok(trim)
}

fn seconds(ms: i64) -> String {
    format!("{:.3}", ms as f64 / 1000.)
}
fn subtitles(comments: &[(i64, String)], start: i64, end: i64) -> String {
    let mut data = String::from(
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,42,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,8,20,20,24,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    );
    for (i, (at, text)) in comments.iter().enumerate() {
        let text = text.replace(['{', '}', '\\', '\r', '\n'], " ");
        data += &format!(
            "Dialogue: 0,{},{},Default,,0,0,{},,{}\n",
            ass_time(at - start),
            ass_time((at + 4000).min(end) - start),
            24 + i % 8 * 52,
            text
        );
    }
    data
}

#[test]
fn ass_is_text_and_clamped_to_selection() {
    let ass = subtitles(&[(1100, "{\\b1}x\nDialogue: 5".into())], 1000, 2010);
    assert_eq!(
        ass.lines().filter(|l| l.starts_with("Dialogue:")).count(),
        1
    );
    assert!(ass.contains("0:00:00.10,0:00:01.01"));
    assert!(!ass.contains('\\'));
}
