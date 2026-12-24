use serde_json::{json, Map, Value};

use super::{field, nonempty, strict_integer, strict_text, valid_uid, MAX_SAFE_INTEGER};

pub fn identity_fields(raw: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, maximum) in [("level", 1000), ("wealthLevel", 1000), ("rank", 10000)] {
        if let Some(value) = strict_integer(field(raw, key), maximum) {
            out.insert(key.into(), json!(value));
        }
    }
    if let Some(value) = field(raw, "guardLeader").as_bool() {
        out.insert("guardLeader".into(), json!(value));
    }
    out
}

pub(super) fn reply_fields(raw: &Value) -> Option<Value> {
    let name = nonempty(strict_text(field(raw, "name"), 64))?;
    let mut reply = json!({ "uid": field(raw, "uid").as_str().and_then(valid_uid), "name": name });
    if field(raw, "anonymous").as_bool() == Some(true) {
        reply["anonymous"] = json!(true);
    }
    Some(reply)
}

pub fn gift_details(raw: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let recipient = field(raw, "recipient");
    if let Some(name) = nonempty(strict_text(field(recipient, "name"), 64)) {
        out.insert(
            "recipient".into(),
            json!({ "uid": field(recipient, "uid").as_str().and_then(valid_uid), "name": name }),
        );
    }
    let blind = field(raw, "blind");
    if let Some(name) = nonempty(strict_text(field(blind, "name"), 64)) {
        out.insert("blind".into(), json!({ "name": name, "unitFen": strict_integer(field(blind, "unitFen"), MAX_SAFE_INTEGER) }));
    }
    for (key, limit) in [("message", 500), ("action", 8), ("bizSource", 32)] {
        if let Some(value) = nonempty(strict_text(field(raw, key), limit)) {
            out.insert(key.into(), json!(value));
        }
    }
    for key in ["valueFen", "remain"] {
        if let Some(value) = strict_integer(field(raw, key), MAX_SAFE_INTEGER) {
            out.insert(key.into(), json!(value));
        }
    }
    let master = field(raw, "master");
    if let Some(name) = nonempty(strict_text(field(master, "name"), 64)) {
        out.insert(
            "master".into(),
            json!({
                "uid": field(master, "uid").as_str().and_then(valid_uid),
                "name": name,
                "roomId": field(master, "roomId").as_str().and_then(valid_uid),
            }),
        );
    }
    out
}

pub fn content_details(raw: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(notice) = super::notice::notice_fields(field(raw, "notice")) {
        out.insert("notice".into(), notice);
    }
    if let Some(reply) = reply_fields(field(raw, "reply")) {
        out.insert("reply".into(), reply);
    }
    if let Some(value) = nonempty(strict_text(field(raw, "translation"), 500)) {
        out.insert("translation".into(), json!(value));
    }
    for (key, maximum) in [("durationSec", 86400), ("sendType", 1000)] {
        if let Some(value) = strict_integer(field(raw, key), maximum) {
            out.insert(key.into(), json!(value));
        }
    }
    for key in ["mirrored", "audited"] {
        if let Some(value) = field(raw, key).as_bool() {
            out.insert(key.into(), json!(value));
        }
    }
    if field(raw, "deleted").as_bool() == Some(true) {
        out.insert("deleted".into(), json!(true));
    }
    let effect = field(raw, "effect");
    if let Some(name) = nonempty(strict_text(field(effect, "name"), 64)) {
        out.insert(
            "effect".into(),
            json!({
                "name": name,
                "count": strict_integer(field(effect, "count"), MAX_SAFE_INTEGER),
                "action": strict_text(field(effect, "action"), 16),
                "prefix": strict_text(field(effect, "prefix"), 64),
            }),
        );
    }
    out
}
