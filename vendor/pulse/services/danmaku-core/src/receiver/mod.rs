mod ticket;
mod transport;
pub(crate) use transport::tls_connector;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc::Sender;
use tokio::time::{sleep_until, timeout_at, Instant};
use tokio_tungstenite::tungstenite::Message as WebSocketMessage;
use url::Url;

use crate::gift::adapt_gift_v2;
use crate::sdk::{project_reader, BusinessEvent};
use crate::wire::{decode_upstream, encode_packet, Message, OP_AUTH, OP_HEARTBEAT, VER_INT};
use transport::Socket;

pub use crate::wire::RoomEvents;
pub use ticket::{Binding, Mode, Ticket};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    SocketOpen,
    SocketClosed,
    Authenticated,
    AuthFailed,
    RefreshRequired,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Status {
        phase: Phase,
        #[serde(skip_serializing_if = "Option::is_none")]
        connections: Option<u32>,
    },
    Packet,
    Heartbeat,
    Viewers {
        data: Value,
    },
    Command {
        command: Value,
        event: Option<BusinessEvent>,
        #[serde(skip_serializing_if = "is_false")]
        derived: bool,
        #[serde(skip)]
        received_at: Instant,
        #[serde(skip)]
        arrived_at: u64,
    },
    RoomEvent {
        room_id: String,
        occurred_at: u64,
        cmd: String,
        kind: &'static str,
        wire_json: String,
        #[serde(skip)]
        subscription: u64,
    },
    Source {
        command: Value,
        #[serde(skip)]
        received_at: Instant,
        #[serde(skip)]
        arrived_at: u64,
    },
    GiftBatch {
        command: Value,
        events: Vec<BusinessEvent>,
        #[serde(skip)]
        arrived_at: u64,
    },
    Lifecycle {
        phase: &'static str,
        occurred_at: u64,
        command: Value,
        #[serde(skip)]
        received_at: Instant,
        #[serde(skip)]
        arrived_at: u64,
    },
    DecodeError {
        count: usize,
    },
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Copy, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Timing {
    handshake: u64,
    heartbeat: u64,
    heartbeat_deadline: u64,
    retry: u64,
    stable: u64,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            handshake: 12_000,
            heartbeat: 30_000,
            heartbeat_deadline: 70_000,
            retry: 1_000,
            stable: 60_000,
        }
    }
}

#[cfg(feature = "local-service")]
#[derive(Clone, Copy)]
pub(crate) struct RoomEventSubscription {
    pub id: u64,
    pub until: Instant,
}

#[derive(Clone, Default)]
pub struct Options {
    timing: Timing,
    fixture: Option<Url>,
    batch_gifts: bool,
    room_events: RoomEvents,
    #[cfg(feature = "local-service")]
    desktop_events: Option<tokio::sync::watch::Receiver<Option<RoomEventSubscription>>>,
}

impl Options {
    pub fn with_room_events(mut self, room_events: RoomEvents) -> Self {
        self.room_events = room_events;
        self
    }

    #[cfg(feature = "local-service")]
    pub(crate) fn with_desktop_events(
        mut self,
        events: tokio::sync::watch::Receiver<Option<RoomEventSubscription>>,
    ) -> Self {
        self.desktop_events = Some(events);
        self
    }

    fn room_events_at(&self, _received_at: Instant) -> (RoomEvents, u64) {
        #[cfg(feature = "local-service")]
        if let Some(events) = &self.desktop_events {
            return match *events.borrow() {
                Some(capture) if capture.until > _received_at => (RoomEvents::All, capture.id),
                _ => (RoomEvents::Off, 0),
            };
        }
        (self.room_events, 0)
    }

    #[cfg(feature = "cloud-service")]
    pub(crate) fn batch_gifts(mut self) -> Self {
        self.batch_gifts = true;
        self
    }
    /// Test providers are compiled separately and can target only a loopback socket.
    #[cfg(feature = "fixture-upstream")]
    pub fn with_fixture(endpoint: &str, timing: Timing) -> Option<Self> {
        let endpoint = Url::parse(endpoint).ok()?;
        if endpoint.scheme() != "ws"
            || endpoint.host_str() != Some("127.0.0.1")
            || endpoint.port().is_none()
            || !ticket::bare_endpoint(&endpoint)
            || [
                timing.handshake,
                timing.heartbeat,
                timing.heartbeat_deadline,
                timing.retry,
                timing.stable,
            ]
            .into_iter()
            .any(|value| !(1..=300_000).contains(&value))
        {
            return None;
        }
        Some(Self {
            timing,
            fixture: Some(endpoint),
            ..Self::default()
        })
    }
}

#[derive(Debug)]
struct ConsumerClosed;

enum LinkEnd {
    Closed,
    AuthFailed,
    TicketExpired,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

/// Consumes the binding once. The caller may cancel by dropping this future
/// or its output receiver. An authenticated connection can outlive its ticket.
pub async fn receive(binding: Binding, mode: Mode, options: Options, output: &Sender<Event>) {
    let session = Session {
        binding,
        mode,
        options,
        output,
        attempts: 0,
        connections: 0,
    };
    tokio::select! {
        _ = output.closed() => {}
        _ = session.run() => {}
    }
}

struct Session<'a> {
    binding: Binding,
    mode: Mode,
    options: Options,
    output: &'a Sender<Event>,
    attempts: u32,
    connections: u32,
}

impl Session<'_> {
    async fn run(mut self) -> Result<(), ConsumerClosed> {
        loop {
            let ticket_deadline = self.ticket_deadline();
            if ticket_deadline <= Instant::now() {
                return self.status(Phase::RefreshRequired, None).await;
            }
            let deadline = ticket_deadline.min(after(self.options.timing.handshake));
            let link = timeout_at(
                deadline,
                transport::connect(&self.binding, self.mode, self.options.fixture.as_ref()),
            )
            .await;
            let end = match link {
                Ok(Ok(socket)) => self.consume_socket(socket).await?,
                _ if self.expired() => LinkEnd::TicketExpired,
                _ => LinkEnd::Closed,
            };
            match end {
                LinkEnd::AuthFailed => return self.status(Phase::AuthFailed, None).await,
                LinkEnd::TicketExpired => return self.status(Phase::RefreshRequired, None).await,
                LinkEnd::Closed => self.status(Phase::SocketClosed, None).await?,
            }
            if self.expired() || self.attempts >= 3 {
                return self.status(Phase::RefreshRequired, None).await;
            }
            let retry = after(self.options.timing.retry * (1 << self.attempts));
            self.attempts += 1;
            sleep_until(retry.min(self.ticket_deadline())).await;
        }
    }

    async fn consume_socket(&mut self, mut socket: Socket) -> Result<LinkEnd, ConsumerClosed> {
        if self.expired() {
            return Ok(LinkEnd::TicketExpired);
        }
        self.connections = self.connections.saturating_add(1);
        self.status(Phase::SocketOpen, Some(self.connections))
            .await?;

        let mut deadline = self
            .ticket_deadline()
            .min(after(self.options.timing.handshake));
        let auth = encode_packet(OP_AUTH, VER_INT, &self.binding.authentication_body())
            .expect("bounded ticket");
        let heartbeat = encode_packet(OP_HEARTBEAT, VER_INT, b"{}").expect("fixed heartbeat");
        if !write_packet(&mut socket, &auth, deadline).await {
            return Ok(LinkEnd::Closed);
        }

        let mut authenticated_at = None;
        let mut next_heartbeat = deadline;
        loop {
            let data = tokio::select! {
                _ = sleep_until(deadline) => {
                    if authenticated_at.is_none() && self.expired() {
                        return Ok(LinkEnd::TicketExpired);
                    }
                    return Ok(LinkEnd::Closed);
                }
                _ = sleep_until(next_heartbeat), if authenticated_at.is_some() => {
                    if !write_packet(&mut socket, &heartbeat, deadline).await {
                        return Ok(LinkEnd::Closed);
                    }
                    next_heartbeat = after(self.options.timing.heartbeat);
                    continue;
                }
                message = socket.next() => message,
            };

            let payload = match data {
                Some(Ok(WebSocketMessage::Binary(payload))) => payload,
                Some(Ok(WebSocketMessage::Ping(_))) => {
                    if !matches!(timeout_at(deadline, socket.flush()).await, Ok(Ok(()))) {
                        return Ok(LinkEnd::Closed);
                    }
                    continue;
                }
                Some(Ok(WebSocketMessage::Close(_))) | Some(Err(_)) | None => {
                    return Ok(LinkEnd::Closed)
                }
                _ => continue,
            };

            let received_at = Instant::now();
            let arrived_at = now_ms();
            let (room_events, subscription) = self.options.room_events_at(received_at);
            let frame = match decode_upstream(&payload, room_events) {
                Ok(frame) => frame,
                Err(_) => {
                    self.publish(Event::DecodeError { count: 1 }).await?;
                    continue;
                }
            };
            if frame.malformed != 0 {
                self.publish(Event::DecodeError {
                    count: frame.malformed,
                })
                .await?;
            }
            for message in frame.messages {
                match message {
                    Message::Auth { code } if code != 0 => {
                        if authenticated_at.is_some() {
                            self.status(Phase::SocketClosed, None).await?;
                        }
                        return Ok(LinkEnd::AuthFailed);
                    }
                    Message::Auth { .. } if authenticated_at.is_none() => {
                        if self.expired() {
                            return Ok(LinkEnd::TicketExpired);
                        }
                        authenticated_at = Some(Instant::now());
                        self.status(Phase::Authenticated, None).await?;
                        deadline = after(self.options.timing.heartbeat_deadline);
                        if !write_packet(&mut socket, &heartbeat, deadline).await {
                            return Ok(LinkEnd::Closed);
                        }
                        next_heartbeat = after(self.options.timing.heartbeat);
                    }
                    Message::Heartbeat { .. } if authenticated_at.is_some() => {
                        if authenticated_at.is_some_and(|since| {
                            since.elapsed() >= millis(self.options.timing.stable)
                        }) {
                            self.attempts = 0;
                        }
                        deadline = after(self.options.timing.heartbeat_deadline);
                        self.publish(Event::Packet).await?;
                        self.publish(Event::Heartbeat).await?;
                    }
                    Message::RoomEvent {
                        cmd,
                        kind,
                        wire_json,
                    } if authenticated_at.is_some() => {
                        self.publish(Event::RoomEvent {
                            room_id: self.binding.room_id().to_string(),
                            occurred_at: arrived_at,
                            cmd,
                            kind,
                            wire_json,
                            subscription,
                        })
                        .await?;
                    }
                    Message::Command { command } if authenticated_at.is_some() => {
                        self.publish(Event::Packet).await?;
                        self.command(command, received_at, arrived_at).await?;
                    }
                    _ => {}
                }
            }
        }
    }

    async fn command(
        &self,
        command: Value,
        received_at: Instant,
        arrived_at: u64,
    ) -> Result<(), ConsumerClosed> {
        let now = now_ms();
        let name = command["cmd"].as_str().unwrap_or_default();
        match name {
            "LIVE" | "PREPARING" => {
                let phase = if name == "LIVE" { "live" } else { "ended" };
                if self.mode == Mode::Extension {
                    self.project(command.clone(), now, received_at, arrived_at, false)
                        .await?;
                }
                self.publish(Event::Lifecycle {
                    phase,
                    occurred_at: now,
                    command,
                    received_at,
                    arrived_at,
                })
                .await
            }
            "ONLINE_RANK_COUNT" => {
                if let Some(source) = command["data"].as_object() {
                    let data = ["online_count", "online_count_text"]
                        .into_iter()
                        .filter_map(|key| {
                            source.get(key).map(|value| (key.to_owned(), value.clone()))
                        })
                        .collect();
                    self.publish(Event::Viewers {
                        data: Value::Object(data),
                    })
                    .await?;
                }
                self.publish(Event::Source {
                    command,
                    received_at,
                    arrived_at,
                })
                .await
            }
            "USER_TOAST_MSG"
                if command.pointer("/data/source").and_then(Value::as_f64) == Some(2.0) =>
            {
                Ok(())
            }
            "USER_TOAST_MSG_V2"
                if command
                    .pointer("/data/option/source")
                    .and_then(Value::as_f64)
                    == Some(2.0) =>
            {
                Ok(())
            }
            "SEND_GIFT_V2" => {
                let batch = adapt_gift_v2(&command);
                if self.options.batch_gifts {
                    let (count, events) = match batch {
                        Ok(batch) => (
                            batch.malformed_details,
                            batch
                                .into_commands()
                                .filter_map(|gift| project_reader(&gift, now))
                                .collect(),
                        ),
                        Err(_) => (1, Vec::new()),
                    };
                    if count > 0 {
                        self.publish(Event::DecodeError { count }).await?;
                    }
                    return self
                        .publish(Event::GiftBatch {
                            command,
                            events,
                            arrived_at,
                        })
                        .await;
                }
                self.publish(Event::Source {
                    command,
                    received_at,
                    arrived_at,
                })
                .await?;
                if let Ok(batch) = batch {
                    if batch.malformed_details > 0 {
                        self.publish(Event::DecodeError {
                            count: batch.malformed_details,
                        })
                        .await?;
                    }
                    for gift in batch.into_commands() {
                        self.project(gift, now, received_at, arrived_at, true)
                            .await?;
                    }
                    Ok(())
                } else {
                    self.publish(Event::DecodeError { count: 1 }).await
                }
            }
            _ => {
                self.project(command, now, received_at, arrived_at, false)
                    .await
            }
        }
    }

    async fn project(
        &self,
        command: Value,
        now: u64,
        received_at: Instant,
        arrived_at: u64,
        derived: bool,
    ) -> Result<(), ConsumerClosed> {
        let event = project_reader(&command, now);
        // Downstream source-log gates decide whether this original command may be retained.
        self.publish(Event::Command {
            command,
            event,
            derived,
            received_at,
            arrived_at,
        })
        .await
    }

    async fn status(&self, phase: Phase, connections: Option<u32>) -> Result<(), ConsumerClosed> {
        self.publish(Event::Status { phase, connections }).await
    }

    async fn publish(&self, event: Event) -> Result<(), ConsumerClosed> {
        self.output.send(event).await.map_err(|_| ConsumerClosed)
    }

    fn expired(&self) -> bool {
        now_ms() >= self.binding.expires_at
    }

    fn ticket_deadline(&self) -> Instant {
        after(self.binding.expires_at.saturating_sub(now_ms()))
    }
}

async fn write_packet(socket: &mut Socket, packet: &[u8], deadline: Instant) -> bool {
    matches!(
        timeout_at(
            deadline,
            socket.send(WebSocketMessage::Binary(packet.to_vec().into()))
        )
        .await,
        Ok(Ok(()))
    )
}

fn millis(value: u64) -> Duration {
    Duration::from_millis(value)
}

fn after(value: u64) -> Instant {
    Instant::now() + millis(value)
}
