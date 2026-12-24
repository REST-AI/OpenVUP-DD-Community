use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zlib_rs::{Inflate, InflateFlush, Status};

pub const HEADER_BYTES: usize = 16;
pub const MAX_FRAME_BYTES: usize = 512 * 1024;
const MAX_DECOMPRESSED_BYTES: usize = 2 * 1024 * 1024;
const MAX_PACKETS: usize = 1024;
const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_JSON_DEPTH: usize = 32;
const MAX_COMMANDS: usize = 1024;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const ZLIB_MAX_WINDOW_BITS: u8 = 15;
/// Optional native Brotli implementation. The second argument is the remaining output budget.
pub type BrotliDecoder = dyn Fn(&[u8], usize) -> Result<Vec<u8>, WireError> + Send + Sync;
static ROOM_EVENT_CATALOG: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("room-event-catalog.json"))
        .expect("invalid room event catalog")
});

pub const OP_HEARTBEAT: u32 = 2;
const OP_HEARTBEAT_REPLY: u32 = 3;
const OP_COMMAND: u32 = 5;
pub const OP_AUTH: u32 = 7;
const OP_AUTH_REPLY: u32 = 8;

const VER_JSON: u16 = 0;
pub const VER_INT: u16 = 1;
const VER_ZLIB: u16 = 2;
const VER_BROTLI: u16 = 3;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameMode {
    Relay,
    Upstream,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RoomEvents {
    #[default]
    Off,
    Registered,
    All,
}

#[derive(Deserialize)]
struct CommandEnvelope<'a> {
    #[serde(borrow)]
    cmd: Cow<'a, str>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    tag = "type"
)]
pub enum Message {
    Auth {
        code: i64,
    },
    Heartbeat {
        #[serde(skip)]
        popularity: u32,
    },
    Command {
        command: Value,
    },
    RoomEvent {
        cmd: String,
        kind: &'static str,
        wire_json: String,
    },
    SdkMessage {
        wire_json: String,
    },
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub messages: Vec<Message>,
    pub ignored_packets: usize,
    pub ignored_commands: usize,
    pub malformed: usize,
}

/// A decoded control packet or a command borrowed for the duration of the callback.
#[derive(Debug, PartialEq, Eq)]
pub enum RawMessage<'a> {
    Auth {
        code: i64,
    },
    Heartbeat {
        popularity: u32,
    },
    Command {
        name: Option<&'a str>,
        wire_json: &'a str,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub struct RawFrameStats {
    pub decompressed_bytes: usize,
    pub ignored_packets: usize,
    pub malformed: usize,
}

/// Reuses decompression resources across independent frames.
#[derive(Default)]
pub struct RawFrameDecoder {
    output: Vec<u8>,
    zlib: Option<Inflate>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WireError {
    EmptyFrame,
    FrameTooLarge,
    TruncatedHeader,
    BadHeaderLength,
    BadPacketLength,
    TooManyPackets,
    TooManyCommands,
    NestingTooDeep,
    DecompressedBudget,
    DecompressedTooLarge,
    DecompressFailed,
    PacketTooLarge,
}

impl fmt::Display for WireError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::EmptyFrame => "empty-frame",
            Self::FrameTooLarge => "frame-too-large",
            Self::TruncatedHeader => "truncated-header",
            Self::BadHeaderLength => "bad-header-length",
            Self::BadPacketLength => "bad-packet-length",
            Self::TooManyPackets => "too-many-packets",
            Self::TooManyCommands => "too-many-commands",
            Self::NestingTooDeep => "nesting-too-deep",
            Self::DecompressedBudget => "decompressed-budget",
            Self::DecompressedTooLarge => "decompressed-too-large",
            Self::DecompressFailed => "decompress-failed",
            Self::PacketTooLarge => "packet-too-large",
        })
    }
}

impl std::error::Error for WireError {}

/// Builds a packet from the serialized body. Header fields are big-endian.
pub fn encode_packet(operation: u32, version: u16, body: &[u8]) -> Result<Vec<u8>, WireError> {
    let length = body
        .len()
        .checked_add(HEADER_BYTES)
        .and_then(|length| u32::try_from(length).ok())
        .ok_or(WireError::PacketTooLarge)?;
    let mut packet = Vec::with_capacity(length as usize);
    packet.extend_from_slice(&length.to_be_bytes());
    packet.extend_from_slice(&(HEADER_BYTES as u16).to_be_bytes());
    packet.extend_from_slice(&version.to_be_bytes());
    packet.extend_from_slice(&operation.to_be_bytes());
    packet.extend_from_slice(&1_u32.to_be_bytes());
    packet.extend_from_slice(body);
    Ok(packet)
}

/// Invalid packet structure rejects the frame. Invalid command bodies are counted
/// individually so subsequent valid packets still arrive in wire order.
pub fn decode_frame(input: &[u8], mode: FrameMode) -> Result<Frame, WireError> {
    decode(input, mode, RoomEvents::Off, false, None)
}

pub(crate) fn decode_upstream(input: &[u8], room_events: RoomEvents) -> Result<Frame, WireError> {
    decode(input, FrameMode::Upstream, room_events, false, None)
}

pub(crate) fn decode_sdk(
    input: &[u8],
    decoder: Option<&BrotliDecoder>,
) -> Result<Frame, WireError> {
    decode(input, FrameMode::Upstream, RoomEvents::Off, true, decoder)
}

pub(crate) fn decode_sdk_raw(
    input: &[u8],
    decompressed_budget: usize,
) -> Result<(Frame, usize), WireError> {
    decode_bounded(
        input,
        FrameMode::Upstream,
        RoomEvents::Off,
        SdkMessages::Owned,
        &mut RawFrameDecoder::default(),
        None,
        decompressed_budget.min(MAX_DECOMPRESSED_BYTES),
    )
}

pub(crate) fn visit_sdk_raw(
    decoder: &mut RawFrameDecoder,
    input: &[u8],
    decompressed_budget: usize,
    mut on_message: impl FnMut(RawMessage<'_>),
) -> Result<RawFrameStats, WireError> {
    let (frame, decompressed_bytes) = decode_bounded(
        input,
        FrameMode::Upstream,
        RoomEvents::Off,
        SdkMessages::Borrowed(&mut on_message),
        decoder,
        None,
        decompressed_budget.min(MAX_DECOMPRESSED_BYTES),
    )?;
    Ok(RawFrameStats {
        decompressed_bytes,
        ignored_packets: frame.ignored_packets,
        malformed: frame.malformed,
    })
}

enum SdkMessages<'a> {
    Off,
    Owned,
    Borrowed(&'a mut dyn FnMut(RawMessage<'_>)),
}

fn decode(
    input: &[u8],
    mode: FrameMode,
    room_events: RoomEvents,
    sdk_messages: bool,
    brotli: Option<&BrotliDecoder>,
) -> Result<Frame, WireError> {
    decode_bounded(
        input,
        mode,
        room_events,
        if sdk_messages {
            SdkMessages::Owned
        } else {
            SdkMessages::Off
        },
        &mut RawFrameDecoder::default(),
        brotli,
        MAX_DECOMPRESSED_BYTES,
    )
    .map(|(frame, _)| frame)
}

fn decode_bounded<'a>(
    input: &[u8],
    mode: FrameMode,
    room_events: RoomEvents,
    sdk_messages: SdkMessages<'a>,
    scratch: &'a mut RawFrameDecoder,
    brotli: Option<&'a BrotliDecoder>,
    decompressed_limit: usize,
) -> Result<(Frame, usize), WireError> {
    if input.is_empty() {
        return Err(WireError::EmptyFrame);
    }
    if input.len() > MAX_FRAME_BYTES {
        return Err(WireError::FrameTooLarge);
    }
    let mut decoder = Decoder {
        mode,
        room_events,
        sdk_messages,
        scratch,
        brotli,
        frame: Frame::default(),
        packets: 0,
        commands: 0,
        decompressed: 0,
        decompressed_limit,
    };
    decoder.walk(input, false)?;
    Ok((decoder.frame, decoder.decompressed))
}

struct Decoder<'a> {
    mode: FrameMode,
    room_events: RoomEvents,
    sdk_messages: SdkMessages<'a>,
    scratch: &'a mut RawFrameDecoder,
    brotli: Option<&'a BrotliDecoder>,
    frame: Frame,
    packets: usize,
    commands: usize,
    decompressed: usize,
    decompressed_limit: usize,
}

impl Decoder<'_> {
    fn walk(&mut self, input: &[u8], nested: bool) -> Result<(), WireError> {
        let mut remaining = input;
        while !remaining.is_empty() {
            let Some((header, _)) = remaining.split_first_chunk::<HEADER_BYTES>() else {
                return Err(WireError::TruncatedHeader);
            };
            let [a, b, c, d, e, f, g, h, i, j, k, l, ..] = *header;
            let packet_len = u32::from_be_bytes([a, b, c, d]) as usize;
            let header_len = u16::from_be_bytes([e, f]) as usize;
            let version = u16::from_be_bytes([g, h]);
            let operation = u32::from_be_bytes([i, j, k, l]);
            if !(HEADER_BYTES..=packet_len).contains(&header_len) {
                return Err(WireError::BadHeaderLength);
            }
            if packet_len > remaining.len() {
                return Err(WireError::BadPacketLength);
            }
            self.packets += 1;
            if self.packets > MAX_PACKETS {
                return Err(WireError::TooManyPackets);
            }
            let body = &remaining[header_len..packet_len];
            let tail = &remaining[packet_len..];

            if operation != OP_COMMAND {
                let reply = (self.mode == FrameMode::Upstream && !nested)
                    .then(|| upstream_reply(operation, version, body))
                    .flatten();
                match reply {
                    Some(message) => {
                        // Some servers echo the client's "{}" outside the declared
                        // length of a standalone heartbeat. Leave real following packets alone.
                        let standalone_echo = matches!(message, Message::Heartbeat { .. })
                            && body.len() == 4
                            && remaining.len() == input.len()
                            && tail == b"{}";
                        match (&mut self.sdk_messages, message) {
                            (SdkMessages::Borrowed(visit), Message::Auth { code }) => {
                                visit(RawMessage::Auth { code });
                            }
                            (SdkMessages::Borrowed(visit), Message::Heartbeat { popularity }) => {
                                visit(RawMessage::Heartbeat { popularity });
                            }
                            (_, message) => self.frame.messages.push(message),
                        }
                        if standalone_echo {
                            break;
                        }
                    }
                    None => self.frame.ignored_packets += 1,
                }
            } else {
                match version {
                    VER_JSON => self.read_command(body)?,
                    VER_INT if self.mode == FrameMode::Upstream => self.read_command(body)?,
                    VER_ZLIB | VER_BROTLI => {
                        if nested {
                            return Err(WireError::NestingTooDeep);
                        }
                        self.walk_compressed(version, body)?;
                    }
                    _ => self.frame.ignored_packets += 1,
                }
            }
            remaining = tail;
        }
        Ok(())
    }

    fn walk_compressed(&mut self, version: u16, body: &[u8]) -> Result<(), WireError> {
        let budget = self.decompressed_limit - self.decompressed;
        if let (VER_BROTLI, Some(decoder)) = (version, self.brotli) {
            return self.walk_inflated(&decoder(body, budget)?, budget);
        }

        let mut output = std::mem::take(&mut self.scratch.output);
        let result = decompress(version, body, budget, &mut output, &mut self.scratch.zlib)
            .and_then(|size| self.walk_inflated(&output[..size], budget));
        self.scratch.output = output;
        result
    }

    fn walk_inflated(&mut self, input: &[u8], budget: usize) -> Result<(), WireError> {
        if input.len() > budget {
            return Err(WireError::DecompressedBudget);
        }
        self.decompressed += input.len();
        self.walk(input, true)
    }

    fn read_command(&mut self, body: &[u8]) -> Result<(), WireError> {
        if matches!(self.sdk_messages, SdkMessages::Borrowed(_)) {
            return self.visit_command(body);
        }
        if !within_json_budget(body, MAX_BODY_BYTES, MAX_JSON_DEPTH) {
            self.frame.malformed += 1;
            return Ok(());
        }
        if matches!(self.sdk_messages, SdkMessages::Owned) {
            if let Some(wire_json) = std::str::from_utf8(body)
                .ok()
                .filter(|json| serde_json::from_str::<serde::de::IgnoredAny>(json).is_ok())
            {
                self.count_command()?;
                self.frame.messages.push(Message::SdkMessage {
                    wire_json: wire_json.to_owned(),
                });
            } else {
                self.frame.malformed += 1;
            }
            return Ok(());
        }
        let raw = self.room_events.read(body);
        let command: Option<Value> = serde_json::from_str(&String::from_utf8_lossy(body)).ok();
        let name = command
            .as_ref()
            .and_then(|value| value.get("cmd"))
            .and_then(Value::as_str);
        let business = name.is_some_and(|name| {
            is_whitelisted_command(name)
                || (self.mode == FrameMode::Upstream
                    && matches!(name, "SEND_GIFT_V2" | "ONLINE_RANK_COUNT"))
        });
        if raw.is_none() && !business {
            if name.is_some() {
                self.frame.ignored_commands += 1;
            } else {
                self.frame.malformed += 1;
            }
            return Ok(());
        }
        self.count_command()?;
        if let Some(raw) = raw {
            self.frame.messages.push(raw);
        }
        if let Some(command) = command.filter(|_| business) {
            self.frame.messages.push(Message::Command { command });
        }
        Ok(())
    }

    fn visit_command(&mut self, body: &[u8]) -> Result<(), WireError> {
        // Counting opening delimiters gives an upper bound even inside strings.
        // Only potentially deep commands need the full string-aware budget check.
        if body.len() > MAX_BODY_BYTES
            || (may_exceed_depth(body) && !within_json_budget(body, MAX_BODY_BYTES, MAX_JSON_DEPTH))
        {
            self.frame.malformed += 1;
            return Ok(());
        }
        let Ok(json) = simdutf8::basic::from_utf8(body) else {
            self.frame.malformed += 1;
            return Ok(());
        };
        let name = if let Some(envelope) = command_envelope(json) {
            Some(envelope.cmd)
        } else {
            // A valid JSON value without a unique string cmd still counts as a command.
            if serde_json::from_str::<serde::de::IgnoredAny>(json).is_err() {
                self.frame.malformed += 1;
                return Ok(());
            }
            None
        };
        self.count_command()?;
        if let SdkMessages::Borrowed(visit) = &mut self.sdk_messages {
            visit(RawMessage::Command {
                name: name.as_deref(),
                wire_json: json,
            });
        }
        Ok(())
    }

    fn count_command(&mut self) -> Result<(), WireError> {
        self.commands += 1;
        if self.commands > MAX_COMMANDS {
            return Err(WireError::TooManyCommands);
        }
        Ok(())
    }
}

fn may_exceed_depth(body: &[u8]) -> bool {
    if body.len() <= MAX_JSON_DEPTH {
        return false;
    }
    let mut count = 0;
    for block in body.chunks(248) {
        let mut chunks = block.chunks_exact(8);
        let mut lanes = 0;
        for chunk in &mut chunks {
            let word = u64::from_ne_bytes(chunk.try_into().unwrap());
            // The two opening delimiters differ by bit 0x20. Borrow from a zero
            // lane can only overcount, which is safe for choosing the full scan.
            let tag = (word | 0x2020_2020_2020_2020) ^ 0x7b7b_7b7b_7b7b_7b7b;
            lanes += (tag.wrapping_sub(0x0101_0101_0101_0101) & !tag & 0x8080_8080_8080_8080) >> 7;
        }
        // The lanes sum to at most 248 per block, so the high byte holds the count.
        count += (lanes.wrapping_mul(0x0101_0101_0101_0101) >> 56) as usize;
        count += chunks
            .remainder()
            .iter()
            .filter(|byte| matches!(byte, b'{' | b'['))
            .count();
        if count > MAX_JSON_DEPTH {
            return true;
        }
    }
    false
}

fn command_envelope(json: &str) -> Option<CommandEnvelope<'_>> {
    if !json.as_bytes().trim_ascii_start().starts_with(b"{") {
        return None;
    }
    serde_json::from_str(json).ok()
}

pub(crate) fn top_level_command(wire_json: &str) -> Option<String> {
    let envelope: CommandEnvelope<'_> = serde_json::from_str(wire_json).ok()?;
    (!envelope.cmd.is_empty()).then(|| envelope.cmd.into_owned())
}

pub(crate) fn command_kind(cmd: &str) -> &'static str {
    ROOM_EVENT_CATALOG.get(cmd).copied().unwrap_or("unknown")
}

impl RoomEvents {
    fn read(self, body: &[u8]) -> Option<Message> {
        if self == Self::Off {
            return None;
        }
        let wire_json = std::str::from_utf8(body).ok()?;
        if !wire_json.trim_ascii_start().starts_with('{') {
            return None;
        }
        // Ignored fields need no numeric conversion; keep even values outside Value's range.
        let envelope: CommandEnvelope<'_> = serde_json::from_str(wire_json).ok()?;
        let cmd = envelope
            .cmd
            .split(':')
            .next()
            .filter(|cmd| !cmd.is_empty())?;
        let kind = match ROOM_EVENT_CATALOG.get(cmd) {
            Some(kind) => *kind,
            None if self == Self::All => "unknown",
            None => return None,
        };
        Some(Message::RoomEvent {
            cmd: cmd.to_owned(),
            kind,
            wire_json: wire_json.to_owned(),
        })
    }
}

fn upstream_reply(operation: u32, version: u16, body: &[u8]) -> Option<Message> {
    if !matches!(version, VER_JSON | VER_INT) {
        return None;
    }
    match operation {
        OP_AUTH_REPLY => {
            let value = bounded_json(body, 1024, 4)?;
            let number = value.get("code")?.as_f64()?;
            (number.abs() <= MAX_SAFE_INTEGER && number.fract() == 0.0).then_some(Message::Auth {
                code: number as i64,
            })
        }
        OP_HEARTBEAT_REPLY if body.len() == 4 || (body.len() == 6 && &body[4..] == b"{}") => {
            let bytes: [u8; 4] = body[..4].try_into().expect("heartbeat prefix");
            Some(Message::Heartbeat {
                popularity: u32::from_be_bytes(bytes),
            })
        }
        _ => None,
    }
}

pub(crate) fn is_whitelisted_command(name: &str) -> bool {
    if name.len() > 64 {
        return false;
    }
    if name == "DANMU_MSG" {
        return true;
    }
    if let Some(suffix) = name.strip_prefix("DANMU_MSG:") {
        return suffix.split(':').take(9).enumerate().all(|(index, part)| {
            index < 8
                && (1..=4).contains(&part.len())
                && part.bytes().all(|byte| byte.is_ascii_digit())
        });
    }
    matches!(
        name,
        "DANMU_MSG_MIRROR"
            | "EFFECT_DANMAKU_MSG"
            | "SEND_GIFT"
            | "SUPER_CHAT_MESSAGE"
            | "SUPER_CHAT_MESSAGE_DELETE"
            | "GUARD_BUY"
            | "USER_TOAST_MSG"
            | "USER_TOAST_MSG_V2"
            | "POPULARITY_RED_POCKET_START"
            | "POPULARITY_RED_POCKET_WINNER_LIST"
            | "ANCHOR_LOT_START"
            | "ANCHOR_LOT_AWARD"
            | "ANCHOR_LOT_END"
            | "ROOM_BLOCK_MSG"
            | "ROOM_SILENT_ON"
            | "ROOM_SILENT_OFF"
            | "ROOM_CHANGE"
            | "WARNING"
            | "CUT_OFF"
            | "LIVE"
            | "PREPARING"
    )
}

pub(crate) fn bounded_json(body: &[u8], max_bytes: usize, max_depth: usize) -> Option<Value> {
    if !within_json_budget(body, max_bytes, max_depth) {
        return None;
    }
    serde_json::from_str(&String::from_utf8_lossy(body)).ok()
}

fn within_json_budget(body: &[u8], max_bytes: usize, max_depth: usize) -> bool {
    if body.len() > max_bytes {
        return false;
    }
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut escaped = false;
    for byte in body {
        if in_string {
            if escaped {
                escaped = false;
            } else if *byte == b'\\' {
                escaped = true;
            } else if *byte == b'"' {
                in_string = false;
            }
        } else {
            match byte {
                b'"' => in_string = true,
                b'{' | b'[' => {
                    depth += 1;
                    if depth > max_depth {
                        return false;
                    }
                }
                b'}' | b']' if depth == 0 => return false,
                b'}' | b']' => depth -= 1,
                _ => {}
            }
        }
    }
    true
}

fn decompress(
    version: u16,
    body: &[u8],
    budget: usize,
    output: &mut Vec<u8>,
    zlib: &mut Option<Inflate>,
) -> Result<usize, WireError> {
    if budget == 0 {
        return Err(WireError::DecompressedBudget);
    }
    if version == VER_ZLIB {
        let decoder = match zlib {
            Some(decoder) => {
                decoder.reset(true);
                decoder
            }
            None => zlib.insert(Inflate::new(true, ZLIB_MAX_WINDOW_BITS)),
        };
        return inflate_zlib(body, budget, output, decoder);
    }

    let mut decoder = BrotliState::new(
        StandardAlloc::default(),
        StandardAlloc::default(),
        StandardAlloc::default(),
    );
    let mut available_in = body.len();
    let mut input_offset = 0;
    let mut output_offset = 0;
    let mut total_out = 0;
    loop {
        let buffer = output_buffer(output, output_offset, budget);
        let mut available_out = buffer.len() - output_offset;
        let status = BrotliDecompressStream(
            &mut available_in,
            &mut input_offset,
            body,
            &mut available_out,
            &mut output_offset,
            buffer,
            &mut total_out,
            &mut decoder,
        );
        if output_offset > budget {
            return Err(WireError::DecompressedTooLarge);
        }
        match status {
            BrotliResult::ResultSuccess => return Ok(output_offset),
            BrotliResult::NeedsMoreOutput if available_out == 0 => {}
            _ => return Err(WireError::DecompressFailed),
        }
    }
}

// Keep initialized storage across frames. The extra byte distinguishes a complete
// stream at the exact budget from one with more output.
fn output_buffer(output: &mut Vec<u8>, written: usize, budget: usize) -> &mut [u8] {
    let limit = budget + 1;
    if written == output.len() {
        let grown = (output.len() * 2).max(8192).min(limit);
        output.resize(grown, 0);
    }
    let accessible = output.len().min(limit);
    &mut output[..accessible]
}

// Require StreamEnd so a prefix with missing zlib checksum bytes cannot be
// accepted as a complete frame. The extra byte detects overflow at the exact limit.
fn inflate_zlib(
    body: &[u8],
    budget: usize,
    output: &mut Vec<u8>,
    decoder: &mut Inflate,
) -> Result<usize, WireError> {
    loop {
        let consumed = decoder.total_in() as usize;
        let produced = decoder.total_out() as usize;
        let buffer = output_buffer(output, produced, budget);
        let status = decoder
            .decompress(
                &body[consumed..],
                &mut buffer[produced..],
                InflateFlush::NoFlush,
            )
            .map_err(|_| WireError::DecompressFailed)?;
        let size = decoder.total_out() as usize;
        if size > budget {
            return Err(WireError::DecompressedTooLarge);
        }
        if status == Status::StreamEnd {
            return Ok(size);
        }
        if size == produced && decoder.total_in() as usize == consumed {
            return Err(WireError::DecompressFailed);
        }
    }
}

#[cfg(test)]
mod raw_visitor_tests {
    use super::*;

    #[test]
    fn reuses_brotli_output_after_a_budget_error() {
        // One LIVE command containing 9,000 repetitions of "a".
        let compressed = [
            27, 79, 35, 8, 141, 132, 220, 68, 235, 229, 44, 134, 63, 35, 84, 114, 144, 213, 45,
            136, 100, 105, 42, 93, 233, 3, 125, 67, 232, 64, 245, 129, 13, 56, 208, 0, 117, 208, 8,
            199, 73, 228, 10, 116, 18, 113, 162, 54, 84, 0, 146, 141, 239, 190, 83, 167, 112, 109,
            51, 31, 174, 1, 48, 116,
        ];
        let frame = encode_packet(OP_COMMAND, VER_BROTLI, &compressed).unwrap();
        let mut decoder = RawFrameDecoder::default();
        let too_small = decoder.visit(&frame, 9039, |_| panic!("over-budget frame was visited"));
        assert_eq!(too_small, Err(WireError::DecompressedTooLarge));
        let expected = format!(r#"{{"cmd":"LIVE","data":"{}"}}"#, "a".repeat(9000));
        let mut count = 0;
        let stats = decoder
            .visit(&frame, 9040, |message| {
                assert_eq!(
                    message,
                    RawMessage::Command {
                        name: Some("LIVE"),
                        wire_json: &expected
                    }
                );
                count += 1;
            })
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(stats.decompressed_bytes, 9040);
    }

    #[test]
    fn borrows_original_json_and_matches_owned_validation() {
        let commands = [
            r#"  {"cmd":"DANMU_MSG\u003a0","id":9223372036854775807}  "#.to_owned(),
            r#"{"cmd":"LIVE","cmd":"PREPARING"}"#.to_owned(),
            r#"["DANMU_MSG"]"#.to_owned(),
            r#"{"cmd":"LIVE","data":"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[["}"#.to_owned(),
            "[".repeat(MAX_JSON_DEPTH + 1) + &"]".repeat(MAX_JSON_DEPTH + 1),
            r#"{"cmd":"DANMU_MSG","data":}"#.to_owned(),
        ];
        let bytes: Vec<u8> = commands
            .iter()
            .flat_map(|command| encode_packet(OP_COMMAND, VER_JSON, command.as_bytes()).unwrap())
            .collect();
        let mut actual = Vec::new();
        let visited = visit_sdk_raw(
            &mut RawFrameDecoder::default(),
            &bytes,
            MAX_DECOMPRESSED_BYTES,
            |message| {
                if let RawMessage::Command { name, wire_json } = message {
                    assert!(bytes.as_ptr_range().contains(&wire_json.as_ptr()));
                    actual.push((name.map(str::to_owned), wire_json.to_owned()));
                }
            },
        )
        .unwrap();
        let (owned, used) = decode_sdk_raw(&bytes, MAX_DECOMPRESSED_BYTES).unwrap();
        assert_eq!(visited.malformed, 2);
        assert_eq!(visited.malformed, owned.malformed);
        assert_eq!(visited.decompressed_bytes, used);
        assert_eq!(visited.ignored_packets, owned.ignored_packets);
        assert_eq!(
            actual
                .iter()
                .map(|(name, _)| name.as_deref())
                .collect::<Vec<_>>(),
            [Some("DANMU_MSG:0"), None, None, Some("LIVE")]
        );
        assert_eq!(
            actual
                .into_iter()
                .map(|(_, json)| Message::SdkMessage { wire_json: json })
                .collect::<Vec<_>>(),
            owned.messages
        );
    }
}
