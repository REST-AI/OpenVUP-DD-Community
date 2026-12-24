use std::fs::File;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

use serde_json::Value;

use super::{
    export_event, parse_legacy_json, ArchiveError, Corrections, EventWindow, Kind, Manifest,
    MAX_EXPORT_BYTES, MAX_SESSION_EVENTS, SESSION_SCHEMA,
};

const TOO_LARGE: ArchiveError = ArchiveError("archive-export-too-large");
const UNAVAILABLE: ArchiveError = ArchiveError("archive-unavailable");

pub struct PreparedExport {
    pub prefix: Vec<u8>,
    pub events: File,
    pub byte_len: u64,
}

/// Prepare every bounded export byte before exposing response headers. The
/// anonymous temporary file holds the event body without retaining it on the heap.
pub fn prepare_export(
    mut manifest: Manifest,
    window: Option<EventWindow>,
    corrections: &Corrections,
    temporary_directory: &Path,
    cancelled: impl FnMut() -> bool,
) -> Result<PreparedExport, ArchiveError> {
    let file = tempfile::tempfile_in(temporary_directory).map_err(|_| UNAVAILABLE)?;
    let mut output = BufWriter::with_capacity(64 * 1024, file);
    let previous_count = manifest.event_count;
    manifest.event_count = 0;
    manifest.event_counts = super::manifest::Counts::default();
    let mut payload_bytes = 0u64;
    let mut invalid = 0usize;
    if let Some(window) = window {
        window
            .scan_cancellable(cancelled, |line| {
                let Some(value) = line
                    .and_then(|bytes| parse_legacy_json(bytes).ok())
                    .and_then(|row| export_event(&row, &manifest.id, corrections))
                else {
                    invalid += 1;
                    return Ok(());
                };
                let bytes = serde_json::to_vec(&value)?;
                let separator = u64::from(manifest.event_count != 0);
                payload_bytes += bytes.len() as u64 + separator;
                if manifest.event_count >= MAX_SESSION_EVENTS || payload_bytes > MAX_EXPORT_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::FileTooLarge,
                        "archive-export-too-large",
                    ));
                }
                if separator != 0 {
                    output.write_all(b",")?;
                }
                output.write_all(&bytes)?;
                manifest.event_count += 1;
                if let Some(kind) = Kind::from_value(value.get("type").unwrap_or(&Value::Null)) {
                    manifest.event_counts.add(kind);
                }
                Ok(())
            })
            .map_err(|error| match error.kind() {
                io::ErrorKind::FileTooLarge => TOO_LARGE,
                io::ErrorKind::Interrupted => ArchiveError("scan-cancelled"),
                _ => UNAVAILABLE,
            })?;
    } else if previous_count > 0 {
        invalid += 1;
    }
    if invalid > 0 {
        manifest.coverage.integrity = "truncated-log".into();
        manifest.coverage.rejected_events =
            manifest.coverage.rejected_events.saturating_add(invalid);
    }
    let public = serde_json::to_vec(&manifest.public_value()).map_err(|_| UNAVAILABLE)?;
    let mut prefix = format!(r#"{{"schema":"{SESSION_SCHEMA}","session":"#).into_bytes();
    prefix.extend_from_slice(&public);
    prefix.extend_from_slice(br#","events":["#);
    let byte_len = prefix.len() as u64 + payload_bytes + 2;
    if byte_len > MAX_EXPORT_BYTES {
        return Err(TOO_LARGE);
    }
    let mut events = output.into_inner().map_err(|_| UNAVAILABLE)?;
    events.seek(SeekFrom::Start(0)).map_err(|_| UNAVAILABLE)?;
    Ok(PreparedExport {
        prefix,
        events,
        byte_len,
    })
}
