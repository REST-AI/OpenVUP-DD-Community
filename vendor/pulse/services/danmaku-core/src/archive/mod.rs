mod event;
mod export;
mod legacy_json;
mod lines;
mod manifest;
mod search;
mod store;

pub use event::{canonical_event, capture_content_parts, export_event, Corrections, Kind};
pub use export::{prepare_export, PreparedExport};
pub use legacy_json::parse_legacy_json;
pub use lines::{EventWindow, MAX_ARCHIVE_LINE_BYTES};
pub use manifest::{Coverage, Delivery, Manifest, Status};
pub use search::{FilterStats, Search};
pub use store::{Archive, ArchiveError, ArchiveRead, CaptureRef};

pub const SESSION_SCHEMA: &str = "openvup.session.v1";
pub const MAX_SESSION_EVENTS: usize = 3_312_485;
pub const MAX_EXPORT_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_SIDECAR_BYTES: u64 = 128 * 1024 * 1024;
pub const SOURCE_LINE_LIMIT: usize = 128 * 1024;
pub const SOURCE_PAGE: usize = 100;

pub fn is_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'A' | b'b' | b'B')
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

pub fn is_room_id(room: &str) -> bool {
    crate::events::valid_digits(room, 12)
}

pub(super) fn valid_timestamp(value: &serde_json::Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|value| *value > 1e12 && *value < 1e13)
}
