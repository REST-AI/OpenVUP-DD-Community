use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::LazyLock;

use serde_json::{json, Map, Value};

use super::{
    array, at, coalesce, entry, field, integer, medal, plain_parts, safe_image_url, text,
    timestamp, truncate, uid, user_of, whole, BusinessEvent, Message, MessageContent, Timed, User,
    MAX_EXTRA_UNITS, MAX_TEXT_UNITS,
};
use crate::wire::bounded_json;

const MAX_EMOTES: usize = 30;
const COMMON_EMOTES: &str = include_str!("../../../../apps/danmaku-web/bilibili-emotes.cjs");

static COMMON: LazyLock<Vec<(String, Value)>> = LazyLock::new(|| {
    // Both consumers load the same JSON object embedded in the classic-script asset.
    let json = COMMON_EMOTES
        .split_once("Object.freeze(")
        .and_then(|(_, body)| body.trim_end().strip_suffix("));"))
        .expect("common emote map wrapper");
    serde_json::from_str::<Map<String, Value>>(json)
        .expect("common emote JSON")
        .into_iter()
        .map(|(alt, url)| {
            let image = json!({ "t": "emote", "alt": alt, "url": url, "w": 0, "h": 0, "source": "bilibili-common" });
            (alt, image)
        })
        .collect()
});

pub(super) fn danmaku(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let info = raw.get("info")?.as_array()?;
    let meta = info.first()?.as_array()?;
    let sender = array(entry(info, 2));
    let medal_row = array(entry(info, 3));
    let ext = entry(meta, 15);
    let extras = field(ext, "extra")
        .as_str()
        .filter(|text| truncate(text, MAX_EXTRA_UNITS) == *text)
        .and_then(|text| bounded_json(text.as_bytes(), MAX_EXTRA_UNITS * 3, 32))
        .unwrap_or(Value::Null);
    let ext_user = field(ext, "user");

    let medal = medal(
        entry(medal_row, 1),
        entry(medal_row, 0),
        entry(medal_row, 11),
        entry(medal_row, 12),
        entry(medal_row, 2),
        entry(medal_row, 3),
    );
    let user = user_of(User {
        uid: coalesce(entry(sender, 0), field(ext_user, "uid")),
        name: coalesce(entry(sender, 1), at(ext_user, "/base/name")),
        face: at(ext_user, "/base/face"),
        guard: entry(info, 7),
        medal,
        moderator: whole(entry(sender, 2)) == 1,
        identity: json!({
            "level": integer(entry(array(entry(info, 4)), 0), 0, 1000),
            "rank": integer(entry(array(entry(info, 4)), 4), 0, 10000),
            "wealthLevel": integer(entry(array(entry(info, 16)), 0), 0, 1000),
            "guardLeader": at(ext_user, "/guard_leader/is_guard_leader").as_bool(),
        }),
    })?;
    let body = text(entry(info, 1), MAX_TEXT_UNITS);
    if body.is_empty() {
        return None;
    }
    let whole_emote = (whole(entry(meta, 12)) == 1)
        .then(|| emote(entry(meta, 13), &body))
        .flatten();
    let parts = if whole_emote.is_some() {
        Vec::new()
    } else {
        emote_parts(&body, field(&extras, "emots"))
    };
    let reply = (field(&extras, "show_reply").as_bool() == Some(true))
        .then(|| {
            super::details::reply_fields(&json!({
                "uid": uid(field(&extras, "reply_mid")),
                "name": text(field(&extras, "reply_uname"), 64),
                "anonymous": field(&extras, "reply_is_mystery").as_bool() == Some(true),
            }))
        })
        .flatten();
    Some(BusinessEvent::Message(Timed {
        data: Message {
            user,
            text: body.into_owned(),
            parts,
            content: MessageContent::Chat {
                whole: whole_emote,
                reply,
                mirrored: raw["cmd"] == "DANMU_MSG_MIRROR"
                    || field(&extras, "is_mirror").as_bool() == Some(true),
                send_type: integer(entry(meta, 9), 0, 1000),
            },
        },
        time: timestamp(entry(meta, 4), 1, received_ms),
    }))
}

pub(super) fn effect(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let data = raw.get("data")?;
    let goods = data.get("goods_info")?;
    let sender = data.get("sender_uinfo")?;
    let medal_data = field(sender, "medal");
    let medal = medal(
        field(medal_data, "name"),
        field(medal_data, "level"),
        field(medal_data, "is_lighted"),
        field(medal_data, "ruid"),
        &Value::Null,
        &Value::Null,
    );
    let user = user_of(User {
        uid: field(sender, "uid"),
        name: at(sender, "/base/name"),
        face: at(sender, "/base/face"),
        guard: at(sender, "/guard/level"),
        medal,
        moderator: false,
        identity: json!({ "wealthLevel": integer(at(sender, "/wealth/level"), 0, 1000) }),
    })?;
    let name = text(field(goods, "name"), 64);
    if name.is_empty() {
        return None;
    }
    let body = text(field(goods, "text"), MAX_TEXT_UNITS);
    let quantity = field(goods, "num");
    let clean;
    let quantity = if let Some(suffix) = quantity
        .as_str()
        .and_then(|value| value.strip_prefix(['x', 'X', '×']))
    {
        clean = json!(suffix);
        &clean
    } else {
        quantity
    };
    Some(BusinessEvent::Message(Timed {
        data: Message {
            user,
            parts: plain_parts(&body),
            text: body.into_owned(),
            content: MessageContent::Effect {
                effect: json!({
                    "name": name, "count": integer(quantity, 1, 1_000_000),
                    "action": text(field(goods, "action"), 16), "prefix": text(field(goods, "prefix"), 64),
                    "icon": safe_image_url(field(goods, "img")),
                }),
            },
        },
        time: timestamp(field(raw, "send_time"), 1, received_ms),
    }))
}

fn emote(src: &Value, alt: &str) -> Option<Value> {
    let dimensions = |key| {
        let value = whole(field(src, key));
        if (1..2000).contains(&value) {
            value
        } else {
            0
        }
    };
    Some(json!({
        "url": safe_image_url(field(src, "url"))?,
        "w": dimensions("width"), "h": dimensions("height"),
        "alt": if alt.is_empty() { "[表情]" } else { truncate(alt, 40) },
    }))
}

fn emote_parts(body: &str, live: &Value) -> Vec<Value> {
    let mut overrides: HashMap<&str, Value> = HashMap::new();
    if let Some(live) = live.as_object() {
        for (alt, data) in live.iter().take(MAX_EMOTES) {
            if alt.is_empty() || truncate(alt, 40) != alt {
                continue;
            }
            if let Some(mut image) = emote(data, alt) {
                image["t"] = json!("emote");
                overrides.insert(alt, image);
            }
        }
    }
    let mut candidates: Vec<_> = COMMON
        .iter()
        .map(|(alt, image)| (alt.as_str(), image))
        .filter(|(alt, _)| !overrides.contains_key(alt))
        .chain(overrides.iter().map(|(&alt, image)| (alt, image)))
        .collect();
    candidates.sort_by_key(|(alt, _)| Reverse(alt.encode_utf16().count()));
    let mut parts = vec![];
    let mut cursor = 0;
    let mut plain_start = 0;
    while cursor < body.len() {
        let remainder = &body[cursor..];
        if let Some((alt, image)) = candidates
            .iter()
            .find(|(alt, _)| remainder.starts_with(alt))
        {
            if cursor > plain_start {
                parts.push(json!({ "t": "text", "v": &body[plain_start..cursor] }));
            }
            parts.push((*image).clone());
            cursor += alt.len();
            plain_start = cursor;
        } else if let Some(ch) = remainder.chars().next() {
            cursor += ch.len_utf8();
        }
    }
    if plain_start < body.len() {
        parts.push(json!({ "t": "text", "v": &body[plain_start..] }));
    }
    parts
}
