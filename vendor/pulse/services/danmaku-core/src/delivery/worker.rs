use std::{collections::HashSet, future::Future, time::Duration};

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{danmakus::AccountClient, extract, messagepack, Failure, Outbox, Result};
use crate::archive::MAX_SESSION_EVENTS;

#[derive(Clone, Copy)]
pub(crate) enum Consumer {
    Danmakus,
    Remise,
}

impl Consumer {
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Danmakus => "danmakus",
            Self::Remise => "remise",
        }
    }
}

#[derive(Clone)]
pub(crate) struct Scope {
    pub(crate) workspace: String,
    pub(crate) room: String,
    pub(crate) streamer_uid: u64,
}

pub(crate) struct Settings {
    pub(crate) scope: Scope,
    pub(crate) danmakus: Option<(AccountClient, String)>,
    pub(crate) remise: Option<url::Url>,
}

pub(crate) struct Session {
    pub(crate) id: String,
    pub(crate) source_count: u64,
    pub(crate) source_rejected: bool,
    pub(crate) event_count: u64,
}

pub(crate) struct SourcePage {
    pub(crate) total: u64,
    pub(crate) rows: Vec<Value>,
    pub(crate) deleted_sc: std::collections::HashSet<String>,
}

pub(crate) struct Job {
    pub(crate) id: String,
    pub(crate) workspace: String,
    pub(crate) session: String,
    pub(crate) attempts: u32,
    pub(crate) offset: u64,
    pub(crate) total: u64,
    pub(crate) snapshot: Option<Vec<u8>>,
    pub(crate) rules: Option<Vec<u8>>,
    pub(crate) lease: String,
}

impl Job {
    pub(crate) fn lease_key(&self) -> Self {
        Self {
            id: self.id.clone(),
            lease: self.lease.clone(),
            attempts: self.attempts,
            workspace: String::new(),
            session: String::new(),
            offset: 0,
            total: 0,
            snapshot: None,
            rules: None,
        }
    }
}

/// Implementations expose only completed sessions for the currently authorized
/// room and authorization generation. They never construct an HTTP principal.
pub(crate) trait Access: Sync {
    fn sessions(&self) -> impl Future<Output = Result<Vec<Session>>> + Send;
    fn session(&self, id: &str) -> impl Future<Output = Result<Session>> + Send;
    fn source(
        &self,
        id: &str,
        offset: u64,
        limit: u64,
    ) -> impl Future<Output = Result<SourcePage>> + Send;
    fn corrections(&self, id: &str) -> impl Future<Output = Result<HashSet<String>>> + Send;
    fn export(&self, id: &str) -> impl Future<Output = Result<Value>> + Send;
    fn token(&self) -> impl Future<Output = Result<String>> + Send;
}

pub(crate) fn remise_origin(origin: &str) -> Result<url::Url> {
    let invalid = Failure("remise-invalid-origin");
    let url = url::Url::parse(origin).map_err(|_| invalid)?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid);
    }
    Ok(url)
}

impl Settings {
    pub(crate) fn recipients(&self) -> Value {
        json!({"accountId": self.danmakus.as_ref().map(|(_, id)| id.as_str()),
            "remiseOrigin": self.remise.as_ref().map(|url| url.origin().ascii_serialization())})
    }

    pub(crate) async fn bind(&self, outbox: &Outbox) -> Result<()> {
        let recipients = self.recipients();
        outbox
            .bind(
                &self.scope,
                recipients["accountId"].as_str(),
                recipients["remiseOrigin"].as_str(),
            )
            .await
    }
}

fn javascript_json(value: &Value, text: &mut String) {
    fn index(key: &str) -> Option<u32> {
        let value = key.parse::<u32>().ok()?;
        (value != u32::MAX && value.to_string() == key).then_some(value)
    }
    match value {
        Value::Number(number) if number.is_f64() => text.push_str(
            ryu_js::Buffer::new().format_finite(number.as_f64().expect("finite JSON number")),
        ),
        Value::Array(items) => {
            text.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 {
                    text.push(',');
                }
                javascript_json(item, text);
            }
            text.push(']');
        }
        Value::Object(object) => {
            let mut integers: Vec<_> = object
                .keys()
                .filter_map(|key| index(key).map(|i| (i, key)))
                .collect();
            integers.sort_unstable_by_key(|(i, _)| *i);
            text.push('{');
            for (i, key) in integers
                .into_iter()
                .map(|(_, key)| key)
                .chain(object.keys().filter(|key| index(key).is_none()))
                .enumerate()
            {
                if i != 0 {
                    text.push(',');
                }
                text.push_str(&serde_json::to_string(key).expect("JSON key"));
                text.push(':');
                javascript_json(&object[key], text);
            }
            text.push('}');
        }
        _ => text.push_str(&value.to_string()),
    }
}

async fn send_remise(origin: &url::Url, id: &str, body: String) -> Result<()> {
    let unavailable = Failure("remise-unavailable");
    let invalid = Failure("remise-invalid-ack");
    let response = reqwest::Client::builder()
        .no_proxy()
        .resolve("localhost", ([127, 0, 0, 1], 0).into())
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| unavailable)?
        .post(origin.join("/api/import").map_err(|_| unavailable)?)
        .header("Origin", origin.origin().ascii_serialization())
        .header("X-OpenVUP-Request", "1")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| unavailable)?;
    if !response.status().is_success() {
        return Err(unavailable);
    }
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid)? {
        if bytes.len() + chunk.len() > 128 * 1024 {
            return Err(invalid);
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    if value["id"].as_str() != Some(id) {
        return Err(invalid);
    }
    Ok(())
}

async fn deliver(
    access: &impl Access,
    outbox: &Outbox,
    settings: &Settings,
    job: &Job,
    consumer: Consumer,
) -> Result<bool> {
    if job.workspace != settings.scope.workspace {
        return Err(Failure("consumer-scope-changed"));
    }
    let session = access.session(&job.session).await?;
    let incomplete = Failure("consumer-source-incomplete");
    match consumer {
        Consumer::Remise => {
            if job.total != session.event_count {
                return Err(incomplete);
            }
            let origin = settings
                .remise
                .as_ref()
                .ok_or(Failure("remise-invalid-origin"))?;
            let payload = if let Some(snapshot) = &job.snapshot {
                messagepack::unpack(snapshot, MAX_SESSION_EVENTS)?
            } else {
                let payload = access.export(&job.session).await?;
                outbox.freeze(job, payload.clone(), consumer).await?;
                payload
            };
            if payload["session"]["id"].as_str() != Some(&job.session) {
                return Err(Failure("remise-invalid-snapshot"));
            }
            // Remise identifies duplicates by the original JSON byte digest.
            let (body, sc) = tokio::task::spawn_blocking(move || {
                let sc: HashSet<_> = payload["events"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|event| event["type"] == "sc" && event["deleted"] != true)
                    .filter_map(|event| event["sourceEventId"].as_str().map(str::to_owned))
                    .collect();
                let mut body = String::new();
                javascript_json(&payload, &mut body);
                (body, sc)
            })
            .await
            .map_err(|_| Failure("remise-export-unavailable"))?;
            outbox.renew(job).await?;
            let corrected = access.corrections(&job.session).await?;
            if !sc.is_disjoint(&corrected) {
                return Err(Failure("remise-source-changed"));
            }
            send_remise(origin, &job.session, body).await?;
            Ok(true)
        }
        Consumer::Danmakus => {
            if session.source_rejected
                || job.total != session.source_count
                || job.offset > job.total
            {
                return Err(incomplete);
            }
            let (client, account) = settings
                .danmakus
                .as_ref()
                .ok_or(Failure("danmakus-disabled"))?;
            let token = access.token().await?;
            let mut connection = client
                .connect(&token, &outbox.client_id, account, async {
                    access.session(&job.session).await.map(|_| ())
                })
                .await?;
            let published = connection.rules.clone();
            let (offset, events) = connection
                .prepare(async {
                    let rules = match &job.rules {
                        Some(rules) => messagepack::unpack(rules, 100_000)?,
                        None => {
                            extract::check_rules(&published)?;
                            outbox.freeze(job, published.clone(), consumer).await?;
                            published.clone()
                        }
                    };
                    let mut offset = job.offset;
                    // Resolve any existing pending batch first. After a partial ACK the
                    // original unacknowledged IDs keep their place ahead of fresh rows.
                    let mut events = outbox.batch(job).await?;
                    if events.is_empty() && offset < job.total {
                        let limit = 100.min(job.total - offset);
                        let page = access.source(&job.session, offset, limit).await?;
                        if page.rows.len() as u64 != limit || page.total != job.total {
                            return Err(incomplete);
                        }
                        let room = settings.scope.room.parse::<u64>().map_err(|_| incomplete)?;
                        if page.rows.iter().any(|row| {
                            row["roomId"].as_u64() != Some(room)
                                || row["streamerUid"].as_u64() != Some(settings.scope.streamer_uid)
                                || row["eventTsMs"].as_f64().is_none()
                                || row["command"]["cmd"].as_str().is_none_or(str::is_empty)
                        }) {
                            return Err(incomplete);
                        }
                        offset += limit;
                        let (rows, attribution): (Vec<_>, Vec<_>) = page
                            .rows
                            .into_iter()
                            .filter_map(|row| {
                                let sc = source_sc(&row);
                                if sc.as_ref().is_some_and(|id| page.deleted_sc.contains(id)) {
                                    None
                                } else {
                                    Some((row, sc))
                                }
                            })
                            .unzip();
                        let extracted = extract::run(rules, rows)
                            .await?
                            .into_iter()
                            .map(|row| {
                                let source = attribution.get(row.source).ok_or(incomplete)?;
                                Ok((row.event, source.clone()))
                            })
                            .collect::<Result<Vec<_>>>()?;
                        outbox.extracted(job, extracted, offset).await?;
                        events = outbox.batch(job).await?;
                    }
                    Ok((offset, events))
                })
                .await?;
            if !events.is_empty() {
                outbox.renew(job).await?;
                let corrected = access.corrections(&job.session).await?;
                if !corrected.is_empty() && events.iter().any(|entry| !entry.tracked) {
                    return Err(Failure("consumer-withdrawal-unverifiable"));
                }
                let (send, withdrawn): (Vec<_>, Vec<_>) = events
                    .into_iter()
                    .partition(|entry| !entry.sc.as_ref().is_some_and(|sc| corrected.contains(sc)));
                if !withdrawn.is_empty() {
                    outbox
                        .suppress(job, withdrawn.into_iter().map(|entry| entry.id).collect())
                        .await?;
                }
                if !send.is_empty() {
                    let (events, sources): (Vec<_>, Vec<_>) = send
                        .into_iter()
                        .map(|entry| (entry.event, (entry.sc, entry.tracked)))
                        .unzip();
                    let (accepted, complete) = connection
                        .upload(&events, async {
                            let latest = access.corrections(&job.session).await?;
                            if !latest.is_empty()
                                && sources.iter().any(|(sc, tracked)| {
                                    !tracked || sc.as_ref().is_some_and(|id| latest.contains(id))
                                })
                            {
                                return Err(Failure("consumer-source-changed"));
                            }
                            Ok(())
                        })
                        .await?;
                    outbox.acknowledge(job, accepted).await?;
                    if !complete {
                        return Err(Failure("danmakus-partial-rejection"));
                    }
                }
            }
            Ok(offset == job.total && outbox.batch(job).await?.is_empty())
        }
    }
}

async fn process(
    access: &impl Access,
    outbox: &Outbox,
    settings: &Settings,
    consumer: Consumer,
    stop: &CancellationToken,
) -> Result<bool> {
    if stop.is_cancelled() {
        return Ok(false);
    }
    let Some(job) = outbox.claim(consumer).await? else {
        return Ok(false);
    };
    let result = tokio::select! {
        biased;
        _ = stop.cancelled() => Err(Failure("consumer-paused")),
        result = deliver(access, outbox, settings, &job, consumer) => result,
    };
    let (complete, failure) = match result {
        Ok(complete) => (complete, None),
        Err(Failure("consumer-paused")) => return outbox.release(&job).await.map(|()| false),
        Err(failure) => (false, Some(failure)),
    };
    outbox.finish(&job, complete, failure).await?;
    Ok(true)
}

pub(crate) async fn tick(
    access: &impl Access,
    outbox: &Outbox,
    settings: &Settings,
    stop: &CancellationToken,
) -> Result<bool> {
    if stop.is_cancelled() {
        return Ok(false);
    }
    let sessions = tokio::select! {
        biased;
        _ = stop.cancelled() => return Ok(false),
        result = access.sessions() => result?,
    };
    if sessions.is_empty() {
        return Ok(false);
    }
    let mut jobs = Vec::new();
    for session in sessions {
        if settings.danmakus.is_some() {
            jobs.push((session.id.clone(), Consumer::Danmakus, session.source_count));
        }
        if settings.remise.is_some() {
            jobs.push((session.id, Consumer::Remise, session.event_count));
        }
    }
    outbox.ensure(&settings.scope, jobs).await?;
    let (danmakus, remise) = tokio::join!(
        async {
            if settings.danmakus.is_some() {
                return process(access, outbox, settings, Consumer::Danmakus, stop).await;
            }
            Ok(false)
        },
        async {
            if settings.remise.is_some() {
                return process(access, outbox, settings, Consumer::Remise, stop).await;
            }
            Ok(false)
        },
    );
    Ok(danmakus? || remise?)
}

fn source_sc(row: &Value) -> Option<String> {
    let command = &row["command"];
    if !matches!(
        command["cmd"].as_str(),
        Some("SUPER_CHAT_MESSAGE" | "SUPER_CHAT_MESSAGE_JPN")
    ) {
        return None;
    }
    let id = &command["data"]["id"];
    if let Some(id) = id.as_str() {
        return Some(id.to_owned());
    }
    id.as_f64()
        .filter(|id| id.is_finite())
        .map(|id| ryu_js::Buffer::new().format_finite(id).to_owned())
}
