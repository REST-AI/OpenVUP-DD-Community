use serde::Serialize;
use serde_json::Value;

use super::identity::{self, Identity};
use super::protobuf::{self, InteractWordV2, OnlineRankV3, OnlineRankV3OnlineList, PayloadError};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomEvent {
    pub room_id: String,
    pub room_index: Option<usize>,
    pub received_at: u64,
    pub compatibility_id: Option<String>,
    pub time: Option<EventTime>,
    #[serde(flatten)]
    pub event: RoomEventKind,
}

/// A platform timestamp in its reported unit and rounded to milliseconds.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventTime {
    pub value: String,
    pub unit: &'static str,
    pub milliseconds: u64,
}

impl EventTime {
    pub(super) fn seconds(value: u64) -> Option<Self> {
        Some(Self {
            value: value.to_string(),
            unit: "seconds",
            milliseconds: value.checked_mul(1000)?,
        })
    }

    pub(super) fn milliseconds(value: u64) -> Self {
        Self {
            value: value.to_string(),
            unit: "milliseconds",
            milliseconds: value,
        }
    }

    fn nanoseconds(value: u64) -> Self {
        Self {
            value: value.to_string(),
            unit: "nanoseconds",
            milliseconds: value / 1_000_000 + u64::from(value % 1_000_000 >= 500_000),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    content = "data",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[non_exhaustive]
pub enum RoomEventKind {
    Interaction(Box<Interaction>),
    EntryEffect(Box<EntryEffect>),
    LikeClick(Box<Like>),
    LikesUpdate {
        likes: u64,
    },
    WatchedUpdate {
        watched: u64,
    },
    OnlineUpdate {
        online: Option<u64>,
        rank_count: Option<u64>,
    },
    OnlineRankUpdate {
        rank_type: Option<String>,
        list: Vec<RankEntry>,
    },
    RoomMetaUpdate {
        fans: Option<u64>,
        fans_club: Option<u64>,
    },
    MessageRecall {
        recall_type: Option<u64>,
        target_id: String,
    },
    ModAssign {
        moderator_id: String,
        message: Option<String>,
    },
    ModRevoke {
        moderator_id: String,
        message: Option<String>,
    },
    ModList {
        moderator_ids: Vec<String>,
    },
    RoomNameUpdate {
        title: Option<String>,
        area: Option<String>,
        parent_area: Option<String>,
    },
    RoomMuteOn {
        message: Option<String>,
        rule: Option<String>,
        level: Option<u64>,
        duration_seconds: Option<i64>,
    },
    RoomMuteOff {
        message: Option<String>,
        rule: Option<String>,
        level: Option<u64>,
        duration_seconds: Option<i64>,
    },
    UserBlock {
        user_id: Option<String>,
        name: Option<String>,
        operator: Option<String>,
        expires_at: Option<u64>,
        valid_period: Option<u64>,
    },
    LiveStart {
        initial: bool,
        special_types: Option<Vec<u64>>,
    },
    LiveEnd,
    LiveWarning {
        message: Option<String>,
    },
    LiveCutoff {
        message: Option<String>,
    },
    Mvp(Box<super::Mvp>),
    RedEnvelopeStart(Box<super::EnvelopeStart>),
    RedEnvelopeResult {
        id: Option<String>,
        winners: Vec<Value>,
        awards: Vec<super::Award>,
        total: Option<u64>,
    },
    LotteryStart(Box<super::LotteryStart>),
    LotteryResult {
        id: Option<String>,
        name: Option<String>,
        count: Option<u64>,
        image: Option<String>,
        winners: Vec<super::Winner>,
    },
    LotteryEnd {
        id: Option<String>,
    },
    Notice {
        message: String,
        segments: Vec<super::NoticeSegment>,
        terminals: Vec<u64>,
    },
    System {
        name: Option<String>,
        message: Option<String>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub identity: Identity,
    pub name: Option<String>,
    pub avatar: Option<String>,
    pub guard_level: Option<u64>,
    pub wealth_level: Option<u64>,
    pub medal: Option<Medal>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Medal {
    pub level: Option<u64>,
    pub name: Option<String>,
    pub room_id: Option<String>,
    pub owner_id: Option<String>,
    pub guard_level: Option<u64>,
    pub lit: Option<bool>,
    pub guard_icon: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Interaction {
    pub user: User,
    pub action: Option<InteractionAction>,
    pub relation: Option<Relation>,
    pub source_room_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "code", rename_all = "kebab-case")]
pub enum InteractionAction {
    Enter,
    Follow,
    Share,
    SpecialFollow,
    MutualFollow,
    Unknown(u64),
}

impl From<u64> for InteractionAction {
    fn from(code: u64) -> Self {
        match code {
            1 => Self::Enter,
            2 => Self::Follow,
            3 => Self::Share,
            4 => Self::SpecialFollow,
            5 => Self::MutualFollow,
            _ => Self::Unknown(code),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    pub code: Option<u64>,
    pub icon: Option<String>,
    pub text: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryEffect {
    pub user: User,
    pub message: Option<String>,
    pub text_color: Option<String>,
    pub name_color: Option<String>,
    pub duration: Option<u64>,
    pub background: Option<String>,
    pub animated_background: Option<String>,
    pub business: Option<u64>,
    pub show_wealth_medal: bool,
    pub show_avatar: Option<bool>,
    pub effect_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Like {
    pub user: User,
    pub message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankEntry {
    pub user: User,
    pub score: Option<String>,
    pub rank: Option<u64>,
    pub is_mystery: Option<bool>,
    pub profile_is_mystery: Option<bool>,
    pub name_color: Option<u32>,
    pub profile_guard_level: Option<u32>,
    pub guard_expiration: Option<String>,
}

/// Parses supplemental web commands independently of the reader's archive allowlist.
/// Unknown commands remain available on the raw subscription.
pub fn parse_room_event(
    command: &Value,
    room_id: &str,
    received_at: u64,
) -> Result<Option<RoomEvent>, PayloadError> {
    let data = &command["data"];
    let (event, time) = match command["cmd"].as_str() {
        Some("INTERACT_WORD") if data.is_object() => (
            RoomEventKind::Interaction(Box::new(interact(data))),
            nanoseconds(&data["trigger_time"]),
        ),
        Some("INTERACT_WORD_V2") => {
            let payload: InteractWordV2 = protobuf::decode_base64(payload(data))?;
            let time =
                (payload.trigger_time > 0).then(|| EventTime::nanoseconds(payload.trigger_time));
            (
                RoomEventKind::Interaction(Box::new(interact_v2(payload))),
                time,
            )
        }
        Some("ENTRY_EFFECT") if data.is_object() => (
            RoomEventKind::EntryEffect(Box::new(entry_effect(data))),
            nanoseconds(&data["trigger_time"]),
        ),
        Some("LIKE_INFO_V3_CLICK") if data.is_object() => (
            RoomEventKind::LikeClick(Box::new(Like {
                user: web_user(data, &data["uinfo"]["guard"]["level"]),
                message: text(&data["like_text"]),
            })),
            None,
        ),
        Some("LIKE_INFO_V3_UPDATE") => {
            let Some(likes) = number(&data["click_count"]) else {
                return Ok(None);
            };
            (RoomEventKind::LikesUpdate { likes }, None)
        }
        Some("WATCHED_CHANGE") => {
            let Some(watched) = number(&data["num"]) else {
                return Ok(None);
            };
            (RoomEventKind::WatchedUpdate { watched }, None)
        }
        Some("ONLINE_RANK_COUNT") if data.is_object() => (
            RoomEventKind::OnlineUpdate {
                online: number(&data["online_count"]),
                rank_count: number(&data["count"]),
            },
            None,
        ),
        Some("ONLINE_RANK_V2") => {
            let Some(list) = data["online_list"].as_array() else {
                return Ok(None);
            };
            (
                RoomEventKind::OnlineRankUpdate {
                    rank_type: text(&data["rank_type"]),
                    list: list
                        .iter()
                        .filter_map(|item| serde_json::from_value(item.clone()).ok())
                        .map(rank_entry)
                        .collect(),
                },
                None,
            )
        }
        Some("ONLINE_RANK_V3") => {
            let rank: OnlineRankV3 = protobuf::decode_base64(payload(data))?;
            (
                RoomEventKind::OnlineRankUpdate {
                    rank_type: nonempty(rank.rank_type),
                    list: rank.online_list.into_iter().map(rank_entry).collect(),
                },
                None,
            )
        }
        Some("ROOM_REAL_TIME_MESSAGE_UPDATE") if data.is_object() => (
            RoomEventKind::RoomMetaUpdate {
                fans: number(&data["fans"]),
                fans_club: number(&data["fans_club"]),
            },
            None,
        ),
        Some("RECALL_DANMU_MSG") => {
            let Some(target_id) = identifier(&data["target_id"]) else {
                return Ok(None);
            };
            (
                RoomEventKind::MessageRecall {
                    recall_type: number(&data["recall_type"]),
                    target_id,
                },
                None,
            )
        }
        Some(name @ ("room_admin_entrance" | "ROOM_ADMIN_REVOKE")) => {
            let Some(moderator_id) = identifier(&command["uid"]) else {
                return Ok(None);
            };
            let message = text(&command["msg"]);
            let event = if name == "room_admin_entrance" {
                RoomEventKind::ModAssign {
                    moderator_id,
                    message,
                }
            } else {
                RoomEventKind::ModRevoke {
                    moderator_id,
                    message,
                }
            };
            (event, None)
        }
        Some("ROOM_ADMINS") => {
            let Some(ids) = command["uids"].as_array() else {
                return Ok(None);
            };
            (
                RoomEventKind::ModList {
                    moderator_ids: ids.iter().filter_map(identifier).collect(),
                },
                None,
            )
        }
        Some("ROOM_CHANGE") if data.is_object() => (
            RoomEventKind::RoomNameUpdate {
                title: text(&data["title"]),
                area: text(&data["area_name"]),
                parent_area: text(&data["parent_area_name"]),
            },
            None,
        ),
        Some(name @ ("ROOM_SILENT_ON" | "ROOM_SILENT_OFF")) if data.is_object() => {
            let message = text(&data["msg"]);
            let rule = text(&data["type"]);
            let level = number(&data["level"]);
            let duration_seconds = data["second"].as_i64();
            let event = if name == "ROOM_SILENT_ON" {
                RoomEventKind::RoomMuteOn {
                    message,
                    rule,
                    level,
                    duration_seconds,
                }
            } else {
                RoomEventKind::RoomMuteOff {
                    message,
                    rule,
                    level,
                    duration_seconds,
                }
            };
            (event, None)
        }
        Some("ROOM_BLOCK_MSG") if data.is_object() => (
            RoomEventKind::UserBlock {
                user_id: identifier(&data["uid"]),
                name: text(&data["uname"]),
                operator: text(&data["operator"]),
                expires_at: number(&data["block_expired"])
                    .filter(|value| *value > 0)
                    .and_then(|value| value.checked_mul(1000)),
                valid_period: number(&data["vaild_period"]),
            },
            None,
        ),
        Some("LIVE") => (
            RoomEventKind::LiveStart {
                initial: command.get("live_time").is_some(),
                special_types: command["special_types"]
                    .as_array()
                    .map(|values| values.iter().filter_map(number).collect()),
            },
            number(&command["live_time"]).and_then(EventTime::seconds),
        ),
        Some("PREPARING") => (RoomEventKind::LiveEnd, None),
        Some("WARNING") => (
            RoomEventKind::LiveWarning {
                message: text(&command["msg"]).or_else(|| text(&data["message"])),
            },
            None,
        ),
        Some("CUT_OFF") => (
            RoomEventKind::LiveCutoff {
                message: text(&command["msg"]).or_else(|| text(&data["message"])),
            },
            None,
        ),
        Some(name) => {
            let Some(parsed) = super::activity::parse_activity(name, data) else {
                return Ok(None);
            };
            parsed
        }
        None => return Ok(None),
    };
    let compatibility_id =
        super::compatibility::room_key(&event, time.as_ref(), command, room_id, received_at);
    Ok(Some(RoomEvent {
        room_id: room_id.to_owned(),
        room_index: None,
        received_at,
        compatibility_id,
        time,
        event,
    }))
}

/// Trusted synthetic equivalent of the SDK's own SYSTEM_MSG source.
pub fn system_event(
    room_id: &str,
    received_at: u64,
    time: u64,
    name: Option<String>,
    message: Option<String>,
) -> RoomEvent {
    RoomEvent {
        room_id: room_id.to_owned(),
        room_index: None,
        received_at,
        compatibility_id: Some(format!("{time}:{room_id}:0")),
        time: Some(EventTime::milliseconds(time)),
        event: RoomEventKind::System { name, message },
    }
}

fn interact(data: &Value) -> Interaction {
    Interaction {
        user: web_user(data, &data["privilege_type"]),
        action: number(&data["msg_type"]).map(Into::into),
        source_room_id: identifier(&data["room_id"]),
        relation: data["relation_tail"].as_object().map(|_| {
            let relation = &data["relation_tail"];
            Relation {
                code: number(&relation["tail_type"]),
                icon: crate::events::safe_image_url(&relation["tail_icon"]),
                text: text(&relation["tail_guide_text"]),
            }
        }),
    }
}

fn interact_v2(payload: InteractWordV2) -> Interaction {
    let uinfo = payload.uinfo.unwrap_or_default();
    let base = uinfo.base.unwrap_or_default();
    Interaction {
        user: User {
            identity: identity::resolve_identity(Some(payload.uid), uinfo.anon.as_ref()),
            name: nonempty(payload.username).or_else(|| nonempty(base.username)),
            avatar: image(&base.avatar),
            guard_level: Some(u64::from(payload.guard_type)),
            wealth_level: uinfo.wealth.map(|wealth| u64::from(wealth.level)),
            medal: payload.medal.map(|medal| Medal {
                level: Some(u64::from(medal.level)),
                name: nonempty(medal.name),
                room_id: id(u64::from(medal.room_id)).or_else(|| id(u64::from(payload.room_id))),
                owner_id: id(medal.ruid),
                guard_level: Some(u64::from(medal.guard_level)),
                lit: Some(medal.is_lighted != 0),
                guard_icon: uinfo
                    .medal
                    .and_then(|medal| medal.guard_icon)
                    .and_then(|url| image(&url)),
            }),
        },
        action: Some(u64::from(payload.msg_type.max(1)).into()),
        source_room_id: id(u64::from(payload.room_id)),
        relation: payload.relation_tail.map(|relation| Relation {
            code: Some(u64::from(relation.tail_type)),
            icon: image(&relation.tail_icon),
            text: nonempty(relation.tail_guide_text),
        }),
    }
}

fn entry_effect(data: &Value) -> EntryEffect {
    let mut user = web_user(data, &data["privilege_type"]);
    let wealth = number(&data["wealthy_info"]["level"]);
    user.wealth_level = wealth.filter(|value| *value > 0).or(user.wealth_level);
    EntryEffect {
        user,
        message: text(&data["copy_writing_v2"]),
        text_color: text(&data["copy_color"]),
        name_color: text(&data["highlight_color"]),
        duration: number(&data["effective_time"]),
        background: crate::events::safe_image_url(&data["basemap_url"])
            .or_else(|| crate::events::safe_image_url(&data["web_basemap_url"])),
        animated_background: crate::events::safe_image_url(&data["web_dynamic_url_webp"]),
        business: number(&data["business"]),
        show_wealth_medal: wealth.is_some_and(|value| value > 0),
        show_avatar: flag(&data["show_avatar"]),
        effect_id: identifier(&data["id"]),
    }
}

pub(super) fn web_user(data: &Value, guard: &Value) -> User {
    let uinfo = &data["uinfo"];
    let fan = &data["fans_medal"];
    let user_medal = &uinfo["medal"];
    User {
        identity: identity::resolve_identity(
            number(&data["uid"]),
            identity::anonymous_info(uinfo).as_ref(),
        ),
        name: text(&data["uname"]).or_else(|| text(&uinfo["base"]["name"])),
        avatar: crate::events::safe_image_url(&data["face"])
            .or_else(|| crate::events::safe_image_url(&uinfo["base"]["face"])),
        guard_level: number(guard),
        wealth_level: number(&uinfo["wealth"]["level"]),
        medal: (fan.is_object() || user_medal.is_object()).then(|| Medal {
            level: number(&fan["medal_level"]).or_else(|| number(&user_medal["level"])),
            name: text(&fan["medal_name"]).or_else(|| text(&user_medal["name"])),
            room_id: identifier(&fan["anchor_roomid"]),
            owner_id: identifier(&fan["target_id"]).or_else(|| identifier(&user_medal["ruid"])),
            guard_level: number(&fan["guard_level"]).or_else(|| number(&user_medal["guard_level"])),
            lit: flag(&fan["is_lighted"]).or_else(|| flag(&user_medal["is_light"])),
            guard_icon: crate::events::safe_image_url(&user_medal["guard_icon"]),
        }),
    }
}

fn rank_entry(item: OnlineRankV3OnlineList) -> RankEntry {
    let uinfo = item.uinfo.unwrap_or_default();
    let name_color = uinfo.base.as_ref().map(|value| value.name_color);
    let profile_is_mystery = uinfo.base.as_ref().map(|value| value.is_mystery);
    let profile_guard_level = uinfo.guard.as_ref().map(|value| value.level);
    let base = uinfo.base.unwrap_or_default();
    RankEntry {
        user: User {
            identity: identity::resolve_identity(Some(item.uid), uinfo.anon.as_ref()),
            name: nonempty(item.uname).or_else(|| nonempty(base.name)),
            avatar: image(&item.face).or_else(|| image(&base.face)),
            guard_level: item.guard_level.or(profile_guard_level).map(u64::from),
            wealth_level: None,
            medal: None,
        },
        score: nonempty(item.score),
        rank: Some(u64::from(item.rank)),
        is_mystery: item.is_mystery,
        profile_is_mystery,
        name_color,
        profile_guard_level,
        guard_expiration: uinfo.guard.and_then(|guard| nonempty(guard.expired_str)),
    }
}

fn payload(value: &Value) -> &str {
    value["pb"].as_str().unwrap_or_default()
}

fn nanoseconds(value: &Value) -> Option<EventTime> {
    number(value)
        .filter(|value| *value > 0)
        .map(EventTime::nanoseconds)
}

pub(super) fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

pub(super) fn identifier(value: &Value) -> Option<String> {
    id(number(value)?)
}

fn id(value: u64) -> Option<String> {
    (value > 0).then(|| value.to_string())
}

fn flag(value: &Value) -> Option<bool> {
    value
        .as_bool()
        .or_else(|| number(value).map(|value| value != 0))
}

fn nonempty(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}

pub(super) fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub(super) fn image(value: &str) -> Option<String> {
    crate::events::safe_image_url(&Value::String(value.into()))
}
