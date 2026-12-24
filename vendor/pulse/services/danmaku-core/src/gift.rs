use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::{alphabet, Engine};
use prost::encoding::{decode_key, decode_varint, skip_field, DecodeContext, WireType};
use serde_json::{json, Map, Value};

const MAX_BASE64: usize = 256 * 1024;
const MAX_FIELDS: usize = 4096;
const MAX_GIFTS: usize = 128;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const GIFT_ITEM_TAG: u32 = 10;

const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GiftError;

impl fmt::Display for GiftError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("invalid-gift-packet")
    }
}

impl std::error::Error for GiftError {}

#[derive(Debug)]
pub struct GiftBatch {
    sender: Map<String, Value>,
    items: Vec<Map<String, Value>>,
    pub malformed_details: usize,
}

impl GiftBatch {
    /// Yields commands in wire order, expanding shared sender data one item at a time.
    pub fn into_commands(self) -> impl Iterator<Item = Value> {
        let Self { sender, items, .. } = self;
        items.into_iter().map(move |mut data| {
            data.extend(sender.clone());
            json!({ "cmd": "SEND_GIFT", "data": data })
        })
    }
}

/// Decodes Bilibili's SEND_GIFT_V2 schema. Corrupt supplemental details
/// are counted and omitted. They cannot erase an otherwise valid gift.
pub fn adapt_gift_v2(command: &Value) -> Result<GiftBatch, GiftError> {
    let payload = command
        .pointer("/data/pb")
        .and_then(Value::as_str)
        .filter(|raw| !raw.is_empty() && raw.len() <= MAX_BASE64)
        .ok_or(GiftError)?;
    let decoded = BASE64.decode(payload).map_err(|_| GiftError)?;
    let batch = Fields::parse(&decoded, true)?;
    let mut malformed_details = 0;

    let streamer = batch.detail(7, &mut malformed_details);
    let medal = batch.detail(8, &mut malformed_details);
    let blind = batch.detail(9, &mut malformed_details);
    let wealth = batch.detail(13, &mut malformed_details);
    let sender = object(json!({
        "uid": batch.id(1),
        "uname": batch.string(2),
        "face": batch.string(3),
        "guard_level": batch.number(5),
        "send_master": { "uid": streamer.id(1), "uname": streamer.string(2) },
        "medal_info": {
            "target_id": medal.id(1),
            "anchor_roomid": medal.id(4),
            "medal_level": medal.number(5),
            "medal_name": medal.string(6),
        },
        "blind_gift": {
            "original_gift_name": blind.string(3),
            "original_gift_price": blind.number(6),
        },
        "wealth_level": wealth.number(1),
    }));

    let mut items = Vec::with_capacity(batch.gifts.len());
    for payload in batch.gifts {
        let item = Fields::parse(payload, false)?;
        let recipient = item.detail(29, &mut malformed_details);
        let snapshot = item.detail(35, &mut malformed_details);
        items.push(object(json!({
            "giftId": item.id(1),
            "giftName": item.string(2),
            "num": item.number(3),
            "price": item.number(5),
            "total_coin": item.number(7),
            "coin_type": item.string(8),
            "timestamp": item.number(10),
            "action": item.string(18),
            "receive_user_info": { "uid": recipient.id(2), "uname": recipient.string(1) },
            "gift_info": { "img_basic": snapshot.string(1) },
        })));
    }

    Ok(GiftBatch {
        sender,
        items,
        malformed_details,
    })
}

#[derive(Clone, Copy)]
enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

#[derive(Default)]
struct Fields<'a> {
    fields: HashMap<u32, Field<'a>>,
    gifts: Vec<&'a [u8]>,
}

impl<'a> Fields<'a> {
    fn parse(mut cursor: &'a [u8], batch: bool) -> Result<Self, GiftError> {
        let mut output = Self::default();
        for _ in 0..MAX_FIELDS {
            if cursor.is_empty() {
                break;
            }
            let (tag, wire) = decode_key(&mut cursor).map_err(|_| GiftError)?;
            let value = match wire {
                WireType::Varint => {
                    Field::Varint(decode_varint(&mut cursor).map_err(|_| GiftError)?)
                }
                WireType::LengthDelimited => {
                    let len = decode_varint(&mut cursor).map_err(|_| GiftError)?;
                    let len = usize::try_from(len).map_err(|_| GiftError)?;
                    let (field, tail) = cursor.split_at_checked(len).ok_or(GiftError)?;
                    cursor = tail;
                    Field::Bytes(field)
                }
                WireType::SixtyFourBit | WireType::ThirtyTwoBit => {
                    skip_field(wire, tag, &mut cursor, DecodeContext::default())
                        .map_err(|_| GiftError)?;
                    Field::Fixed
                }
                WireType::StartGroup | WireType::EndGroup => return Err(GiftError),
            };
            if batch && tag == GIFT_ITEM_TAG && !matches!(value, Field::Fixed) {
                let Field::Bytes(item) = value else {
                    return Err(GiftError);
                };
                if output.gifts.len() == MAX_GIFTS {
                    return Err(GiftError);
                }
                output.gifts.push(item);
            } else if matches!(value, Field::Fixed) {
                // The previous reader ignored fixed-width fields. Keep any earlier
                // known value, while allowing a lone bad supplemental field to be reported.
                output.fields.entry(tag).or_insert(value);
            } else {
                output.fields.insert(tag, value);
            }
        }
        if !cursor.is_empty() || (batch && output.gifts.is_empty()) {
            return Err(GiftError);
        }
        Ok(output)
    }

    fn detail(&self, tag: u32, malformed: &mut usize) -> Self {
        match self.fields.get(&tag) {
            None => return Self::default(),
            Some(Field::Bytes(payload)) => {
                if let Ok(fields) = Self::parse(payload, false) {
                    return fields;
                }
            }
            _ => {}
        }
        *malformed += 1;
        Self::default()
    }

    fn string(&self, tag: u32) -> Option<Cow<'a, str>> {
        match self.fields.get(&tag) {
            Some(Field::Bytes(bytes)) => Some(String::from_utf8_lossy(bytes)),
            _ => None,
        }
    }

    fn id(&self, tag: u32) -> Option<String> {
        match self.fields.get(&tag) {
            Some(Field::Varint(value)) if *value != 0 => Some(value.to_string()),
            _ => None,
        }
    }

    fn number(&self, tag: u32) -> Option<u64> {
        match self.fields.get(&tag) {
            Some(Field::Varint(value)) if *value <= MAX_SAFE_INTEGER => Some(*value),
            _ => None,
        }
    }
}

/// Optional fields are absent in the command JSON. Preserve explicit zero, empty
/// string and the established empty supplemental objects.
fn object(value: Value) -> Map<String, Value> {
    let Value::Object(mut fields) = value else {
        unreachable!("constructed object")
    };
    fields.retain(|_, value| !value.is_null());
    for value in fields.values_mut() {
        if let Value::Object(nested) = value {
            nested.retain(|_, value| !value.is_null());
        }
    }
    fields
}
