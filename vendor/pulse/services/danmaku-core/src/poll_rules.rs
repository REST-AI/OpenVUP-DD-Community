use std::collections::HashSet;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use crate::events::{strict_integer, trim_js, valid_uid};

pub(crate) fn default_skin() -> Value {
    json!({"accent":"#F9771D","background":"#181818","opacity":94,"width":560,"radius":24,"fontSize":22})
}

static PREFIX: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}#]+$").expect("poll prefix"));

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Question {
    pub(crate) room_id: String,
    #[serde(rename = "type")]
    pub(crate) kind: Kind,
    pub(crate) title: String,
    pub(crate) options: Vec<String>,
    pub(crate) prefix: String,
    pub(crate) duration: u64,
    pub(crate) allow_change: bool,
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Single,
    Multiple,
    Boolean,
}

pub(crate) fn skin(input: &Value) -> Result<Value, &'static str> {
    if !input.is_object() {
        return Err("皮肤格式无效");
    }
    let mut skin = json!({});
    for key in ["accent", "background"] {
        let value = input[key]
            .as_str()
            .filter(|v| {
                v.len() == 7
                    && v.strip_prefix('#')
                        .is_some_and(|c| c.bytes().all(|b| b.is_ascii_hexdigit()))
            })
            .ok_or("请选择有效颜色")?;
        skin[key] = json!(value.to_ascii_uppercase());
    }
    for (key, min, max) in [
        ("opacity", 30, 100),
        ("width", 320, 960),
        ("radius", 0, 40),
        ("fontSize", 18, 36),
    ] {
        let value = strict_integer(&input[key], max)
            .filter(|v| *v >= min)
            .ok_or("皮肤尺寸超出范围")?;
        skin[key] = json!(value);
    }
    Ok(skin)
}

pub(crate) fn chart(value: &Value) -> Option<&str> {
    value.as_str().filter(|v| matches!(*v, "bar" | "pie"))
}

fn text(value: &Value, limit: usize) -> Option<&str> {
    value
        .as_str()
        .map(trim_js)
        .filter(|text| !text.is_empty() && text.encode_utf16().count() <= limit)
}

pub(crate) fn question(input: &Value) -> Result<(Question, &str), &'static str> {
    let room_id = input["roomId"]
        .as_str()
        .filter(|room| room.len() <= 12 && valid_uid(room).is_some())
        .ok_or("请输入有效直播间号")?;
    let kind = match input["type"].as_str() {
        Some("single") => Kind::Single,
        Some("multiple") => Kind::Multiple,
        Some("boolean") => Kind::Boolean,
        _ => return Err("请选择题型"),
    };
    let title = text(&input["title"], 120).ok_or("题目需为 1–120 字")?;
    let options = if kind == Kind::Boolean {
        vec!["对", "错"]
    } else {
        let problem = "请填写 2–8 个选项，每项最多 60 字";
        input["options"]
            .as_array()
            .filter(|options| (2..=8).contains(&options.len()))
            .ok_or(problem)?
            .iter()
            .map(|value| text(value, 60).ok_or(problem))
            .collect::<Result<Vec<_>, _>>()?
    };
    if options.iter().copied().collect::<HashSet<_>>().len() != options.len() {
        return Err("选项不能重复");
    }
    let prefix = input["prefix"]
        .as_str()
        .filter(|v| v.encode_utf16().count() <= 12 && (v.is_empty() || PREFIX.is_match(v)))
        .ok_or("前缀最多 12 字，不含空格或标点")?;
    let duration = strict_integer(&input["duration"], 3600).ok_or("时限需为 0–3600 秒")?;
    let allow_change = input["allowChange"].as_bool().ok_or("请选择改票规则")?;
    let style = input
        .get("chart")
        .map_or(Some("bar"), chart)
        .ok_or("请选择结果图表")?;
    Ok((
        Question {
            room_id: room_id.into(),
            kind,
            title: title.into(),
            options: options.into_iter().map(str::to_owned).collect(),
            prefix: prefix.into(),
            duration,
            allow_change,
        },
        style,
    ))
}

pub(crate) fn vote_text(input: &str, q: &Question) -> Option<Vec<usize>> {
    let text = input.nfkc().collect::<String>();
    let text = trim_js(&text).to_uppercase();
    let prefix = q.prefix.nfkc().collect::<String>().to_uppercase();
    let text = if prefix.is_empty() {
        &text
    } else {
        let text = trim_js(text.strip_prefix(&prefix)?);
        text.strip_prefix(':').map_or(text, trim_js)
    };
    if text.is_empty() || text.encode_utf16().count() > 48 {
        return None;
    }
    if q.kind == Kind::Boolean {
        return match text {
            "对" | "正确" | "是" | "TRUE" | "√" | "A" | "1" => Some(vec![0]),
            "错" | "错误" | "否" | "FALSE" | "×" | "B" | "2" => Some(vec![1]),
            _ => None,
        };
    }
    if q.kind == Kind::Single && text.len() != 1 {
        return None;
    }
    let mut choices = Vec::new();
    for c in text.chars() {
        let index = match c {
            'A'..='H' => usize::from(c as u8 - b'A'),
            '1'..='8' => usize::from(c as u8 - b'1'),
            c if matches!(c, ',' | '，' | '、' | '+') || trim_js(&c.to_string()).is_empty() => {
                continue
            }
            _ => return None,
        };
        if index >= q.options.len() {
            return None;
        }
        choices.push(index);
    }
    choices.sort_unstable();
    choices.dedup();
    (!choices.is_empty()).then_some(choices)
}
