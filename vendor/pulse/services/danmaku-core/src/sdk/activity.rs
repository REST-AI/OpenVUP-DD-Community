use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use super::identity::{self, Identity};
use super::room::{identifier, number, text, EventTime, RoomEventKind};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Award {
    pub key: Option<String>,
    pub id: Option<u64>,
    pub name: Option<String>,
    pub count: Option<u64>,
    pub fields: BTreeMap<String, Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeStart {
    pub id: Option<String>,
    pub sender: Identity,
    pub sender_name: Option<String>,
    pub sender_avatar: Option<String>,
    pub awards: Vec<Award>,
    pub total_price_milli_yuan: Option<u64>,
    /// LAPLACE presentation estimates, derived from the reported reward pool.
    pub display_total_yuan: Option<f64>,
    pub display_reward_pool_yuan: Option<f64>,
    pub display_streamer_share_yuan: Option<f64>,
    pub duration_seconds: Option<u64>,
    pub icon: Option<String>,
    pub message_to_join: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LotteryStart {
    pub id: Option<String>,
    pub name: Option<String>,
    pub count: Option<u64>,
    pub image: Option<String>,
    pub duration_seconds: Option<u64>,
    pub message_to_join: Option<String>,
    pub requirement: Option<String>,
    pub gift_id: Option<String>,
    pub gift_name: Option<String>,
    pub gift_count: Option<u64>,
    pub gift_price_milli_yuan: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Winner {
    pub identity: Identity,
    pub name: Option<String>,
    pub avatar: Option<String>,
    pub medal_level: Option<u64>,
    pub medal_color: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mvp {
    pub user: Identity,
    pub name: Option<String>,
    pub guard_level: Option<u64>,
    pub action: Option<String>,
    pub item_name: Option<String>,
    pub count: Option<u64>,
    pub price_milli_yuan: Option<u64>,
    pub duration_hint_seconds: Option<u32>,
    pub icon: Option<String>,
    pub effect_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSegment {
    #[serde(rename = "type")]
    pub kind: u64,
    pub text: Option<String>,
    pub font_color: Option<String>,
    #[serde(flatten)]
    pub fields: BTreeMap<String, Value>,
}

pub(super) fn parse_activity(
    command: &str,
    data: &Value,
) -> Option<(RoomEventKind, Option<EventTime>)> {
    data.as_object()?;
    let timestamp = number(&data["current_time"]).and_then(EventTime::seconds);
    let lottery_id = || identifier(&data["id"]).or_else(|| identifier(&data["lot_id"]));
    let award_image = || crate::events::safe_image_url(&data["award_image"]);
    Some(match command {
        "POPULARITY_RED_POCKET_START" | "POPULARITY_RED_POCKET_V2_START" => (
            RoomEventKind::RedEnvelopeStart(Box::new(envelope(data, lottery_id()))),
            timestamp,
        ),
        "POPULARITY_RED_POCKET_WINNER_LIST" | "POPULARITY_RED_POCKET_V2_WINNER_LIST" => (
            RoomEventKind::RedEnvelopeResult {
                id: lottery_id(),
                winners: data["winner_info"].as_array().cloned().unwrap_or_default(),
                awards: awards(&data["awards"]),
                total: number(&data["total_num"]),
            },
            timestamp,
        ),
        "ANCHOR_LOT_START" => (
            RoomEventKind::LotteryStart(Box::new(LotteryStart {
                id: lottery_id(),
                name: text(&data["award_name"]),
                count: number(&data["award_num"]),
                image: award_image(),
                duration_seconds: number(&data["max_time"]),
                message_to_join: text(&data["danmu"]),
                requirement: text(&data["require_text"]),
                gift_id: identifier(&data["gift_id"]),
                gift_name: text(&data["gift_name"]),
                gift_count: number(&data["gift_num"]),
                gift_price_milli_yuan: number(&data["gift_price"]),
            })),
            timestamp,
        ),
        "ANCHOR_LOT_AWARD" => (
            RoomEventKind::LotteryResult {
                id: lottery_id(),
                name: text(&data["award_name"]),
                count: number(&data["award_num"]),
                image: award_image(),
                winners: data["award_users"]
                    .as_array()?
                    .iter()
                    .filter(|user| user.is_object())
                    .map(|user| Winner {
                        identity: identity::resolve_identity(
                            number(&user["uid"]),
                            identity::anonymous_info(user).as_ref(),
                        ),
                        name: text(&user["uname"]),
                        avatar: crate::events::safe_image_url(&user["face"]),
                        medal_level: number(&user["level"]),
                        medal_color: number(&user["color"]),
                    })
                    .collect(),
            },
            timestamp,
        ),
        "ANCHOR_LOT_END" => (RoomEventKind::LotteryEnd { id: lottery_id() }, timestamp),
        "USER_VIRTUAL_MVP" => (
            RoomEventKind::Mvp(Box::new(Mvp {
                user: identity::resolve_identity(number(&data["uid"]), None),
                name: text(&data["uname"]),
                guard_level: number(&data["user_guard_level"]),
                action: text(&data["action"]),
                item_name: text(&data["goods_name"]),
                count: number(&data["goods_num"]),
                price_milli_yuan: number(&data["goods_price"]),
                duration_hint_seconds: number(&data["goods_price"]).map(super::web::duration_hint),
                icon: crate::events::safe_image_url(&data["goods_icon"]),
                effect_id: identifier(&data["effect_id"]),
            })),
            number(&data["timestamp"]).and_then(EventTime::seconds),
        ),
        "COMMON_NOTICE_DANMAKU" => (notice(data)?, None),
        _ => return None,
    })
}

fn envelope(data: &Value, id: Option<String>) -> EnvelopeStart {
    let awards = awards(&data["awards"]);
    let total_price_milli_yuan = number(&data["total_price"]);
    let pool = total_price_milli_yuan.map(|amount| amount as f64 / 1000.0);
    let guard = awards.iter().any(|award| award.id == Some(0));
    EnvelopeStart {
        id,
        sender: identity::resolve_identity(
            number(&data["sender_uid"]),
            identity::anonymous_info(&data["sender_uinfo"]).as_ref(),
        ),
        sender_name: text(&data["sender_name"]),
        sender_avatar: crate::events::safe_image_url(&data["sender_face"]),
        awards,
        total_price_milli_yuan,
        display_total_yuan: pool.map(|amount| if guard { amount } else { amount / 0.8 }),
        display_reward_pool_yuan: pool,
        display_streamer_share_yuan: pool
            .map(|amount| if guard { amount } else { (amount / 0.8) * 0.2 }),
        duration_seconds: number(&data["last_time"]),
        icon: crate::events::safe_image_url(&data["animation_icon_url"])
            .or_else(|| crate::events::safe_image_url(&data["icon_url"])),
        message_to_join: text(&data["danmu"]),
    }
}

fn awards(value: &Value) -> Vec<Award> {
    match value {
        Value::Array(awards) => awards
            .iter()
            .filter_map(|value| award(value, None))
            .collect(),
        Value::Object(awards) => awards
            .iter()
            .filter_map(|(key, value)| award(value, Some(key.clone())))
            .collect(),
        _ => Vec::new(),
    }
}

fn award(value: &Value, key: Option<String>) -> Option<Award> {
    Some(Award {
        key,
        id: number(&value["gift_id"]),
        name: text(&value["gift_name"]).or_else(|| text(&value["award_name"])),
        count: number(&value["num"]),
        fields: extra(value, &["gift_id", "gift_name", "award_name", "num"])?,
    })
}

fn notice(data: &Value) -> Option<RoomEventKind> {
    let segments: Vec<_> = data["content_segments"]
        .as_array()?
        .iter()
        .filter_map(|segment| {
            Some(NoticeSegment {
                kind: number(&segment["type"])?,
                text: text(&segment["text"]),
                font_color: text(&segment["font_color"]),
                fields: extra(segment, &["type", "text", "font_color"])?,
            })
        })
        .collect();
    let message = segments
        .iter()
        .filter(|segment| segment.kind == 1)
        .filter_map(|segment| segment.text.as_deref())
        .collect();
    let terminals = data["terminals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(number)
        .collect();
    Some(RoomEventKind::Notice {
        message,
        segments,
        terminals,
    })
}

fn extra(value: &Value, excluded: &[&str]) -> Option<BTreeMap<String, Value>> {
    Some(
        value
            .as_object()?
            .iter()
            .filter(|(key, _)| !excluded.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}
