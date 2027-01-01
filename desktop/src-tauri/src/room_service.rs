// The service's private stdio is the only transport for room tickets.
use crate::account;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
    process::ChildStdin,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};
use tauri::{AppHandle, Manager};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Request {
    Bind {
        id: u64,
        room: String,
        generation: u64,
    },
    RoomRead {
        id: u64,
        generation: u64,
        urls: Vec<String>,
    },
    Cancel {
        id: u64,
    },
    SocketTrace {
        room: String,
        generation: u64,
        rooms: usize,
        event: String,
        code: Option<i64>,
        id: Option<u64>,
        detail: Option<String>,
        scalar: Option<Value>,
        #[serde(rename = "delayMs")]
        delay_ms: Option<u64>,
        #[serde(rename = "elapsedMs")]
        elapsed_ms: Option<u64>,
    },
    ClearViews,
}

type Requests = Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>>;

pub fn write_messages(input: Arc<Mutex<Option<ChildStdin>>>, rx: mpsc::Receiver<Value>) {
    for value in rx {
        let mut guard = input.lock().unwrap();
        let Some(stdin) = guard.as_mut() else { break };
        if serde_json::to_writer(&mut *stdin, &value).is_err()
            || stdin.write_all(b"\n").is_err()
            || stdin.flush().is_err()
        {
            break;
        }
    }
}

pub fn listen(
    app: AppHandle,
    mut stdout: impl BufRead,
    out: mpsc::Sender<Value>,
    ready: mpsc::Sender<()>,
) {
    let pending: Requests = Arc::default();
    // Metadata polling must not occupy the worker that admits room sockets.
    let (tickets, ticket_rx) = mpsc::sync_channel::<(Request, Arc<AtomicBool>)>(32);
    let (reads, read_rx) = mpsc::sync_channel::<(Request, Arc<AtomicBool>)>(4);
    for rx in [ticket_rx, read_rx] {
        let app = app.clone();
        let replies = out.clone();
        let active = pending.clone();
        thread::spawn(move || {
            for (request, canceled) in rx {
                if canceled.load(Ordering::Acquire) {
                    continue;
                }
                let (id, generation, mut reply) = match request {
                    Request::Bind {
                        id,
                        room,
                        generation,
                    } => {
                        let mut value =
                            account::room_ticket(id, &app, &room, generation, &canceled);
                        value["type"] = json!("binding");
                        value["room"] = json!(room);
                        (id, generation, value)
                    }
                    Request::RoomRead {
                        id,
                        generation,
                        urls,
                    } => {
                        let mut value =
                            account::room_queries(id, &app, &urls, generation, &canceled);
                        value["type"] = json!("roomData");
                        (id, generation, value)
                    }
                    _ => unreachable!(),
                };
                let mut map = active.lock().unwrap();
                if map
                    .get(&id)
                    .is_some_and(|flag| Arc::ptr_eq(flag, &canceled))
                {
                    map.remove(&id);
                    if !canceled.load(Ordering::Acquire) {
                        reply["id"] = json!(id);
                        reply["generation"] = json!(generation);
                        if replies.send(reply).is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }
    let mut line = Vec::with_capacity(256);
    loop {
        line.clear();
        use io::Read;
        const LINE_LIMIT: u64 = 40 * 1024;
        match (&mut stdout).take(LINE_LIMIT).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if !line.ends_with(b"\n") => {
                if stdout.skip_until(b'\n').is_err() {
                    break;
                }
                continue;
            }
            Ok(_) => {}
        }
        if line.strip_suffix(b"\n") == Some(crate::READY.as_bytes()) {
            let _ = ready.send(());
            continue;
        }
        let request = serde_json::from_slice(&line);
        match request {
            Ok(request @ (Request::Bind { .. } | Request::RoomRead { .. })) => {
                let (id, queue, busy) = match &request {
                    Request::Bind {
                        id,
                        room,
                        generation,
                    } if (1..=12).contains(&room.len())
                        && !room.starts_with('0')
                        && room.bytes().all(|c| c.is_ascii_digit()) =>
                    {
                        (
                            *id,
                            &tickets,
                            json!({"type":"binding","id":id,"generation":generation,"room":room,"error":"unavailable"}),
                        )
                    }
                    Request::RoomRead {
                        id,
                        generation,
                        urls,
                    } if (1..=16).contains(&urls.len()) => (
                        *id,
                        &reads,
                        json!({"type":"roomData","id":id,"generation":generation,"error":"unavailable"}),
                    ),
                    _ => continue,
                };
                let mut map = pending.lock().unwrap();
                if map.contains_key(&id) {
                    continue;
                }
                let flag = Arc::new(AtomicBool::new(false));
                if map.len() < 36 && queue.try_send((request, flag.clone())).is_ok() {
                    map.insert(id, flag);
                } else {
                    let _ = out.send(busy);
                }
            }
            Ok(Request::Cancel { id }) => {
                if let Some(flag) = pending.lock().unwrap().remove(&id) {
                    flag.store(true, Ordering::Release)
                }
            }
            Ok(Request::SocketTrace {
                room,
                generation,
                rooms,
                event,
                code,
                id,
                detail,
                scalar,
                delay_ms,
                elapsed_ms,
            }) if (1..=12).contains(&room.len())
                && room.bytes().all(|v| v.is_ascii_digit())
                && matches!(
                    event.as_str(),
                    "join"
                        | "login-notice"
                        | "close"
                        | "unknown"
                        | "auth"
                        | "request"
                        | "decision"
                        | "manual"
                        | "reuse"
                        | "release"
                        | "failure"
                        | "ticket"
                ) =>
            {
                let detail = detail.filter(|d| {
                    matches!(
                        d.as_str(),
                        "initial"
                            | "renew"
                            | "backoff"
                            | "manual"
                            | "stop"
                            | "invalid-type"
                            | "missing"
                            | "null"
                            | "invalid-json"
                            | "no-ack"
                            | "socket-error"
                            | "expired"
                            | "denied"
                            | "challenge"
                            | "room-denied"
                            | "limited"
                            | "unavailable"
                            | "unknown"
                    )
                });
                let scalar = scalar.filter(crate::diagnostics::safe_code_scalar);
                crate::diagnostics::room(
                    "room.socket",
                    json!({"room":room,"generation":generation,"rooms":rooms,"event":event,"code":code,
                           "id":id,"detail":detail,"delayMs":delay_ms,"elapsedMs":elapsed_ms,"scalar":scalar}),
                );
            }
            Ok(Request::ClearViews) => {
                for name in ["main", "danmaku-wall"] {
                    if let Some(view) = app.get_webview_window(name) {
                        let _ = view.reload();
                    }
                }
            }
            _ => {}
        }
    }
    for flag in pending.lock().unwrap().values() {
        flag.store(true, Ordering::Release)
    }
}
