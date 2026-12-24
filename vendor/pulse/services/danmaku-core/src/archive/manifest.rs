use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::events::{field, strict_integer, truncate, MAX_SAFE_INTEGER};

use super::{is_room_id, is_session_id, Kind};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Recording,
    Complete,
    Interrupted,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Counts {
    pub message: usize,
    pub sc: usize,
    pub gift: usize,
    pub guard: usize,
}

impl Counts {
    pub(super) fn add(&mut self, kind: Kind) {
        match kind {
            Kind::Message => self.message += 1,
            Kind::SuperChat => self.sc += 1,
            Kind::Gift => self.gift += 1,
            Kind::Guard => self.guard += 1,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Coverage {
    pub completeness: String,
    pub start_reason: String,
    pub end_reason: Option<String>,
    pub capture_started_at: Option<u64>,
    pub capture_ended_at: Option<u64>,
    pub platform_live_at: Option<f64>,
    pub platform_ended_at: Option<f64>,
    pub gap_count: usize,
    pub rejected_events: usize,
    pub integrity: String,
    pub recovered: bool,
}

impl Default for Coverage {
    fn default() -> Self {
        Self {
            completeness: "observed-window".into(),
            start_reason: String::new(),
            end_reason: None,
            capture_started_at: None,
            capture_ended_at: None,
            platform_live_at: None,
            platform_ended_at: None,
            gap_count: 0,
            rejected_events: 0,
            integrity: "ok".into(),
            recovered: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub auth_id: String,
    pub enabled_at: u64,
    pub streamer_uid: u64,
}

impl Delivery {
    pub(super) fn is_valid(&self) -> bool {
        is_session_id(&self.auth_id)
            && (1..=MAX_SAFE_INTEGER).contains(&self.streamer_uid)
            && self.enabled_at <= MAX_SAFE_INTEGER
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub room_id: String,
    pub title: String,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub status: Status,
    pub source: String,
    pub event_count: usize,
    pub event_counts: Counts,
    pub first_event_at: Option<f64>,
    pub last_event_at: Option<f64>,
    pub updated_at: u64,
    pub coverage: Coverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_rejected: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_offsets: Option<Vec<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_bytes: Option<u64>,
}

impl Default for Manifest {
    fn default() -> Self {
        Self {
            id: String::new(),
            room_id: String::new(),
            title: String::new(),
            started_at: 0.0,
            ended_at: None,
            status: Status::Interrupted,
            source: "blivedm".into(),
            event_count: 0,
            event_counts: Counts::default(),
            first_event_at: None,
            last_event_at: None,
            updated_at: 0,
            coverage: Coverage::default(),
            delivery: None,
            source_event_count: None,
            source_rejected: None,
            source_offsets: None,
            source_bytes: None,
        }
    }
}

impl Manifest {
    pub(super) fn from_disk(mut document: Value, folder: &str) -> Option<Self> {
        let status = field(&document, "status").as_str()?;
        if !matches!(status, "recording" | "complete" | "interrupted") {
            return None;
        }
        let source = document.as_object_mut()?;
        // Missing or malformed optional metadata in early on-disk files is
        // projected to the same defaults as the legacy JSONL reader.
        source.retain(|key, value| match key.as_str() {
            "id" | "roomId" | "title" | "source" => value.is_string(),
            "startedAt" => value.is_number(),
            "endedAt" | "firstEventAt" | "lastEventAt" => value.is_null() || value.is_number(),
            "status" => true,
            "eventCount" | "updatedAt" => strict_integer(value, MAX_SAFE_INTEGER).is_some(),
            "eventCounts" | "coverage" | "delivery" => value.is_object(),
            "sourceOffsets" => value.is_array(),
            "sourceEventCount" | "sourceRejected" | "sourceBytes" => value.is_u64(),
            _ => false,
        });
        if let Some(coverage) = source.get_mut("coverage").and_then(Value::as_object_mut) {
            coverage.retain(|key, value| {
                value.is_null()
                    && matches!(
                        key.as_str(),
                        "endReason"
                            | "captureStartedAt"
                            | "captureEndedAt"
                            | "platformLiveAt"
                            | "platformEndedAt"
                    )
                    || match key.as_str() {
                        "startReason" | "endReason" | "integrity" => value.is_string(),
                        "platformLiveAt" | "platformEndedAt" => value.is_number(),
                        "captureStartedAt" | "captureEndedAt" | "gapCount" | "rejectedEvents" => {
                            value.is_u64()
                        }
                        "recovered" => value.is_boolean(),
                        _ => false,
                    }
            });
        }
        if let Some(counts) = source.get_mut("eventCounts").and_then(Value::as_object_mut) {
            counts.retain(|key, value| {
                matches!(key.as_str(), "message" | "sc" | "gift" | "guard") && value.is_u64()
            });
        }
        if source.get("delivery").is_some_and(|value| {
            serde_json::from_value::<Delivery>(value.clone())
                .ok()
                .is_none_or(|d| !d.is_valid())
        }) {
            source.shift_remove("delivery");
        }
        if source
            .get("sourceOffsets")
            .and_then(Value::as_array)
            .is_some_and(|values| values.iter().any(|value| !value.is_u64()))
        {
            source.shift_remove("sourceOffsets");
        }
        let mut manifest: Self = serde_json::from_value(document).ok()?;
        let valid = manifest.id == folder
            && is_session_id(folder)
            && is_room_id(&manifest.room_id)
            && manifest.started_at > 1e12
            && manifest.started_at < 1e13;
        if !valid {
            return None;
        }
        if manifest.source != "bilibili-websocket" {
            manifest.source = "blivedm".into();
        }
        manifest
            .coverage
            .capture_started_at
            .get_or_insert(manifest.started_at as u64);
        if manifest.status != Status::Complete || manifest.delivery.is_none() {
            manifest.delivery = None;
            manifest.source_event_count = None;
            manifest.source_rejected = None;
            manifest.source_offsets = None;
            manifest.source_bytes = None;
        }
        Some(manifest)
    }

    pub fn public_value(&self) -> Value {
        let mut value = serde_json::to_value(self).expect("validated session manifest");
        let object = value.as_object_mut().expect("session object");
        for private in [
            "delivery",
            "sourceEventCount",
            "sourceRejected",
            "sourceOffsets",
            "sourceBytes",
        ] {
            object.shift_remove(private);
        }
        value["title"] = truncate(&self.title, 200).into();
        value["coverage"]["startReason"] = truncate(&self.coverage.start_reason, 40).into();
        value["coverage"]["endReason"] = self
            .coverage
            .end_reason
            .as_deref()
            .filter(|reason| !reason.is_empty())
            .map(|reason| truncate(reason, 40))
            .into();
        value["coverage"]["integrity"] = if self.coverage.integrity.is_empty() {
            "ok".into()
        } else {
            truncate(&self.coverage.integrity, 40).into()
        };
        value
    }

    pub(super) fn disk_value(&self) -> Value {
        let mut value = self.public_value();
        if self.status == Status::Complete && self.delivery.is_some() {
            value["delivery"] = serde_json::to_value(&self.delivery).expect("delivery scope");
            value["sourceEventCount"] =
                serde_json::to_value(self.source_event_count).expect("source event count");
            value["sourceRejected"] =
                serde_json::to_value(self.source_rejected).expect("source rejected count");
            value["sourceOffsets"] =
                serde_json::to_value(&self.source_offsets).expect("source offsets");
            value["sourceBytes"] = serde_json::to_value(self.source_bytes).expect("source bytes");
        }
        value
    }

    pub(super) fn add(&mut self, kind: Kind, timestamp: f64) {
        self.event_count = self.event_count.saturating_add(1);
        self.event_counts.add(kind);
        self.first_event_at = Some(
            self.first_event_at
                .map_or(timestamp, |first| first.min(timestamp)),
        );
        self.last_event_at = Some(
            self.last_event_at
                .map_or(timestamp, |last| last.max(timestamp)),
        );
    }
}
