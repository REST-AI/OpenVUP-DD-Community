use std::collections::HashSet;

use serde_json::{json, Value};

use crate::events::strict_integer;

const DESIGNS: &[&str] = &[
    "stat-header",
    "radial-dots",
    "weekly-goal",
    "activity-bars",
    "keyboard",
    "metric-tiles",
    "segmented",
    "selector-pill",
    "broadcast",
    "tests",
    "diff",
    "studio-grove",
    "studio-mist",
    "studio-violet",
    "studio-ink",
    "studio-chart",
    "studio-lime",
    "studio-pool",
    "studio-figure",
    "studio-pills",
    "studio-paper",
    "studio-pixel",
    "eval-race",
    "type-squeeze",
    "type-step",
    "type-split",
    "type-wave",
    "type-blinds",
    "type-repeat",
    "type-mirror",
    "type-around",
    "holo-header",
    "holo-panel",
    "outlet-greeting",
    "outlet-dots",
    "outlet-target",
    "outlet-gross",
    "outlet-net",
    "outlet-year",
    "intellecta-header",
    "intellecta-activity",
    "intellecta-todo",
    "intellecta-summary",
    "side-rail",
    "music-watch",
    "music-phone",
    "exat-hero",
    "exat-numerals",
    "exat-reel",
];

const CLOCK_FIELDS: &[&str] = &[
    "showYear",
    "showMonth",
    "showDay",
    "showWeek",
    "showTime",
    "showSeconds",
    "transparent",
    "visible",
];
const PLAYER_FIELDS: &[&str] = &[
    "cover", "title", "artist", "album", "progress", "status", "source",
];
const AUDIENCE_FIELDS: &[&str] = &[
    "avatar",
    "name",
    "medal",
    "time",
    "identity",
    "level",
    "wealth",
    "rank",
    "reply",
    "accompany",
    "recipient",
    "blind",
    "translation",
    "duration",
    "purchaseType",
    "activity",
];
pub(crate) const PLAYER_SOURCES: &[(&str, &str)] = &[
    ("browser", "浏览器音频"),
    ("netease", "网易云"),
    ("qq", "QQ 音乐"),
    ("karaoke", "K 歌"),
];

pub(crate) fn default_clock() -> Value {
    let mut config = json!({"design": DESIGNS[0], "scale": 0.6, "timezone": "local"});
    for field in CLOCK_FIELDS {
        config[*field] = json!(true);
    }
    config
}

pub(crate) fn default_player() -> Value {
    let mut config = json!({
        "design": "selector-pill", "scale": 0.6, "transparent": true, "visible": true,
        "hidePaused": false, "source": "auto",
        "priority": PLAYER_SOURCES.iter().map(|(id, _)| id).collect::<Vec<_>>(), "fields": {},
    });
    for field in PLAYER_FIELDS {
        config["fields"][*field] = json!(!matches!(*field, "album" | "source"));
    }
    config
}

fn choice<'a>(value: &'a Value, choices: &[&str]) -> Option<&'a str> {
    value.as_str().filter(|value| choices.contains(value))
}

fn scale(input: &Value) -> Result<f64, &'static str> {
    input
        .as_f64()
        .filter(|scale| (0.25..=2.0).contains(scale))
        .map(|scale| (scale * 100.0).round() / 100.0)
        .ok_or("尺寸需为 25%–200%")
}

fn bool_fields(
    out: &mut Value,
    input: &Value,
    fields: &[&str],
    error: &'static str,
) -> Result<(), &'static str> {
    for key in fields {
        out[*key] = json!(input[*key].as_bool().ok_or(error)?);
    }
    Ok(())
}

pub(crate) fn clock(input: &Value) -> Result<Value, &'static str> {
    if !input.is_object() {
        return Err("时钟配置无效");
    }
    let design = choice(&input["design"], DESIGNS).ok_or("请选择时钟模板")?;
    let scale = scale(&input["scale"])?;
    let timezone =
        choice(&input["timezone"], &["local", "Asia/Shanghai", "UTC"]).ok_or("请选择时区")?;
    let mut config = json!({"design": design, "scale": scale, "timezone": timezone});
    bool_fields(&mut config, input, CLOCK_FIELDS, "显示选项无效")?;
    Ok(config)
}

pub(crate) fn player(input: &Value) -> Result<Value, &'static str> {
    if !input.is_object() {
        return Err("播放器配置无效");
    }
    let design = choice(&input["design"], DESIGNS).ok_or("请选择模板")?;
    let scale = scale(&input["scale"])?;
    let is_source = |value: &Value| PLAYER_SOURCES.iter().any(|(id, _)| value == *id);
    let source = &input["source"];
    if source != "auto" && !is_source(source) {
        return Err("来源无效");
    }
    let priority = input["priority"]
        .as_array()
        .filter(|items| {
            items.len() == PLAYER_SOURCES.len()
                && PLAYER_SOURCES
                    .iter()
                    .all(|(id, _)| items.iter().any(|item| item == *id))
        })
        .ok_or("来源顺序无效")?;
    let mut config = json!({"design": design, "scale": scale, "source": source, "priority": priority, "fields": {}});
    bool_fields(
        &mut config,
        input,
        &["transparent", "visible", "hidePaused"],
        "显示选项无效",
    )?;
    bool_fields(
        &mut config["fields"],
        &input["fields"],
        PLAYER_FIELDS,
        "字段无效",
    )?;
    Ok(config)
}

fn audience_list(input: &Value) -> Result<Vec<&str>, &'static str> {
    let values = input
        .as_array()
        .filter(|items| items.len() <= 1000)
        .ok_or("屏蔽列表无效")?;
    let mut seen = HashSet::new();
    let mut list = Vec::new();
    for v in values {
        let text = v
            .as_str()
            .filter(|v| v.encode_utf16().count() <= 40)
            .ok_or("屏蔽列表无效")?;
        let text =
            text.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{0085}' && c.is_whitespace()));
        if !text.is_empty() && seen.insert(text) {
            list.push(text);
        }
    }
    Ok(list)
}

pub(crate) fn audience(input: &Value) -> Result<Value, &'static str> {
    if !input.is_object() {
        return Err("观众配置无效");
    }
    let mut viewer = json!({
        "types": {}, "blocks": {}, "merge": {}, "limits": {},
        "preset": choice(&input["preset"], &["classic", "wechat", "imessage", "frost", "broadcast"]).unwrap_or("classic"),
        "plate": choice(&input["plate"], &["light"]).unwrap_or("dark"),
        "transparent": input["plate"] == "none" || input["transparent"] != false,
        "motion": input["motion"] != false,
        "side": choice(&input["side"], &["right"]).unwrap_or("left"),
        "freeGifts": input["freeGifts"] != false,
    });
    for (kind, max) in [("message", 100), ("sc", 10), ("gift", 10), ("guard", 10)] {
        viewer["types"][kind] = json!(input["types"][kind].as_bool().ok_or("显示类型无效")?);
        viewer["limits"][kind] = json!(strict_integer(&input["limits"][kind], max)
            .filter(|v| *v >= 1)
            .ok_or("显示上限无效")?);
    }
    for kind in ["message", "sc", "support"] {
        let source = &input["blocks"][kind];
        let min_fen = strict_integer(&source["minFen"], 100_000_000).ok_or("金额下限无效")?;
        let mut block = json!({"minFen": min_fen, "fields": {}, "keywords": [], "users": []});
        for key in AUDIENCE_FIELDS {
            if let Some(value) = source["fields"][*key].as_bool() {
                block["fields"][*key] = json!(value);
            }
        }
        if kind == "message" {
            for key in ["keywords", "users"] {
                block[key] = json!(audience_list(&source[key])?);
            }
        }
        viewer["blocks"][kind] = block;
    }
    let merge = &input["merge"];
    viewer["merge"]["scope"] = json!(choice(&merge["scope"], &["user"]).unwrap_or("all"));
    for kind in ["message", "gift"] {
        let seconds = format!("{kind}Seconds");
        let window = format!("{kind}Window");
        let position = format!("{kind}Position");
        viewer["merge"][kind] = json!(merge[kind] == true);
        viewer["merge"][&seconds] = json!(strict_integer(&merge[&seconds], 60)
            .filter(|v| *v >= 1)
            .ok_or("合并窗口无效")?);
        viewer["merge"][&window] = json!(choice(&merge[&window], &["rolling"]).unwrap_or("fixed"));
        viewer["merge"][&position] =
            json!(choice(&merge[&position], &["latest"]).unwrap_or("first"));
    }
    Ok(viewer)
}
