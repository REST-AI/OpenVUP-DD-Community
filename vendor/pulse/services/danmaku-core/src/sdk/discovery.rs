//! Read-only access to Bilibili's room ID and chat configuration endpoints.

use std::time::Duration;

use url::Url;

use super::room::{number, text};
use crate::provider_http::{Error, ProviderHttp};

const LIVE_API: &str = "https://api.live.bilibili.com";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_LIMIT: usize = 256 * 1024;
const DEFAULT_TCP_PORT: u16 = 2243;

pub struct Discovery {
    http: ProviderHttp,
}

/// Auth token deliberately kept out of Display, Debug and serialization.
pub struct RoomConfiguration {
    token: String,
    pub hosts: Vec<ChatHost>,
    raw: serde_json::Value,
}

impl RoomConfiguration {
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Original provider response for trusted callers. It contains the chat token.
    pub fn raw_response(&self) -> &serde_json::Value {
        &self.raw
    }
}

#[derive(Debug)]
pub struct ChatHost {
    pub name: String,
    pub websocket: Url,
    pub tcp_port: u16,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DiscoveryError {
    InvalidRoom,
    Unavailable,
    TimedOut,
    Challenge,
    Rejected(i64),
    BadResponse,
}

impl std::fmt::Display for DiscoveryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRoom => formatter.write_str("invalid room ID"),
            Self::Unavailable => formatter.write_str("room provider unavailable"),
            Self::TimedOut => formatter.write_str("room provider timed out"),
            Self::Challenge => formatter.write_str("room provider returned a challenge"),
            Self::Rejected(code) => write!(formatter, "room provider rejected request ({code})"),
            Self::BadResponse => formatter.write_str("invalid room provider response"),
        }
    }
}

impl std::error::Error for DiscoveryError {}

impl Discovery {
    pub fn new() -> Result<Self, DiscoveryError> {
        let http = ProviderHttp::new("OPENVUP_SDK_DISCOVERY_FIXTURE")
            .map_err(|_| DiscoveryError::Unavailable)?;
        Ok(Self { http })
    }

    pub async fn resolve_room(&self, short_id: u64) -> Result<u64, DiscoveryError> {
        let response = self
            .request("/room/v1/Room/mobileRoomInit", short_id)
            .await?;
        number(&response["data"]["room_id"])
            .filter(|id| *id > 0)
            .ok_or(DiscoveryError::BadResponse)
    }

    pub async fn configuration(&self, room_id: u64) -> Result<RoomConfiguration, DiscoveryError> {
        let response = self
            .request("/xlive/web-room/v1/index/getDanmuInfo", room_id)
            .await?;
        let data = &response["data"];
        let token = text(&data["token"])
            .filter(|value| value.len() <= 8192)
            .ok_or(DiscoveryError::BadResponse)?;
        let hosts: Vec<_> = data["host_list"]
            .as_array()
            .ok_or(DiscoveryError::BadResponse)?
            .iter()
            .filter_map(|data| {
                let name = text(&data["host"])?;
                if !name.ends_with(".chat.bilibili.com")
                    || !name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
                {
                    return None;
                }
                let mut websocket = Url::parse(&format!("wss://{name}/sub")).ok()?;
                if let Some(port) = port(&data["wss_port"]) {
                    websocket.set_port(Some(port)).ok()?;
                }
                Some(ChatHost {
                    name,
                    websocket,
                    tcp_port: port(&data["port"]).unwrap_or(DEFAULT_TCP_PORT),
                })
            })
            .collect();
        if hosts.is_empty() {
            return Err(DiscoveryError::BadResponse);
        }
        Ok(RoomConfiguration {
            token,
            hosts,
            raw: response,
        })
    }

    async fn request(&self, path: &str, room: u64) -> Result<serde_json::Value, DiscoveryError> {
        if room == 0 {
            return Err(DiscoveryError::InvalidRoom);
        }
        let response = self
            .http
            .get(
                LIVE_API,
                path,
                &[("id", &room.to_string())],
                REQUEST_TIMEOUT,
                RESPONSE_LIMIT,
            )
            .await
            .map_err(provider_error)?;
        match response["code"].as_i64() {
            Some(0) if response["data"].is_object() => Ok(response),
            Some(0) => Err(DiscoveryError::BadResponse),
            Some(code) => Err(DiscoveryError::Rejected(code)),
            None => Err(DiscoveryError::BadResponse),
        }
    }
}

fn port(value: &serde_json::Value) -> Option<u16> {
    u16::try_from(number(value)?).ok().filter(|port| *port > 0)
}

fn provider_error(error: Error) -> DiscoveryError {
    match error {
        Error::Timeout => DiscoveryError::TimedOut,
        Error::Status {
            challenge: true, ..
        } => DiscoveryError::Challenge,
        Error::Status { status, .. } => DiscoveryError::Rejected(i64::from(status.as_u16())),
        Error::Unavailable => DiscoveryError::Unavailable,
        Error::Invalid | Error::TooLarge => DiscoveryError::BadResponse,
    }
}
