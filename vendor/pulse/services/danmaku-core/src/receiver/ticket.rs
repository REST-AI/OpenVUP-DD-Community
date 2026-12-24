use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

const DESKTOP_TICKET_MS: u64 = 5 * 60_000;
const EXTENSION_TICKET_MS: u64 = 15 * 60_000;
const MAX_ROOM: u64 = 999_999_999_999;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Desktop,
    Extension,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    url: String,
    ua: String,
    auth: TicketAuth,
    expires_at: Option<u64>,
}

#[derive(Deserialize)]
struct TicketAuth {
    uid: u64,
    roomid: u64,
    key: String,
    buvid: String,
}

pub struct Binding {
    pub(super) endpoint: Url,
    pub(super) ua: String,
    pub(super) expires_at: u64,
    auth: TicketAuth,
}

#[derive(Serialize)]
struct Authentication<'a> {
    uid: u64,
    roomid: u64,
    protover: u8,
    platform: &'static str,
    #[serde(rename = "type")]
    client_type: u8,
    buvid: &'a str,
    key: &'a str,
}

impl Binding {
    pub fn validate(ticket: Ticket, room: &str, mode: Mode, now_ms: u64) -> Option<Self> {
        let Ticket {
            url,
            ua,
            auth,
            expires_at,
        } = ticket;
        if url.len() > 270
            || ua.is_empty()
            || ua.len() > 512
            || ua.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        {
            return None;
        }
        let endpoint = Url::parse(&url).ok()?;
        if endpoint.scheme() != "wss"
            || !endpoint.host_str().is_some_and(chat_host)
            || !matches!(endpoint.port(), None | Some(2245))
            || !bare_endpoint(&endpoint)
        {
            return None;
        }
        if !(1..=MAX_ROOM).contains(&auth.roomid)
            || auth.roomid.to_string() != room
            || !(1..=MAX_SAFE_INTEGER).contains(&auth.uid)
            || !(1..=8192).contains(&auth.key.len())
            || auth.buvid.len() > 256
        {
            return None;
        }
        if mode == Mode::Desktop
            && (!ua.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
                || !printable(&auth.key)
                || !printable(&auth.buvid))
        {
            return None;
        }
        let max_age = if mode == Mode::Desktop {
            DESKTOP_TICKET_MS
        } else {
            EXTENSION_TICKET_MS
        };
        let max_age = now_ms.saturating_add(max_age);
        let expires_at = expires_at.unwrap_or(max_age).min(max_age);
        (expires_at > now_ms).then_some(Self {
            endpoint,
            ua,
            expires_at,
            auth,
        })
    }

    pub(super) fn room_id(&self) -> u64 {
        self.auth.roomid
    }

    pub fn ticket_digest(&self) -> [u8; 32] {
        Sha256::digest(self.auth.key.as_bytes()).into()
    }

    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }

    pub(super) fn authentication_body(&self) -> Vec<u8> {
        serde_json::to_vec(&Authentication {
            uid: self.auth.uid,
            roomid: self.auth.roomid,
            protover: 3,
            platform: "web",
            client_type: 2,
            buvid: &self.auth.buvid,
            key: &self.auth.key,
        })
        .expect("fixed authentication format")
    }
}

fn printable(value: &str) -> bool {
    value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

fn chat_host(host: &str) -> bool {
    host.len() <= 253
        && host
            .strip_suffix(".chat.bilibili.com")
            .is_some_and(|prefix| {
                prefix.split('.').all(|label| {
                    let bytes = label.as_bytes();
                    bytes.len() <= 63
                        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                        && bytes
                            .iter()
                            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
                })
            })
}

pub(super) fn bare_endpoint(url: &Url) -> bool {
    url.path() == "/sub"
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}
