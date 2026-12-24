//! Dialogue is relative to the selected cut, deliberately separate from room comments.
use super::*;
use serde::{Deserialize, Serialize};
use std::fmt::Write;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dialogue {
    pub burn_in: bool,
    cues: Vec<Cue>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Cue {
    start_ms: i64,
    end_ms: i64,
    text: String,
    #[serde(default)]
    style: Style,
}

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Style {
    #[default]
    Speech,
    Quote,
    Emphasis,
}

impl Style {
    fn name(self) -> &'static str {
        match self {
            Self::Speech => "Speech",
            Self::Quote => "Quote",
            Self::Emphasis => "Emphasis",
        }
    }
}

impl Dialogue {
    pub fn validate(&self, duration: i64) -> Result<()> {
        let mut last = 0;
        if self.cues.is_empty()
            || self.cues.len() > 512
            || self.cues.iter().any(|cue| {
                let invalid = cue.start_ms < last
                    || cue.end_ms > duration
                    || cue.end_ms.saturating_sub(cue.start_ms) < 10
                    || cue.text.trim().is_empty()
                    || cue.text.chars().count() > 120
                    || cue.text.chars().any(char::is_control);
                last = cue.end_ms;
                invalid
            })
        {
            return Err(Error(StatusCode::BAD_REQUEST, "INVALID_DIALOGUE"));
        }
        Ok(())
    }

    pub fn srt(&self) -> String {
        let mut data = String::new();
        for (i, cue) in self.cues.iter().enumerate() {
            let text = cue
                .text
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            writeln!(
                data,
                "{}\n{} --> {}\n{}\n",
                i + 1,
                srt_time(cue.start_ms),
                srt_time(cue.end_ms),
                text
            )
            .unwrap();
        }
        data
    }

    pub fn ass(&self, offset_ms: i64) -> String {
        let font = if cfg!(windows) {
            "Microsoft YaHei"
        } else if cfg!(target_os = "macos") {
            "Hiragino Sans GB"
        } else {
            "Noto Sans CJK SC"
        };
        let mut data = String::from(
            "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n",
        );
        for (style, color) in [
            (Style::Speech, "F3F9FF"),
            (Style::Quote, "DCC9FF"),
            (Style::Emphasis, "A4E5FF"),
        ] {
            writeln!(data, "Style: {},{font},76,&H00{color},&H00FFFFFF,&H002B1937,&H80201027,-1,0,0,0,100,100,2,0,1,5,2,2,80,80,65,1",style.name()).unwrap();
        }
        data.push_str("\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n");
        for cue in &self.cues {
            // Do not let subtitle text introduce override tags, drawings or hard line breaks.
            let text = cue
                .text
                .replace('{', "｛")
                .replace('}', "｝")
                .replace('\\', "＼");
            let fade = if cue.end_ms - cue.start_ms > 200 {
                r"{\fad(45,60)}"
            } else {
                ""
            };
            writeln!(
                data,
                "Dialogue: 0,{},{},{},,0,0,0,,{fade}{text}",
                ass_time(cue.start_ms + offset_ms),
                ass_time(cue.end_ms + offset_ms),
                cue.style.name()
            )
            .unwrap();
        }
        data
    }
}

fn srt_time(ms: i64) -> String {
    format!(
        "{:02}:{:02}:{:02},{:03}",
        ms / 3600000,
        ms / 60000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

pub fn ass_time(ms: i64) -> String {
    format!(
        "{}:{:02}:{:02}.{:02}",
        ms / 3600000,
        ms / 60000 % 60,
        ms / 1000 % 60,
        ms / 10 % 100
    )
}

pub async fn can_burn() -> bool {
    let check = media::command("ffmpeg")
        .args(["-hide_banner", "-filters"])
        .stdout(std::process::Stdio::piped())
        .output();
    matches!(tokio::time::timeout(std::time::Duration::from_secs(3),check).await,
        Ok(Ok(r)) if r.status.success() && String::from_utf8_lossy(&r.stdout).lines()
        .any(|line| line.split_whitespace().nth(1)==Some("ass")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(text: &str) -> Dialogue {
        Dialogue {
            burn_in: true,
            cues: vec![Cue {
                start_ms: 998,
                end_ms: 1987,
                text: text.into(),
                style: Style::Speech,
            }],
        }
    }

    #[test]
    fn timestamps_and_literal_text() {
        let d = sample(r"{\pos(1,1)}\N<i>&");
        assert!(d.validate(1987).is_ok());
        let ass = d.ass(1000);
        assert!(ass.contains("0:00:01.99,0:00:02.98,Speech"));
        assert!(!ass.contains(r"\pos") && !ass.contains(r"\N"));
        assert!(d.srt().contains("00:00:00,998 --> 00:00:01,987"));
        assert!(d.srt().contains("&lt;i&gt;&amp;"));
    }

    #[test]
    fn reject_control_chars_extremes_and_overlaps() {
        for text in [" ", "abc\nDialogue:", "x\0", &"好".repeat(121)] {
            assert!(sample(text).validate(2500).is_err());
        }
        let mut d = sample("hi");
        d.cues.push(d.cues[0].clone());
        assert!(d.validate(3000).is_err());
        d.cues[1].start_ms = 1987;
        d.cues[1].end_ms = 2100;
        assert!(d.validate(2100).is_ok());
        d.cues[1].end_ms = i64::MIN;
        assert!(d.validate(2100).is_err());
        d.cues = vec![d.cues[0].clone(); 513];
        assert!(d.validate(2100).is_err());
    }
}
