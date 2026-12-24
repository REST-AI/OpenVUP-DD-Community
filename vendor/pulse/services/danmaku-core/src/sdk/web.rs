use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Value};

use crate::events::{self, BusinessEvent};
use crate::wire::{bounded_json, is_whitelisted_command};

use super::identity::{self, Identity};
use super::protobuf::{self, PayloadError, SendGiftV2, SendGiftV2GiftItem};
use super::room::{identifier, number, text};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebBusinessEvent {
    pub room_id: String,
    pub room_index: Option<usize>,
    pub received_at: u64,
    pub compatibility_id: Option<String>,
    #[serde(flatten)]
    pub projection: Option<BusinessEvent>,
    pub details: WebDetails,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "kebab-case")]
pub enum WebDetails {
    Message(Box<ChatDetails>),
    EffectMessage(Box<EffectDetails>),
    Gift(Box<GiftDetails>),
    GiftV2(Box<GiftV2Details>),
    Superchat(Box<ScDetails>),
    Toast(Box<ToastDetails>),
    SuperchatDelete { ids: Vec<String> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDetails {
    pub identity: Identity,
    pub user_name: Option<String>,
    pub text: Option<String>,
    pub avatar: Option<String>,
    pub message_id: Option<String>,
    pub sign: Option<String>,
    pub name_color: Option<String>,
    pub user_type: Option<u64>,
    pub phone_verified: Option<bool>,
    pub user_level: Option<u64>,
    pub user_level_border: Option<u64>,
    pub rank: Option<u64>,
    pub guard_level: Option<u64>,
    pub guard_leader: Option<bool>,
    pub send_type: Option<u64>,
    pub wealth_level: Option<u64>,
    pub mirrored: bool,
    pub platform_time_ms: Option<u64>,
    pub medal: Option<MedalDetails>,
    pub emote: Option<Emote>,
    pub emotes: BTreeMap<String, Emote>,
    pub reply_id: Option<String>,
    pub reply_name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MedalDetails {
    pub name: Option<String>,
    pub level: Option<u64>,
    pub owner_id: Option<String>,
    pub room_id: Option<String>,
    pub guard_level: Option<u64>,
    pub medal_type: Option<u64>,
    pub special_guard_level: Option<u8>,
    pub lit: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Emote {
    pub url: String,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub unique: Option<String>,
    pub bulge_display: Option<u64>,
    pub in_player_area: Option<bool>,
    pub is_dynamic: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectDetails {
    pub sender: Identity,
    pub message_id: Option<String>,
    pub time_ms: Option<u64>,
    pub quantity: Option<String>,
    pub display_text: String,
    pub medal: Option<MedalDetails>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GiftDetails {
    pub sender: Identity,
    pub sender_name: Option<String>,
    pub sender_avatar: Option<String>,
    pub medal: Option<MedalDetails>,
    pub transaction_id: Option<String>,
    pub combo_id: Option<String>,
    pub combo_total_milli_yuan: Option<u64>,
    pub total_milli_yuan: Option<u64>,
    pub duration_hint_seconds: Option<u32>,
    pub gift_type: Option<u64>,
    pub blind_gift: Option<Value>,
    pub icon: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GiftV2Details {
    pub sender: Identity,
    pub sender_name: Option<String>,
    pub sender_avatar: Option<String>,
    pub master: Option<protobuf::SendGiftV2SendMaster>,
    pub wealth_level: Option<i64>,
    pub guard_level: Option<i64>,
    pub medal: Option<protobuf::SendGiftV2Medal>,
    pub blind_gift: Option<protobuf::SendGiftV2BlindGift>,
    pub item: SendGiftV2GiftItem,
    pub duration_hint_seconds: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScDetails {
    pub sender: Identity,
    pub medal: Option<MedalDetails>,
    pub sc_id: Option<String>,
    pub platform_time_seconds: Option<u64>,
    pub translation: Option<String>,
    pub translation_mark: Option<u64>,
    pub font_color: Option<String>,
    pub background_image: Option<String>,
    #[serde(skip_serializing)]
    pub display_token: Option<String>,
    pub rate: Option<f64>,
    pub gift_name: Option<String>,
    pub gift_count: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastDetails {
    pub sender: Identity,
    pub sender_name: Option<String>,
    pub sender_avatar: Option<String>,
    pub message: Option<String>,
    pub color: Option<String>,
    pub effect_id: Option<String>,
    pub gift_id: Option<String>,
    pub role: Option<String>,
    pub room_guard_count: Option<u64>,
    pub duration_hint_seconds: Option<u32>,
}

/// Source-rich web events. The optional reader projection applies the desktop's validation rules.
pub fn parse_web_business(
    command: &Value,
    room: &str,
    received_at: u64,
) -> Option<WebBusinessEvent> {
    let name = command["cmd"].as_str()?;
    if !is_whitelisted_command(name) {
        return None;
    }
    let data = &command["data"];
    let projection = events::normalize(command, received_at);
    let (details, compatibility_id) = match name.split(':').next()? {
        "DANMU_MSG" | "DANMU_MSG_MIRROR" => {
            let details = chat(command)?;
            let sender = identity_key(&details.identity).or_else(|| details.user_name.clone());
            let key = numeric_compat(&command["info"][0][4])
                .zip(sender)
                .map(|(time, sender)| format!("{time}:{room}:{sender}"));
            (WebDetails::Message(Box::new(details)), key)
        }
        "EFFECT_DANMAKU_MSG" => {
            let details = effect(command)?;
            let key = numeric_compat(&command["send_time"])
                .zip(details.message_id.as_ref())
                .map(|(time, id)| format!("{time}:{room}:{id}"));
            (WebDetails::EffectMessage(Box::new(details)), key)
        }
        "SEND_GIFT" if data.is_object() => {
            let details = gift(data);
            let key = numeric_compat(&data["timestamp"])
                .zip(details.combo_id.as_ref())
                .zip(numeric_compat(&data["giftId"]))
                .zip(details.combo_total_milli_yuan)
                .map(|(((time, combo), id), total)| gift_key(&time, room, combo, &id, total));
            (WebDetails::Gift(Box::new(details)), key)
        }
        "SUPER_CHAT_MESSAGE" if data.is_object() => {
            let details = sc(data);
            let key = numeric_compat(&data["ts"])
                .zip(numeric_compat(&data["id"]))
                .map(|(time, id)| format!("{time}:{room}:{id}"));
            (WebDetails::Superchat(Box::new(details)), key)
        }
        "SUPER_CHAT_MESSAGE_DELETE" => {
            let ids = data["ids"]
                .as_array()?
                .iter()
                .filter_map(identifier)
                .collect();
            (
                WebDetails::SuperchatDelete { ids },
                Some(format!("{received_at}:{room}:0:superchat-delete")),
            )
        }
        "USER_TOAST_MSG" | "USER_TOAST_MSG_V2" | "GUARD_BUY" if data.is_object() => {
            let (details, key) = toast(name, data, room);
            (WebDetails::Toast(Box::new(details)), key)
        }
        _ => return None,
    };
    Some(WebBusinessEvent {
        room_id: room.to_owned(),
        room_index: None,
        received_at,
        compatibility_id,
        projection,
        details,
    })
}

pub(super) fn parse_gift_batch(
    data: &Value,
    room: &str,
    received_at: u64,
) -> Result<Vec<WebBusinessEvent>, PayloadError> {
    let batch: SendGiftV2 = protobuf::decode_base64(data["pb"].as_str().unwrap_or_default())?;
    if batch.gift_item.len() > 128 {
        return Err(PayloadError::Size);
    }
    let sender = batch.sender_uinfo.as_ref();
    let sender_uid = sender
        .map(|sender| sender.uid)
        .filter(|uid| *uid > 0)
        .unwrap_or(batch.uid);
    let identity = identity::resolve_identity(
        Some(sender_uid),
        sender.and_then(|sender| sender.anon.as_ref()),
    );
    let base = sender.and_then(|sender| sender.base.as_ref());
    let name = base
        .and_then(|base| present(&base.name))
        .or_else(|| present(&batch.uname));
    let avatar = base
        .and_then(|base| super::room::image(&base.face))
        .or_else(|| super::room::image(&batch.face));
    let legacy = crate::gift::adapt_gift_v2(&json!({ "data": data }))
        .ok()
        .map(|batch| batch.into_commands().collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(batch
        .gift_item
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let time = item.timestamp.to_string();
            let total = if item.combo_total_coin > 0 {
                item.combo_total_coin
            } else {
                item.total_coin
            };
            let combo = if item.batch_combo_id.is_empty() {
                time.as_str()
            } else {
                short_combo(&item.batch_combo_id)
            };
            let compatibility_id = gift_key(&time, room, combo, &item.gift_id.to_string(), total);
            let projection = legacy
                .get(index)
                .and_then(|command| events::normalize(command, received_at));
            let duration_hint_seconds = duration_hint(item.total_coin);
            WebBusinessEvent {
                room_id: room.to_owned(),
                room_index: None,
                received_at,
                compatibility_id: Some(compatibility_id),
                projection,
                details: WebDetails::GiftV2(Box::new(GiftV2Details {
                    sender: identity.clone(),
                    sender_name: name.clone(),
                    sender_avatar: avatar.clone(),
                    master: batch.send_master.clone(),
                    wealth_level: batch.wealth.as_ref().map(|wealth| wealth.level),
                    guard_level: batch.guard_level,
                    medal: batch.medal_info.clone(),
                    blind_gift: batch.blind_gift.clone(),
                    item,
                    duration_hint_seconds,
                })),
            }
        })
        .collect())
}

fn chat(command: &Value) -> Option<ChatDetails> {
    let info = &command["info"];
    info.as_array()?;
    let meta = &info[0];
    let user = &meta[15]["user"];
    let raw = &meta[15]["extra"];
    let extra = raw
        .as_str()
        .and_then(|text| bounded_json(text.as_bytes(), 32 * 1024, 16))
        .or_else(|| raw.is_object().then(|| raw.clone()))
        .unwrap_or_default();
    let med = &user["medal"];
    let wearer = &info[2];
    let has_reply = flag(&extra["show_reply"]) == Some(true);
    let emotes = extra["emots"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, value)| Some((name.clone(), emote(value)?)))
        .collect();
    Some(ChatDetails {
        identity: source_user(&wearer[0], user),
        user_name: text(&wearer[1]),
        text: text(&info[1]),
        avatar: events::safe_image_url(&user["base"]["face"]),
        message_id: text(&extra["id_str"]),
        sign: text(&info[9]["ct"]),
        name_color: text(&wearer[7]),
        user_type: number(&wearer[2]),
        phone_verified: flag(&wearer[6]),
        user_level: number(&info[4][0]),
        user_level_border: number(&info[4][2]),
        rank: number(&info[4][4]),
        guard_level: number(&info[7]),
        guard_leader: flag(&user["guard_leader"]["is_guard_leader"]),
        send_type: number(&meta[9]),
        wealth_level: number(&info[16][0]),
        mirrored: command["cmd"] == "DANMU_MSG_MIRROR" || flag(&extra["is_mirror"]) == Some(true),
        platform_time_ms: number(&meta[4]),
        medal: medal(med, &Value::Null, identifier(&info[3][3])),
        emote: emote(&meta[13]),
        emotes,
        reply_id: has_reply.then(|| identifier(&extra["reply_mid"])).flatten(),
        reply_name: has_reply.then(|| text(&extra["reply_uname"])).flatten(),
    })
}

fn effect(command: &Value) -> Option<EffectDetails> {
    let sender = &command["data"]["sender_uinfo"];
    let goods = &command["data"]["goods_info"];
    goods.as_object()?;
    let quantity =
        text(&goods["num"]).or_else(|| number(&goods["num"]).map(|number| number.to_string()));
    // The original quantity is useful when the platform sends a nonnumeric suffix.
    let display_text = [
        text(&goods["action"]),
        text(&goods["name"]),
        quantity.clone(),
        text(&goods["prefix"]),
        text(&goods["text"]),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ");
    Some(EffectDetails {
        sender: source_user(&sender["uid"], sender),
        message_id: text(&command["msg_id"]).or_else(|| identifier(&command["msg_id"])),
        time_ms: number(&command["send_time"]),
        quantity,
        display_text,
        medal: medal(&sender["medal"], &Value::Null, None),
    })
}

fn gift(data: &Value) -> GiftDetails {
    let user = &data["sender_uinfo"];
    let base = &user["base"];
    let total = number(&data["total_coin"]);
    GiftDetails {
        sender: source_user(
            if number(&user["uid"]).unwrap_or_default() > 0 {
                &user["uid"]
            } else {
                &data["uid"]
            },
            user,
        ),
        sender_name: text(&base["name"]).or_else(|| text(&data["uname"])),
        sender_avatar: events::safe_image_url(&base["face"])
            .or_else(|| events::safe_image_url(&data["face"])),
        medal: medal(&user["medal"], &data["medal_info"], None),
        transaction_id: text(&data["tid"]),
        combo_id: data["batch_combo_id"]
            .as_str()
            .map(|value| short_combo(value).to_owned()),
        combo_total_milli_yuan: number(&data["combo_total_coin"]),
        total_milli_yuan: total,
        duration_hint_seconds: total.map(duration_hint),
        gift_type: number(&data["giftType"]),
        blind_gift: data["blind_gift"]
            .as_object()
            .map(|value| Value::Object(value.clone())),
        icon: ["webp", "gif", "img_basic"]
            .into_iter()
            .find_map(|key| events::safe_image_url(&data["gift_info"][key])),
    }
}

fn sc(data: &Value) -> ScDetails {
    let info = &data["uinfo"];
    let mut medal = medal(&info["medal"], &data["medal_info"], None);
    let group = &data["group_medal"];
    if group.is_object() {
        let group_name = text(&group["name"]);
        let group_lit = flag(&group["is_lighted"]);
        let group_type = identifier(&group["medal_id"]).is_some()
            && group_name.is_some()
            && group_lit == Some(true);
        let fields = medal.get_or_insert_with(|| MedalDetails {
            name: None,
            level: None,
            owner_id: None,
            room_id: None,
            guard_level: None,
            medal_type: None,
            special_guard_level: None,
            lit: None,
        });
        if fields.name.is_none() {
            fields.name = group_name;
        }
        if fields.lit != Some(true) {
            fields.lit = group_lit.or(fields.lit);
        }
        if group_type {
            fields.medal_type = Some(1);
        }
    }
    ScDetails {
        sender: source_user(&data["uid"], info),
        medal,
        sc_id: identifier(&data["id"]),
        platform_time_seconds: number(&data["ts"]),
        translation: text(&data["message_trans"]),
        translation_mark: number(&data["trans_mark"]),
        font_color: text(&data["message_font_color"]),
        background_image: events::safe_image_url(&data["background_image"]),
        display_token: text(&data["token"]),
        rate: data["rate"].as_f64(),
        gift_name: text(&data["gift"]["gift_name"]),
        gift_count: number(&data["gift"]["num"]),
    }
}

fn toast(command: &str, data: &Value, room: &str) -> (ToastDetails, Option<String>) {
    let v2 = command == "USER_TOAST_MSG_V2";
    let guard = if v2 { &data["guard_info"] } else { data };
    let pay = if v2 { &data["pay_info"] } else { data };
    let sender = if v2 { &data["sender_uinfo"] } else { data };
    let sender_name = if v2 {
        text(&sender["base"]["name"])
    } else {
        text(&sender["username"])
    };
    let price = number(&pay["price"]);
    let key = if command == "GUARD_BUY" {
        None
    } else {
        numeric_compat(&guard["start_time"])
            .zip(sender_name.as_ref())
            .zip(numeric_compat(&pay["price"]))
            .map(|((time, name), price)| format!("{time}:{room}:{name}:{price}"))
    };
    let effect_id = if v2 {
        let key = if flag(&data["option"]["is_group"]) == Some(true) {
            "room_group_effect_id"
        } else {
            "room_effect_id"
        };
        identifier(&data["effect_info"][key])
    } else {
        identifier(&data["room_effect_id"])
    };
    (
        ToastDetails {
            sender: source_user(&sender["uid"], sender),
            sender_name,
            sender_avatar: events::safe_image_url(&sender["base"]["face"]),
            message: text(&data["toast_msg"]),
            color: text(if v2 {
                &data["option"]["color"]
            } else {
                &data["color"]
            }),
            effect_id,
            gift_id: identifier(if v2 {
                &data["gift_info"]["gift_id"]
            } else {
                &data["gift_id"]
            }),
            role: text(&guard["role_name"]),
            room_guard_count: number(if v2 {
                &guard["room_guard_count"]
            } else {
                &data["target_guard_count"]
            }),
            duration_hint_seconds: price.map(duration_hint),
        },
        key,
    )
}

pub(super) fn duration_hint(milli_yuan: u64) -> u32 {
    match milli_yuan {
        0 => 30,
        1..=999 => 4,
        1_000..=4_999 => 6,
        5_000..=9_999 => 10,
        10_000..=14_999 => 20,
        15_000..=29_999 => 30,
        30_000..=49_999 => 60,
        50_000..=99_999 => 120,
        100_000..=499_999 => 300,
        500_000..=999_999 => 1_800,
        1_000_000..=1_999_999 => 3_600,
        2_000_000..=4_999_999 => 7_200,
        5_000_000..=9_999_999 => 10_800,
        10_000_000..=19_999_999 => 14_400,
        _ => 18_000,
    }
}

fn medal(user: &Value, legacy: &Value, room: Option<String>) -> Option<MedalDetails> {
    (user.is_object() || legacy.is_object()).then(|| MedalDetails {
        name: text(&user["name"]).or_else(|| text(&legacy["medal_name"])),
        level: number(&user["level"]).or_else(|| number(&legacy["medal_level"])),
        owner_id: identifier(&user["ruid"]).or_else(|| identifier(&legacy["target_id"])),
        room_id: room.or_else(|| identifier(&legacy["anchor_roomid"])),
        guard_level: number(&user["guard_level"]).or_else(|| number(&legacy["guard_level"])),
        medal_type: number(&user["typ"]),
        special_guard_level: guard_perk(user["guard_icon"].as_str().unwrap_or_default()),
        lit: flag(&user["is_light"]).or_else(|| flag(&legacy["is_lighted"])),
    })
}

pub(super) fn guard_perk(url: &str) -> Option<u8> {
    [
        "fd26e0053f3d24672ffdabcb1f6d2545e26b1e33.png",
        "7cb7dfb5a2e652eb939585ddfd269238868cc5de.png",
        "ffcd832b5d7b84ea851cb8156ec0a71940439511.png",
    ]
    .into_iter()
    .any(|name| url.rsplit('/').next() == Some(name))
    .then_some(2)
}

fn emote(value: &Value) -> Option<Emote> {
    Some(Emote {
        url: events::safe_image_url(&value["url"])?,
        width: number(&value["width"]),
        height: number(&value["height"]),
        unique: text(&value["emoticon_unique"]),
        bulge_display: number(&value["bulge_display"]),
        in_player_area: flag(&value["in_player_area"]),
        is_dynamic: flag(&value["is_dynamic"]),
    })
}

fn source_user(uid: &Value, user: &Value) -> Identity {
    identity::resolve_identity(number(uid), identity::anonymous_info(user).as_ref())
}

pub(super) fn identity_key(identity: &Identity) -> Option<String> {
    match identity {
        Identity::Bilibili(id) => id.parse::<u64>().ok().map(|id| js(id as f64)),
        Identity::Anonymous(id) => Some(id.to_string()),
        _ => None,
    }
}

pub(super) fn numeric_compat(value: &Value) -> Option<String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .map(js)
        .or_else(|| text(value))
}

pub(super) fn short_combo(value: &str) -> &str {
    value.rsplit(':').next().unwrap_or_default()
}

pub(super) fn gift_key(time: &str, room: &str, combo: &str, id: &str, milli_yuan: u64) -> String {
    let total = js(milli_yuan as f64 / 1000.0);
    format!("{time}:{room}:{combo}:{id}:{total}")
}

fn js(value: f64) -> String {
    ryu_js::Buffer::new().format_finite(value).to_owned()
}

fn flag(value: &Value) -> Option<bool> {
    value
        .as_bool()
        .or_else(|| number(value).map(|value| value != 0))
}

fn present(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_owned())
}
