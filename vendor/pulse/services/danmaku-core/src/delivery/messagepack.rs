use std::io::{Cursor, Read};

use rmpv::Value as Pack;
use serde_json::{Map, Number, Value};

use super::{Failure, Result};

const INVALID: Failure = Failure("consumer-messagepack-invalid");

pub(super) fn as_pack(value: &Value) -> Pack {
    match value {
        Value::Null => Pack::Nil,
        Value::Bool(value) => Pack::Boolean(*value),
        Value::Number(value) => {
            if let Some(number) = value.as_u64() {
                number.into()
            } else if let Some(number) = value.as_i64() {
                number.into()
            } else {
                Pack::F64(value.as_f64().expect("JSON number"))
            }
        }
        Value::String(value) => value.as_str().into(),
        Value::Array(items) => Pack::Array(items.iter().map(as_pack).collect()),
        Value::Object(items) => Pack::Map(
            items
                .iter()
                .map(|(key, value)| (key.as_str().into(), as_pack(value)))
                .collect(),
        ),
    }
}

fn as_json(value: Pack) -> Result<Value> {
    Ok(match value {
        Pack::Nil => Value::Null,
        Pack::Boolean(value) => value.into(),
        Pack::Integer(value) => value
            .as_u64()
            .map(Number::from)
            .or_else(|| value.as_i64().map(Number::from))
            .ok_or(INVALID)?
            .into(),
        Pack::F32(value) => Number::from_f64(f64::from(value)).ok_or(INVALID)?.into(),
        Pack::F64(value) => Number::from_f64(value).ok_or(INVALID)?.into(),
        Pack::String(text) => text.into_str().ok_or(INVALID)?.into(),
        Pack::Array(items) => Value::Array(items.into_iter().map(as_json).collect::<Result<_>>()?),
        Pack::Map(items) => {
            let mut map = Map::new();
            for (key, value) in items {
                let Pack::String(text) = key else {
                    return Err(INVALID);
                };
                let key = text.into_str().ok_or(INVALID)?;
                if map.insert(key, as_json(value)?).is_some() {
                    return Err(INVALID);
                }
            }
            Value::Object(map)
        }

        _ => return Err(INVALID),
    })
}

pub(super) fn encode(value: &Pack) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    rmpv::encode::write_value(&mut bytes, value).map_err(|_| INVALID)?;
    Ok(bytes)
}

pub(super) fn pack(value: &Value) -> Result<Vec<u8>> {
    encode(&as_pack(value))
}

pub(super) fn unpack(bytes: &[u8], max_array: usize) -> Result<Value> {
    // Declared lengths are checked before rmpv can allocate a container.
    let mut input = Cursor::new(bytes);
    validate(&mut input, max_array, 0)?;
    if input.position() != bytes.len() as u64 {
        return Err(INVALID);
    }
    input.set_position(0);
    as_json(rmpv::decode::read_value_with_max_depth(&mut input, 128).map_err(|_| INVALID)?)
}

fn read<const N: usize>(input: &mut Cursor<&[u8]>) -> Result<[u8; N]> {
    let mut bytes = [0; N];
    input.read_exact(&mut bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}

fn size(input: &mut Cursor<&[u8]>, marker: u8) -> Result<usize> {
    Ok(match marker {
        0xc4 | 0xd9 => read::<1>(input)?[0] as usize,
        0xc5 | 0xda | 0xdc | 0xde => u16::from_be_bytes(read(input)?) as usize,
        _ => u32::from_be_bytes(read(input)?) as usize,
    })
}

fn validate(input: &mut Cursor<&[u8]>, max_array: usize, depth: usize) -> Result<()> {
    if depth >= 64 {
        return Err(INVALID);
    }
    let marker = read::<1>(input)?[0];
    let (bytes, elements) = match marker {
        0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => (0, 0),
        0xcc | 0xd0 => (1, 0),
        0xcd | 0xd1 => (2, 0),
        0xca | 0xce | 0xd2 => (4, 0),
        0xcb | 0xcf | 0xd3 => (8, 0),
        0xa0..=0xbf => ((marker & 0x1f) as usize, 0),
        0xc4..=0xc6 | 0xd9..=0xdb => {
            let length = size(input, marker)?;
            let limit = if marker <= 0xc6 { 4 } else { 2 } * 1024 * 1024;
            if length > limit {
                return Err(INVALID);
            }
            (length, 0)
        }
        0x90..=0x9f | 0xdc | 0xdd => {
            let length = if marker <= 0x9f {
                (marker & 0xf) as usize
            } else {
                size(input, marker)?
            };
            if length > max_array {
                return Err(INVALID);
            }
            (0, length)
        }
        0x80..=0x8f | 0xde | 0xdf => {
            let length = if marker <= 0x8f {
                (marker & 0xf) as usize
            } else {
                size(input, marker)?
            };
            if length > 10_000 {
                return Err(INVALID);
            }
            (0, length * 2)
        }
        _ => return Err(INVALID),
    };
    let after = input.position().checked_add(bytes as u64).ok_or(INVALID)?;
    if after + elements as u64 > input.get_ref().len() as u64 {
        return Err(INVALID);
    }
    input.set_position(after);
    for _ in 0..elements {
        validate(input, max_array, depth + 1)?;
    }
    Ok(())
}
