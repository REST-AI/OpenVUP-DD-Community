use std::collections::{HashSet, VecDeque};
use std::io;

use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use crate::events::{array, field, strict_integer, truncate, truthy, valid_uid, MAX_SAFE_INTEGER};

use super::{
    export_event, is_session_id, parse_legacy_json, ArchiveError, Corrections, EventWindow,
    Manifest, MAX_SESSION_EVENTS,
};

const PAGE_SIZE: usize = 50;
const INVALID_SEARCH: ArchiveError = ArchiveError("invalid-search");
const INVALID_FILTER: ArchiveError = ArchiveError("invalid-filter");

pub struct Search<'a> {
    pub session_id: &'a str,
    pub room_id: &'a str,
    query: &'a str,
    uid: Option<&'a str>,
    before: Option<usize>,
    through: Option<usize>,
}

impl<'a> Search<'a> {
    pub fn parse(value: &'a Value) -> Result<Self, ArchiveError> {
        let session_id = field(value, "sessionId")
            .as_str()
            .filter(|id| is_session_id(id))
            .ok_or(INVALID_SEARCH)?;
        let room_id = field(value, "roomId")
            .as_str()
            .filter(|id| crate::events::valid_digits(id, 12) && !id.starts_with('0'))
            .ok_or(INVALID_SEARCH)?;
        let query = field(value, "query")
            .as_str()
            .filter(|query| truncate(query, 160) == *query && !query.trim().is_empty())
            .ok_or(INVALID_SEARCH)?;
        let uid = field(value, "uid");
        let uid = if uid.is_null() {
            None
        } else {
            Some(uid.as_str().and_then(valid_uid).ok_or(INVALID_SEARCH)?)
        };
        let cursor = |name| {
            let input = field(value, name);
            if input.is_null() {
                return Ok(None);
            }
            strict_integer(input, MAX_SAFE_INTEGER)
                .filter(|value| *value > 0)
                .and_then(|value| usize::try_from(value).ok())
                .map(Some)
                .ok_or(INVALID_SEARCH)
        };
        Ok(Self {
            session_id,
            room_id,
            query,
            uid,
            before: cursor("before")?,
            through: cursor("through")?,
        })
    }

    pub fn run(
        self,
        session: &Manifest,
        window: Option<EventWindow>,
        corrections: &Corrections,
        now: u64,
        cancelled: impl FnMut() -> bool,
    ) -> Result<Value, ArchiveError> {
        let ceiling = self
            .through
            .unwrap_or(session.event_count)
            .min(session.event_count);
        let end = self.before.unwrap_or(ceiling + 1).min(ceiling + 1);
        let query = normalized(self.query.trim());
        let terms: Vec<_> = query.split_whitespace().collect();
        let mut scanned = 0;
        let mut matches = 0;
        let mut found = VecDeque::with_capacity(PAGE_SIZE + 1);
        let invalid = scan_rows(session, window, corrections, cancelled, |mut row, seq| {
            if seq > ceiling {
                return false;
            }
            scanned += 1;
            if self
                .uid
                .is_some_and(|uid| field(&row, "uid").as_str() != Some(uid))
            {
                return false;
            }
            let terms_for_row = [
                field(&row, "userName"),
                field(&row, "uid"),
                field(&row, "text"),
                field(field(&row, "gift"), "name"),
                field(field(&row, "guard"), "name"),
            ];
            let hay = terms_for_row
                .into_iter()
                .chain(array(field(&row, "contentParts")).iter().map(|part| {
                    if truthy(field(part, "text")) {
                        field(part, "text")
                    } else {
                        field(part, "alt")
                    }
                }))
                .filter_map(Value::as_str)
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let hay = normalized(&hay);
            if terms.iter().any(|term| !hay.contains(term)) {
                return false;
            }
            matches += 1;
            if seq < end {
                row["sequence"] = json!(seq);
                found.push_back(row);
                if found.len() > PAGE_SIZE + 1 {
                    found.pop_front();
                }
            }
            false
        })?;
        let more = found.len() > PAGE_SIZE;
        let events: Vec<_> = found.into_iter().rev().take(PAGE_SIZE).collect();
        let next = if more {
            events.last().and_then(|row| row["sequence"].as_u64())
        } else {
            None
        };
        let session = session.public_value();
        Ok(json!({
            "session": session, "events": events, "total": matches, "scanned": scanned, "through": ceiling,
            "nextBefore": next, "partial": invalid > 0 || scanned < ceiling, "searchedAt": now,
        }))
    }
}

pub struct FilterStats<'a> {
    pub room_id: &'a str,
    keywords: Vec<&'a str>,
    include_notices: bool,
}

impl<'a> FilterStats<'a> {
    pub fn parse(value: &'a Value) -> Result<Self, ArchiveError> {
        let source = value.as_object().ok_or(INVALID_FILTER)?;
        if source
            .keys()
            .any(|key| !matches!(key.as_str(), "roomId" | "keywords" | "includeNotices"))
        {
            return Err(INVALID_FILTER);
        }
        let room_id = field(value, "roomId")
            .as_str()
            .filter(|id| crate::events::valid_digits(id, 12) && !id.starts_with('0'))
            .ok_or(INVALID_FILTER)?;
        let include_notices = field(value, "includeNotices")
            .as_bool()
            .ok_or(INVALID_FILTER)?;
        let raw = field(value, "keywords")
            .as_array()
            .filter(|items| items.len() <= 1000)
            .ok_or(INVALID_FILTER)?;
        let mut unique = HashSet::new();
        let mut keywords = Vec::new();
        for keyword in raw {
            let keyword = keyword
                .as_str()
                .filter(|value| !value.trim().is_empty() && truncate(value, 40) == *value)
                .ok_or(INVALID_FILTER)?;
            if unique.insert(keyword) {
                keywords.push(keyword);
            }
        }
        Ok(Self {
            room_id,
            keywords,
            include_notices,
        })
    }

    pub fn run(
        self,
        session: &Manifest,
        window: Option<EventWindow>,
        now: u64,
        cancelled: impl FnMut() -> bool,
    ) -> Result<Value, ArchiveError> {
        let ceiling = session.event_count;
        let mut last = 0;
        let mut scanned = 0;
        let mut messages = 0;
        let mut total = 0;
        let mut counts = vec![0; self.keywords.len()];
        let invalid = scan_rows(
            session,
            window,
            &Corrections::default(),
            cancelled,
            |row, seq| {
                if seq <= last {
                    return true;
                }
                last = seq;
                if seq > ceiling {
                    return false;
                }
                scanned += 1;
                if field(&row, "type") != "message"
                    || !self.include_notices && truthy(field(&row, "notice"))
                {
                    return false;
                }
                messages += 1;
                let parts = array(field(&row, "contentParts"));
                let body;
                let text = if parts.is_empty() {
                    field(&row, "text").as_str().unwrap_or_default()
                } else {
                    body = parts
                        .iter()
                        .filter_map(|part| {
                            let key = if field(part, "type") == "text" {
                                "text"
                            } else {
                                "alt"
                            };
                            field(part, key).as_str()
                        })
                        .collect::<String>();
                    &body
                };
                let mut matched = false;
                for (count, keyword) in counts.iter_mut().zip(&self.keywords) {
                    if text.contains(keyword) {
                        matched = true;
                        *count += 1;
                    }
                }
                total += usize::from(matched);
                false
            },
        )?;
        let keywords: Vec<_> = self
            .keywords
            .iter()
            .zip(counts)
            .map(|(keyword, count)| json!({ "keyword": keyword, "count": count }))
            .collect();
        Ok(json!({
            "available": true, "sessionId": session.id, "startedAt": session.started_at, "through": ceiling,
            "messages": messages, "total": total, "keywords": keywords, "checkedAt": now,
            "partial": invalid > 0 || scanned < ceiling || session.coverage.gap_count > 0 || session.coverage.integrity != "ok",
        }))
    }
}

fn scan_rows(
    session: &Manifest,
    window: Option<EventWindow>,
    corrections: &Corrections,
    cancelled: impl FnMut() -> bool,
    mut visit: impl FnMut(Value, usize) -> bool,
) -> Result<usize, ArchiveError> {
    let mut invalid = 0usize;
    if let Some(window) = window {
        window
            .scan_cancellable(cancelled, |line| {
                let result = line
                    .and_then(|line| parse_legacy_json(line).ok())
                    .and_then(|row| export_event(&row, &session.id, corrections))
                    .and_then(|row| sequence(&row, session.id.len()).map(|seq| (row, seq)));
                let bad = match result {
                    Some((row, seq)) => visit(row, seq),
                    None => true,
                };
                invalid += usize::from(bad);
                Ok(())
            })
            .map_err(|error| {
                if error.kind() == io::ErrorKind::Interrupted {
                    ArchiveError("scan-cancelled")
                } else {
                    ArchiveError("archive-unavailable")
                }
            })?;
    }
    Ok(invalid)
}

fn sequence(row: &Value, session_id_len: usize) -> Option<usize> {
    let suffix = field(row, "id").as_str()?.get(session_id_len + 1..)?;
    suffix
        .parse::<usize>()
        .ok()
        .filter(|seq| (1..=MAX_SESSION_EVENTS).contains(seq))
}

fn normalized(value: &str) -> String {
    value.nfkc().collect::<String>().to_lowercase()
}
