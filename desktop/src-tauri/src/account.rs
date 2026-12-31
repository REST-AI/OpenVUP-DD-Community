#[path = "account_session.rs"]
mod session;
pub use session::shutdown;
#[path = "account_room_events.rs"]
mod events;
#[path = "account_followings.rs"]
mod followings;
#[path = "account_room_resources.rs"]
mod resources;
use followings::read_followings;
pub use resources::{danmaku_text_limit, emotes, playback};
#[path = "account_profiles.rs"]
mod profiles;
pub use events::{room_queries, room_ticket};
#[path = "account_commerce.rs"]
pub mod commerce;
#[path = "account_send.rs"]
mod send;
#[path = "account_web.rs"]
mod web;
pub use profiles::{add_account, list_accounts, select_account};
pub use send::{send, set_send_authorization};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, Url, WindowEvent};

const API: &str = "https://api.bilibili.com";
const LIVE_API: &str = "https://api.live.bilibili.com";
const LOGIN_LIMIT: Duration = Duration::from_secs(300);
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const FOLLOW_STALE: Duration = Duration::from_secs(60);
const FOLLOW_LIMIT: Duration = Duration::from_secs(90);
static PROBE_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Cancelled,
    Expired,
    RoomDenied,
    Limited,
    Rejected,
    Unavailable,
    InvalidResponse,
    Storage,
    Unsupported,
    Window,
    Purge,
    AccountChanged,
    Busy,
    Capacity,
}

impl Fault {
    fn message(self) -> &'static str {
        match self {
            Self::Cancelled => "已取消哔哩哔哩登录。",
            Self::RoomDenied => "B 站暂未接受该房间的登录请求。",
            Self::Expired => "哔哩哔哩登录已过期，或尚未完成。请重新授权。",
            Self::Limited => "哔哩哔哩暂时限制请求，请稍后重试。",
            Self::Rejected => "哔哩哔哩未提供关注列表，请稍后重试。",
            Self::Unavailable => "暂时无法访问哔哩哔哩，请检查网络后重试。",
            Self::InvalidResponse => "哔哩哔哩返回的数据暂不可用。",
            Self::Storage => "无法保存本机授权设置，请检查应用数据目录。",
            Self::Unsupported => "当前系统无法创建独立的哔哩哔哩登录环境。macOS 需 14 或更新版本。",
            Self::Window => "无法打开哔哩哔哩登录环境，请重新打开 DD 后重试。",
            Self::Purge => "尚未完成清除哔哩哔哩登录数据，请重试撤销授权。",
            Self::AccountChanged => "哔哩哔哩登录账号已变更，请重新授权。",
            Self::Busy => "本机 B 站账号正在处理另一项操作，请稍后重试。",
            Self::Capacity => "本机保存的 B 站账号已达上限，请先撤销一个账号。",
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
struct Consent {
    uid: Option<String>,
    purge_pending: bool,
    send_authorized: bool,
}

fn numeric_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && !value.starts_with('0')
        && value.len() <= max
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

impl Consent {
    fn load(root: &Path) -> Self {
        let path = root.join("consent.json");
        if !fs::metadata(&path).is_ok_and(|metadata| metadata.len() <= 4096) {
            return Self::default();
        }
        let mut consent = fs::read(path)
            .ok()
            .and_then(|value| serde_json::from_slice::<Self>(&value).ok())
            .unwrap_or_default();
        if consent.purge_pending
            || consent
                .uid
                .as_deref()
                .is_some_and(|uid| !numeric_id(uid, 20))
        {
            consent.uid = None;
        }
        consent.send_authorized &= consent.uid.is_some();
        consent
    }

    fn save(&self, root: &Path) -> io::Result<()> {
        write_json(root, "consent", self)
    }
}

fn write_json(root: &Path, name: &str, value: &impl Serialize) -> io::Result<()> {
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(root)?;
    let mut file = OpenOptions::new();
    file.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        file.mode(0o600);
    }
    let temporary = root.join(format!("{name}.tmp"));
    let mut output = file.open(&temporary)?;
    output.write_all(&serde_json::to_vec(value).map_err(io::Error::other)?)?;
    output.sync_all()?;
    drop(output);
    fs::rename(temporary, root.join(format!("{name}.json")))
}

#[derive(Clone, Deserialize, Serialize)]
struct Identity {
    uid: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Anchor {
    #[serde(rename = "ownerUid", skip_serializing_if = "Option::is_none")]
    owner_uid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar: Option<String>,
    id: String,
    name: String,
    title: String,
    live: Option<bool>,
    popularity: Option<u64>,
}

struct Account {
    session: session::Session,
    event_pipe: std::sync::mpsc::Sender<Value>,
    directory: PathBuf,
    root: PathBuf,
    profiles: profiles::Catalog,
    consent: Consent,
    generation: u64,
    workers: usize,
    room_reads: usize,
    profile_write: bool,
    profile_read: bool,
    interactive_login: Option<u64>,
    sending: bool,
    send_revision: u64,
    phase: &'static str,
    error: Option<Fault>,
    identity: Option<Identity>,
    following_status: &'static str,
    followings_revision: u64,
    followings_updated_at: Option<u64>,
    anchors: Vec<Anchor>,
    updated_at: Option<u64>,
    refreshed_at: Option<Instant>,
    supported: bool,
}

fn state(app: &AppHandle) -> tauri::State<'_, Mutex<Account>> {
    app.state::<Mutex<Account>>()
}

pub fn initialize(
    app: &AppHandle,
    event_pipe: std::sync::mpsc::Sender<Value>,
) -> tauri::Result<()> {
    let directory = app.path().app_local_data_dir()?.join("bilibili-account");
    let profiles = profiles::Catalog::load(&directory);
    let root = profiles::profile_root(&directory, profiles.active);
    let consent = Consent::load(&root);
    let purge_pending = consent.purge_pending;
    let authorized = consent.uid.is_some();
    app.manage(Mutex::new(Account {
        session: session::Session::default(),
        event_pipe,
        directory,
        root,
        profiles,
        consent,
        generation: 0,
        workers: 0,
        room_reads: 0,
        profile_write: false,
        profile_read: false,
        interactive_login: None,
        sending: false,
        send_revision: 0,
        phase: "idle",
        error: None,
        identity: None,
        following_status: "permission",
        followings_revision: 0,
        followings_updated_at: None,
        anchors: Vec::new(),
        updated_at: None,
        refreshed_at: None,
        supported: web::supported(),
    }));
    state(app).lock().unwrap().publish_room_source();
    if purge_pending {
        forget(app);
    } else {
        profiles::cleanup_on_launch(app);
        if authorized {
            begin(app, false, false);
        }
    }
    Ok(())
}

pub fn status(app: &AppHandle) -> Value {
    let state = state(app);
    let value = state.lock().unwrap();
    json!({
        "phase": value.phase,
        "authorized": value.consent.uid.is_some(),
        "sendAuthorized": value.consent.send_authorized,
        "account": value.identity,
        "updatedAt": value.updated_at,
        "followingsStatus": value.following_status,
        "followingsRevision": value.followings_revision,
        "followingsUpdatedAt": value.followings_updated_at,
        "error": value.error.map(Fault::message),
        "purgePending": value.consent.purge_pending,
    })
}

pub fn followings(app: &AppHandle) -> Value {
    let state = state(app);
    let value = state.lock().unwrap();
    json!({
        "status": value.following_status,
        "revision": value.followings_revision,
        "uid": value.identity.as_ref().map(|identity| identity.uid.as_str()),
        "anchors": value.anchors,
    })
}

pub fn action(app: &AppHandle, operation: &str) {
    match operation {
        "authorize" => begin(app, true, false),
        "refresh" => begin(app, false, false),
        "refresh-if-stale" => begin(app, false, true),
        "forget" => forget(app),
        _ => {}
    }
}

fn current(app: &AppHandle, generation: u64) -> bool {
    state(app).lock().unwrap().generation == generation
}

struct Operation {
    app: AppHandle,
    generation: u64,
    room_read: bool,
}

impl Drop for Operation {
    fn drop(&mut self) {
        if !self.room_read {
            dismiss_login(&self.app, self.generation);
        }
        let state = state(&self.app);
        let mut value = state.lock().unwrap();
        value.workers -= 1;
        if !self.room_read && value.interactive_login == Some(self.generation) {
            value.interactive_login = None;
        }
        if self.room_read {
            value.room_reads -= 1;
        }
    }
}

fn begin(app: &AppHandle, interactive: bool, only_if_stale: bool) {
    let state = state(app);
    let generation = {
        let mut value = state.lock().unwrap();
        if value.phase == "revoking" || (interactive && value.profile_write) {
            return;
        }
        if value.consent.purge_pending {
            value.phase = "error";
            value.error = Some(Fault::Purge);
            value.publish_room_source();
            return;
        }
        if !interactive && value.consent.uid.is_none() {
            return;
        }
        if !value.supported {
            value.phase = "error";
            value.error = Some(Fault::Unsupported);
            value.publish_room_source();
            return;
        }
        if value.following_status == "loading" {
            let label = web::login_label(value.generation);
            drop(value);
            if interactive {
                if let Some(window) = app.get_webview_window(&label) {
                    let _ = window.set_focus();
                }
            }
            return;
        }
        if only_if_stale && value.phase != "ready" {
            return;
        }
        if !interactive
            && value.refreshed_at.is_some_and(|at| {
                (only_if_stale && at.elapsed() < FOLLOW_STALE)
                    || (value.error == Some(Fault::Limited) && at.elapsed() < REFRESH_INTERVAL)
            })
        {
            return;
        }
        if interactive || value.phase != "ready" {
            value.next_generation();
            value.identity = None;
            value.anchors.clear();
            value.updated_at = None;
            value.followings_updated_at = None;
            value.phase = "checking";
        }
        if interactive {
            value.interactive_login = Some(value.generation);
        }
        value.publish_room_source();
        value.workers += 1;
        value.following_status = "loading";
        value.followings_revision += 1;
        value.error = None;
        value.refreshed_at = Some(Instant::now());
        value.generation
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = Operation {
            app: app.clone(),
            generation,
            room_read: false,
        };
        let result = read_account(&app, generation, interactive);
        let state = self::state(&app);
        let mut value = state.lock().unwrap();
        if value.generation != generation {
            return;
        }
        value.followings_revision += 1;
        match result {
            Ok(anchors) => {
                value.anchors = anchors;
                value.followings_updated_at = Some(epoch_millis());
                value.following_status = "ready";
            }
            Err(error)
                if value.identity.is_some()
                    && !matches!(
                        error,
                        Fault::Expired | Fault::AccountChanged | Fault::Cancelled
                    ) =>
            {
                value.following_status = "error";
                value.error = Some(error);
                if error == Fault::Limited {
                    value.refreshed_at = Some(Instant::now());
                }
            }
            Err(error) => {
                value.next_generation();
                value.identity = None;
                value.updated_at = None;
                value.anchors.clear();
                value.followings_updated_at = None;
                value.phase = match error {
                    Fault::Expired | Fault::AccountChanged => "expired",
                    Fault::Cancelled => "idle",
                    _ => "error",
                };
                if value.phase == "expired" && value.consent.uid.is_some() {
                    crate::diagnostics::incident(
                        "account-expired",
                        json!({"generation":generation,"reason":format!("{error:?}"),"operation":"refresh"}),
                    );
                }
                value.following_status = match value.phase {
                    "expired" => "signed-out",
                    "idle" => "permission",
                    _ => "error",
                };
                value.error = Some(error);
            }
        }
        value.publish_room_source();
    });
}

fn url(origin: &str, path: &str, query: &[(&str, &str)]) -> Url {
    let mut url = Url::parse(&format!("{origin}{path}")).expect("fixed API URL");
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query.iter().copied());
    }
    url
}

fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn update_timestamp(value: &mut Account) {
    let previous = value.updated_at.unwrap_or_default();
    value.updated_at = Some(epoch_millis().max(previous.saturating_add(1)));
}

fn probe(app: &AppHandle, root: &Path) -> Result<web::Probe, Fault> {
    web::Probe::new(app, root, PROBE_ID.fetch_add(1, Ordering::Relaxed))
}

fn identity(probe: &web::Probe, active: &impl Fn() -> bool) -> Result<Identity, Fault> {
    let response = probe.read(
        url(
            API,
            "/x/web-interface/nav",
            &[("_", &epoch_millis().to_string())],
        ),
        "nav",
        active,
    )?;
    serde_json::from_value(response["account"].clone()).map_err(|_| Fault::InvalidResponse)
}

fn authorize(
    app: &AppHandle,
    root: &Path,
    generation: u64,
    probe: &web::Probe,
    interactive: bool,
) -> Result<Identity, Fault> {
    let active = || current(app, generation);
    match identity(probe, &active) {
        Err(Fault::Expired) if interactive => {}
        result => return result,
    }
    {
        let state = state(app);
        let mut value = state.lock().unwrap();
        if value.generation != generation {
            return Err(Fault::Cancelled);
        }
        value.phase = "authorizing";
    }
    let login = web::show_login(app, root, generation)?;
    let handle = app.clone();
    login.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            let state = state(&handle);
            let mut value = state.lock().unwrap();
            if value.generation == generation && value.phase == "authorizing" {
                value.next_generation();
                value.phase = "idle";
                value.publish_room_source();
                value.following_status = "permission";
                value.followings_revision += 1;
                value.error = Some(Fault::Cancelled);
            }
        }
    });
    if !active() {
        return Err(Fault::Cancelled);
    }
    login.show().map_err(|_| Fault::Window)?;
    let _ = login.set_focus();
    let deadline = Instant::now() + LOGIN_LIMIT;
    while active() && Instant::now() < deadline {
        thread::sleep(Duration::from_secs(3));
        match identity(probe, &active) {
            Err(Fault::Expired) => {}
            result => return result,
        }
    }
    if active() {
        Err(Fault::Expired)
    } else {
        Err(Fault::Cancelled)
    }
}

fn dismiss_login(app: &AppHandle, generation: u64) {
    if let Some(window) = app.get_webview_window(&web::login_label(generation)) {
        let _ = window.destroy();
    }
}

// Only restoration of existing consent may use the explicit macOS
// startup choice. Runtime room grants and followings refreshes stay out.
fn native_restore_nav(phase: &str, interactive: bool, startup_direct: bool) -> bool {
    cfg!(target_os = "macos") && phase == "checking" && !interactive && startup_direct
}

#[test]
fn restored_account_nav_requires_explicit_macos_startup_consent() {
    assert_eq!(
        native_restore_nav("checking", false, true),
        cfg!(target_os = "macos")
    );
    assert!(!native_restore_nav("checking", false, false));
    assert!(!native_restore_nav("checking", true, true));
    assert!(!native_restore_nav("ready", false, true));
    assert!(!native_restore_nav("expired", false, true));
}

fn read_account(app: &AppHandle, generation: u64, interactive: bool) -> Result<Vec<Anchor>, Fault> {
    let (root, native_restore) = {
        let state = state(app);
        let value = state.lock().unwrap();
        if value.generation != generation {
            return Err(Fault::Cancelled);
        }
        (
            value.root.clone(),
            native_restore_nav(value.phase, interactive, crate::network::direct()),
        )
    };
    let mut client = session::lease(app, &root, generation)?;
    let account = if interactive {
        authorize(app, &root, generation, &client, true)?
    } else {
        let expected = state(app).lock().unwrap().consent.uid.clone();
        let uid = expected.as_deref().ok_or(Fault::Cancelled)?;
        let active = || current(app, generation);
        if native_restore {
            let route = crate::network::RoomClient::new().map_err(|_| Fault::Unavailable)?;
            let opening = !client.reusable();
            client.verify_with(uid, &active, None, |probe| {
                events::native_identity(&route, probe, uid, opening, &active, generation)
            })?
        } else {
            client.verify(uid, &active, None)?
        }
    };
    {
        let state = state(app);
        let mut value = state.lock().unwrap();
        if value.generation != generation {
            return Err(Fault::Cancelled);
        }
        if interactive {
            let consent = Consent {
                uid: Some(account.uid.clone()),
                purge_pending: false,
                send_authorized: value.consent.send_authorized
                    && value.consent.uid.as_deref() == Some(account.uid.as_str()),
            };
            consent.save(&root).map_err(|_| Fault::Storage)?;
            value.consent = consent;
        } else if value.consent.uid.as_deref() != Some(account.uid.as_str()) {
            return Err(Fault::AccountChanged);
        }
        if value.phase != "ready" {
            // Keep playback and emote authorization stable across followings-only refreshes.
            update_timestamp(&mut value);
        }
        value.identity = Some(account.clone());
        value.phase = "ready";
        value.publish_room_source();
        if value.interactive_login == Some(generation) {
            value.interactive_login = None;
        }
    }
    dismiss_login(app, generation);

    let deadline = Instant::now() + FOLLOW_LIMIT;
    let active = || current(app, generation) && Instant::now() < deadline;
    let result =
        events::verified_room_result(read_followings(app, &root, &client, &active), || {
            client.verify(&account.uid, &active, None).map(|_| ())
        })
        .map_err(|e| {
            if e == Fault::RoomDenied {
                Fault::Rejected
            } else {
                e
            }
        });
    if result
        .as_ref()
        .is_err_and(|fault| *fault == Fault::Cancelled)
        && current(app, generation)
    {
        return Err(Fault::Unavailable);
    }
    result
}

fn room_read(app: &AppHandle) -> Result<(Operation, PathBuf, String), Fault> {
    let state = state(app);
    let mut value = state.lock().unwrap();
    let uid = value.consent.uid.clone().ok_or(Fault::Rejected)?;
    if value.phase == "expired" {
        return Err(Fault::Expired);
    }
    if value.session.checking || value.room_reads >= 2 || value.phase != "ready" {
        return Err(Fault::Unavailable);
    }
    value.room_reads += 1;
    value.workers += 1;
    let operation = Operation {
        app: app.clone(),
        generation: value.generation,
        room_read: true,
    };
    Ok((operation, value.root.clone(), uid))
}

impl Account {
    fn expire_room_account(&mut self, error: Fault) {
        self.next_generation();
        crate::diagnostics::incident(
            "account-expired",
            json!({"generation":self.generation,"reason":format!("{error:?}")}),
        );
        self.phase = "expired";
        self.publish_room_source();
        self.following_status = "signed-out";
        self.followings_revision += 1;
        self.followings_updated_at = None;
        self.error = Some(error);
        self.identity = None;
        self.anchors.clear();
        self.updated_at = None;
        self.refreshed_at = None;
    }
}

fn confirm_room_read(
    client: &mut session::Lease<'_>,
    generation: u64,
    uid: &str,
    active: &impl Fn() -> bool,
    canceled: Option<&std::sync::atomic::AtomicBool>,
) -> Result<(), Fault> {
    let verified = client.verify(uid, active, canceled).map(|_| ());
    crate::diagnostics::record(
        "account.identity",
        json!({"generation":generation,"probe":client.id,"result":verified.as_ref().err().map(|f|format!("{f:?}")).unwrap_or_else(||"match".into())}),
    );
    verified
}

fn forget(app: &AppHandle) {
    let (previous, generation, root, supported) = {
        let state = state(app);
        let mut value = state.lock().unwrap();
        if value.phase == "revoking" || value.profile_write {
            return;
        }
        let previous = value.generation;
        value.next_generation();
        let consent = Consent {
            uid: None,
            purge_pending: true,
            send_authorized: false,
        };
        if consent.save(&value.root).is_err() {
            let _ = fs::remove_file(value.root.join("consent.json"));
        }
        value.consent = consent;
        value.phase = "revoking";
        value.publish_room_source();
        value.following_status = "permission";
        value.followings_revision += 1;
        value.followings_updated_at = None;
        value.error = None;
        value.identity = None;
        value.anchors.clear();
        value.updated_at = None;
        value.refreshed_at = None;
        (
            previous,
            value.generation,
            value.root.clone(),
            value.supported,
        )
    };
    dismiss_login(app, previous);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(17);
        let mut outstanding = true;
        while outstanding && Instant::now() < deadline {
            outstanding = self::state(&app).lock().unwrap().workers != 0
                || app.webview_windows().keys().any(|label| {
                    label.starts_with("dd-bili-api-") || label.starts_with("dd-bili-login-")
                });
            if outstanding {
                thread::sleep(Duration::from_millis(100));
            }
        }
        let result = if outstanding {
            Err(Fault::Purge)
        } else if supported {
            web::purge(&app, &root, generation).and_then(|()| profiles::purge_retired(&app))
        } else {
            Err(Fault::Unsupported)
        };
        let state = self::state(&app);
        let mut value = state.lock().unwrap();
        let consent = Consent::default();
        match result.and_then(|()| consent.save(&root).map_err(|_| Fault::Storage)) {
            Ok(()) => {
                value.consent = consent;
                value.phase = "idle";
                value.publish_room_source();
            }
            Err(error) => {
                value.phase = "error";
                value.error = Some(error);
            }
        }
        value.publish_room_source();
    });
}
