use std::io;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{
    mpsc,
    mpsc::{Receiver, Sender},
    oneshot, watch,
};
use tokio::time::{sleep, sleep_until, timeout, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{header, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::{Message, WebSocketConfig};
use url::Url;

use crate::receiver::{now_ms, tls_connector};
use crate::wire::{encode_packet, HEADER_BYTES, MAX_FRAME_BYTES, OP_AUTH, OP_HEARTBEAT, VER_INT};

use super::{decode_with_context, BrotliDecoder, EventContext, Packet, Protocol};

/// Endpoints supplied directly by trusted callers. No desktop/Tauri command accepts these.
pub enum Endpoint {
    WebSocket(Url),
    Tcp { host: String, port: u16 },
}

pub enum AuthBody {
    Web {
        uid: u64,
        key: String,
        buvid: String,
        protocol_version: u8,
    },
    Json(Value),
    /// An unframed join payload, wrapped in a Bilibili packet by the client.
    Bytes(Vec<u8>),
    /// A complete join packet, sent byte for byte.
    Packet(Vec<u8>),
}

#[derive(Clone, Copy)]
pub struct ClientTiming {
    pub handshake: Duration,
    pub heartbeat_interval: Duration,
    pub heartbeat_deadline: Duration,
}

impl Default for ClientTiming {
    fn default() -> Self {
        Self {
            handshake: Duration::from_secs(12),
            heartbeat_interval: Duration::from_secs(30),
            heartbeat_deadline: Duration::from_secs(70),
        }
    }
}

#[derive(Clone, Copy)]
pub struct Reconnect {
    pub delay: Duration,
    pub max_retries: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectError {
    InvalidConfiguration,
    Connect,
    Read,
    Write,
    HandshakeTimeout,
    AuthenticationRejected,
    HeartbeatTimeout,
    Closed,
    Stopped,
    NotAuthenticated,
    Busy,
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::InvalidConfiguration => "invalid chat client configuration",
            Self::Connect => "chat connection failed",
            Self::Read => "chat frame read failed",
            Self::Write => "chat frame write failed",
            Self::HandshakeTimeout => "chat authentication timed out",
            Self::AuthenticationRejected => "chat authentication rejected",
            Self::HeartbeatTimeout => "chat heartbeat timed out",
            Self::Closed => "chat connection closed",
            Self::Stopped => "chat connection stopped by caller",
            Self::NotAuthenticated => "chat connection is not authenticated",
            Self::Busy => "too many heartbeat requests pending",
        })
    }
}

impl std::error::Error for ConnectError {}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ClientEvent {
    SocketOpen {
        attempt: usize,
    },
    Authenticated,
    Heartbeat {
        popularity: u32,
    },
    Command(super::Command),
    Raw {
        #[serde(rename = "wireJson")]
        wire_json: String,
    },
    InvalidFrame,
    Disconnected {
        reason: ConnectError,
    },
}

/// Standalone Bilibili binary-protocol client. Desktop still uses its own strict binding.
pub struct Client {
    endpoint: Endpoint,
    room_id: String,
    protocol: Protocol,
    auth: Vec<u8>,
    heartbeat: Vec<u8>,
    timing: ClientTiming,
    reconnect: Option<Reconnect>,
    brotli: Option<Arc<BrotliDecoder>>,
    room_index: Option<usize>,
    streamer_uid: Option<u64>,
}

type PopularityReply = oneshot::Sender<Result<u32, ConnectError>>;

enum Request {
    Popularity(PopularityReply),
    Binary(Vec<u8>, oneshot::Sender<Result<(), ConnectError>>),
}

/// Controls a running client created by `Client::spawn`.
#[derive(Clone)]
pub struct ClientHandle {
    requests: Sender<Request>,
    stop: watch::Sender<bool>,
}

impl ClientHandle {
    /// Sends a heartbeat on the current connection and waits for the next reply.
    pub async fn request_popularity(&self) -> Result<u32, ConnectError> {
        let (tx, rx) = oneshot::channel();
        self.requests
            .send(Request::Popularity(tx))
            .await
            .map_err(|_| ConnectError::Closed)?;
        rx.await.map_err(|_| ConnectError::Closed)?
    }

    /// Sends caller-supplied bytes through the trusted SDK connection.
    pub async fn send_binary(&self, bytes: Vec<u8>) -> Result<(), ConnectError> {
        if !(HEADER_BYTES..=MAX_FRAME_BYTES).contains(&bytes.len()) {
            return Err(ConnectError::InvalidConfiguration);
        }
        let (tx, rx) = oneshot::channel();
        self.requests
            .send(Request::Binary(bytes, tx))
            .await
            .map_err(|_| ConnectError::Closed)?;
        rx.await.map_err(|_| ConnectError::Closed)?
    }

    pub fn close(&self) {
        self.stop.send_replace(true);
    }
}

impl Client {
    pub fn new(
        endpoint: Endpoint,
        room_id: u64,
        protocol: Protocol,
        auth: AuthBody,
        timing: ClientTiming,
        reconnect: Option<Reconnect>,
    ) -> Result<Self, ConnectError> {
        let valid_duration =
            |duration: Duration| !duration.is_zero() && duration <= Duration::from_secs(3600);
        if room_id == 0
            || !endpoint.valid()
            || !valid_duration(timing.handshake)
            || !valid_duration(timing.heartbeat_interval)
            || !valid_duration(timing.heartbeat_deadline)
            || timing.heartbeat_interval >= timing.heartbeat_deadline
            || reconnect.is_some_and(|retry| !valid_duration(retry.delay))
        {
            return Err(ConnectError::InvalidConfiguration);
        }
        let auth = match auth {
            AuthBody::Web {
                uid,
                key,
                buvid,
                protocol_version,
            } => {
                if !matches!(protocol, Protocol::Web)
                    || !matches!(protocol_version, 0..=3)
                    || key.len() > 8192
                    || buvid.len() > 256
                {
                    return Err(ConnectError::InvalidConfiguration);
                }
                auth_packet(&serde_json::to_vec(&json!({
                    "uid": uid, "roomid": room_id, "protover": protocol_version, "platform": "web",
                    "type": 2, "buvid": buvid, "key": key,
                }))
                .expect("fixed web auth format"))?
            }
            AuthBody::Json(value) if value.is_object() => {
                let body =
                    serde_json::to_vec(&value).map_err(|_| ConnectError::InvalidConfiguration)?;
                auth_packet(&body)?
            }
            AuthBody::Bytes(bytes) => auth_packet(&bytes)?,
            AuthBody::Packet(bytes) if valid_auth_packet(&bytes) => bytes,
            AuthBody::Packet(_) | AuthBody::Json(_) => {
                return Err(ConnectError::InvalidConfiguration)
            }
        };
        Ok(Self {
            endpoint,
            room_id: room_id.to_string(),
            protocol,
            auth,
            heartbeat: encode_packet(OP_HEARTBEAT, VER_INT, b"{}").expect("fixed heartbeat packet"),
            timing,
            reconnect,
            brotli: None,
            room_index: None,
            streamer_uid: None,
        })
    }

    pub fn with_brotli_decoder(mut self, decoder: Arc<BrotliDecoder>) -> Self {
        self.brotli = Some(decoder);
        self
    }

    pub fn with_room_context(
        mut self,
        room_index: Option<usize>,
        streamer_uid: Option<u64>,
    ) -> Self {
        self.room_index = room_index;
        self.streamer_uid = streamer_uid;
        self
    }

    /// Emits a bounded stream through the caller's channel. Dropping the receiver stops the client.
    pub async fn run(&self, output: &Sender<ClientEvent>) {
        self.drive(output, None, None).await;
    }

    /// Starts a native client with a bounded event stream and an active-connection handle.
    pub fn spawn(self) -> (ClientHandle, Receiver<ClientEvent>) {
        let (commands, requests) = mpsc::channel(16);
        let (stop, stop_signal) = watch::channel(false);
        let (events, output) = mpsc::channel(64);
        tokio::spawn(async move { self.drive(&events, Some(requests), Some(stop_signal)).await });
        (
            ClientHandle {
                requests: commands,
                stop,
            },
            output,
        )
    }

    async fn drive(
        &self,
        output: &Sender<ClientEvent>,
        mut requests: Option<Receiver<Request>>,
        mut stop: Option<watch::Receiver<bool>>,
    ) {
        let mut attempt = 0;
        loop {
            let reason = tokio::select! {
                _ = output.closed() => return,
                result = self.link(output, attempt, &mut requests, &mut stop) => result.err().unwrap_or(ConnectError::Closed),
            };
            if output
                .send(ClientEvent::Disconnected { reason })
                .await
                .is_err()
            {
                return;
            }
            let Some(retry) = self.reconnect.filter(|retry| attempt < retry.max_retries) else {
                return;
            };
            if matches!(
                reason,
                ConnectError::AuthenticationRejected | ConnectError::Stopped
            ) {
                return;
            }
            attempt += 1;
            tokio::select! {
                _ = output.closed() => return,
                _ = stopped(&mut stop) => return,
                _ = sleep(retry.delay) => {}
            }
        }
    }

    async fn link(
        &self,
        output: &Sender<ClientEvent>,
        attempt: usize,
        requests: &mut Option<Receiver<Request>>,
        stop: &mut Option<watch::Receiver<bool>>,
    ) -> Result<(), ConnectError> {
        let timing = self.timing;
        let mut socket = tokio::select! {
            biased;
            _ = stopped(stop) => return Err(ConnectError::Stopped),
            result = timeout(timing.handshake, self.endpoint.connect()) =>
                result.map_err(|_| ConnectError::Connect)?.map_err(|_| ConnectError::Connect)?,
        };
        publish(output, ClientEvent::SocketOpen { attempt }).await?;
        tokio::select! {
            biased;
            _ = stopped(stop) => return Err(ConnectError::Stopped),
            result = write(&mut socket, &self.auth, timing.handshake) => result?,
        }
        let mut deadline = Instant::now() + timing.handshake;
        let mut heartbeat_at = None;
        let mut replies: Vec<PopularityReply> = Vec::new();
        loop {
            let bytes = tokio::select! {
                _ = stopped(stop) => {
                    let _ = timeout(timing.handshake, socket.close()).await;
                    return Err(ConnectError::Stopped);
                }
                _ = sleep_until(deadline) => return Err(if heartbeat_at.is_some() {
                    ConnectError::HeartbeatTimeout
                } else {
                    ConnectError::HandshakeTimeout
                }),
                _ = sleep_until(heartbeat_at.unwrap_or(deadline)), if heartbeat_at.is_some() => {
                    write(&mut socket, &self.heartbeat, timing.handshake).await?;
                    heartbeat_at = Some(Instant::now() + timing.heartbeat_interval);
                    continue;
                }
                message = request(requests) => {
                    match message {
                        Request::Popularity(reply) => {
                            if heartbeat_at.is_none() {
                                let _ = reply.send(Err(ConnectError::NotAuthenticated));
                            } else if replies.len() >= 16 {
                                let _ = reply.send(Err(ConnectError::Busy));
                            } else {
                                if replies.is_empty() {
                                    write(&mut socket, &self.heartbeat, timing.handshake).await?;
                                    heartbeat_at = Some(Instant::now() + timing.heartbeat_interval);
                                }
                                replies.push(reply);
                            }
                        }
                        Request::Binary(bytes, reply) => {
                            let result = if heartbeat_at.is_some() {
                                write(&mut socket, &bytes, timing.handshake).await
                            } else {
                                Err(ConnectError::NotAuthenticated)
                            };
                            let _ = reply.send(result);
                            if result == Err(ConnectError::Write) {
                                return result;
                            }
                        }
                    }
                    continue;
                }
                result = socket.read() => result.map_err(|_| ConnectError::Read)?,
            };
            let Some(bytes) = bytes else { return Ok(()) };
            let frame = match decode_with_context(
                &bytes,
                EventContext {
                    room_id: &self.room_id,
                    received_at: now_ms(),
                    room_index: self.room_index,
                    streamer_uid: self.streamer_uid,
                },
                self.protocol,
                self.brotli.as_deref(),
            ) {
                Ok(frame) => frame,
                Err(_) => {
                    publish(output, ClientEvent::InvalidFrame).await?;
                    continue;
                }
            };
            for packet in frame.packets {
                match packet {
                    Packet::Auth { code } if heartbeat_at.is_none() => {
                        if code != 0 {
                            return Err(ConnectError::AuthenticationRejected);
                        }
                        write(&mut socket, &self.heartbeat, timing.handshake).await?;
                        let now = Instant::now();
                        heartbeat_at = Some(now + timing.heartbeat_interval);
                        deadline = now + timing.heartbeat_deadline;
                        publish(output, ClientEvent::Authenticated).await?;
                    }
                    Packet::Heartbeat { popularity } if heartbeat_at.is_some() => {
                        deadline = Instant::now() + timing.heartbeat_deadline;
                        for reply in replies.drain(..) {
                            let _ = reply.send(Ok(popularity));
                        }
                        publish(output, ClientEvent::Heartbeat { popularity }).await?;
                    }
                    Packet::Command(command) if heartbeat_at.is_some() => {
                        publish(output, ClientEvent::Command(command)).await?;
                    }
                    Packet::Raw { wire_json } if heartbeat_at.is_some() => {
                        publish(output, ClientEvent::Raw { wire_json }).await?;
                    }
                    _ => {}
                }
            }
        }
    }
}

const MAX_AUTH_BODY: usize = 16 * 1024;

fn auth_packet(body: &[u8]) -> Result<Vec<u8>, ConnectError> {
    if body.is_empty() || body.len() > MAX_AUTH_BODY {
        return Err(ConnectError::InvalidConfiguration);
    }
    encode_packet(OP_AUTH, VER_INT, body).map_err(|_| ConnectError::InvalidConfiguration)
}

fn valid_auth_packet(bytes: &[u8]) -> bool {
    let Some((header, _)) = bytes.split_first_chunk::<HEADER_BYTES>() else {
        return false;
    };
    let [a, b, c, d, e, f, _, _, i, j, k, l, ..] = *header;
    let length = u32::from_be_bytes([a, b, c, d]) as usize;
    let header_length = usize::from(u16::from_be_bytes([e, f]));
    length == bytes.len()
        && (HEADER_BYTES..length).contains(&header_length)
        && length - header_length <= MAX_AUTH_BODY
        && length <= MAX_FRAME_BYTES
        && u32::from_be_bytes([i, j, k, l]) == OP_AUTH
}

async fn request(requests: &mut Option<Receiver<Request>>) -> Request {
    if let Some(receiver) = requests {
        if let Some(message) = receiver.recv().await {
            return message;
        }
        *requests = None;
    }
    std::future::pending().await
}

async fn stopped(stop: &mut Option<watch::Receiver<bool>>) {
    if let Some(receiver) = stop {
        if receiver.wait_for(|value| *value).await.is_ok() {
            return;
        }
        *stop = None;
    }
    std::future::pending().await
}

async fn publish(output: &Sender<ClientEvent>, event: ClientEvent) -> Result<(), ConnectError> {
    output.send(event).await.map_err(|_| ConnectError::Closed)
}

async fn write(socket: &mut Socket, bytes: &[u8], limit: Duration) -> Result<(), ConnectError> {
    timeout(limit, socket.write(bytes))
        .await
        .map_err(|_| ConnectError::Write)?
        .map_err(|_| ConnectError::Write)
}

type WebSocket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

enum Socket {
    Web(Box<WebSocket>),
    Tcp(TcpPackets),
}

impl Endpoint {
    fn valid(&self) -> bool {
        match self {
            Self::WebSocket(url) => {
                let secure = url.scheme() == "wss";
                let fixture = cfg!(feature = "fixture-upstream")
                    && url.scheme() == "ws"
                    && url.host_str() == Some("127.0.0.1");
                (secure || fixture)
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
            }
            Self::Tcp { host, port } => {
                *port != 0
                    && !host.is_empty()
                    && host.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':')
                    })
            }
        }
    }

    async fn connect(&self) -> io::Result<Socket> {
        match self {
            Self::WebSocket(url) => {
                let mut request = url
                    .as_str()
                    .into_client_request()
                    .map_err(io::Error::other)?;
                request.headers_mut().insert(
                    header::ORIGIN,
                    HeaderValue::from_static("https://live.bilibili.com"),
                );
                let limits = WebSocketConfig::default()
                    .max_message_size(Some(MAX_FRAME_BYTES))
                    .max_frame_size(Some(MAX_FRAME_BYTES))
                    .max_write_buffer_size(MAX_FRAME_BYTES);
                let (socket, _) = tokio_tungstenite::connect_async_tls_with_config(
                    request,
                    Some(limits),
                    true,
                    Some(tls_connector()),
                )
                .await
                .map_err(io::Error::other)?;
                Ok(Socket::Web(Box::new(socket)))
            }
            Self::Tcp { host, port } => {
                let stream = TcpStream::connect((host.as_str(), *port)).await?;
                stream.set_nodelay(true)?;
                Ok(Socket::Tcp(TcpPackets {
                    stream,
                    pending: Vec::new(),
                }))
            }
        }
    }
}

impl Socket {
    async fn close(&mut self) -> io::Result<()> {
        match self {
            Self::Web(socket) => SinkExt::close(socket.as_mut()).await.map_err(io::Error::other),
            Self::Tcp(socket) => socket.stream.shutdown().await,
        }
    }
    async fn write(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            Self::Web(socket) => socket
                .send(Message::Binary(data.to_vec().into()))
                .await
                .map_err(io::Error::other),
            Self::Tcp(socket) => socket.stream.write_all(data).await,
        }
    }

    async fn read(&mut self) -> io::Result<Option<Vec<u8>>> {
        match self {
            Self::Web(socket) => loop {
                match socket.next().await {
                    Some(Ok(Message::Binary(bytes))) => return Ok(Some(bytes.to_vec())),
                    Some(Ok(Message::Close(_))) | None => return Ok(None),
                    Some(Err(error)) => return Err(io::Error::other(error)),
                    _ => {}
                }
            },
            Self::Tcp(socket) => socket.read().await,
        }
    }
}

struct TcpPackets {
    stream: TcpStream,
    // The protocol timer may cancel a read. Bytes already read must survive.
    pending: Vec<u8>,
}

impl TcpPackets {
    async fn read(&mut self) -> io::Result<Option<Vec<u8>>> {
        loop {
            if let Some((prefix, _)) = self.pending.split_first_chunk::<4>() {
                let length = u32::from_be_bytes(*prefix) as usize;
                if !(HEADER_BYTES..=MAX_FRAME_BYTES).contains(&length) {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if self.pending.len() >= length {
                    return Ok(Some(self.pending.drain(..length).collect()));
                }
            }
            let mut chunk = [0; 8192];
            let length = self.stream.read(&mut chunk).await?;
            if length == 0 {
                return if self.pending.is_empty() {
                    Ok(None)
                } else {
                    Err(io::ErrorKind::UnexpectedEof.into())
                };
            }
            self.pending.extend_from_slice(&chunk[..length]);
        }
    }
}
