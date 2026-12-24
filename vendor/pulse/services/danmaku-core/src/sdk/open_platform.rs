use serde::Serialize;
use serde_json::Value;

use super::identity::{self, Identity};
use super::room::{identifier, number, text};
use super::{EventTime, Medal, User};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenEvent {
    pub room_id: String,
    pub room_index: Option<usize>,
    pub received_at: u64,
    pub compatibility_id: Option<String>,
    pub time: Option<EventTime>,
    pub message_id: Option<String>,
    pub user: Option<User>,
    #[serde(flatten)]
    pub event: OpenEventKind,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    content = "data",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[non_exhaustive]
pub enum OpenEventKind {
    Message(OpenMessage),
    Interaction,
    LikeClick {
        message: Option<String>,
        count: Option<u64>,
    },
    Gift(Box<OpenGift>),
    Superchat(OpenSuperChat),
    Toast(OpenGuard),
    LiveStart {
        title: Option<String>,
        area: Option<String>,
        anchor_open_id: Option<String>,
    },
    LiveEnd {
        anchor_open_id: Option<String>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMessage {
    pub message: Option<String>,
    pub message_type: Option<u64>,
    pub admin: Option<bool>,
    pub user_type: u8,
    pub emote: Option<String>,
    pub reply_open_id: Option<String>,
    pub reply_name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenGift {
    pub gift_id: Option<String>,
    pub name: Option<String>,
    pub icon: Option<String>,
    pub count: Option<u64>,
    pub paid: Option<bool>,
    pub list_unit_milli_yuan: Option<u64>,
    pub paid_total_milli_yuan: Option<u64>,
    pub display_total_milli_yuan: Option<u64>,
    pub duration_hint_seconds: Option<u32>,
    pub anchor: Option<OpenAnchor>,
    pub combo_id: Option<String>,
    pub combo_count: Option<u64>,
    pub combo_base_count: Option<u64>,
    pub combo_timeout_seconds: Option<u64>,
    pub is_combo_gift: Option<bool>,
    pub combo_list_total_milli_yuan: Option<u64>,
    pub blind_gift_id: Option<String>,
    pub is_blind_gift: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAnchor {
    pub identity: Identity,
    pub name: Option<String>,
    pub avatar: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSuperChat {
    pub id: Option<String>,
    pub message: Option<String>,
    pub amount_fen: Option<u64>,
    pub duration_seconds: Option<u64>,
    pub starts_at: Option<u64>,
    pub ends_at: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenGuard {
    pub name: Option<&'static str>,
    pub count: Option<u64>,
    pub unit: Option<String>,
    pub advertised_unit_milli_yuan: Option<u64>,
    pub paid_total_milli_yuan: Option<u64>,
    pub duration_hint_seconds: Option<u32>,
}

/// Normalizes a frame from a trusted Bilibili Open Platform connection.
/// The expected room comes from the caller's binding.
pub fn parse_open_platform(command: &Value, room_id: &str, received_at: u64) -> Option<OpenEvent> {
    let data = &command["data"];
    data.as_object()?;
    if identifier(&data["room_id"]).is_some_and(|value| value != room_id) {
        return None;
    }
    let event = match command["cmd"].as_str()? {
        "LIVE_OPEN_PLATFORM_DM" => OpenEventKind::Message(OpenMessage {
            message: text(&data["msg"]),
            message_type: number(&data["dm_type"]),
            admin: data["is_admin"].as_bool(),
            user_type: u8::from(data["is_admin"].as_bool() == Some(true)),
            emote: image(&data["emoji_img_url"]),
            reply_open_id: text(&data["reply_open_id"]),
            reply_name: text(&data["reply_uname"]),
        }),
        "LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER" => OpenEventKind::Interaction,
        "LIVE_OPEN_PLATFORM_LIKE" => OpenEventKind::LikeClick {
            message: text(&data["like_text"]),
            count: number(&data["like_count"]),
        },
        "LIVE_OPEN_PLATFORM_SEND_GIFT" => OpenEventKind::Gift(Box::new(gift(data))),
        "LIVE_OPEN_PLATFORM_SUPER_CHAT" => {
            let start = number(&data["start_time"]);
            let end = number(&data["end_time"]);
            OpenEventKind::Superchat(OpenSuperChat {
                id: identifier(&data["message_id"]),
                message: text(&data["message"]),
                amount_fen: number(&data["rmb"]).and_then(|amount| amount.checked_mul(100)),
                duration_seconds: end
                    .zip(start)
                    .and_then(|(end, start)| end.checked_sub(start)),
                starts_at: start.and_then(|value| value.checked_mul(1000)),
                ends_at: end.and_then(|value| value.checked_mul(1000)),
            })
        }
        "LIVE_OPEN_PLATFORM_GUARD" => {
            let count = number(&data["guard_num"]);
            let tier = number(&data["guard_level"]).and_then(identity::guard_tier);
            OpenEventKind::Toast(OpenGuard {
                name: tier.map(|(name, _)| name),
                count,
                unit: text(&data["guard_unit"]),
                advertised_unit_milli_yuan: tier.map(|(_, price)| price),
                paid_total_milli_yuan: multiply(number(&data["price"]), count),
                duration_hint_seconds: number(&data["price"])
                    .or_else(|| tier.map(|(_, price)| price))
                    .map(super::web::duration_hint),
            })
        }
        "LIVE_OPEN_PLATFORM_LIVE_START" => OpenEventKind::LiveStart {
            title: text(&data["title"]),
            area: text(&data["area_name"]),
            anchor_open_id: text(&data["openid"]),
        },
        "LIVE_OPEN_PLATFORM_LIVE_END" => OpenEventKind::LiveEnd {
            anchor_open_id: text(&data["openid"]),
        },
        _ => return None,
    };
    let user = match event {
        OpenEventKind::LiveStart { .. } | OpenEventKind::LiveEnd { .. } => None,
        OpenEventKind::Toast(_) => Some(user(&data["user_info"], data)),
        _ => Some(user(data, data)),
    };
    let time = number(&data["timestamp"]).and_then(EventTime::seconds);
    let compatibility_id = super::compatibility::open_key(&event, time.as_ref(), data, room_id);
    Some(OpenEvent {
        room_id: room_id.to_owned(),
        room_index: None,
        received_at,
        compatibility_id,
        time,
        message_id: text(&data["msg_id"]),
        user,
        event,
    })
}

fn gift(data: &Value) -> OpenGift {
    let count = number(&data["gift_num"]);
    let paid = data["paid"].as_bool();
    let listed = number(&data["price"]);
    let reported_paid = number(&data["r_price"]);
    let paid_total = match paid {
        Some(false) => Some(0),
        _ => multiply(reported_paid, count),
    };
    let display_total = multiply(reported_paid.filter(|price| *price > 0).or(listed), count);
    let combo = &data["combo_info"];
    let combo_count = number(&combo["combo_count"]);
    let combo_base_count = number(&combo["combo_base_num"]);
    let anchor = &data["anchor_info"];
    OpenGift {
        gift_id: identifier(&data["gift_id"]),
        name: text(&data["gift_name"]),
        icon: image(&data["gift_icon"]),
        count,
        paid,
        list_unit_milli_yuan: listed,
        paid_total_milli_yuan: paid_total,
        display_total_milli_yuan: display_total,
        duration_hint_seconds: display_total.map(super::web::duration_hint),
        anchor: anchor.as_object().map(|_| OpenAnchor {
            identity: source_identity(anchor),
            name: text(&anchor["uname"]),
            avatar: image(&anchor["uface"]),
        }),
        combo_id: combo["combo_id"]
            .as_str()
            .and_then(|value| value.rsplit(':').next())
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        combo_count,
        combo_base_count,
        combo_timeout_seconds: number(&combo["combo_timeout"]),
        is_combo_gift: data["combo_gift"].as_bool(),
        combo_list_total_milli_yuan: multiply(multiply(combo_count, combo_base_count), listed),
        blind_gift_id: identifier(&data["blind_gift"]["blind_gift_id"]),
        is_blind_gift: data["blind_gift"]["status"].as_bool(),
    }
}

fn user(info: &Value, data: &Value) -> User {
    let level = number(&data["fans_medal_level"]);
    let name = text(&data["fans_medal_name"]);
    let lit = data["fans_medal_wearing_status"].as_bool();
    let guard_level = number(&data["guard_level"]);
    User {
        identity: source_identity(info),
        name: text(&info["uname"]),
        avatar: image(&info["uface"]),
        guard_level,
        wealth_level: number(&data["glory_level"]),
        medal: (level.is_some() || name.is_some() || lit.is_some()).then_some(Medal {
            level,
            name,
            room_id: None,
            owner_id: None,
            guard_level,
            lit,
            guard_icon: None,
        }),
    }
}

fn source_identity(info: &Value) -> Identity {
    text(&info["open_id"])
        .map(Identity::OpenPlatform)
        .unwrap_or_else(|| identity::resolve_identity(number(&info["uid"]), None))
}

fn image(value: &Value) -> Option<String> {
    crate::events::safe_image_url(value)
}

fn multiply(left: Option<u64>, right: Option<u64>) -> Option<u64> {
    left?.checked_mul(right?)
}
