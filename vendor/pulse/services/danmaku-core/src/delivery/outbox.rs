use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{messagepack, Consumer, Failure, Job, Result, Scope};
use crate::receiver::now_ms;

const SCHEMA: &str = "
    PRAGMA journal_mode=DELETE;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session TEXT NOT NULL,
      consumer TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL DEFAULT 0, code TEXT, offset INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
      payload BLOB, rules BLOB, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, payload BLOB NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS events_pending ON events(job, acknowledged, id);
    CREATE TABLE IF NOT EXISTS event_sc (id INTEGER PRIMARY KEY, sc TEXT);";

#[derive(Clone)]
pub(crate) struct Outbox {
    connection: Arc<Mutex<Connection>>,
    pub(crate) client_id: String,
}

pub(super) struct Pending {
    pub(super) id: u64,
    pub(super) event: Value,
    pub(super) sc: Option<String>,
    pub(super) tracked: bool,
}

fn private(path: &Path, is_dir: bool) -> Result<()> {
    let kind = fs::symlink_metadata(path).map_err(|_| Failure("queue-unavailable"))?;
    if (is_dir && !kind.is_dir()) || (!is_dir && !kind.is_file()) {
        return Err(Failure("queue-unavailable"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            path,
            fs::Permissions::from_mode(if is_dir { 0o700 } else { 0o600 }),
        )
        .map_err(|_| Failure("queue-unavailable"))?;
    }
    Ok(())
}

fn db_integer(value: u64) -> Result<i64> {
    i64::try_from(value).map_err(|_| Failure("queue-unavailable"))
}

fn read_count(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value = row.get::<_, i64>(index)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn now() -> i64 {
    i64::try_from(now_ms()).expect("Unix milliseconds fit a signed SQLite integer")
}

fn check(tx: &Transaction<'_>, job: &Job) -> Result<()> {
    let valid = tx
        .query_row(
            "SELECT 1 FROM jobs WHERE id=? AND lease=? AND lease_until>?",
            params![job.id, job.lease, now()],
            |_| Ok(()),
        )
        .optional()?;
    valid.ok_or(Failure("consumer-lease-lost"))
}

impl Outbox {
    pub(crate) async fn open(directory: &Path) -> Result<Self> {
        let directory = directory.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder
                .create(&directory)
                .map_err(|_| Failure("queue-unavailable"))?;
            private(&directory, true)?;
            let file = directory.join("outbox.sqlite");
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&file) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(Failure("queue-unavailable")),
            }
            private(&file, false)?;
            let db = Connection::open(&file)?;
            db.busy_timeout(Duration::from_secs(5))?;
            db.execute_batch(SCHEMA)?;
            db.execute(
                "INSERT OR IGNORE INTO meta VALUES ('clientId',?)",
                [format!("openvup-{}", Uuid::new_v4())],
            )?;
            let client_id =
                db.query_row("SELECT value FROM meta WHERE key='clientId'", [], |row| {
                    row.get(0)
                })?;
            Ok(Self {
                connection: Arc::new(Mutex::new(db)),
                client_id,
            })
        })
        .await
        .map_err(|_| Failure("queue-unavailable"))?
    }

    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let connection = self.connection.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = connection
                .lock()
                .map_err(|_| Failure("queue-unavailable"))?;
            operation(&mut db)
        })
        .await
        .map_err(|_| Failure("queue-unavailable"))?
    }

    async fn transaction<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.run(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let result = operation(&tx)?;
            tx.commit()?;
            Ok(result)
        })
        .await
    }

    pub(crate) async fn bind(
        &self,
        scope: &Scope,
        account: Option<&str>,
        remise: Option<&str>,
    ) -> Result<()> {
        let next = json!({"workspaceId":scope.workspace, "roomId":scope.room, "streamerUid":scope.streamer_uid,
            "accountId":account, "remiseOrigin":remise});
        self.transaction(move |tx| {
            let previous: Option<String> = tx
                .query_row("SELECT value FROM meta WHERE key='scope'", [], |row| {
                    row.get(0)
                })
                .optional()?;
            if let Some(previous) = previous {
                let invalid = Failure("consumer-scope-changed");
                let mut previous: Value = serde_json::from_str(&previous).map_err(|_| invalid)?;
                if !previous["accountId"].is_null() {
                    previous["accountId"] = crate::public_subject(&previous["accountId"])
                        .ok_or(invalid)?
                        .into();
                }
                if let Some(origin) = previous["remiseOrigin"].as_str() {
                    previous["remiseOrigin"] = super::worker::remise_origin(origin)?
                        .origin()
                        .ascii_serialization()
                        .into();
                }
                if previous != next {
                    return Err(invalid);
                }
            } else {
                tx.execute("INSERT INTO meta VALUES ('scope',?)", [next.to_string()])?;
            }
            Ok(())
        })
        .await
    }

    #[cfg(feature = "cloud-service")]
    pub(crate) async fn existing_sessions(
        &self,
        workspace: &str,
    ) -> Result<std::collections::HashSet<String>> {
        let workspace = workspace.to_owned();
        self.run(move |db| {
            let mut query =
                db.prepare_cached("SELECT DISTINCT session FROM jobs WHERE workspace=?")?;
            let rows = query.query_map([workspace], |row| row.get(0))?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
        .await
    }

    pub(crate) async fn ensure(
        &self,
        scope: &Scope,
        rows: Vec<(String, Consumer, u64)>,
    ) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let workspace = scope.workspace.clone();
        self.transaction(move |tx| {
            let mut insert = tx.prepare_cached("INSERT OR IGNORE INTO jobs(id,workspace,session,consumer,total) VALUES (?,?,?,?,?)")?;
            for (session, consumer, total) in rows {
                let name = consumer.name();
                insert.execute(params![format!("{workspace}:{session}:{name}"), workspace, session, name, db_integer(total)?])?;
            }
            Ok(())
        }).await
    }

    pub(crate) async fn claim(&self, consumer: Consumer) -> Result<Option<Job>> {
        self.transaction(move |tx| {
            let now = now();
            let lease = Uuid::new_v4().to_string();
            let job = tx.query_row("SELECT id,workspace,session,attempts,offset,total,payload,rules FROM jobs
                WHERE consumer=? AND status='pending' AND due<=? AND lease_until<=? ORDER BY rowid LIMIT 1",
                params![consumer.name(), now, now],
                |row| Ok(Job { id:row.get(0)?, workspace:row.get(1)?, session:row.get(2)?, attempts:row.get(3)?,
                    offset:read_count(row, 4)?, total:read_count(row, 5)?, snapshot:row.get(6)?, rules:row.get(7)?, lease })
            ).optional()?;
            if let Some(job) = &job {
                tx.execute("UPDATE jobs SET lease=?,lease_until=? WHERE id=?", params![job.lease, now + 120_000, job.id])?;
            }
            Ok(job)
        }).await
    }

    pub(crate) async fn freeze(&self, job: &Job, value: Value, consumer: Consumer) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            let sql = match consumer {
                Consumer::Danmakus => "UPDATE jobs SET rules=? WHERE id=? AND rules IS NULL",
                Consumer::Remise => "UPDATE jobs SET payload=? WHERE id=? AND payload IS NULL",
            };
            let bytes = messagepack::pack(&value)?;
            tx.execute(sql, params![bytes, job.id])?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn extracted(
        &self,
        job: &Job,
        events: Vec<(Value, Option<String>)>,
        offset: u64,
    ) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            let mut insert = tx.prepare_cached("INSERT INTO events(job,payload) VALUES (?,?)")?;
            let mut source = tx.prepare_cached("INSERT INTO event_sc(id,sc) VALUES (?,?)")?;
            for (event, deleted_sc_id) in events {
                insert.execute(params![job.id, messagepack::pack(&event)?])?;
                source.execute(params![tx.last_insert_rowid(), deleted_sc_id])?;
            }
            tx.execute(
                "UPDATE jobs SET offset=? WHERE id=?",
                params![db_integer(offset)?, job.id],
            )?;
            Ok(())
        })
        .await
    }

    pub(super) async fn batch(&self, job: &Job) -> Result<Vec<Pending>> {
        let id = job.id.clone();
        self.run(move |db| {
            let mut query = db.prepare_cached("SELECT events.id,events.payload,event_sc.sc,event_sc.id IS NOT NULL FROM events LEFT JOIN event_sc ON event_sc.id=events.id WHERE job=? AND acknowledged=0 ORDER BY events.id LIMIT 100")?;
            let mut rows = query.query([id])?;
            let mut events = Vec::new();
            while let Some(row) = rows.next()? {
                let local_id = read_count(row, 0)?;
                if !(1..=crate::events::MAX_SAFE_INTEGER).contains(&local_id) {
                    return Err(Failure("consumer-event-invalid"));
                }
                let blob: Vec<u8> = row.get(1)?;
                let mut event = messagepack::unpack(&blob, 100_000)?;
                event.as_object_mut().ok_or(Failure("consumer-event-invalid"))?.insert("localId".into(), json!(local_id));
                events.push(Pending { id: local_id, event, sc: row.get(2)?, tracked: row.get(3)? });
            }
            Ok(events)
        }).await
    }

    pub(super) async fn suppress(&self, job: &Job, ids: Vec<u64>) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            let mut remove =
                tx.prepare_cached("DELETE FROM events WHERE job=? AND id=? AND acknowledged=0")?;
            let mut clear = tx.prepare_cached("DELETE FROM event_sc WHERE id=?")?;
            for id in ids {
                let id = db_integer(id)?;
                if remove.execute(params![job.id, id])? == 1 {
                    clear.execute([id])?;
                }
            }
            Ok(())
        })
        .await
    }

    pub(crate) async fn acknowledge(&self, job: &Job, ids: Vec<u64>) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            let mut update =
                tx.prepare_cached("UPDATE events SET acknowledged=1 WHERE id=? AND job=?")?;
            for id in ids {
                update.execute(params![db_integer(id)?, job.id])?;
            }
            Ok(())
        })
        .await
    }

    pub(crate) async fn finish(&self, job: &Job, done: bool, error: Option<Failure>) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            let code = error.map(|failure| failure.0);
            let attempts = code.map_or(0, |_| job.attempts.saturating_add(1));
            let delay = code.map_or(0, |_| 900_000.min(1000 * 2i64.pow(attempts.min(10))));
            let status = if done { "complete" } else if attempts >= 10 { "blocked" } else { "pending" };
            tx.execute("UPDATE jobs SET status=?,attempts=?,due=?,code=?,lease=NULL,lease_until=0 WHERE id=?",
                params![status, attempts, now() + delay, code, job.id])?;
            Ok(())
        }).await
    }

    pub(crate) async fn renew(&self, job: &Job) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            tx.execute(
                "UPDATE jobs SET lease_until=? WHERE id=?",
                params![now() + 120_000, job.id],
            )?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn release(&self, job: &Job) -> Result<()> {
        let job = job.lease_key();
        self.transaction(move |tx| {
            check(tx, &job)?;
            tx.execute(
                "UPDATE jobs SET lease=NULL,lease_until=0 WHERE id=?",
                [job.id],
            )?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn status(&self) -> Result<Vec<Value>> {
        self.run(|db| {
            let mut query = db.prepare(
                "SELECT consumer,status,COUNT(*),SUM(attempts) FROM jobs GROUP BY consumer,status",
            )?;
            let rows = query.query_map([], |row| {
                Ok(
                    json!({"consumer": row.get::<_, String>(0)?, "status": row.get::<_, String>(1)?,
                    "jobs": read_count(row, 2)?, "retries": read_count(row, 3)?}),
                )
            })?;
            Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
        })
        .await
    }

    #[cfg(feature = "cloud-service")]
    pub(crate) async fn retry(&self) -> Result<()> {
        self.run(|db| {
            db.execute("UPDATE jobs SET status='pending',attempts=0,due=0,code=NULL WHERE status='blocked' AND lease_until<=?", [now()])?;
            Ok(())
        }).await
    }
}
