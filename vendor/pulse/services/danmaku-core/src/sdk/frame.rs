use serde::Serialize;
use serde_json::Value;

use crate::wire::{self, BrotliDecoder, Message, WireError};

use super::{
    parse_open_platform, parse_room_event, parse_web_business, protobuf::PayloadError,
    web::parse_gift_batch, OpenEvent, OpenEventKind, RoomEvent, WebBusinessEvent, WebDetails,
};

#[derive(Clone, Copy, Debug)]
pub enum Protocol {
    Web,
    OpenPlatform,
}

/// Caller-supplied metadata. Streamer identity must come from an authorized room binding.
#[derive(Clone, Copy, Debug)]
pub struct EventContext<'a> {
    pub room_id: &'a str,
    pub received_at: u64,
    pub room_index: Option<usize>,
    pub streamer_uid: Option<u64>,
}

impl<'a> EventContext<'a> {
    pub fn new(room_id: &'a str, received_at: u64) -> Self {
        Self {
            room_id,
            received_at,
            room_index: None,
            streamer_uid: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "category", content = "event", rename_all = "kebab-case")]
#[non_exhaustive]
pub enum Event {
    Business(Box<WebBusinessEvent>),
    Room(Box<RoomEvent>),
    OpenPlatform(Box<OpenEvent>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommandError {
    Json,
    Protobuf(PayloadError),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub name: String,
    pub kind: &'static str,
    pub wire_json: String,
    pub events: Result<Vec<Event>, CommandError>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Packet {
    Auth {
        code: i64,
    },
    /// Bilibili reports protocol popularity here. The online count is its own event.
    Heartbeat {
        popularity: u32,
    },
    Command(Command),
    Raw {
        #[serde(rename = "wireJson")]
        wire_json: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub packets: Vec<Packet>,
    pub malformed: usize,
    pub ignored: usize,
}

/// Decodes protocol messages in wire order. Unknown commands keep their UTF-8 source.
/// Connection clients must wait for a successful authentication reply before delivery.
pub fn decode_frame(bytes: &[u8], room_id: &str, received_at: u64) -> Result<Frame, WireError> {
    decode_for_protocol(bytes, room_id, received_at, Protocol::Web)
}

pub fn decode_for_protocol(
    bytes: &[u8],
    room_id: &str,
    received_at: u64,
    protocol: Protocol,
) -> Result<Frame, WireError> {
    decode_with_brotli(bytes, room_id, received_at, protocol, None)
}

pub fn decode_with_brotli(
    bytes: &[u8],
    room_id: &str,
    received_at: u64,
    protocol: Protocol,
    brotli: Option<&BrotliDecoder>,
) -> Result<Frame, WireError> {
    decode_with_context(
        bytes,
        EventContext::new(room_id, received_at),
        protocol,
        brotli,
    )
}

pub fn decode_with_context(
    bytes: &[u8],
    context: EventContext<'_>,
    protocol: Protocol,
    brotli: Option<&BrotliDecoder>,
) -> Result<Frame, WireError> {
    let frame = wire::decode_sdk(bytes, brotli)?;
    let packets = frame
        .messages
        .into_iter()
        .filter_map(|message| match message {
            Message::Auth { code } => Some(Packet::Auth { code }),
            Message::Heartbeat { popularity } => Some(Packet::Heartbeat { popularity }),
            Message::SdkMessage { wire_json } => {
                Some(project_message(wire_json, context, protocol))
            }
            Message::Command { .. } | Message::RoomEvent { .. } => None,
        })
        .collect();
    Ok(Frame {
        packets,
        malformed: frame.malformed,
        ignored: frame.ignored_packets + frame.ignored_commands,
    })
}

fn project_message(wire_json: String, context: EventContext<'_>, protocol: Protocol) -> Packet {
    let parsed = serde_json::from_str::<Value>(&wire_json);
    let named = match parsed.as_ref() {
        Ok(value) => command_name(value)
            .map(|name| (name.to_owned(), Ok(value)))
            .or_else(|| {
                command_name(&value["msg"]).map(|name| (name.to_owned(), Ok(&value["msg"])))
            }),
        Err(_) => wire::top_level_command(&wire_json).map(|name| (name, Err(CommandError::Json))),
    };
    let Some((name, command)) = named else {
        return Packet::Raw { wire_json };
    };
    let base = name.split(':').next().unwrap_or_default();
    let kind = wire::command_kind(base);
    let events = command.and_then(|command| parse_with_context(command, context, protocol));
    Packet::Command(Command {
        name,
        kind,
        wire_json,
        events,
    })
}

fn command_name(value: &Value) -> Option<&str> {
    value["cmd"].as_str().filter(|value| !value.is_empty())
}

pub fn parse_with_context(
    command: &Value,
    context: EventContext<'_>,
    protocol: Protocol,
) -> Result<Vec<Event>, CommandError> {
    let EventContext {
        room_id,
        received_at,
        room_index,
        streamer_uid,
    } = context;
    let streamer_id = streamer_uid
        .filter(|uid| *uid != 0)
        .map(|uid| uid.to_string());
    let result = match protocol {
        Protocol::Web => {
            let mut events = parse_web(command, room_id, received_at)?;
            for event in &mut events {
                match event {
                    Event::Business(event) => {
                        event.room_index = room_index;
                        if let (WebDetails::Message(details), Some(streamer)) =
                            (&mut event.details, &streamer_id)
                        {
                            if matches!(&details.identity, super::identity::Identity::Bilibili(id) if id == streamer)
                            {
                                details.user_type = Some(100);
                            }
                        }
                    }
                    Event::Room(event) => event.room_index = room_index,
                    Event::OpenPlatform(_) => {}
                }
            }
            events
        }
        Protocol::OpenPlatform => parse_open_platform(command, room_id, received_at)
            .map(|mut event| {
                event.room_index = room_index;
                if let (OpenEventKind::Message(message), Some(streamer)) =
                    (&mut event.event, streamer_id)
                {
                    if super::room::identifier(&command["data"]["uid"]).as_ref() == Some(&streamer)
                    {
                        message.user_type = 100;
                    }
                }
                Event::OpenPlatform(Box::new(event))
            })
            .into_iter()
            .collect(),
    };
    Ok(result)
}

/// Projects a Bilibili web command into SDK events. Bulk gift items preserve wire order.
pub fn parse_web(
    command: &Value,
    room_id: &str,
    received_at: u64,
) -> Result<Vec<Event>, CommandError> {
    if let Some(event) =
        parse_room_event(command, room_id, received_at).map_err(CommandError::Protobuf)?
    {
        return Ok(vec![Event::Room(Box::new(event))]);
    }
    if command["cmd"] == "SEND_GIFT_V2" {
        return parse_gift_batch(&command["data"], room_id, received_at)
            .map(|items| {
                items
                    .into_iter()
                    .map(|event| Event::Business(Box::new(event)))
                    .collect()
            })
            .map_err(CommandError::Protobuf);
    }
    Ok(parse_web_business(command, room_id, received_at)
        .map(|event| Event::Business(Box::new(event)))
        .into_iter()
        .collect())
}
