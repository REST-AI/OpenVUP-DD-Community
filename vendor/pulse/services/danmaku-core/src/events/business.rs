use serde::Serialize;
use serde_json::Value;

/// Validated events on the reader and archive path.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
#[non_exhaustive]
pub enum BusinessEvent {
    Message(Timed<Message>),
    Gift(Timed<Gift>),
    Sc(Timed<SuperChat>),
    Guard(Timed<Guard>),
    ScDelete { ids: Vec<String> },
}

impl BusinessEvent {
    /// Adapts to the JSON schema used by the reader, OBS and existing archives.
    pub fn into_value(self) -> Value {
        serde_json::to_value(self).expect("business event contains only JSON values")
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Time {
    pub ts: f64,
    pub timestamp_source: TimestampSource,
    pub original_timestamp: Value,
    pub original_timestamp_unit: TimestampUnit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TimestampSource {
    Platform,
    Received,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TimestampUnit {
    Seconds,
    Milliseconds,
}

#[derive(Debug, Serialize)]
pub struct Timed<T> {
    #[serde(flatten)]
    pub data: T,
    #[serde(flatten)]
    pub time: Time,
}

#[derive(Debug, Serialize)]
pub struct Message {
    pub user: Value,
    pub text: String,
    pub parts: Vec<Value>,
    #[serde(flatten)]
    pub content: MessageContent,
}

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum MessageContent {
    Chat {
        whole: Option<Value>,
        reply: Option<Value>,
        mirrored: bool,
        send_type: Option<u64>,
    },
    Effect {
        effect: Value,
    },
    Notice {
        notice: Option<Value>,
        amount_fen: (),
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gift {
    pub user: Value,
    pub gift: Value,
    pub combo_id: Option<String>,
    pub amount_fen: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuperChat {
    pub sc_id: Option<String>,
    pub user: Value,
    pub parts: Vec<Value>,
    pub text: String,
    pub amount_fen: u64,
    pub duration_sec: Option<u64>,
    pub translation: Option<String>,
    pub audited: Option<bool>,
    pub avatar_frame: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Guard {
    pub user: Value,
    pub amount_fen: Option<u64>,
    pub guard_purchase: Value,
    pub guard_key: Option<String>,
    pub guard_order: Option<String>,
}
