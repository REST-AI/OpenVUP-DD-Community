use std::future::{pending, Future};
use std::io::Write;
use std::time::Duration;

use flate2::{write::GzEncoder, Compression};
use futures_util::{SinkExt, StreamExt};
use rmpv::Value as Pack;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::time::{self, Instant};
use tokio_tungstenite::{
    client_async_tls_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use url::{Host, Url};

use super::{messagepack, Failure, Result};
use crate::events::{is_js_whitespace, strict_integer, MAX_SAFE_INTEGER};

const ORIGIN: &str = "https://ukamnads.icu";
const MAX_FRAME: usize = 4 * 1024 * 1024;
const MAX_JSON: usize = 2 * 1024 * 1024;
const INVALID_ACK: Failure = Failure("danmakus-invalid-ack");

#[derive(Clone)]
pub(crate) struct AccountClient {
    http: reqwest::Client,
    origin: Url,
    timeout: Duration,
    fixture: bool,
}

fn endpoint(address: &str, scheme: &str, fixture: bool) -> Result<Url> {
    let invalid = Failure("danmakus-invalid-endpoint");
    let url = Url::parse(address).map_err(|_| invalid)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid);
    }
    let loopback =
        matches!(url.host(), Some(Host::Ipv4(ip)) if ip == std::net::Ipv4Addr::LOCALHOST);
    let local = cfg!(feature = "fixture-upstream")
        && fixture
        && loopback
        && url.port().is_some()
        && matches!((scheme, url.scheme()), ("https", "http") | ("wss", "ws"));
    let trusted = url.host_str().is_some_and(|host| {
        ["ukamnads.icu", "danmakus.com"].iter().any(|domain| {
            host == *domain
                || host
                    .strip_suffix(domain)
                    .and_then(|prefix| prefix.strip_suffix('.'))
                    .is_some_and(|prefix| {
                        prefix.split('.').all(|label| {
                            !label.is_empty()
                                && label
                                    .bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
                        })
                    })
        })
    }) && url.scheme() == scheme
        && url.port_or_known_default() == Some(443);
    if if fixture { local } else { trusted } {
        Ok(url)
    } else {
        Err(invalid)
    }
}

impl AccountClient {
    pub(crate) fn new(fixture_env: &str, timeout: Duration) -> Result<Self> {
        let fixture_value = std::env::var_os(fixture_env);
        if fixture_value.is_some() && !cfg!(feature = "fixture-upstream") {
            return Err(Failure("danmakus-fixture-unavailable"));
        }
        let fixture = fixture_value.is_some();
        let address = fixture_value
            .as_ref()
            .map(|value| value.to_str().ok_or(Failure("danmakus-invalid-endpoint")))
            .transpose()?
            .unwrap_or(ORIGIN);
        let origin = endpoint(address, "https", fixture)?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout);
        if fixture {
            builder = builder.no_proxy();
        }
        let http = builder
            .build()
            .map_err(|_| Failure("danmakus-provider-unavailable"))?;
        Ok(Self {
            http,
            origin,
            timeout,
            fixture,
        })
    }

    async fn get(&self, path: &str, token: &str) -> Result<Value> {
        if !(8..=512).contains(&token.encode_utf16().count()) || token.chars().any(is_js_whitespace)
        {
            return Err(Failure("danmakus-token-invalid"));
        }
        let mut value = reqwest::header::HeaderValue::from_str(token)
            .map_err(|_| Failure("danmakus-token-invalid"))?;
        value.set_sensitive(true);
        let mut response = self
            .http
            .get(
                self.origin
                    .join(path)
                    .map_err(|_| Failure("danmakus-invalid-endpoint"))?,
            )
            .header("Token", value)
            .send()
            .await
            .map_err(|_| Failure("danmakus-provider-unavailable"))?;
        match response.status() {
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
                return Err(Failure("danmakus-account-rejected"))
            }
            status if !status.is_success() => return Err(Failure("danmakus-provider-unavailable")),
            _ => {}
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Failure("danmakus-provider-unavailable"))?
        {
            if bytes.len() + chunk.len() > MAX_JSON {
                return Err(Failure("danmakus-response-limit"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let mut value: Value =
            serde_json::from_slice(&bytes).map_err(|_| Failure("danmakus-provider-unavailable"))?;
        if value.get("data").is_some() && value.get("code").is_some() {
            if strict_integer(&value["code"], 200) != Some(200) {
                return Err(Failure("danmakus-account-rejected"));
            }
            return Ok(value["data"].take());
        }
        Ok(value)
    }

    pub(crate) async fn identify(&self, token: &str) -> Result<Value> {
        self.get("/api/v2/account/info", token).await
    }

    pub(super) async fn connect(
        &self,
        token: &str,
        client_id: &str,
        account_id: &str,
        authorize: impl std::future::Future<Output = Result<()>>,
    ) -> Result<Connection> {
        let info = self.identify(token).await?;
        if crate::public_subject(
            info.get("id")
                .filter(|v| !v.is_null())
                .unwrap_or(&info["userId"]),
        )
        .as_deref()
            != Some(account_id)
        {
            return Err(Failure("danmakus-account-mismatch"));
        }
        let config = self.get("/api/v2/account/core-config", token).await?;
        let fallback = self
            .origin
            .join("/api/v2/core")
            .map_err(|_| Failure("danmakus-invalid-endpoint"))?;
        let runtime = config["runtimeUrl"]
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or(fallback.as_str());
        let mut address = endpoint(runtime, "https", self.fixture)?;
        address
            .set_scheme(if self.fixture { "ws" } else { "wss" })
            .map_err(|_| Failure("danmakus-invalid-endpoint"))?;
        if !address.path().ends_with("/ws") {
            address.set_path(&format!("{}/ws", address.path().trim_end_matches('/')));
        }
        let address = endpoint(address.as_str(), "wss", self.fixture)?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME))
            .max_frame_size(Some(MAX_FRAME))
            .max_write_buffer_size(MAX_FRAME * 2);
        let (ws, _) = time::timeout(self.timeout, async {
            let failed = Failure("danmakus-connect-failed");
            let host = address.host_str().ok_or(failed)?;
            let port = address.port_or_known_default().ok_or(failed)?;
            let stream = TcpStream::connect((host, port)).await.map_err(|_| failed)?;
            stream.set_nodelay(true).map_err(|_| failed)?;
            client_async_tls_with_config(
                address.as_str(),
                stream,
                Some(config),
                Some(crate::receiver::tls_connector()),
            )
            .await
            .map_err(|_| failed)
        })
        .await
        .map_err(|_| Failure("danmakus-connect-timeout"))??;
        let mut connection = Connection {
            ws,
            timeout: self.timeout,
            rules: Value::Null,
            ping: None,
        };
        authorize.await?;
        let auth = connection.request(1, 0, &messagepack::as_pack(&json!({
            "token":token, "clientId":client_id, "version":"openvup-headless/0.1.0", "rulesFormat":2
        })), 0x81).await?;
        if auth["success"] != true
            || auth["extractionRulesV2"]["version"].is_null()
            || !auth["extractionRulesV2"]["rules"].is_array()
        {
            return Err(Failure("danmakus-auth-or-rules-rejected"));
        }
        connection.rules = auth["extractionRulesV2"].clone();
        let interval = Duration::from_secs(15);
        let mut clock = time::interval_at(Instant::now() + interval, interval);
        clock.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        connection.ping = Some(clock);
        Ok(connection)
    }
}

pub(super) struct Connection {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    timeout: Duration,
    pub(super) rules: Value,
    ping: Option<time::Interval>,
}

impl Connection {
    async fn receive(&mut self) -> Result<(u8, u32, Vec<u8>)> {
        let disconnected = Failure("danmakus-disconnected");
        loop {
            let message = tokio::select! {
                message = self.ws.next() => message,
                _ = async {
                    match &mut self.ping {
                        Some(ping) => { ping.tick().await; }
                        None => pending::<()>().await,
                    }
                } => {
                    self.ws.send(Message::Binary(vec![3, 0, 0, 0, 0].into())).await.map_err(|_| disconnected)?;
                    continue;
                }
            }.ok_or(disconnected)?.map_err(|_| disconnected)?;
            match message {
                Message::Binary(bytes) => {
                    let header = bytes.get(..5).ok_or(Failure("danmakus-invalid-frame"))?;
                    if header[0] == 0x8f {
                        return Err(disconnected);
                    }
                    let seq = u32::from_le_bytes(header[1..].try_into().expect("four bytes"));
                    return Ok((header[0], seq, bytes[5..].to_vec()));
                }
                Message::Ping(_) => self.ws.flush().await.map_err(|_| disconnected)?,
                Message::Pong(_) => {}
                _ => return Err(disconnected),
            }
        }
    }

    pub(super) async fn prepare<T>(&mut self, work: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::pin!(work);
        loop {
            tokio::select! {
                result = &mut work => return result,
                message = self.receive() => { message?; }
            }
        }
    }

    async fn request(&mut self, op: u8, seq: u32, payload: &Pack, expected: u8) -> Result<Value> {
        let body = messagepack::encode(payload)?;
        if body.len() + 5 > MAX_FRAME {
            return Err(Failure("danmakus-frame-limit"));
        }
        let mut bytes = Vec::with_capacity(body.len() + 5);
        bytes.push(op);
        bytes.extend(seq.to_le_bytes());
        bytes.extend(body);
        let deadline = Instant::now() + self.timeout;
        time::timeout_at(deadline, async {
            let disconnected = Failure("danmakus-disconnected");
            self.ws
                .send(Message::Binary(bytes.into()))
                .await
                .map_err(|_| disconnected)?;
            loop {
                let (op, sequence, payload) = self.receive().await?;
                if op == expected && sequence == seq {
                    return messagepack::unpack(&payload, 100_000);
                }
            }
        })
        .await
        .map_err(|_| Failure("danmakus-timeout"))?
    }

    pub(super) async fn upload(
        &mut self,
        events: &[Value],
        authorize: impl Future<Output = Result<()>>,
    ) -> Result<(Vec<u64>, bool)> {
        let mut zip = GzEncoder::new(Vec::new(), Compression::default());
        zip.write_all(&messagepack::pack(&json!({"events": events}))?)
            .map_err(|_| Failure("danmakus-compression-failed"))?;
        let payload = Pack::Map(vec![
            ("compression".into(), "gzip".into()),
            (
                "payload".into(),
                Pack::Binary(
                    zip.finish()
                        .map_err(|_| Failure("danmakus-compression-failed"))?,
                ),
            ),
        ]);
        authorize.await?;
        let ack = self.request(2, 1, &payload, 0x82).await?;
        if !ack.is_object()
            || ack
                .get("error")
                .is_some_and(|error| !matches!(error, Value::Null | Value::Bool(false)))
            || ack.get("code").is_some_and(|code| {
                !code.is_null()
                    && !matches!(code.as_str(), Some("OK" | "SUCCESS" | "200"))
                    && code.as_u64() != Some(200)
            })
        {
            return Err(Failure("danmakus-batch-rejected"));
        }
        let ids: Vec<u64> = events
            .iter()
            .map(|event| event["localId"].as_u64().expect("outbox id"))
            .collect();
        let mut rejected = std::collections::HashSet::new();
        if let Some(rows) = ack.get("rejected").filter(|rows| !rows.is_null()) {
            for row in rows.as_array().ok_or(INVALID_ACK)? {
                let id = ack_number(&row["localId"])
                    .filter(|id| ids.contains(id))
                    .ok_or(INVALID_ACK)?;
                if !rejected.insert(id) {
                    return Err(INVALID_ACK);
                }
            }
        }
        if ack_number(&ack["acceptedCount"]) != Some((ids.len() - rejected.len()) as u64) {
            return Err(INVALID_ACK);
        }
        Ok((
            ids.into_iter()
                .filter(|id| !rejected.contains(id))
                .collect(),
            rejected.is_empty(),
        ))
    }
}

fn ack_number(value: &Value) -> Option<u64> {
    strict_integer(value, MAX_SAFE_INTEGER)
        .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
}
