mod business;
mod details;
mod guards;
mod message;
mod notice;

use std::borrow::Cow;

use serde_json::{json, Map, Value};
use url::Url;

use crate::wire::is_whitelisted_command;

pub use business::{
    BusinessEvent, Gift, Guard, Message, MessageContent, SuperChat, Time, Timed, TimestampSource,
    TimestampUnit,
};
pub use details::{content_details, gift_details, identity_fields};
pub use guards::{guard_amount, guard_description, guard_fields, merge_guard};
pub use notice::notice_fields;

pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAX_TEXT_UNITS: usize = 500;
const MAX_EXTRA_UNITS: usize = 20_000;

/// Compatibility projection used by consumers of the original JSON contract.
pub fn normalize_command(raw: &Value, received_ms: u64) -> Option<Value> {
    normalize(raw, received_ms).map(BusinessEvent::into_value)
}

/// Validates a web command and extracts the reader and archive fields.
/// The caller supplies receipt time for events without a valid platform timestamp.
pub fn normalize(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let cmd = raw.get("cmd")?.as_str()?;
    if !is_whitelisted_command(cmd) {
        return None;
    }
    match cmd {
        "SEND_GIFT" => gift(raw, received_ms),
        "SUPER_CHAT_MESSAGE" => super_chat(raw, received_ms),
        "SUPER_CHAT_MESSAGE_DELETE" => deleted_sc(raw),
        "GUARD_BUY" | "USER_TOAST_MSG" | "USER_TOAST_MSG_V2" => {
            guards::normalize_guard(raw, received_ms)
        }
        "EFFECT_DANMAKU_MSG" => message::effect(raw, received_ms),
        "DANMU_MSG_MIRROR" => message::danmaku(raw, received_ms),
        name if name == "DANMU_MSG" || name.starts_with("DANMU_MSG:") => {
            message::danmaku(raw, received_ms)
        }
        _ => notice::normalize_notice(raw, received_ms),
    }
}

fn gift(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let d = raw.get("data")?;
    let name = text(field(d, "giftName"), 24);
    let user = user_of(User {
        uid: field(d, "uid"),
        name: field(d, "uname"),
        face: or(field(d, "face"), at(d, "/sender_uinfo/base/face")),
        guard: coalesce(field(d, "guard_level"), at(d, "/medal_info/guard_level")),
        medal: gift_medal(field(d, "medal_info")),
        identity: json!({ "wealthLevel": integer(field(d, "wealth_level"), 0, 1000) }),
        moderator: false,
    })?;
    if name.is_empty() {
        return None;
    }
    let count = integer(field(d, "num"), 1, 1_000_000);
    let coin = field(d, "coin_type")
        .as_str()
        .filter(|coin| matches!(*coin, "gold" | "silver"));
    let unit = integer(field(d, "price"), 0, MAX_SAFE_INTEGER);
    let total = integer(field(d, "total_coin"), 0, MAX_SAFE_INTEGER);
    let product = multiply(unit, count);
    let blind_name = text(at(d, "/blind_gift/original_gift_name"), 64);
    let blind_unit = integer(
        at(d, "/blind_gift/original_gift_price"),
        0,
        MAX_SAFE_INTEGER,
    );
    let blind_total = multiply(blind_unit, count);
    let total_coin = total.or(if blind_name.is_empty() {
        product
    } else {
        blind_total
    });
    let amount = match coin {
        Some("silver") => Some(0),
        Some("gold") => fen(total_coin),
        _ => None,
    };
    let id = text(coalesce(field(d, "giftId"), field(d, "gift_id")), 24);
    let icon = safe_image_url(at(d, "/gift_info/webp"))
        .or_else(|| safe_image_url(at(d, "/gift_info/img_basic")));
    let action = text(field(d, "action"), 8);
    let mut details = json!({
        "name": name, "id": valid_uid(&id), "icon": icon, "count": count, "coin": coin,
        "action": if action.is_empty() { "投喂" } else { &action },
    });
    extend(
        &mut details,
        gift_details(&json!({
            "blind": { "name": blind_name, "unitFen": fen(blind_unit) },
            "valueFen": if blind_name.is_empty() { None } else { fen(product) },
            "recipient": { "uid": uid(at(d, "/receive_user_info/uid")), "name": at(d, "/receive_user_info/uname") },
            "master": { "uid": uid(at(d, "/send_master/uid")), "name": at(d, "/send_master/uname"), "roomId": uid(at(d, "/send_master/room_id")) },
            "bizSource": field(d, "biz_source"), "remain": integer(field(d, "remain"), 0, MAX_SAFE_INTEGER),
        })),
    );

    Some(BusinessEvent::Gift(Timed {
        data: Gift {
            user,
            gift: details,
            combo_id: nonempty(text(field(d, "batch_combo_id"), 64)).map(Cow::into_owned),
            amount_fen: amount,
        },
        time: timestamp(field(d, "timestamp"), 1000, received_ms),
    }))
}

fn super_chat(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let d = raw.get("data")?;
    let info = field(d, "user_info");
    let user = user_of(User {
        uid: field(d, "uid"),
        name: field(info, "uname"),
        face: or(field(info, "face"), at(d, "/uinfo/base/face")),
        guard: field(info, "guard_level"),
        medal: gift_medal(field(d, "medal_info")),
        identity: json!({ "level": integer(field(info, "user_level"), 0, 1000) }),
        moderator: false,
    })?;
    let price = number(field(d, "price"))?;
    if price <= 0.0 || price > 1e6 {
        return None;
    }
    let body = text(field(d, "message"), MAX_TEXT_UNITS);
    let translation = (field(d, "trans_mark").as_f64() == Some(1.0))
        .then(|| nonempty(text(field(d, "message_trans"), MAX_TEXT_UNITS)))
        .flatten();
    let audit = field(d, "is_send_audit");
    let audited = match audit.as_f64() {
        Some(0.0) => Some(false),
        Some(1.0) => Some(true),
        _ => audit.as_bool(),
    };
    Some(BusinessEvent::Sc(Timed {
        data: SuperChat {
            sc_id: nonempty(javascript_text(field(d, "id"), 24)).map(Cow::into_owned),
            user,
            parts: plain_parts(&body),
            text: body.into_owned(),
            amount_fen: (price * 100.0).round() as u64,
            duration_sec: integer(field(d, "time"), 0, 86_400),
            translation: translation.map(Cow::into_owned),
            audited,
            avatar_frame: safe_image_url(field(info, "face_frame")),
        },
        time: timestamp(field(d, "start_time"), 1000, received_ms),
    }))
}

fn deleted_sc(raw: &Value) -> Option<BusinessEvent> {
    let ids: Vec<_> = array(at(raw, "/data/ids"))
        .iter()
        .take(100)
        .map(|id| javascript_text(id, 24))
        .filter(|id| valid_digits(id, 24) && !id.starts_with('0'))
        .map(Cow::into_owned)
        .collect();
    (!ids.is_empty()).then_some(BusinessEvent::ScDelete { ids })
}

pub fn safe_image_url(value: &Value) -> Option<String> {
    let value = trim_js(value.as_str()?);
    if value.is_empty() || truncate(value, 1024) != value {
        return None;
    }
    let mut url = if value.starts_with("//") {
        Url::parse(&format!("https:{value}")).ok()?
    } else {
        Url::parse(value).ok()?
    };
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?;
    }
    let host = url.host_str()?;
    if url.scheme() != "https"
        || !(host == "hdslb.com" || host.ends_with(".hdslb.com"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    Some(url.into())
}

pub(crate) fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&Value::Null)
}

pub(crate) fn at<'a>(value: &'a Value, path: &str) -> &'a Value {
    value.pointer(path).unwrap_or(&Value::Null)
}

pub(crate) fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn entry(values: &[Value], index: usize) -> &Value {
    values.get(index).unwrap_or(&Value::Null)
}

pub(crate) fn truncate(source: &str, units: usize) -> &str {
    let mut used = 0;
    for (index, ch) in source.char_indices() {
        used += ch.len_utf16();
        if used > units {
            return &source[..index];
        }
    }
    source
}

pub(crate) fn strict_text(value: &Value, max: usize) -> &str {
    value.as_str().map_or("", |value| truncate(value, max))
}

fn text(value: &Value, max: usize) -> Cow<'_, str> {
    match value {
        Value::String(s) => Cow::Borrowed(truncate(s, max)),
        Value::Number(n) if n.is_i64() || n.is_u64() => Cow::Owned(n.to_string()),
        Value::Number(n) => n
            .as_f64()
            .map_or(Cow::Borrowed(""), |n| Cow::Owned(n.to_string())),
        _ => Cow::Borrowed(""),
    }
}

// Previous SC tombstones and archive rows were keyed with JS Number.toString.
// Keep that encoding for numeric identifiers while preserving exact string IDs.
fn javascript_text(value: &Value, max: usize) -> Cow<'_, str> {
    if let Some(number) = value.as_f64().filter(|number| number.is_finite()) {
        Cow::Owned(ryu_js::Buffer::new().format_finite(number).to_owned())
    } else {
        text(value, max)
    }
}

pub(crate) fn trim_js(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

pub(crate) fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}'
        | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub(crate) fn nonempty<T: AsRef<str>>(text: T) -> Option<T> {
    (!text.as_ref().is_empty()).then_some(text)
}

pub(crate) fn coalesce<'a>(value: &'a Value, fallback: &'a Value) -> &'a Value {
    if value.is_null() {
        fallback
    } else {
        value
    }
}

fn or<'a>(value: &'a Value, fallback: &'a Value) -> &'a Value {
    if truthy(value) {
        value
    } else {
        fallback
    }
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        _ => true,
    }
}

fn number(value: &Value) -> Option<f64> {
    if let Some(number) = value.as_f64() {
        return number.is_finite().then_some(number);
    }
    let value = trim_js(value.as_str()?);
    if value.is_empty() {
        return None;
    }
    for (prefixes, radix) in [(["0x", "0X"], 16), (["0o", "0O"], 8), (["0b", "0B"], 2)] {
        for prefix in prefixes {
            if let Some(digits) = value.strip_prefix(prefix) {
                if !digits.chars().all(|ch| ch.is_digit(radix)) {
                    return None;
                }
                return u64::from_str_radix(digits, radix)
                    .ok()
                    .map(|number| number as f64);
            }
        }
    }
    value
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
}

fn integer(value: &Value, min: u64, max: u64) -> Option<u64> {
    let number = number(value)?;
    (number.fract() == 0.0 && number >= min as f64 && number <= max as f64).then_some(number as u64)
}

pub(crate) fn strict_integer(value: &Value, max: u64) -> Option<u64> {
    value.as_f64()?;
    integer(value, 0, max)
}

fn whole(value: &Value) -> i64 {
    number(value).unwrap_or(0.0).trunc() as i64
}

fn guard_level(value: &Value) -> u8 {
    let level = whole(value);
    if (1..=3).contains(&level) {
        level as u8
    } else {
        0
    }
}

pub(crate) fn valid_digits(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn valid_uid(id: &str) -> Option<&str> {
    (valid_digits(id, 20) && !id.starts_with('0')).then_some(id)
}

fn uid(value: &Value) -> Cow<'_, str> {
    let id = text(value, 24);
    if valid_digits(&id, 20) {
        id
    } else {
        Cow::Borrowed("")
    }
}

fn multiply(unit: Option<u64>, count: Option<u64>) -> Option<u64> {
    unit?
        .checked_mul(count?)
        .filter(|total| *total <= MAX_SAFE_INTEGER)
}

fn fen(value: Option<u64>) -> Option<u64> {
    value.map(|value| (value + 5) / 10)
}

fn plain_parts(body: &str) -> Vec<Value> {
    if body.is_empty() {
        Vec::new()
    } else {
        vec![json!({ "t": "text", "v": body })]
    }
}

pub(crate) fn extend(target: &mut Value, contents: Map<String, Value>) {
    target
        .as_object_mut()
        .expect("constructed event object")
        .extend(contents);
}

fn timestamp(raw: &Value, multiplier: u64, received_ms: u64) -> Time {
    let ms = number(raw).unwrap_or(0.0) * multiplier as f64;
    let platform = ms > 1e12 && ms < 1e13;
    Time {
        ts: if platform { ms } else { received_ms as f64 },
        timestamp_source: if platform {
            TimestampSource::Platform
        } else {
            TimestampSource::Received
        },
        original_timestamp: match raw {
            Value::Number(_) => raw.clone(),
            Value::String(value) => json!(truncate(value, 40)),
            _ => Value::Null,
        },
        original_timestamp_unit: if multiplier == 1000 {
            TimestampUnit::Seconds
        } else {
            TimestampUnit::Milliseconds
        },
    }
}

struct User<'a> {
    uid: &'a Value,
    name: &'a Value,
    face: &'a Value,
    guard: &'a Value,
    medal: Option<Value>,
    identity: Value,
    moderator: bool,
}

fn user_of(user: User<'_>) -> Option<Value> {
    let name = nonempty(text(user.name, 64))?;
    let mut value = json!({
        "uid": uid(user.uid), "name": name, "avatar": safe_image_url(user.face),
        "guard": guard_level(user.guard), "medal": user.medal,
        "role": user.moderator.then_some("mod"),
    });
    extend(&mut value, identity_fields(&user.identity));
    Some(value)
}

fn medal(
    name: &Value,
    level: &Value,
    lit: &Value,
    host_uid: &Value,
    host_name: &Value,
    room_id: &Value,
) -> Option<Value> {
    let name = nonempty(text(name, 12))?;
    let mut value = json!({ "name": name, "level": whole(level).clamp(0, 999), "lit": lit.as_f64() != Some(0.0) && lit.as_bool() != Some(false) });
    if let Some(host_uid) = valid_uid(&uid(host_uid)) {
        value["hostUid"] = json!(host_uid);
    }
    if let Some(room_id) = valid_uid(&uid(room_id)) {
        value["roomId"] = json!(room_id);
    }
    if let Some(host_name) = nonempty(text(host_name, 64)) {
        value["hostName"] = json!(host_name);
    }
    Some(value)
}

fn gift_medal(value: &Value) -> Option<Value> {
    medal(
        field(value, "medal_name"),
        field(value, "medal_level"),
        field(value, "is_lighted"),
        field(value, "target_id"),
        field(value, "anchor_uname"),
        field(value, "anchor_roomid"),
    )
}
