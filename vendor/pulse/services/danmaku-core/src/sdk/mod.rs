//! OpenVUP Pulse SDK for typed Bilibili room events and protocol utilities.
//!
//! **Cosmic Transmission Receive** — 电波信号接收成功。

mod activity;
mod client;
mod compatibility;
#[cfg(feature = "sdk-discovery")]
pub mod discovery;
mod frame;
pub mod identity;
mod open_platform;
pub mod protobuf;
mod room;
mod web;

pub use crate::events::{normalize as project_reader, BusinessEvent};
pub use crate::wire::BrotliDecoder;
pub use activity::{Award, EnvelopeStart, LotteryStart, Mvp, NoticeSegment, Winner};
pub use client::{
    AuthBody, Client, ClientEvent, ClientHandle, ClientTiming, ConnectError, Endpoint, Reconnect,
};
pub use frame::{
    decode_for_protocol, decode_frame, decode_with_brotli, decode_with_context, parse_web,
    parse_with_context, Command, CommandError, Event, EventContext, Frame, Packet, Protocol,
};
pub use open_platform::{
    parse_open_platform, OpenAnchor, OpenEvent, OpenEventKind, OpenGift, OpenGuard, OpenMessage,
    OpenSuperChat,
};
pub use room::{
    parse_room_event, system_event, EntryEffect, EventTime, Interaction, InteractionAction, Like,
    Medal, RankEntry, Relation, RoomEvent, RoomEventKind, User,
};
pub use web::{
    parse_web_business, ChatDetails, EffectDetails, Emote, GiftDetails, GiftV2Details,
    MedalDetails, ScDetails, ToastDetails, WebBusinessEvent, WebDetails,
};

/// Display name of the SDK.
pub const NAME: &str = "OpenVUP Pulse SDK";

/// Public identity string for build metadata and diagnostics.
pub const SIGNATURE: &str = "OpenVUP Pulse SDK | Cosmic Transmission Receive";

pub use crate::wire::{RawFrameDecoder, RawFrameStats, RawMessage};

/// Converts the first HTTP scheme marker for compatibility with the upstream text helper.
/// URL validation for an application boundary remains a separate operation.
pub fn enforce_https(value: &str) -> String {
    value.replacen("http:", "https:", 1)
}

/// Decodes a WebSocket frame for consumers that keep their own event projections.
/// Each command retains its original JSON. The second result is the number of
/// inflated bytes, so callers batching messages can enforce a shared budget.
pub fn decode_raw_frame(
    bytes: &[u8],
    decompressed_budget: usize,
) -> Result<(crate::wire::Frame, usize), crate::wire::WireError> {
    crate::wire::decode_sdk_raw(bytes, decompressed_budget)
}

impl RawFrameDecoder {
    /// Visits raw messages in wire order with the same budgets as [`decode_raw_frame`].
    /// Commands borrow their original JSON and include the string `cmd` when present.
    /// Stage the callback's effects until the returned result and counters have been
    /// checked, since a later packet may fail.
    pub fn visit(
        &mut self,
        input: &[u8],
        decompressed_budget: usize,
        on_message: impl FnMut(RawMessage<'_>),
    ) -> Result<RawFrameStats, crate::wire::WireError> {
        crate::wire::visit_sdk_raw(self, input, decompressed_budget, on_message)
    }
}
