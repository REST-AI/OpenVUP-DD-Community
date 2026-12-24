//! Derived LAPLACE keys are separate from OpenVUP archive identity and payment evidence.
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::Value;

use super::identity::{guard_tier, open_platform_compat_uid};
use super::room::{number, text};
use super::web::{gift_key, identity_key, numeric_compat};
use super::{EventTime, OpenEventKind, RoomEventKind};

const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub(super) fn room_key(
    event: &RoomEventKind,
    time: Option<&EventTime>,
    command: &Value,
    room: &str,
    received_at: u64,
) -> Option<String> {
    let data = &command["data"];
    let platform = || time.map(|time| time.value.as_str());
    let millis = || time.map_or(received_at, |time| time.milliseconds);
    let at = |name: &str| format!("{received_at}:{room}:{name}");
    let subject =
        |id: &super::identity::Identity| identity_key(id).unwrap_or_else(|| "0".to_owned());
    Some(match event {
        RoomEventKind::Interaction(value) => {
            let uid = subject(&value.user.identity);
            let (time, source_room) = if command["cmd"] == "INTERACT_WORD_V2" {
                // The JS SDK uses Number for the key. The event retains the exact ns independently.
                let timestamp = time?.value.parse::<u64>().ok()?;
                let room = value
                    .source_room_id
                    .clone()
                    .unwrap_or_else(|| room.to_owned());
                (
                    ryu_js::Buffer::new()
                        .format_finite(timestamp as f64)
                        .to_owned(),
                    room,
                )
            } else {
                (numeric_compat(&data["trigger_time"])?, room.to_owned())
            };
            format!("{time}:{source_room}:{uid}")
        }
        RoomEventKind::EntryEffect(value) => {
            let time = numeric_compat(&data["trigger_time"])?;
            format!(
                "{time}:{room}:{}:entry-effect",
                subject(&value.user.identity)
            )
        }
        RoomEventKind::LikeClick(value) => at(&subject(&value.user.identity)),
        RoomEventKind::LikesUpdate { .. } => at("likes-update"),
        RoomEventKind::WatchedUpdate { .. } => at("watched-update"),
        RoomEventKind::OnlineUpdate { .. } => at("online-update"),
        RoomEventKind::OnlineRankUpdate { .. } => at("online-rank-update"),
        RoomEventKind::RoomMetaUpdate { .. } => at("room-meta-update"),
        RoomEventKind::RoomNameUpdate { .. } => at("room-name-update"),
        RoomEventKind::RoomMuteOn { .. } => at("room-mute-on"),
        RoomEventKind::RoomMuteOff { .. } => at("room-mute-off"),
        RoomEventKind::UserBlock { .. } => {
            let expires = numeric_compat(&data["block_expired"])?;
            let uid = numeric_compat(&data["uid"])?;
            format!("{expires}:{room}:{uid}")
        }
        RoomEventKind::MessageRecall { target_id, .. } => {
            let target = numeric_compat(&data["target_id"]).unwrap_or_else(|| target_id.clone());
            at(&format!("{target}:recall-message"))
        }
        RoomEventKind::ModAssign { moderator_id, .. } => at(&format!("{moderator_id}:mod-assign")),
        RoomEventKind::ModRevoke { moderator_id, .. } => at(&format!("{moderator_id}:mod-revoke")),
        RoomEventKind::ModList { .. } => at("mod-list"),
        RoomEventKind::LiveStart { .. } => format!("{}:{room}:live-start", millis()),
        RoomEventKind::LiveEnd => at("live-end"),
        RoomEventKind::LiveWarning { .. } | RoomEventKind::LiveCutoff { .. } => at(room),
        RoomEventKind::Mvp(value) => format!("{}:{room}:{}", platform()?, subject(&value.user)),
        RoomEventKind::RedEnvelopeStart(value) => {
            format!(
                "{}:{room}:{}:red-envelope-start",
                platform()?,
                value.id.as_ref()?
            )
        }
        RoomEventKind::RedEnvelopeResult { id, .. } => {
            format!("0:{room}:{}:red-envelope-result", id.as_ref()?)
        }
        RoomEventKind::LotteryStart(value) => {
            format!("0:{room}:{}:lottery-start", value.id.as_ref()?)
        }
        RoomEventKind::LotteryResult { id, .. } => {
            format!("0:{room}:{}:lottery-result", id.as_ref()?)
        }
        RoomEventKind::Notice {
            segments,
            terminals,
            ..
        } => {
            let mut signature = String::new();
            for segment in segments.iter().filter(|segment| segment.kind == 1) {
                if let Some(text) = &segment.text {
                    signature.push_str(text);
                    signature.push(':');
                    signature.push_str(segment.font_color.as_deref().unwrap_or("#000"));
                    signature.push(':');
                }
            }
            for terminal in terminals {
                signature.push_str(&terminal.to_string());
            }
            at(&utf8_percent_encode(&signature, URI_COMPONENT).to_string())
        }
        RoomEventKind::LotteryEnd { .. } | RoomEventKind::System { .. } => return None,
    })
}

pub(super) fn open_key(
    event: &OpenEventKind,
    time: Option<&EventTime>,
    data: &Value,
    room: &str,
) -> Option<String> {
    let uid = || {
        open_platform_compat_uid(
            data["open_id"].as_str().unwrap_or_default(),
            number(&data["uid"]),
        )
    };
    Some(match event {
        OpenEventKind::Message(_) => format!("{}:{room}:{}", text(&data["msg_id"])?, uid()?),
        OpenEventKind::Interaction | OpenEventKind::LikeClick { .. } => {
            format!("{}:{room}:{}", time?.milliseconds, uid()?)
        }
        OpenEventKind::Gift(gift) => gift_key(
            &time?.value,
            room,
            gift.combo_id.as_deref()?,
            gift.gift_id.as_deref()?,
            gift.combo_list_total_milli_yuan?,
        ),
        OpenEventKind::Superchat(sc) => format!("{}:{room}:{}", time?.value, sc.id.as_deref()?),
        OpenEventKind::Toast(guard) => {
            let unit = number(&data["price"]).or_else(|| {
                number(&data["guard_level"])
                    .and_then(guard_tier)
                    .map(|(_, price)| price)
            })?;
            let total = unit.checked_mul(guard.count?)?;
            format!(
                "{}:{room}:{}:{total}",
                time?.value,
                text(&data["user_info"]["uname"])?
            )
        }
        OpenEventKind::LiveStart { .. } => format!("{}:{room}:live-start", time?.milliseconds),
        OpenEventKind::LiveEnd { .. } => format!("{}:{room}:live-end", time?.milliseconds),
    })
}
