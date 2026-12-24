use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    at, coalesce, fen, field, guard_level, integer, nonempty, or, strict_integer, strict_text,
    text, timestamp, user_of, BusinessEvent, Guard, Timed, TimestampSource, User, MAX_SAFE_INTEGER,
};

static MARKED: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?s:<%.*?%>)").unwrap());
static ACCOMPANY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[，,]\s*今天是TA陪伴主播的第([1-9][0-9]{0,5})天[。！!]?\s*$").unwrap()
});
static PURCHASE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:在主播[^\r\n]*?的直播间)?(自动续费|续费|开通)(?:了)?(总督|提督|舰长)(?:[0-9\s，,。.!！*]|$)").unwrap()
});

fn toast_source(value: &Value) -> bool {
    matches!(value.as_str(), Some("USER_TOAST_MSG" | "USER_TOAST_MSG_V2"))
}

pub fn guard_fields(raw: &Value) -> Value {
    let source = field(raw, "priceSource");
    let toast = toast_source(source);
    let valid_type = field(raw, "typeSource") == "toast-text"
        && matches!(
            field(raw, "purchaseType").as_str(),
            Some("open" | "renew" | "auto-renew")
        );
    let accompany_days = (field(raw, "accompanySource") == "toast-text")
        .then(|| strict_integer(field(raw, "accompanyDays"), MAX_SAFE_INTEGER))
        .flatten();
    let list_price = strict_integer(field(raw, "listUnitFen"), MAX_SAFE_INTEGER).or_else(|| {
        (!toast)
            .then(|| strict_integer(field(raw, "unitFen"), MAX_SAFE_INTEGER))
            .flatten()
    });
    json!({
        "level": strict_integer(field(raw, "level"), 3).filter(|level| *level > 0),
        "name": strict_text(field(raw, "name"), 16),
        "count": strict_integer(field(raw, "count"), MAX_SAFE_INTEGER),
        "unit": nonempty(strict_text(field(raw, "unit"), 16)),
        "listUnitFen": list_price,
        "priceFen": toast.then(|| strict_integer(field(raw, "priceFen"), MAX_SAFE_INTEGER)).flatten(),
        "priceSource": if toast { source.as_str().unwrap_or("GUARD_BUY") } else { "GUARD_BUY" },
        "purchaseType": if valid_type { field(raw, "purchaseType").as_str().unwrap_or("unknown") } else { "unknown" },
        "typeSource": valid_type.then_some("toast-text"),
        "opType": strict_integer(field(raw, "opType"), MAX_SAFE_INTEGER),
        "source": strict_integer(field(raw, "source"), MAX_SAFE_INTEGER),
        "accompanyDays": accompany_days,
        "accompanySource": accompany_days.map(|_| "toast-text"),
        "roomGuardCount": strict_integer(field(raw, "roomGuardCount"), MAX_SAFE_INTEGER),
    })
}

pub fn guard_amount(guard: &Value) -> Option<u64> {
    let source = field(guard, "priceSource");
    let recorded_source = field(guard, "source");
    if toast_source(source)
        && field(guard, "count").as_f64() == Some(1.0)
        && (recorded_source.as_f64() == Some(0.0)
            || source == "USER_TOAST_MSG" && recorded_source.is_null())
    {
        strict_integer(field(guard, "priceFen"), MAX_SAFE_INTEGER)
    } else {
        None
    }
}

pub fn guard_description(guard: &Value) -> String {
    let verb = match field(guard, "purchaseType").as_str() {
        Some("open") => "开通",
        Some("renew") => "续费",
        Some("auto-renew") => "自动续费",
        _ => "上舰",
    };
    format!("{verb} · {}", strict_text(field(guard, "name"), 16))
}

pub fn merge_guard(previous: &Value, incoming: &Value) -> Value {
    fn rank(value: &Value) -> u8 {
        match field(value, "priceSource").as_str() {
            Some("USER_TOAST_MSG_V2") => 2,
            Some("USER_TOAST_MSG") => 1,
            _ => 0,
        }
    }
    let (preferred, other) = if rank(incoming) > rank(previous) {
        (incoming, previous)
    } else {
        (previous, incoming)
    };
    let mut merged = preferred.as_object().cloned().unwrap_or_default();
    for key in [
        "listUnitFen",
        "priceFen",
        "opType",
        "typeSource",
        "accompanyDays",
        "accompanySource",
        "roomGuardCount",
    ] {
        merged.insert(
            key.into(),
            coalesce(field(preferred, key), field(other, key)).clone(),
        );
    }
    if field(preferred, "purchaseType") == "unknown" {
        merged.insert("purchaseType".into(), field(other, "purchaseType").clone());
    }
    guard_fields(&Value::Object(merged))
}

pub(super) fn normalize_guard(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let data = raw.get("data")?;
    let command = raw.get("cmd")?;
    let v2 = command == "USER_TOAST_MSG_V2";
    let toast = toast_source(command);
    let guard = if v2 { field(data, "guard_info") } else { data };
    let pay = if v2 { field(data, "pay_info") } else { data };
    let level = guard_level(field(guard, "guard_level"));
    if level == 0 {
        return None;
    }
    let user = user_of(User {
        uid: if v2 {
            at(data, "/sender_uinfo/uid")
        } else {
            field(data, "uid")
        },
        name: if v2 {
            at(data, "/sender_uinfo/base/name")
        } else {
            field(data, "username")
        },
        face: if v2 {
            at(data, "/sender_uinfo/base/face")
        } else {
            &Value::Null
        },
        guard: field(guard, "guard_level"),
        medal: None,
        identity: Value::Null,
        moderator: false,
    })?;
    let name = text(or(field(guard, "role_name"), field(data, "gift_name")), 8);
    let name = if name.is_empty() {
        ["", "总督", "提督", "舰长"][level as usize]
    } else {
        &name
    };
    let body = MARKED.replace_all(strict_text(field(data, "toast_msg"), 1000), "");
    let purchase_type = if toast {
        PURCHASE
            .captures(&body)
            .filter(|captures| &captures[2] == name)
            .map(|captures| match &captures[1] {
                "开通" => "open",
                "续费" => "renew",
                _ => "auto-renew",
            })
    } else {
        None
    };
    let accompany_days: Option<u64> = if toast {
        ACCOMPANY
            .captures(&body)
            .and_then(|captures| captures[1].parse().ok())
    } else {
        None
    };
    let price = fen(integer(field(pay, "price"), 0, MAX_SAFE_INTEGER));
    let count = integer(field(pay, "num"), 1, 1200);
    let ts = timestamp(field(guard, "start_time"), 1000, received_ms);
    let guard_purchase = guard_fields(&json!({
        "level": level, "name": name, "count": count,
        "unit": if toast { field(pay, "unit") } else { &Value::Null },
        "priceSource": command, "listUnitFen": if toast { None } else { price },
        "priceFen": if toast { price } else { None }, "purchaseType": purchase_type,
        "typeSource": purchase_type.map(|_| "toast-text"),
        "opType": integer(field(data, "op_type"), 0, MAX_SAFE_INTEGER),
        "source": integer(if v2 { at(data, "/option/source") } else { field(data, "source") }, 0, MAX_SAFE_INTEGER),
        "accompanyDays": accompany_days, "accompanySource": accompany_days.map(|_| "toast-text"),
        "roomGuardCount": integer(field(guard, "room_guard_count"), 0, MAX_SAFE_INTEGER),
    }));
    let uid = user["uid"].as_str().unwrap_or_default();
    let guard_key = count
        .filter(|_| {
            !uid.is_empty() && uid != "0" && ts.timestamp_source == TimestampSource::Platform
        })
        .map(|count| hash(&format!("{uid}|{}|{level}|{count}", ts.ts)));
    let guard_order = nonempty(text(field(pay, "payflow_id"), 128)).map(|order| hash(&order));
    Some(BusinessEvent::Guard(Timed {
        data: Guard {
            user,
            amount_fen: guard_amount(&guard_purchase),
            guard_purchase,
            guard_key,
            guard_order,
        },
        time: ts,
    }))
}

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
