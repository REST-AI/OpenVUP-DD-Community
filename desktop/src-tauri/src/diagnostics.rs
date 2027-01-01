// The helper owns the only copy of the rolling buffer. If the host dies, its
// private stdin closes, so the surviving helper can still save the last records.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::{self, BufRead, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

const CAPACITY: usize = 16;
static HELPER: Mutex<Option<Child>> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
struct Entry {
    at_ms: u64,
    event: String,
    data: Value,
}

impl Entry {
    fn new(event: &str, data: Value) -> Self {
        Self {
            at_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            event: event.to_owned(),
            data,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", content = "entry")]
enum Message {
    Record(Entry),
    Room(Entry),
    Incident(Entry),
    ExitExpected(bool),
    Stop,
}

pub fn start(directory: &Path) -> io::Result<()> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("--dd-fault-probe")
        .arg(directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    *HELPER.lock().unwrap() = Some(command.spawn()?);
    record(
        "host.start",
        json!({"version":env!("CARGO_PKG_VERSION"),"pid":std::process::id()}),
    );
    Ok(())
}

fn send(message: Message) {
    let mut helper = HELPER.lock().unwrap();
    if let Some(pipe) = helper.as_mut().and_then(|child| child.stdin.as_mut()) {
        // Always send a complete frame under one lock, including concurrent room reads.
        if let Ok(mut line) = serde_json::to_vec(&message) {
            line.push(b'\n');
            let _ = pipe.write_all(&line);
        }
    }
}

pub fn record(event: &'static str, data: Value) {
    send(Message::Record(Entry::new(event, data)));
}

pub fn safe_code_scalar(value: &Value) -> bool {
    value.is_number()
        || value.is_boolean()
        || value.as_str().is_some_and(|s| {
            let digits = s.strip_prefix('-').unwrap_or(s);
            (1..=16).contains(&digits.len()) && digits.bytes().all(|c| c.is_ascii_digit())
        })
}

pub fn room(event: &'static str, data: Value) {
    send(Message::Room(Entry::new(event, data)));
}

// Separate from crash snapshots: keep the lead-up and recovery even on clean
// shutdown. The single helper owns rotation and never follows a file symlink.
const ROOM_BYTES: u64 = 256 * 1024;
fn append_room(directory: &Path, entry: &Entry) -> io::Result<()> {
    crate::local_data(directory)?;
    let path = directory.join("room-current.jsonl");
    let mut line = serde_json::to_vec(entry)?;
    line.push(b'\n');
    if line.len() as u64 > ROOM_BYTES {
        return Err(io::Error::other("oversize room trace"));
    }
    if let Ok(meta) = path.symlink_metadata() {
        if !meta.is_file() {
            return Err(io::Error::other("invalid room trace"));
        }
        if meta.len() + line.len() as u64 > ROOM_BYTES {
            fs::rename(&path, directory.join("room-previous.jsonl"))?;
        }
    }
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(&line)
}

pub fn incident(event: &'static str, data: Value) {
    send(Message::Incident(Entry::new(event, data)));
}

pub fn update_handoff(expected: bool) {
    send(Message::ExitExpected(expected));
}

pub fn stop() {
    send(Message::Stop);
    if let Some(mut child) = HELPER.lock().unwrap().take() {
        drop(child.stdin.take());
        let _ = child.wait();
    }
}

fn push(buffer: &mut VecDeque<Entry>, entry: Entry) {
    if buffer.len() == CAPACITY {
        buffer.pop_front();
    }
    buffer.push_back(entry);
}

fn save(directory: &Path, buffer: &VecDeque<Entry>) -> io::Result<()> {
    crate::local_data(directory)?;
    let path = directory.join(format!(
        "dd-{}-{}.jsonl",
        buffer.back().unwrap().at_ms,
        uuid::Uuid::new_v4()
    ));
    let pending = path.with_extension("tmp");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&pending)?;
    let result = (|| {
        for entry in buffer {
            serde_json::to_writer(&mut file, entry)?;
            file.write_all(b"\n")?;
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&pending, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(pending);
    }
    result
}

pub fn listen(directory: &Path, input: impl BufRead) -> io::Result<()> {
    let mut buffer = VecDeque::with_capacity(CAPACITY);
    let mut expected = false;
    for line in input.lines() {
        let Ok(line) = line else { break };
        // A hard exit may leave an incomplete final pipe frame.
        match serde_json::from_str::<Message>(&line) {
            Ok(Message::Record(entry)) => push(&mut buffer, entry),
            Ok(Message::Room(entry)) => {
                let _ = append_room(directory, &entry);
            }
            Ok(Message::Incident(entry)) => {
                push(&mut buffer, entry);
                // Keep observing if this incident could not be saved (e.g. a full disk).
                let _ = save(directory, &buffer);
            }
            Ok(Message::ExitExpected(value)) => expected = value,
            Ok(Message::Stop) => return Ok(()),
            Err(_) => {}
        }
    }
    if !expected {
        push(
            &mut buffer,
            Entry::new("host-unexpected-exit", json!({"source":"host-pipe-eof"})),
        );
        save(directory, &buffer)?;
    }
    Ok(())
}

pub fn view_kind(label: &str) -> &'static str {
    match label {
        "main" => "main",
        "danmaku-wall" => "danmaku-wall",
        label if label.starts_with("dd-bili-api-") => "account-probe",
        label if label.starts_with("dd-bili-login-") => "account-login",
        _ => "other",
    }
}

#[cfg(windows)]
pub fn watch_webview(window: &tauri::WebviewWindow) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    let label = view_kind(window.label());
    if window
        .with_webview(move |platform| unsafe {
            let register = || -> windows_core::Result<()> {
                let webview = platform.controller().CoreWebView2()?;
                let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                        args.ProcessFailedKind(&mut kind)?;
                        let data = json!({"view":label,"kind":kind.0});
                        if matches!(
                            kind,
                            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                                | COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
                        ) {
                            incident("web-content-terminated", data);
                        } else {
                            record("webview.process", data);
                        }
                    }
                    Ok(())
                }));
                webview.add_ProcessFailed(&handler, &mut 0)
            };
            if let Err(e) = register() {
                record("webview.monitor-error", json!({"hresult":e.code().0}));
            }
        })
        .is_err()
    {
        record("webview.monitor-error", json!({"view":label}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn run(messages: &[Message]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dd-probe-test-{}", uuid::Uuid::new_v4()));
        let mut pipe = Vec::new();
        for msg in messages {
            serde_json::to_writer(&mut pipe, msg).unwrap();
            pipe.push(b'\n');
        }
        listen(&dir, Cursor::new(pipe)).unwrap();
        dir
    }
    fn events(dir: &Path) -> Vec<Entry> {
        let files = fs::read_dir(dir)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(files.len(), 1);
        let saved = fs::read_to_string(files[0].path()).unwrap();
        fs::remove_dir_all(dir).unwrap();
        saved
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[test]
    fn room_trace_is_bounded_persistent_and_separate_from_incidents() {
        for invalid in [
            json!("secret"),
            json!({"key":"private"}),
            json!("12345678901234567"),
            json!(null),
        ] {
            assert!(!safe_code_scalar(&invalid));
        }
        for valid in [json!(0), json!(true), json!("-352"), json!(1.5)] {
            assert!(safe_code_scalar(&valid));
        }
        let dir = run(&[
            Message::Room(Entry::new("room.socket", json!(0))),
            Message::Stop,
        ]);
        assert!(dir.join("room-current.jsonl").is_file());
        for i in 0..150 {
            append_room(
                &dir,
                &Entry::new("room.attempt", json!({"id":i,"padding":"0".repeat(4096)})),
            )
            .unwrap();
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let mut last = None;
        for name in ["room-previous.jsonl", "room-current.jsonl"] {
            let data = fs::read_to_string(dir.join(name)).unwrap();
            assert!(data.len() as u64 <= ROOM_BYTES);
            for line in data.lines() {
                let entry: Entry = serde_json::from_str(line).unwrap();
                let id = entry.data["id"].as_u64().unwrap();
                if let Some(previous) = last {
                    assert_eq!(id, previous + 1);
                }
                last = Some(id);
            }
        }
        assert_eq!(last, Some(149));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clean_shutdown_and_update_handoff_create_no_log() {
        for last in [Message::Stop, Message::ExitExpected(true)] {
            assert!(!run(&[Message::Record(Entry::new("room.http", json!(0))), last]).exists());
        }
    }

    #[test]
    fn incident_writes_last_sixteen_raw_records_in_order() {
        for trigger in [
            "web-content-terminated",
            "account-expired",
            "service-unexpected-exit",
        ] {
            let mut input = (0..25)
                .map(|i| Message::Record(Entry::new("room.http", json!(i))))
                .collect::<Vec<_>>();
            input.push(Message::Incident(Entry::new(trigger, json!({"code":-101}))));
            input.push(Message::Stop);
            let lines = events(&run(&input));
            assert_eq!(lines.len(), CAPACITY);
            for (index, line) in lines[..15].iter().enumerate() {
                assert_eq!(line.data, json!(index + 10));
            }
            assert_eq!(lines[15].event, trigger);
            assert_eq!(lines[15].data, json!({"code":-101}));
        }
    }

    #[test]
    fn abrupt_host_eof_after_failed_update_captures_incident() {
        let lines = events(&run(&[
            Message::ExitExpected(true),
            Message::ExitExpected(false),
            Message::Record(Entry::new("room.http", json!(412))),
        ]));
        assert_eq!(lines[0].data, 412);
        assert_eq!(lines[1].event, "host-unexpected-exit");
    }
}
