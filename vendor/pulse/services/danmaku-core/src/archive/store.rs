use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use uuid::Uuid;

use super::{
    canonical_event, export_event, is_room_id, is_session_id, parse_legacy_json, valid_timestamp,
    Corrections, Coverage, Delivery, EventWindow, Kind, Manifest, Status, MAX_ARCHIVE_LINE_BYTES,
    MAX_SESSION_EVENTS, MAX_SIDECAR_BYTES, SOURCE_LINE_LIMIT, SOURCE_PAGE,
};
use crate::events::{field, truncate, valid_digits};

const EVENT_BYTES: u64 = MAX_SESSION_EVENTS as u64 * MAX_ARCHIVE_LINE_BYTES as u64;
const CONTRIBUTION_BYTES: u64 = MAX_SESSION_EVENTS as u64 * SOURCE_LINE_LIMIT as u64;
const MANIFEST_BYTES: u64 = 64 * 1024 + MAX_SESSION_EVENTS.div_ceil(SOURCE_PAGE) as u64 * 17;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ArchiveError(pub &'static str);

impl fmt::Display for ArchiveError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(self.0)
    }
}

#[cfg(feature = "local-service")]
pub(crate) struct ContributionFile {
    path: PathBuf,
    start: u64,
    length: u64,
    limit: usize,
    total: usize,
    sc: DeletedScRead,
}

#[cfg(feature = "local-service")]
impl ContributionFile {
    pub(crate) fn read(self) -> Result<crate::delivery::SourcePage, ArchiveError> {
        use std::io::{Seek, SeekFrom};
        let invalid = ArchiveError("consumer-source-incomplete");
        if !fs::symlink_metadata(&self.path)?.is_file() {
            return Err(invalid);
        }
        let mut file = File::open(self.path)?;
        file.seek(SeekFrom::Start(self.start))?;
        let mut bytes = vec![0; self.length as usize];
        file.read_exact(&mut bytes)?;
        let bytes = bytes.strip_suffix(b"\n").ok_or(invalid)?;
        let rows: Vec<Value> = bytes
            .split(|byte| *byte == b'\n')
            .map(|line| {
                if line.len() >= SOURCE_LINE_LIMIT {
                    return Err(invalid);
                }
                serde_json::from_slice(line).map_err(|_| invalid)
            })
            .collect::<Result<_, _>>()?;
        if rows.len() != self.limit {
            return Err(invalid);
        }
        Ok(crate::delivery::SourcePage {
            total: self.total as u64,
            rows,
            deleted_sc: self.sc.scan(|| false)?.into_iter().collect(),
        })
    }
}

impl std::error::Error for ArchiveError {}

impl From<io::Error> for ArchiveError {
    fn from(error: io::Error) -> Self {
        Self(match error.kind() {
            io::ErrorKind::StorageFull => "ENOSPC",
            io::ErrorKind::PermissionDenied => "EACCES",
            io::ErrorKind::ReadOnlyFilesystem => "EROFS",
            io::ErrorKind::FileTooLarge => "archive-limit",
            _ => "archive-write-failed",
        })
    }
}

#[derive(Clone, Debug)]
pub struct CaptureRef {
    pub session_id: String,
    pub event_id: String,
}

struct Active {
    manifest: Manifest,
    log: File,
    log_bytes: u64,
    contribution: Option<File>,
}

/// Filesystem side of the local capture service. The runtime owns one writer
/// and provides serialization and queue limits.
pub struct Archive {
    root: PathBuf,
    history: HashMap<String, Manifest>,
    active: Option<Active>,
    room: Option<String>,
    observed_room: Option<String>,
    suppressed: HashSet<String>,
    pending_deletions: HashMap<String, Vec<String>>,
    pub recovery_warnings: usize,
    pub error: Option<ArchiveError>,
}

impl Archive {
    pub fn open(root: PathBuf, now: u64) -> Result<Self, ArchiveError> {
        secure_directory(&root)?;
        let mut archive = Self {
            root,
            history: HashMap::new(),
            active: None,
            room: None,
            observed_room: None,
            suppressed: HashSet::new(),
            pending_deletions: HashMap::new(),
            recovery_warnings: 0,
            error: None,
        };
        for entry in fs::read_dir(&archive.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name.to_str() else { continue };
            if !is_session_id(id) || !entry.file_type()?.is_dir() {
                continue;
            }
            match load_and_recover(&entry.path(), id, now) {
                Ok(Some(manifest)) => {
                    archive.history.insert(manifest.id.clone(), manifest);
                }
                Ok(None) => {}
                Err(_) => archive.recovery_warnings += 1,
            }
        }
        Ok(archive)
    }

    pub fn meta(&self, id: &str) -> Option<&Manifest> {
        self.active()
            .filter(|session| session.id == id)
            .or_else(|| self.history.get(id))
    }

    pub fn active(&self) -> Option<&Manifest> {
        self.active.as_ref().map(|active| &active.manifest)
    }

    pub fn latest_for_room(&self, room: &str) -> Option<&Manifest> {
        self.active()
            .filter(|session| session.room_id == room)
            .or_else(|| {
                self.history
                    .values()
                    .filter(|session| session.room_id == room)
                    .max_by(|a, b| {
                        let start = |session: &Manifest| {
                            session
                                .coverage
                                .capture_started_at
                                .map_or(session.started_at, |now| now as f64)
                        };
                        start(a).total_cmp(&start(b)).then(a.id.cmp(&b.id))
                    })
            })
    }

    pub fn snapshot(&self, pending: usize) -> Value {
        let active = self.active();
        let phase = if self.error.is_some() {
            "error"
        } else if active.is_some_and(|active| active.status == Status::Recording) {
            "recording"
        } else {
            "idle"
        };
        json!({
            "phase": phase,
            "sessionId": active.map(|active| &active.id),
            "roomId": self.room,
            "persistedEvents": active.map_or(0, |active| active.event_count),
            "pendingWrites": pending,
            "error": self.error.map(|error| error.0),
            "recoveryWarnings": self.recovery_warnings,
            "autoStartSuppressed": self.room.as_ref().is_some_and(|room| self.suppressed.contains(room)),
            "session": active.map(Manifest::public_value),
        })
    }

    pub fn listing(&self, limit: usize, pending: usize) -> Value {
        let mut all: Vec<_> = self.history.values().chain(self.active()).collect();
        all.sort_by(|a, b| b.started_at.total_cmp(&a.started_at).then(b.id.cmp(&a.id)));
        let limit = limit.clamp(1, 100);
        json!({
            "schema": "openvup.session-list.v1",
            "sessions": all.iter().take(limit).map(|session| session.public_value()).collect::<Vec<_>>(),
            "total": all.len(),
            "truncated": all.len() > limit,
            "capture": self.snapshot(pending),
        })
    }

    pub fn observe_room(&mut self, room: &str, now: u64) -> Result<(), ArchiveError> {
        if !is_room_id(room) {
            return Err(ArchiveError("invalid-room"));
        }
        if self.active().is_some_and(|session| session.room_id != room) {
            self.end(Status::Interrupted, "room-change", now as f64, now)?;
        }
        self.room = Some(room.into());
        self.observed_room = Some(room.into());
        Ok(())
    }

    pub fn start(
        &mut self,
        room: &str,
        title: &str,
        now: u64,
        scope: Option<&Delivery>,
    ) -> Result<Manifest, ArchiveError> {
        if self
            .observed_room
            .as_deref()
            .is_some_and(|observed| observed != room)
        {
            return Err(ArchiveError("room-mismatch"));
        }
        self.suppressed.remove(room);
        self.begin(room, title, "manual", now as f64, now, scope)
    }

    pub fn finish(&mut self, id: Option<&str>, now: u64) -> Result<Option<Manifest>, ArchiveError> {
        let Some(active) = self.active() else {
            return Ok(None);
        };
        if id.is_some_and(|id| id != active.id) {
            return Err(ArchiveError("session-mismatch"));
        }
        self.suppressed.insert(active.room_id.clone());
        self.end(Status::Complete, "manual", now as f64, now)
    }

    pub fn note_gap(&mut self) -> Result<(), ArchiveError> {
        if let Some(active) = self
            .active
            .as_mut()
            .filter(|active| active.manifest.status == Status::Recording)
        {
            active.manifest.coverage.gap_count =
                active.manifest.coverage.gap_count.saturating_add(1);
            save_manifest(&self.root, &active.manifest)?;
        }
        Ok(())
    }

    pub fn lifecycle(
        &mut self,
        room: &str,
        live: bool,
        occurred_at: u64,
        now: u64,
        source: &Value,
        scope: Option<&Delivery>,
    ) -> Result<Option<Manifest>, ArchiveError> {
        if !is_room_id(room) {
            return Err(ArchiveError("invalid-room"));
        }
        self.room = Some(room.into());
        if live {
            self.suppressed.remove(room);
            if !self
                .active()
                .is_some_and(|active| active.room_id == room && active.status == Status::Recording)
            {
                self.begin(room, "", "platform-live", occurred_at as f64, now, scope)?;
                let active = self
                    .active
                    .as_mut()
                    .ok_or(ArchiveError("archive-unavailable"))?;
                append_source(active, &self.root, source, occurred_at as f64, scope);
                return Ok(Some(active.manifest.clone()));
            }
            let active = self
                .active
                .as_mut()
                .ok_or(ArchiveError("archive-unavailable"))?;
            if active.manifest.coverage.platform_live_at.is_none() {
                append_source(active, &self.root, source, occurred_at as f64, scope);
                active.manifest.coverage.platform_live_at = Some(occurred_at as f64);
                save_manifest(&self.root, &active.manifest)?;
            }
            return Ok(Some(active.manifest.clone()));
        }
        self.suppressed.insert(room.into());
        if let Some(active) = self
            .active
            .as_mut()
            .filter(|active| active.manifest.room_id == room)
        {
            append_source(active, &self.root, source, occurred_at as f64, scope);
            return self.end(Status::Complete, "platform-ended", occurred_at as f64, now);
        }
        Ok(None)
    }

    pub fn append(
        &mut self,
        room: &str,
        event: &Value,
        received_at: u64,
        source: &Value,
        scope: Option<&Delivery>,
    ) -> Result<Option<CaptureRef>, ArchiveError> {
        if let Some(error) = self.error {
            if let Some(active) = self.active.as_mut() {
                active.manifest.coverage.rejected_events =
                    active.manifest.coverage.rejected_events.saturating_add(1);
            }
            return Err(error);
        }
        if !is_room_id(room) || self.suppressed.contains(room) {
            return Ok(None);
        }
        let Some(kind) = Kind::from_value(field(event, "kind")) else {
            if let Some(active) = self.active.as_mut() {
                active.manifest.coverage.rejected_events =
                    active.manifest.coverage.rejected_events.saturating_add(1);
            }
            return Ok(None);
        };
        if self.active().is_none_or(|active| active.room_id != room) {
            let started = valid_timestamp(field(event, "ts")).unwrap_or(received_at as f64);
            self.begin(room, "", "observed-event", started, received_at, scope)?;
        }
        let active = self
            .active
            .as_mut()
            .ok_or(ArchiveError("archive-unavailable"))?;
        if active.manifest.status != Status::Recording {
            return Ok(None);
        }
        let event_id = format!("{}:{}", active.manifest.id, active.manifest.event_count + 1);
        let record =
            canonical_event(event, &event_id, received_at).expect("validated capture kind");
        let line = json_line(&record)?;
        let projected_size = active.log_bytes + line.len() as u64;
        if line.len() > MAX_ARCHIVE_LINE_BYTES
            || active.manifest.event_count >= MAX_SESSION_EVENTS
            || projected_size > EVENT_BYTES
        {
            return Err(ArchiveError("archive-limit"));
        }
        active.log.write_all(&line)?;
        active.log_bytes = projected_size;
        let occurred_at =
            valid_timestamp(field(&record, "occurredAt")).unwrap_or(received_at as f64);
        if !matches!(field(source, "cmd").as_str(), Some("LIVE" | "PREPARING")) {
            append_source(active, &self.root, source, occurred_at, scope);
        }
        active.manifest.add(kind, occurred_at);
        active.manifest.updated_at = received_at;
        if active.manifest.event_count.is_multiple_of(50) {
            active.log.sync_data()?;
            save_manifest(&self.root, &active.manifest)?;
        }
        Ok(Some(CaptureRef {
            session_id: active.manifest.id.clone(),
            event_id,
        }))
    }

    pub fn record_source_only(
        &mut self,
        room: &str,
        command: &Value,
        arrived: u64,
        scope: Option<&Delivery>,
    ) -> Result<(), ArchiveError> {
        if scope.is_none()
            || !source_allowed(command)
            || !is_room_id(room)
            || self.suppressed.contains(room)
        {
            return Ok(());
        }
        if let Some(error) = self.error {
            return Err(error);
        }
        if self.active().is_none_or(|active| active.room_id != room) {
            self.begin(room, "", "observed-event", arrived as f64, arrived, scope)?;
        }
        if let Some(active) = self.active.as_mut() {
            append_source(active, &self.root, command, arrived as f64, scope);
        }
        Ok(())
    }

    pub fn interrupt(&mut self, error: ArchiveError, now: u64) {
        self.interrupt_many(error, now, 1);
    }

    pub(crate) fn interrupt_many(&mut self, error: ArchiveError, now: u64, occurrences: usize) {
        let failure = *self.error.get_or_insert(error);
        if let Some(active) = self.active.as_mut() {
            active.manifest.status = Status::Interrupted;
            active.manifest.ended_at = Some(now as f64);
            active.manifest.coverage.end_reason = Some(failure.0.into());
            active.manifest.coverage.capture_ended_at = Some(now);
            active.manifest.coverage.integrity = "write-error".into();
            active.manifest.coverage.rejected_events = active
                .manifest
                .coverage
                .rejected_events
                .saturating_add(occurrences);
            self.suppressed.insert(active.manifest.room_id.clone());
            let _ = active.log.sync_data();
            let _ = save_manifest(&self.root, &active.manifest);
        }
    }

    pub fn close(&mut self, now: u64) -> Result<(), ArchiveError> {
        self.end(Status::Interrupted, "process-stop", now as f64, now)?;
        Ok(())
    }

    fn begin(
        &mut self,
        room: &str,
        title: &str,
        reason: &str,
        started_at: f64,
        now: u64,
        scope: Option<&Delivery>,
    ) -> Result<Manifest, ArchiveError> {
        if !is_room_id(room) {
            return Err(ArchiveError("invalid-room"));
        }
        if let Some(active) = self.active.as_mut().filter(|active| {
            active.manifest.room_id == room && active.manifest.status == Status::Recording
        }) {
            let title = title.trim();
            if !title.is_empty() {
                active.manifest.title = truncate(title, 200).into();
                save_manifest(&self.root, &active.manifest)?;
            }
            return Ok(active.manifest.clone());
        }
        self.end(Status::Interrupted, "room-change", now as f64, now)?;
        let id = Uuid::new_v4().to_string();
        let mut manifest = Manifest {
            id,
            room_id: room.into(),
            title: if title.is_empty() {
                format!("直播间 {room}")
            } else {
                truncate(title, 200).into()
            },
            started_at,
            updated_at: now,
            status: Status::Recording,
            source: "bilibili-websocket".into(),
            coverage: Coverage {
                start_reason: reason.into(),
                capture_started_at: Some(now),
                platform_live_at: (reason == "platform-live").then_some(started_at),
                ..Coverage::default()
            },
            ..Manifest::default()
        };
        if let Some(delivery) = scope.filter(|delivery| delivery.is_valid()) {
            manifest.delivery = Some(delivery.clone());
            manifest.source_event_count = Some(0);
            manifest.source_rejected = Some(0);
            manifest.source_offsets = Some(Vec::new());
            manifest.source_bytes = Some(0);
        }
        save_manifest(&self.root, &manifest)?;
        let log = private_new(&self.root.join(&manifest.id).join("events.jsonl"))?;
        self.active = Some(Active {
            manifest: manifest.clone(),
            log,
            log_bytes: 0,
            contribution: None,
        });
        self.error = None;
        self.room = Some(room.into());
        Ok(manifest)
    }

    fn end(
        &mut self,
        status: Status,
        reason: &str,
        ended_at: f64,
        now: u64,
    ) -> Result<Option<Manifest>, ArchiveError> {
        let Some(active) = self.active.as_mut() else {
            return Ok(None);
        };
        active.log.sync_data()?;
        if let Some(source) = active.contribution.take() {
            if source.sync_data().is_err() {
                active.manifest.source_rejected = Some(1);
            }
        }
        active.manifest.status = if self.error.is_some() {
            Status::Interrupted
        } else {
            status
        };
        active.manifest.ended_at = Some(ended_at);
        active.manifest.updated_at = now;
        active.manifest.coverage.capture_ended_at = Some(now);
        active.manifest.coverage.end_reason =
            Some(self.error.map_or(reason, |error| error.0).into());
        if reason == "platform-ended" {
            active.manifest.coverage.platform_ended_at = Some(ended_at);
        }
        save_manifest(&self.root, &active.manifest)?;
        let archived = self
            .active
            .take()
            .ok_or(ArchiveError("archive-unavailable"))?
            .manifest;
        self.history.insert(archived.id.clone(), archived.clone());
        Ok(Some(archived))
    }

    pub fn delete_sc(&mut self, room: &str, ids: &[String]) -> Result<(), ArchiveError> {
        if !is_room_id(room) {
            return Err(ArchiveError("invalid-room"));
        }
        let path = self.root.join(format!("sc-deleted-{room}.jsonl"));
        let pending = self.pending_deletions.entry(room.into()).or_default();
        pending.extend(ids.iter().filter(|id| valid_sc(id)).take(100).cloned());
        let mut written = 0;
        let result = pending.chunks(100).try_for_each(|batch| {
            append_sidecar(&path, &json!(batch))?;
            written += batch.len();
            Ok::<_, ArchiveError>(())
        });
        pending.drain(..written);
        if pending.is_empty() {
            self.pending_deletions.remove(room);
        }
        result
    }

    pub fn enrich_guard(
        &mut self,
        reference: &CaptureRef,
        event: &Value,
    ) -> Result<(), ArchiveError> {
        if !is_session_id(&reference.session_id)
            || !reference
                .event_id
                .strip_prefix(&reference.session_id)
                .is_some_and(|suffix| suffix.starts_with(':'))
            || field(event, "kind") != "guard"
        {
            return Ok(());
        }
        let path = self
            .root
            .join(&reference.session_id)
            .join("guard-updates.jsonl");
        append_sidecar(
            &path,
            &json!({
                "id": reference.event_id, "guard": crate::events::guard_fields(field(event, "guardPurchase")),
            }),
        )?;
        Ok(())
    }

    pub(crate) fn sc_reader(&self, room: &str) -> DeletedScRead {
        DeletedScRead {
            root: self.root.clone(),
            room: room.into(),
            pending: self
                .pending_deletions
                .get(room)
                .cloned()
                .unwrap_or_default(),
        }
    }

    pub fn deleted_sc(&self, room: &str) -> Result<HashSet<String>, ArchiveError> {
        self.sc_reader(room)
            .scan(|| false)
            .map(|ids| ids.into_iter().collect())
    }

    #[cfg(feature = "local-service")]
    pub(crate) fn contribution_sessions(&self) -> impl Iterator<Item = &Manifest> {
        self.history.values()
    }

    #[cfg(feature = "local-service")]
    pub(crate) fn contribution_file(
        &self,
        id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<ContributionFile, ArchiveError> {
        let invalid = ArchiveError("consumer-source-incomplete");
        let manifest = self.history.get(id).ok_or(invalid)?;
        let total = manifest.source_event_count.ok_or(invalid)?;
        if manifest.status != Status::Complete
            || manifest.source_rejected.unwrap_or(0) != 0
            || !offset.is_multiple_of(SOURCE_PAGE)
            || !(1..=SOURCE_PAGE).contains(&limit)
            || limit != total.saturating_sub(offset).min(SOURCE_PAGE)
            || self.pending_deletions.contains_key(&manifest.room_id)
        {
            return Err(invalid);
        }
        let offsets = manifest.source_offsets.as_ref().ok_or(invalid)?;
        let page = offset / SOURCE_PAGE;
        let start = *offsets.get(page).ok_or(invalid)?;
        let end = offsets
            .get(page + 1)
            .copied()
            .or(manifest.source_bytes)
            .ok_or(invalid)?;
        let length = end
            .checked_sub(start)
            .filter(|length| (1..=(limit * SOURCE_LINE_LIMIT) as u64).contains(length))
            .ok_or(invalid)?;
        Ok(ContributionFile {
            path: self.root.join(id).join("contribution.jsonl"),
            start,
            length,
            limit,
            total,
            sc: self.sc_reader(&manifest.room_id),
        })
    }

    /// Fix the event byte range on the writer, then allow correction and event
    /// scans on a separate worker so slow history reads cannot block capture.
    pub fn open_read(&self, id: &str, max_bytes: u64) -> Result<ArchiveRead, ArchiveError> {
        if !is_session_id(id) {
            return Err(ArchiveError("invalid-session"));
        }
        let manifest = self.meta(id).ok_or(ArchiveError("not-found"))?.clone();
        if self.pending_deletions.contains_key(&manifest.room_id) {
            return Err(ArchiveError("invalid-sc-deletion"));
        }
        let events = self.root.join(id).join("events.jsonl");
        let window = match EventWindow::open(&events, max_bytes.min(EVENT_BYTES)) {
            Ok(window) => Some(window),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        Ok(ArchiveRead {
            manifest,
            window,
            root: self.root.clone(),
        })
    }

    pub fn read(
        &self,
        id: &str,
        max_bytes: u64,
        include_corrections: bool,
    ) -> Result<(Manifest, Option<EventWindow>, Corrections), ArchiveError> {
        let read = self.open_read(id, max_bytes)?;
        let corrections = if include_corrections {
            read.corrections(|| false)?
        } else {
            Corrections::default()
        };
        Ok((read.manifest, read.window, corrections))
    }
}

pub(crate) struct DeletedScRead {
    root: PathBuf,
    room: String,
    pending: Vec<String>,
}

impl DeletedScRead {
    pub(crate) fn scan(self, cancelled: impl FnMut() -> bool) -> Result<Vec<String>, ArchiveError> {
        let mut order = HashMap::new();
        read_deleted_sc(&self.root, &self.room, cancelled, |id| {
            let position = order.len();
            order.entry(id.to_owned()).or_insert(position);
        })?;
        for id in self.pending {
            let position = order.len();
            order.entry(id).or_insert(position);
        }
        let mut ids: Vec<_> = order.into_iter().collect();
        ids.sort_unstable_by_key(|&(_, position)| position);
        Ok(ids.into_iter().map(|(id, _)| id).collect())
    }
}

pub struct ArchiveRead {
    pub manifest: Manifest,
    pub window: Option<EventWindow>,
    root: PathBuf,
}

impl ArchiveRead {
    pub fn corrections(
        &self,
        mut cancelled: impl FnMut() -> bool,
    ) -> Result<Corrections, ArchiveError> {
        let id = &self.manifest.id;
        let path = self.root.join(id).join("guard-updates.jsonl");
        let mut guards = HashMap::new();
        scan_sidecar(&path, "invalid-guard-update", &mut cancelled, |row| {
            let event_id = field(&row, "id")
                .as_str()
                .filter(|event_id| {
                    event_id
                        .strip_prefix(id)
                        .is_some_and(|prefix| prefix.starts_with(':'))
                })
                .ok_or(ArchiveError("invalid-guard-update"))?;
            if !field(&row, "guard").is_object() {
                return Err(ArchiveError("invalid-guard-update"));
            }
            guards.insert(
                event_id.into(),
                crate::events::guard_fields(field(&row, "guard")),
            );
            Ok(())
        })?;
        let mut deleted_sc = HashSet::new();
        read_deleted_sc(&self.root, &self.manifest.room_id, cancelled, |id| {
            deleted_sc.insert(id.to_owned());
        })?;
        Ok(Corrections { guards, deleted_sc })
    }
}

fn read_deleted_sc(
    root: &Path,
    room: &str,
    cancelled: impl FnMut() -> bool,
    mut visit: impl FnMut(&str),
) -> Result<(), ArchiveError> {
    if is_room_id(room) {
        let path = root.join(format!("sc-deleted-{room}.jsonl"));
        scan_sidecar(&path, "invalid-sc-deletion", cancelled, |value| {
            let values = value
                .as_array()
                .ok_or(ArchiveError("invalid-sc-deletion"))?;
            for id in values {
                let id = id
                    .as_str()
                    .filter(|id| valid_sc(id))
                    .ok_or(ArchiveError("invalid-sc-deletion"))?;
                visit(id);
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn valid_sc(id: &str) -> bool {
    valid_digits(id, 24) && !id.starts_with('0')
}

fn json_line(value: &Value) -> Result<Vec<u8>, ArchiveError> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| ArchiveError("archive-write-failed"))?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn private_new(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn secure_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

// Runtime owns the directory and each manifest is replaced from a fully written, private file.
fn save_manifest(root: &Path, manifest: &Manifest) -> Result<(), ArchiveError> {
    let folder = root.join(&manifest.id);
    secure_directory(&folder)?;
    let tmp = folder.join(format!(".manifest-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = private_new(&tmp)?;
        file.write_all(&json_line(&manifest.disk_value())?)?;
        file.sync_data()?;
        drop(file);
        fs::rename(&tmp, folder.join("manifest.json"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn load_and_recover(folder: &Path, id: &str, now: u64) -> Result<Option<Manifest>, ArchiveError> {
    let file = File::open(folder.join("manifest.json"))?;
    if file.metadata()?.len() > MANIFEST_BYTES {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MANIFEST_BYTES {
        return Ok(None);
    }
    let value = parse_legacy_json(&bytes).map_err(|_| ArchiveError("invalid-manifest"))?;
    let Some(mut manifest) = Manifest::from_disk(value, id) else {
        return Ok(None);
    };
    if manifest.status == Status::Recording {
        manifest.event_count = 0;
        manifest.event_counts = super::manifest::Counts::default();
        manifest.first_event_at = None;
        manifest.last_event_at = None;
        let corrections = Corrections::default();
        let mut invalid: usize = 0;
        match EventWindow::open(&folder.join("events.jsonl"), EVENT_BYTES) {
            Ok(window) => window.scan(|line| {
                let Some(event) = line
                    .and_then(|bytes| parse_legacy_json(bytes).ok())
                    .and_then(|row| export_event(&row, id, &corrections))
                else {
                    invalid = invalid.saturating_add(1);
                    return Ok(());
                };
                if manifest.event_count >= MAX_SESSION_EVENTS {
                    return Err(io::Error::new(io::ErrorKind::FileTooLarge, "archive-limit"));
                }
                let kind = Kind::from_value(&event["type"]).expect("validated archive type");
                let occurred_at =
                    valid_timestamp(&event["occurredAt"]).expect("validated archive time");
                manifest.add(kind, occurred_at);
                Ok(())
            })?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        manifest.status = Status::Interrupted;
        manifest.ended_at = Some(now as f64);
        manifest.updated_at = now;
        manifest.coverage.capture_ended_at = Some(now);
        manifest.coverage.end_reason = Some("process-restart".into());
        manifest.coverage.recovered = true;
        manifest.coverage.integrity = if invalid > 0 {
            "truncated-log"
        } else {
            "recovered"
        }
        .into();
        manifest.coverage.rejected_events =
            manifest.coverage.rejected_events.saturating_add(invalid);
        save_manifest(
            folder.parent().ok_or(ArchiveError("archive-unavailable"))?,
            &manifest,
        )?;
    }
    Ok(Some(manifest))
}

fn append_sidecar(path: &Path, value: &Value) -> Result<(), ArchiveError> {
    let line = json_line(value)?;
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    if file.metadata()?.len().saturating_add(line.len() as u64) > MAX_SIDECAR_BYTES {
        return Err(ArchiveError("archive-limit"));
    }
    file.write_all(&line)?;
    Ok(())
}

fn scan_sidecar(
    path: &Path,
    error: &'static str,
    mut cancelled: impl FnMut() -> bool,
    mut visitor: impl FnMut(Value) -> Result<(), ArchiveError>,
) -> Result<(), ArchiveError> {
    if cancelled() {
        return Err(ArchiveError("scan-cancelled"));
    }
    let window = match EventWindow::open(path, MAX_SIDECAR_BYTES) {
        Ok(window) => window,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    window
        .scan_cancellable(cancelled, |bytes| {
            let value = bytes
                .and_then(|bytes| parse_legacy_json(bytes).ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, error))?;
            visitor(value).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, error))
        })
        .map_err(|err| match err.kind() {
            io::ErrorKind::InvalidData => ArchiveError(error),
            io::ErrorKind::Interrupted => ArchiveError("scan-cancelled"),
            _ => err.into(),
        })
}

fn source_allowed(source: &Value) -> bool {
    let Some(command) = field(source, "cmd").as_str() else {
        return false;
    };
    matches!(
        command,
        "SEND_GIFT"
            | "SEND_GIFT_V2"
            | "GUARD_BUY"
            | "USER_TOAST_MSG"
            | "USER_TOAST_MSG_V2"
            | "SUPER_CHAT_MESSAGE"
            | "LIVE"
            | "PREPARING"
            | "ONLINE_RANK_COUNT"
    ) || (command == "DANMU_MSG" || command.starts_with("DANMU_MSG:"))
        && crate::wire::is_whitelisted_command(command)
}

fn append_source(
    active: &mut Active,
    root: &Path,
    source: &Value,
    occurred_at: f64,
    scope: Option<&Delivery>,
) {
    let Some(delivery) = active.manifest.delivery.as_ref() else {
        return;
    };
    if active.manifest.status != Status::Recording
        || active.manifest.source_rejected.unwrap_or(1) != 0
        || scope.is_none_or(|scope| scope.auth_id != delivery.auth_id)
    {
        return;
    }
    if !source_allowed(source) {
        return;
    }
    let result = (|| {
        let room_id: u64 = active
            .manifest
            .room_id
            .parse()
            .map_err(|_| ArchiveError("invalid-room"))?;
        let line = json_line(&json!({
            "roomId": room_id, "streamerUid": delivery.streamer_uid, "eventTsMs": occurred_at, "command": source,
        }))?;
        let count = active
            .manifest
            .source_event_count
            .ok_or(ArchiveError("consumer-source-incomplete"))?;
        let bytes = active
            .manifest
            .source_bytes
            .ok_or(ArchiveError("consumer-source-incomplete"))?;
        if line.len() > SOURCE_LINE_LIMIT
            || count >= MAX_SESSION_EVENTS
            || bytes + line.len() as u64 > CONTRIBUTION_BYTES
        {
            return Err(ArchiveError("archive-limit"));
        }
        if active.contribution.is_none() {
            active.contribution = Some(private_new(
                &root.join(&active.manifest.id).join("contribution.jsonl"),
            )?);
        }
        active
            .contribution
            .as_mut()
            .ok_or(ArchiveError("archive-unavailable"))?
            .write_all(&line)?;
        if count.is_multiple_of(SOURCE_PAGE) {
            active
                .manifest
                .source_offsets
                .get_or_insert_with(Vec::new)
                .push(bytes);
        }
        active.manifest.source_event_count = Some(count + 1);
        active.manifest.source_bytes = Some(bytes + line.len() as u64);
        Ok::<_, ArchiveError>(())
    })();
    if result.is_err() {
        active.manifest.source_rejected = Some(1);
    }
}
