#[cfg(windows)]
mod assets;
#[cfg(windows)]
mod legacy;
mod progress;
#[cfg(any(windows, test))]
mod quiet;
#[cfg(test)]
mod tests;

#[cfg(windows)]
pub use legacy::disable_legacy_task;
use progress::{Action, Progress, Snapshot, Stage, PANEL};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url, WebviewWindow};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::{sync::Notify, time::sleep};

const CHECK_INTERVAL: Duration = Duration::from_secs(15 * 60);
const FOCUS_COOLDOWN: Duration = Duration::from_secs(60);
const REMIND_LATER: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_PACKAGE: u64 = 512 * 1024 * 1024;

static WAKE: Notify = Notify::const_new();

pub fn wake() {
    WAKE.notify_one();
}

pub fn begin_close() -> bool {
    PANEL.begin_close()
}

fn update_origin(label: &str, url: &Url) -> bool {
    label == "main" && crate::local_page(url) && url.query().is_none() && url.fragment().is_none()
}

fn trusted(window: &WebviewWindow) -> bool {
    window
        .url()
        .is_ok_and(|url| update_origin(window.label(), &url))
}

#[tauri::command]
pub(crate) async fn dd_update_snapshot(window: WebviewWindow) -> Option<Snapshot> {
    if trusted(&window) {
        PANEL.snapshot()
    } else {
        None
    }
}

#[tauri::command]
pub(crate) async fn dd_update_respond(window: WebviewWindow, id: String, action: Action) -> bool {
    if !trusted(&window)
        || (matches!(action, Action::Accept | Action::Retry)
            && (!window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true)))
    {
        return false;
    }
    if !PANEL.respond(&id, action) {
        return false;
    }
    progress::changed(window.app_handle());
    true
}

#[derive(Default)]
struct Schedule {
    later: Option<(String, Instant)>,
    failures: u8,
    #[cfg(windows)]
    unfinished: Option<String>,
}

impl Schedule {
    fn deferred(&self, version: &str, now: Instant) -> bool {
        self.later.as_ref().is_some_and(|(held, since)| {
            held == version && now.saturating_duration_since(*since) < REMIND_LATER
        })
    }

    fn delay(&mut self, failed: bool) -> Duration {
        if failed {
            let delay = FOCUS_COOLDOWN * (1 << self.failures.min(4));
            self.failures = self.failures.saturating_add(1);
            delay.min(CHECK_INTERVAL)
        } else {
            self.failures = 0;
            CHECK_INTERVAL
        }
    }
}

pub fn check_at_launch(app: AppHandle) {
    // A failed install or a workbench that cannot start must leave old assets alone.
    #[cfg(windows)]
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            sleep(Duration::from_secs(8)).await;
            if matches!(workbench_ready(&app, false).await, Ok(true)) {
                tauri::async_runtime::spawn_blocking(assets::prune_installed);
            }
        });
    }
    let key = option_env!("OPENVUP_DD_UPDATE_PUBKEY")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(include_str!("../updater.pub").trim());
    if key.is_empty() {
        return;
    }

    // Only this task may prompt, download or install. Focus changes and repeated
    // launches wake it without creating overlapping dialogs or parallel requests.
    tauri::async_runtime::spawn(async move {
        let builder = app
            .updater_builder()
            .pubkey(key)
            .timeout(Duration::from_secs(8))
            .configure_client(|client| {
                crate::network::update_client(client).redirect(reqwest::redirect::Policy::none())
            });
        // NSIS exits the process after a successful launch. Leave DD visible on failure.
        #[cfg(windows)]
        let builder = builder
            .restart_after_install(true)
            .on_before_exit(|| crate::diagnostics::update_handoff(true));
        let Ok(updater) = builder.build() else {
            eprintln!("DD update: invalid updater configuration");
            return;
        };
        let mut schedule = Schedule::default();
        #[cfg(windows)]
        {
            schedule.unfinished = app.path().app_local_data_dir().ok().and_then(|data| {
                quiet::take_handoff(&data, &app.package_info().version.to_string())
            });
        }
        loop {
            let result = check_and_offer(&app, &updater, &mut schedule).await;
            let delay = schedule.delay(result.is_err());
            if let Err(failure) = result {
                eprintln!("DD update: {failure:?}");
            }
            let checked = Instant::now();
            let timer = sleep(delay);
            tokio::pin!(timer);
            loop {
                tokio::select! {
                    _ = &mut timer => break,
                    _ = WAKE.notified() => if checked.elapsed() >= FOCUS_COOLDOWN { break; },
                }
            }
        }
    });
}

fn stable_version(version: &str) -> Option<[u16; 3]> {
    let mut parts = version.split('.');
    let mut numbers = [0u16; 3];
    for number in &mut numbers {
        let part = parts.next()?;
        *number = part.parse().ok()?;
        if number.to_string() != part {
            return None;
        }
    }
    parts.next().is_none().then_some(numbers)
}

fn download_allowed(url: &Url, version: &str, target: &str) -> bool {
    let extension = match target {
        "windows" => ".exe",
        "darwin" => ".app.tar.gz",
        _ => return false,
    };
    let prefix = match url.host_str() {
        Some("assets.openvup.app") => "/dd/desktop/",
        Some("openvup.app") => "/apps/dd/updates/",
        _ => return false,
    };
    stable_version(version).is_some()
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url
            .path()
            .strip_prefix(prefix)
            .and_then(|p| p.split_once('/'))
            .is_some_and(|(dir, name)| {
                dir == version
                    && name.ends_with(extension)
                    && name.len() > extension.len()
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            })
}

#[derive(Debug, Clone, Copy)]
enum Failure {
    Check,
    InvalidRelease,
    Withdrawn,
    Download,
    Signature,
    Activity,
    Install,
    Workbench,
    #[cfg(windows)]
    Destination,
}

impl Failure {
    fn message(self) -> &'static str {
        match self {
            Self::Check => "暂时无法连接更新服务，请检查网络连接。",
            Self::InvalidRelease | Self::Signature => "此更新暂时无法安装，请稍后重试。",
            Self::Withdrawn => "此更新已撤回或被新版本取代。DD 会重新检查可用版本。",
            Self::Download => "更新包下载失败或文件不完整，请检查网络连接。",
            Self::Activity => "无法确认导出状态，已暂停安装。请检查应用数据目录权限。",
            Self::Install => "安装更新失败，请检查剩余空间和安装目录的写入权限。",
            Self::Workbench => "工作台暂时不可用，请重新打开 DD。",
            #[cfg(windows)]
            Self::Destination => {
                "无法写入当前用户的 DD 安装目录。请确认安装位置与写入权限，或从官网下载并重新安装。"
            }
        }
    }
}

async fn check(updater: &Updater) -> Result<Option<Update>, Failure> {
    let candidate = updater.check().await.map_err(|_| Failure::Check)?;
    if candidate.as_ref().is_some_and(|u| {
        u.signature.trim().is_empty() || !download_allowed(&u.download_url, &u.version, &u.target)
    }) {
        return Err(Failure::InvalidRelease);
    }
    Ok(candidate)
}

// Never raise a minimized window or interrupt login, a payment review or an
// unsent form. Once accepted, a download can continue while DD is minimized.
async fn workbench_ready(app: &AppHandle, offering: bool) -> Result<bool, Failure> {
    let view = app.get_webview_window("main").ok_or(Failure::Workbench)?;
    if !trusted(&view)
        || (offering
            && (!view.is_visible().unwrap_or(false) || view.is_minimized().unwrap_or(true)))
        || app.webview_windows().iter().any(|(label, view)| {
            crate::is_authorization_window(label)
                && (view.is_visible().unwrap_or(true) || view.is_minimized().unwrap_or(true))
        })
    {
        return Ok(false);
    }
    let (sender, mut response) = tauri::async_runtime::channel(1);
    if view
        .eval_with_callback(include_str!("update/workbench-ready.js"), move |result| {
            let _ = sender.try_send(result == "true");
        })
        .is_err()
    {
        return Ok(false);
    }
    Ok(matches!(
        tokio::time::timeout(Duration::from_secs(2), response.recv()).await,
        Ok(Some(true))
    ))
}

async fn check_and_offer(
    app: &AppHandle,
    updater: &Updater,
    schedule: &mut Schedule,
) -> Result<(), Failure> {
    let candidate = check(updater).await?;
    #[cfg(windows)]
    let candidate = quiet::resume_notice(schedule.unfinished.take(), candidate);
    let Some(mut update) = candidate else {
        return Ok(());
    };
    if schedule.deferred(&update.version, Instant::now()) {
        return Ok(());
    }
    while !workbench_ready(app, true).await? {
        sleep(Duration::from_secs(2)).await;
    }
    if !PANEL.offer(&update) {
        return Ok(());
    }
    progress::changed(app);
    let mut retry = false;
    while PANEL.accepted().await {
        let Err(failure) = install(app, updater, &mut update, retry).await else {
            break;
        };
        if !PANEL.fail(failure) {
            break; // Cancellation won the race with an error.
        }
        progress::changed(app);
        if matches!(failure, Failure::Withdrawn) {
            PANEL.dismissed().await;
            return Err(failure);
        }
        retry = true;
    }
    schedule.later = Some((update.version, Instant::now()));
    Ok(())
}

fn valid_size(received: u64, total: Option<u64>) -> bool {
    received <= MAX_PACKAGE && total.is_none_or(|n| n > 0 && n <= MAX_PACKAGE && received <= n)
}

async fn download(update: &Update, progress: &Progress<'_>) -> Result<Vec<u8>, Failure> {
    // Enforce the limit even for chunked transfers. Tauri verifies the complete
    // bytes and signed version here, then verifies the same bytes again on install.
    let response = crate::network::update_client(reqwest::Client::builder())
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| Failure::Download)?
        .get(update.download_url.clone())
        .send()
        .await
        .map_err(|_| Failure::Download)?;
    read_package(update, response, |stage| {
        progress.set(stage);
    })
    .await
}

async fn read_package(
    update: &Update,
    mut response: reqwest::Response,
    mut report: impl FnMut(Stage),
) -> Result<Vec<u8>, Failure> {
    let total = response.content_length();
    if response.status() != reqwest::StatusCode::OK || !valid_size(0, total) {
        return Err(Failure::Download);
    }
    let mut bytes = Vec::new();
    let mut shown = Instant::now();
    while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Download)? {
        let received = bytes.len() as u64 + chunk.len() as u64;
        if !valid_size(received, total) {
            return Err(Failure::Download);
        }
        bytes.extend_from_slice(&chunk);
        if shown.elapsed() >= Duration::from_millis(100) || total == Some(received) {
            report(Stage::Download { received, total });
            shown = Instant::now();
        }
    }
    if bytes.is_empty() || total.is_some_and(|n| n != bytes.len() as u64) {
        return Err(Failure::Download);
    }
    report(Stage::Verifying);
    update.verify(&bytes).map_err(|_| Failure::Signature)?;
    Ok(bytes)
}

fn still_published(expected: &Update, latest: Option<&Update>) -> bool {
    latest.is_some_and(|latest| {
        latest.version == expected.version
            && latest.download_url == expected.download_url
            && latest.signature == expected.signature
    })
}

async fn prepare(
    app: &AppHandle,
    updater: &Updater,
    update: &Update,
    progress: &Progress<'_>,
) -> Result<(Vec<u8>, std::fs::File), Failure> {
    let bytes = download(update, progress).await?;
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|_| Failure::Activity)?;
    loop {
        if !workbench_ready(app, false).await? {
            progress.set(Stage::Dialog);
        } else if dd_clipper::library::try_begin_update(&data)
            .map_err(|_| Failure::Activity)?
            .is_some()
        {
            progress.set(Stage::Confirming);
            // The prompt or an export may have stayed open for hours. Don't
            // hold the export lock across a network request. Reacquire it below.
            if !still_published(update, check(updater).await?.as_ref()) {
                return Err(Failure::Withdrawn);
            }
            if workbench_ready(app, false).await? {
                #[cfg(windows)]
                quiet::check()?;
                if let Some(lock) =
                    dd_clipper::library::try_begin_update(&data).map_err(|_| Failure::Activity)?
                {
                    return Ok((bytes, lock));
                }
            }
        } else {
            progress.set(Stage::Waiting);
        }
        sleep(Duration::from_secs(1)).await;
    }
}

async fn install(
    app: &AppHandle,
    updater: &Updater,
    update: &mut Update,
    retry: bool,
) -> Result<(), Failure> {
    let progress = Progress(app);
    let (bytes, _exclusive) = tokio::select! {
        biased;
        _ = PANEL.cancelled() => return Ok(()),
        result = async {
            #[cfg(windows)]
            quiet::check()?;
            // Retry refreshes metadata and bytes. A new version needs fresh consent.
            if retry {
                *update = check(updater).await?
                    .filter(|latest| latest.version == update.version)
                    .ok_or(Failure::Withdrawn)?;
                progress.set(Stage::Download { received: 0, total: None });
            }
            prepare(app, updater, update, &progress).await
        } => result?,
    };
    if !progress.set(Stage::Installing) {
        return Ok(());
    }
    // On Windows the process exits once NSIS starts. A synchronous launch
    // error is handled in this session instead of being reported twice.
    #[cfg(windows)]
    let handoff = app
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|data| quiet::save_handoff(&data, &update.version));
    if update.install(bytes).is_err() {
        #[cfg(windows)]
        {
            quiet::clear_handoff(handoff);
            crate::diagnostics::update_handoff(false);
        }
        return Err(Failure::Install);
    }
    #[cfg(target_os = "macos")]
    {
        crate::diagnostics::update_handoff(true);
        app.restart();
    }
    #[cfg(windows)]
    Ok(())
}
