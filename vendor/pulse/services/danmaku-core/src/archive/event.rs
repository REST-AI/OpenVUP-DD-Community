use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::events::{
    array, at, coalesce, content_details, extend, field, gift_details, guard_amount,
    guard_description, guard_fields, identity_fields, nonempty, safe_image_url, strict_integer,
    strict_text, truncate, truthy, valid_digits, valid_uid, MAX_SAFE_INTEGER, MAX_TEXT_UNITS,
};

use super::valid_timestamp;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Kind {
    Message,
    SuperChat,
    Gift,
    Guard,
}

impl Kind {
    pub const ALL: [Kind; 4] = [Self::Message, Self::SuperChat, Self::Gift, Self::Guard];

    pub fn from_value(value: &Value) -> Option<Self> {
        Some(match value.as_str()? {
            "message" => Self::Message,
            "sc" => Self::SuperChat,
            "gift" => Self::Gift,
            "guard" => Self::Guard,
            _ => return None,
        })
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::SuperChat => "sc",
            Self::Gift => "gift",
            Self::Guard => "guard",
        }
    }
}

/// On writing and re-reading, retain only the public business payload.
pub fn canonical_event(raw: &Value, id: &str, received_at: u64) -> Option<Value> {
    let kind = Kind::from_value(field(raw, "kind"))?;
    let user = field(raw, "user");
    let at_time = field(raw, "ts");
    let occurred_at =
        valid_timestamp(at_time).map_or_else(|| json!(received_at), |_| at_time.clone());
    let received =
        field(raw, "timestampSource") == "received" || valid_timestamp(at_time).is_none();
    let mut row = json!({
        "id": id,
        "type": kind.as_str(),
        "occurredAt": occurred_at,
        "receivedAt": received_at,
        "uid": string_uid(field(user, "uid")).filter(|uid| *uid != "0"),
        "userName": strict_text(field(user, "name"), 64),
        "text": capture_text(raw),
        "amountFen": strict_integer(field(raw, "amountFen"), MAX_SAFE_INTEGER),
        "timestampSource": if received { "received" } else { "platform" },
    });
    write_fields(&mut row, raw, field(user, "medal"), user, part_source(raw));
    apply_kind(
        &mut row,
        kind,
        field(raw, "gift"),
        true,
        field(raw, "guardPurchase"),
        field(raw, "scId"),
    );
    Some(row)
}

#[derive(Default)]
pub struct Corrections {
    pub guards: HashMap<String, Value>,
    pub deleted_sc: HashSet<String>,
}

pub fn export_event(row: &Value, session_id: &str, corrections: &Corrections) -> Option<Value> {
    let id = field(row, "id").as_str()?;
    id.strip_prefix(session_id)?.strip_prefix(':')?;
    let kind = Kind::from_value(field(row, "type"))?;
    valid_timestamp(field(row, "occurredAt"))?;
    valid_timestamp(field(row, "receivedAt"))?;
    let mut event = json!({
        "id": truncate(id, 80),
        "type": kind.as_str(),
        "occurredAt": field(row, "occurredAt"),
        "receivedAt": field(row, "receivedAt"),
        "uid": string_uid(field(row, "uid")),
        "userName": strict_text(field(row, "userName"), 64),
        "text": strict_text(field(row, "text"), MAX_TEXT_UNITS),
        "amountFen": strict_integer(field(row, "amountFen"), MAX_SAFE_INTEGER),
        "timestampSource": if field(row, "timestampSource") == "received" { "received" } else { "platform" },
    });

    write_fields(
        &mut event,
        row,
        field(row, "medal"),
        field(row, "identity"),
        PartSource::List(array(field(row, "contentParts"))),
    );
    let guard = corrections
        .guards
        .get(id)
        .unwrap_or_else(|| field(row, "guard"));
    apply_kind(
        &mut event,
        kind,
        field(row, "gift"),
        false,
        guard,
        field(row, "sourceEventId"),
    );
    if kind == Kind::SuperChat
        && (truthy(field(row, "deleted"))
            || event["sourceEventId"]
                .as_str()
                .is_some_and(|id| corrections.deleted_sc.contains(id)))
    {
        event["deleted"] = json!(true);
        event["text"] = json!("留言已被平台删除");
        let fields = event.as_object_mut().expect("constructed export event");
        fields.shift_remove("contentParts");
        fields.shift_remove("translation");
    }
    Some(event)
}

fn write_fields(
    target: &mut Value,
    source: &Value,
    medal: &Value,
    identity: &Value,
    parts: PartSource<'_>,
) {
    if let Some(medal) = event_medal(medal) {
        target["medal"] = medal;
    }
    let identity = identity_fields(identity);
    if !identity.is_empty() {
        target["identity"] = Value::Object(identity);
    }
    extend(target, content_details(source));
    let parts = content_parts(parts);
    if !parts.is_empty() {
        target["contentParts"] = Value::Array(parts);
    }
    match field(source, "originalTimestamp") {
        Value::String(text) => target["originalTimestamp"] = json!(truncate(text, 40)),
        number @ Value::Number(_) => target["originalTimestamp"] = number.clone(),
        _ => {}
    }
    if let Some(unit @ ("seconds" | "milliseconds")) =
        field(source, "originalTimestampUnit").as_str()
    {
        target["originalTimestampUnit"] = json!(unit);
    }
}

fn apply_kind(
    target: &mut Value,
    kind: Kind,
    gift: &Value,
    writing: bool,
    guard: &Value,
    source_event_id: &Value,
) {
    match kind {
        Kind::Gift if writing || truthy(gift) => {
            let coin = field(gift, "coin")
                .as_str()
                .filter(|coin| matches!(*coin, "gold" | "silver"));
            let mut details = json!({
                "name": strict_text(field(gift, "name"), 64),
                "count": strict_integer(field(gift, "count"), MAX_SAFE_INTEGER),
                "coin": coin,
            });
            extend(&mut details, gift_details(gift));
            target["gift"] = details;
        }
        Kind::Guard => {
            let guard = guard_fields(guard);
            target["amountFen"] = json!(guard_amount(&guard));
            target["text"] = json!(guard_description(&guard));
            target["guard"] = guard;
        }
        Kind::SuperChat => {
            if let Some(id) = source_event_id.as_str() {
                target["sourceEventId"] = json!(truncate(id, 64));
            }
        }
        _ => {}
    }
}

fn string_uid(value: &Value) -> Option<&str> {
    value.as_str().filter(|uid| valid_digits(uid, 20))
}

fn event_medal(value: &Value) -> Option<Value> {
    let name = nonempty(strict_text(field(value, "name"), 40))?;
    let level = strict_integer(field(value, "level"), 999)?;
    let mut medal = json!({ "name": name, "level": level, "lit": field(value, "lit").as_bool() });
    for key in ["hostUid", "roomId"] {
        let value = field(value, key);
        if let Some(uid) = value.as_str().and_then(valid_uid) {
            medal[key] = json!(uid);
        } else if let Some(uid) = strict_integer(value, MAX_SAFE_INTEGER).filter(|uid| *uid > 0) {
            medal[key] = json!(uid.to_string());
        }
    }
    if let Some(host) = nonempty(strict_text(field(value, "hostName"), 160)) {
        medal["hostName"] = json!(host);
    }
    Some(medal)
}

fn capture_text(raw: &Value) -> String {
    if truthy(field(raw, "text")) {
        return strict_text(field(raw, "text"), MAX_TEXT_UNITS).into();
    }
    let text: String = array(field(raw, "parts"))
        .iter()
        .filter(|part| field(part, "t") == "text")
        .filter_map(|part| field(part, "v").as_str())
        .collect();
    if !text.is_empty() {
        return truncate(&text, MAX_TEXT_UNITS).into();
    }
    for path in ["/whole/alt", "/gift/name", "/guardPurchase/name"] {
        let value = at(raw, path);
        if truthy(value) {
            return strict_text(value, MAX_TEXT_UNITS).into();
        }
    }
    String::new()
}

enum PartSource<'a> {
    Image(&'a Value),
    List(&'a [Value]),
}

fn part_source(raw: &Value) -> PartSource<'_> {
    if let Some(list) = raw.as_array() {
        return PartSource::List(list);
    }
    let whole = field(raw, "whole");
    if truthy(whole) {
        return PartSource::Image(whole);
    }
    let parts = field(raw, "contentParts")
        .as_array()
        .or_else(|| field(raw, "parts").as_array());
    PartSource::List(parts.map_or(&[], Vec::as_slice))
}

pub fn capture_content_parts(raw: &Value) -> Vec<Value> {
    content_parts(part_source(raw))
}

fn content_parts(source: PartSource<'_>) -> Vec<Value> {
    let items = match source {
        PartSource::List(items) => items,
        PartSource::Image(part) => {
            return image_part(part, false)
                .filter(|item| item.to_string().len() + 2 <= 6000)
                .into_iter()
                .collect();
        }
    };
    let mut result = Vec::new();
    let mut size = 2;
    for part in items.iter().take(60) {
        let item = if field(part, "type") == "text" || field(part, "t") == "text" {
            nonempty(strict_text(
                coalesce(field(part, "text"), field(part, "v")),
                MAX_TEXT_UNITS,
            ))
            .map(|text| json!({ "type": "text", "text": text }))
        } else if field(part, "type") == "image" || field(part, "t") == "emote" {
            image_part(part, field(part, "source") == "bilibili-common")
        } else {
            None
        };
        let Some(item) = item else { continue };
        size += item.to_string().len() + usize::from(!result.is_empty());
        if result.len() >= 30 || size > 6000 {
            break;
        }
        result.push(item);
    }
    result
}

fn image_part(part: &Value, common: bool) -> Option<Value> {
    let alt = nonempty(strict_text(field(part, "alt"), 100));
    let Some(url) = safe_image_url(field(part, "url")) else {
        return alt.map(|text| json!({ "type": "text", "text": text }));
    };
    let mut item = json!({ "type": "image", "url": url });
    if let Some(alt) = alt {
        item["alt"] = json!(alt);
    }
    item["source"] = json!(if common {
        "bilibili-common"
    } else {
        "live-payload"
    });
    Some(item)
}
