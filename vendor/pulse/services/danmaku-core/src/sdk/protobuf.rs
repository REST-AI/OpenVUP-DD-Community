//! Bilibili payload tags for the four protobuf roots used by the chat SDK.
//! Field numbers and scalar widths checked against LAPLACE Chat SDK 1.0.1.
//! The Rust representation retains 64-bit integers at full precision.

use base64::engine::{general_purpose, DecodePaddingMode};
use base64::{alphabet, Engine};
use prost::Message;
use serde::{Deserialize, Serialize};

const MAX_BASE64_BYTES: usize = 256 * 1024;
const BASE64: general_purpose::GeneralPurpose = general_purpose::GeneralPurpose::new(
    &alphabet::STANDARD,
    general_purpose::GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PayloadError {
    Size,
    Base64,
    Protobuf,
}

impl std::fmt::Display for PayloadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Size => "protobuf payload missing or exceeds the size limit",
            Self::Base64 => "invalid base64 payload",
            Self::Protobuf => "invalid protobuf payload",
        })
    }
}

impl std::error::Error for PayloadError {}

/// Decodes the base64 envelope used in Bilibili JSON commands.
pub fn decode_base64<T: Message + Default>(input: &str) -> Result<T, PayloadError> {
    if input.is_empty() || input.len() > MAX_BASE64_BYTES {
        return Err(PayloadError::Size);
    }
    let bytes = BASE64.decode(input).map_err(|_| PayloadError::Base64)?;
    T::decode(bytes.as_slice()).map_err(|_| PayloadError::Protobuf)
}

mod decimal {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Input {
            Number(u64),
            String(String),
        }
        match Input::deserialize(deserializer)? {
            Input::Number(value) => Ok(value),
            Input::String(value) => value.parse().map_err(serde::de::Error::custom),
        }
    }
}
/// Bilibili wire payload: `UInfoAnon`.
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct UInfoAnon {
    #[prost(int32, tag = "1")]
    pub r#type: i32,
    #[prost(string, tag = "2")]
    pub anon_uid: String,
    #[prost(string, tag = "3")]
    pub anon_key_ver: String,
    #[prost(string, tag = "4")]
    pub uinfo_cipher: String,
    #[prost(bool, tag = "5")]
    pub masked: bool,
}

/// Bilibili wire payload: `SendGiftV2`.
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2 {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(string, tag = "2")]
    pub uname: String,
    #[prost(string, tag = "3")]
    pub face: String,
    #[prost(string, optional, tag = "4")]
    pub name_color: Option<String>,
    #[prost(int64, optional, tag = "5")]
    pub guard_level: Option<i64>,
    #[prost(int64, optional, tag = "6")]
    pub svga_block: Option<i64>,
    #[prost(message, optional, tag = "7")]
    pub send_master: Option<SendGiftV2SendMaster>,
    #[prost(message, optional, tag = "8")]
    pub medal_info: Option<SendGiftV2Medal>,
    #[prost(message, optional, tag = "9")]
    pub blind_gift: Option<SendGiftV2BlindGift>,
    #[prost(message, repeated, tag = "10")]
    pub gift_item: Vec<SendGiftV2GiftItem>,
    #[prost(bool, optional, tag = "11")]
    pub r#switch: Option<bool>,
    #[prost(int64, optional, tag = "12")]
    pub r#test: Option<i64>,
    #[prost(message, optional, tag = "13")]
    pub wealth: Option<SendGiftV2Wealth>,
    #[prost(message, optional, tag = "14")]
    pub group_medal: Option<SendGiftV2GroupMedal>,
    #[prost(message, optional, tag = "15")]
    pub sender_uinfo: Option<SendGiftV2UInfo>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2UInfo {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(message, optional, tag = "2")]
    pub base: Option<SendGiftV2UInfoBase>,
    #[prost(message, optional, tag = "3")]
    pub medal: Option<SendGiftV2UInfoMedal>,
    #[prost(message, optional, tag = "4")]
    pub wealth: Option<SendGiftV2Wealth>,
    #[prost(message, optional, tag = "9")]
    pub anon: Option<UInfoAnon>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2UInfoBase {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(string, tag = "2")]
    pub face: String,
    #[prost(int32, optional, tag = "3")]
    pub name_color: Option<i32>,
    #[prost(bool, optional, tag = "4")]
    pub is_mystery: Option<bool>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2UInfoMedal {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(int64, tag = "2")]
    pub level: i64,
    #[prost(int64, tag = "3")]
    pub color_start: i64,
    #[prost(int64, tag = "4")]
    pub color_end: i64,
    #[prost(int64, tag = "5")]
    pub color_border: i64,
    #[prost(int64, tag = "6")]
    pub color: i64,
    #[prost(int64, tag = "7")]
    pub id: i64,
    #[prost(int32, tag = "8")]
    pub typ: i32,
    #[prost(int64, tag = "9")]
    pub is_light: i64,
    #[prost(int64, tag = "10")]
    pub ruid: i64,
    #[prost(int64, tag = "11")]
    pub guard_level: i64,
    #[prost(int64, tag = "12")]
    pub score: i64,
    #[prost(string, optional, tag = "13")]
    pub guard_icon: Option<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2Wealth {
    #[prost(int64, tag = "1")]
    pub level: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2SendMaster {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(string, tag = "2")]
    pub uname: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2Medal {
    #[prost(uint64, tag = "1")]
    pub ruid: u64,
    #[prost(uint32, tag = "5")]
    pub level: u32,
    #[prost(string, tag = "6")]
    pub name: String,
    #[prost(uint32, tag = "11")]
    pub is_lighted: u32,
    #[prost(uint32, tag = "12")]
    pub guard_level: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2BlindGift {
    #[prost(int64, tag = "1")]
    pub blind_gift_config_id: i64,
    #[prost(int64, tag = "2")]
    pub original_gift_id: i64,
    #[prost(string, tag = "3")]
    pub original_gift_name: String,
    #[prost(int64, optional, tag = "4")]
    pub from: Option<i64>,
    #[prost(string, tag = "5")]
    pub gift_action: String,
    #[prost(int64, tag = "6")]
    pub original_gift_price: i64,
    #[prost(int64, optional, tag = "7")]
    pub gift_tip_price: Option<i64>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GiftItem {
    #[prost(uint32, tag = "1")]
    pub gift_id: u32,
    #[prost(string, tag = "2")]
    pub gift_name: String,
    #[prost(uint32, tag = "3")]
    pub num: u32,
    #[prost(uint64, tag = "4")]
    pub demarcation: u64,
    #[prost(uint64, tag = "5")]
    pub price: u64,
    #[prost(uint64, tag = "6")]
    pub discount_price: u64,
    #[prost(uint64, tag = "7")]
    pub total_coin: u64,
    #[prost(string, tag = "8")]
    pub coin_type: String,
    #[prost(string, tag = "9")]
    pub tid: String,
    #[prost(uint64, tag = "10")]
    pub timestamp: u64,
    #[prost(uint64, tag = "11")]
    pub super_batch_gift_num: u64,
    #[prost(string, tag = "12")]
    pub batch_combo_id: String,
    #[prost(uint64, tag = "13")]
    pub combo_resources_id: u64,
    #[prost(uint64, tag = "14")]
    pub combo_total_coin: u64,
    #[prost(uint64, tag = "15")]
    pub combo_stay_time: u64,
    #[prost(float, tag = "16")]
    pub magnification: f32,
    #[prost(bool, optional, tag = "17")]
    pub show_batch_combo_send: Option<bool>,
    #[prost(string, tag = "18")]
    pub action: String,
    #[prost(int64, optional, tag = "19")]
    pub effect_block: Option<i64>,
    #[prost(int64, optional, tag = "20")]
    pub is_special_batch: Option<i64>,
    #[prost(int64, optional, tag = "21")]
    pub float_sc_resource_id: Option<i64>,
    #[prost(string, optional, tag = "22")]
    pub tag_image: Option<String>,
    #[prost(int64, optional, tag = "23")]
    pub crit_prob: Option<i64>,
    #[prost(uint64, tag = "24")]
    pub rcost: u64,
    #[prost(int64, optional, tag = "25")]
    pub r#test: Option<i64>,
    #[prost(int64, optional, tag = "26")]
    pub face_effect_type: Option<i64>,
    #[prost(int64, optional, tag = "27")]
    pub face_effect_id: Option<i64>,
    #[prost(bool, optional, tag = "28")]
    pub is_naming: Option<bool>,
    #[prost(message, optional, tag = "29")]
    pub receive_user_info: Option<SendGiftV2GiftItemReceiveUserInfo>,
    #[prost(bool, optional, tag = "30")]
    pub is_join_receiver: Option<bool>,
    #[prost(message, optional, tag = "31")]
    pub bag_gift: Option<SendGiftV2GiftItemBagGiftInfo>,
    #[prost(int64, repeated, tag = "32")]
    pub gift_tag: Vec<i64>,
    #[prost(message, optional, tag = "33")]
    pub receiver_uinfo: Option<SendGiftV2UInfo>,
    #[prost(message, optional, tag = "34")]
    pub face_effect_v2: Option<SendGiftV2GiftItemFaceEffectV2>,
    #[prost(message, optional, tag = "35")]
    pub gift_info: Option<SendGiftV2GiftItemGiftMaterialSnapShot>,
    #[prost(int64, optional, tag = "36")]
    pub gift_tip_price: Option<i64>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GiftItemReceiveUserInfo {
    #[prost(string, tag = "1")]
    pub uname: String,
    #[prost(uint64, tag = "2")]
    pub uid: u64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GiftItemBagGiftInfo {
    #[prost(int32, tag = "1")]
    pub show_price: i32,
    #[prost(int64, tag = "2")]
    pub price_for_show: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GiftItemFaceEffectV2 {
    #[prost(int64, tag = "1")]
    pub id: i64,
    #[prost(int64, tag = "2")]
    pub r#type: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GiftItemGiftMaterialSnapShot {
    #[prost(string, tag = "1")]
    pub img_basic: String,
    #[prost(string, tag = "2")]
    pub webp: String,
    #[prost(int64, tag = "3")]
    pub effect_id: i64,
    #[prost(int64, tag = "4")]
    pub has_imaged_gift: i64,
    #[prost(string, optional, tag = "5")]
    pub gif: Option<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct SendGiftV2GroupMedal {
    #[prost(int64, tag = "1")]
    pub medal_id: i64,
    #[prost(string, tag = "2")]
    pub name: String,
    #[prost(int64, tag = "3")]
    pub is_lighted: i64,
}

/// Bilibili wire payload: `InteractWordV2`.
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2 {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(string, tag = "2")]
    pub username: String,
    #[prost(uint32, tag = "5")]
    pub msg_type: u32,
    #[prost(uint32, tag = "6")]
    pub room_id: u32,
    #[prost(uint32, tag = "7")]
    pub timestamp: u32,
    #[prost(uint64, tag = "8")]
    pub timestamp_ms: u64,
    #[prost(message, optional, tag = "9")]
    pub medal: Option<InteractWordV2Medal>,
    #[serde(with = "decimal")]
    #[prost(uint64, tag = "15")]
    pub trigger_time: u64,
    #[prost(uint32, tag = "16")]
    pub guard_type: u32,
    #[prost(int32, tag = "17")]
    pub f17: i32,
    #[prost(message, optional, tag = "22")]
    pub uinfo: Option<InteractWordV2UInfo>,
    #[prost(message, optional, tag = "23")]
    pub relation_tail: Option<InteractWordV2RelationTail>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2Medal {
    #[prost(uint64, tag = "1")]
    pub ruid: u64,
    #[prost(uint32, tag = "2")]
    pub level: u32,
    #[prost(string, tag = "3")]
    pub name: String,
    #[prost(int32, tag = "4")]
    pub f4: i32,
    #[prost(int32, tag = "5")]
    pub f5: i32,
    #[prost(int32, tag = "6")]
    pub f6: i32,
    #[prost(int32, tag = "7")]
    pub f7: i32,
    #[prost(uint32, tag = "8")]
    pub is_lighted: u32,
    #[prost(uint32, tag = "9")]
    pub guard_level: u32,
    #[prost(uint32, tag = "12")]
    pub room_id: u32,
    #[prost(int32, tag = "13")]
    pub f13: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2UInfo {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(message, optional, tag = "2")]
    pub base: Option<InteractWordV2UInfoBase>,
    #[prost(message, optional, tag = "3")]
    pub medal: Option<InteractWordV2UInfoMedal>,
    #[prost(message, optional, tag = "4")]
    pub wealth: Option<InteractWordV2UInfoWealth>,
    #[prost(message, optional, tag = "6")]
    pub f6: Option<InteractWordV2UInfoMessage6>,
    #[prost(message, optional, tag = "9")]
    pub anon: Option<UInfoAnon>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2UInfoBase {
    #[prost(string, tag = "1")]
    pub username: String,
    #[prost(string, tag = "2")]
    pub avatar: String,
    #[prost(string, tag = "3")]
    pub f3: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2UInfoMedal {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(uint32, tag = "2")]
    pub level: u32,
    #[prost(int32, tag = "3")]
    pub color_start: i32,
    #[prost(int32, tag = "4")]
    pub color_end: i32,
    #[prost(int32, tag = "5")]
    pub color_border: i32,
    #[prost(int32, tag = "6")]
    pub color: i32,
    #[prost(int32, tag = "7")]
    pub id: i32,
    #[prost(int32, tag = "9")]
    pub f9: i32,
    #[prost(uint64, tag = "10")]
    pub ruid: u64,
    #[prost(int32, tag = "11")]
    pub f11: i32,
    #[prost(int32, tag = "12")]
    pub f12: i32,
    #[prost(string, optional, tag = "13")]
    pub guard_icon: Option<String>,
    #[prost(uint32, tag = "15")]
    pub v2_medal_color_start: u32,
    #[prost(uint32, tag = "16")]
    pub v2_medal_color_end: u32,
    #[prost(uint32, tag = "17")]
    pub v2_medal_color_border: u32,
    #[prost(uint32, tag = "18")]
    pub v2_medal_text: u32,
    #[prost(uint32, tag = "19")]
    pub v2_medal_level: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2UInfoWealth {
    #[prost(uint32, tag = "1")]
    pub level: u32,
    #[prost(string, optional, tag = "2")]
    pub icon: Option<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2UInfoMessage6 {
    #[prost(int32, tag = "1")]
    pub f1: i32,
    #[prost(string, tag = "2")]
    pub f2: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct InteractWordV2RelationTail {
    #[prost(string, tag = "1")]
    pub tail_icon: String,
    #[prost(string, tag = "2")]
    pub tail_guide_text: String,
    #[prost(uint32, tag = "3")]
    pub tail_type: u32,
}

/// Bilibili wire payload: `OnlineRankV3`.
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct OnlineRankV3 {
    #[prost(string, tag = "1")]
    pub rank_type: String,
    #[prost(message, repeated, tag = "3")]
    pub online_list: Vec<OnlineRankV3OnlineList>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct OnlineRankV3OnlineList {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(string, tag = "2")]
    pub face: String,
    #[prost(string, tag = "3")]
    pub score: String,
    #[prost(string, tag = "4")]
    pub uname: String,
    #[prost(uint32, tag = "5")]
    pub rank: u32,
    #[prost(uint32, optional, tag = "6")]
    pub guard_level: Option<u32>,
    #[prost(bool, optional, tag = "7")]
    pub is_mystery: Option<bool>,
    #[prost(message, optional, tag = "8")]
    pub uinfo: Option<OnlineRankV3OnlineListUInfo>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct OnlineRankV3OnlineListUInfo {
    #[prost(uint64, tag = "1")]
    pub uid: u64,
    #[prost(message, optional, tag = "2")]
    pub base: Option<OnlineRankV3OnlineListUInfoBase>,
    #[prost(message, optional, tag = "6")]
    pub guard: Option<OnlineRankV3OnlineListUInfoGuard>,
    #[prost(message, optional, tag = "9")]
    pub anon: Option<UInfoAnon>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct OnlineRankV3OnlineListUInfoBase {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(string, tag = "2")]
    pub face: String,
    #[prost(uint32, tag = "3")]
    pub name_color: u32,
    #[prost(bool, tag = "4")]
    pub is_mystery: bool,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(default)]
pub struct OnlineRankV3OnlineListUInfoGuard {
    #[prost(uint32, tag = "1")]
    pub level: u32,
    #[prost(string, tag = "2")]
    pub expired_str: String,
}
