use serde_json::{json, Value};

use crate::events::truncate;

fn text(value: &Value) -> String {
    let cleaned: String = value
        .as_str()
        .unwrap_or_default()
        .chars()
        .map(|c| if c <= '\u{1f}' { ' ' } else { c })
        .collect();
    truncate(
        cleaned.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{0085}' && c.is_whitespace())),
        300,
    )
    .to_owned()
}

fn seconds(value: &Value) -> Option<f64> {
    value.as_f64().filter(|v| (0.0..=604800.0).contains(v))
}

fn artwork(value: &Value) -> String {
    let value = value.as_str().unwrap_or_default();
    if ["png", "jpeg", "webp"].iter().any(|kind| {
        value
            .strip_prefix(&format!("data:image/{kind};base64,"))
            .is_some_and(|payload| {
                !payload.is_empty()
                    && payload
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
            })
    }) && value.len() <= 1_400_000
    {
        return value.into();
    }
    if value.encode_utf16().count() > 2048 {
        return String::new();
    }
    url::Url::parse(value)
        .ok()
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.host_str().is_some_and(|host| {
                    !["localhost", "127.", "[", "0."]
                        .iter()
                        .any(|prefix| host.starts_with(prefix))
                })
        })
        .map(url::Url::into)
        .unwrap_or_default()
}

fn caption(value: &Value) -> Option<Value> {
    let start = seconds(&value["start"])?;
    let end = seconds(&value["end"])?;
    let line = text(&value["text"]);
    (start < end && !line.is_empty()).then(|| json!({"text": line, "start": start, "end": end}))
}

pub(crate) fn normalize(value: &Value, source: &str, label: &str, now: u64) -> Option<Value> {
    if !value.is_object() {
        return None;
    }
    let title = text(&value["title"]);
    let state = value["state"]
        .as_str()
        .filter(|state| matches!(*state, "playing" | "paused" | "stopped" | "muted"))
        .unwrap_or("unknown");
    if title.is_empty() && state != "playing" {
        return None;
    }
    let duration = seconds(&value["duration"]);
    let position = seconds(&value["position"]).map(|n| duration.map_or(n, |d| n.min(d)));
    let rate = value["rate"]
        .as_f64()
        .filter(|&rate| rate > 0.0 && rate <= 4.0)
        .unwrap_or(1.0);
    Some(json!({
        "caption": if source == "browser" { caption(&value["caption"]) } else { None },
        "source": source, "sourceLabel": label, "title": title, "artist": text(&value["artist"]),
        "album": text(&value["album"]), "artwork": artwork(&value["artwork"]), "state": state,
        "duration": duration, "position": position, "rate": rate, "receivedAt": now,
    }))
}
