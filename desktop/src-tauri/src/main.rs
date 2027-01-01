#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod account;
mod clip_library;
mod diagnostics;
mod handoff;
mod network;
mod room_service;
mod sc_review;
#[cfg(any(target_os = "macos", windows))]
mod update;
#[cfg(windows)]
mod window_frame;
mod ws_core;

use serde_json::Value;
use std::{
    io::{self, BufReader},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const PORT: u16 = 5341;
const READY: &str = "OPENVUP_DD_READY http://127.0.0.1:5341";
const HOME_PAGE: &str = "http://127.0.0.1:5341/";

struct Service {
    child: Child,
    input: Arc<Mutex<Option<ChildStdin>>>,
    out: mpsc::Sender<Value>,
    workbench_key: String,
}

impl Drop for Service {
    fn drop(&mut self) {
        self.input.lock().unwrap().take();
        for _ in 0..60 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn local_data(path: &Path) -> io::Result<()> {
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(path)
}

fn start_service(app: &AppHandle, resources: &Path, data: &Path) -> io::Result<Service> {
    local_data(data)?;
    let payload = resources.join("payload");
    let mut command = Command::new(payload.join(if cfg!(windows) { "node.exe" } else { "node" }));
    command
        .arg(payload.join("service.mjs"))
        .env("OPENVUP_DD_DATA", data)
        .env("DD_CLIP_OUTPUT", clip_library::default_dir(app)?)
        .env("OPENVUP_DD_CORE_EXE", std::env::current_exe()?)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    if network::direct() {
        // Keep proxy overrides local to DD's Node service.
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NODE_USE_ENV_PROXY",
        ] {
            command.env_remove(key).env_remove(key.to_ascii_lowercase());
        }
    }
    let mut child = command.spawn()?;
    let input = Arc::new(Mutex::new(child.stdin.take()));
    let stdout = child.stdout.take().expect("piped stdout");
    let (out, messages) = mpsc::channel();
    let (sender, result) = mpsc::channel();
    let writer = input.clone();
    thread::spawn(move || room_service::write_messages(writer, messages));
    let workbench_key = uuid::Uuid::new_v4().simple().to_string();
    let mut service = Service {
        child,
        input,
        out: out.clone(),
        workbench_key,
    };
    let handle = app.clone();
    thread::spawn(move || room_service::listen(handle, BufReader::new(stdout), out, sender));
    result
        .recv_timeout(Duration::from_secs(18))
        .map_err(|_| io::Error::other("页面服务启动失败或 5341 端口已被占用"))?;
    if service.child.try_wait()?.is_some() {
        return Err(io::Error::other("页面服务过早退出"));
    }
    service
        .out
        .send(serde_json::json!({"type":"workbench","key":service.workbench_key}))
        .map_err(|_| io::Error::other("页面服务未就绪"))?;
    Ok(service)
}

fn local_page(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(PORT)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "/" | "/index.html")
}

fn danmaku_wall_url(url: &Url) -> bool {
    if !local_page(url) || url.fragment().is_some() {
        return false;
    }
    let mut view = false;
    let mut mode = false;
    let mut rooms = false;
    let mut follow = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "view" if !view && value == "danmaku" => view = true,
            "mode" if !mode && matches!(value.as_ref(), "flow" | "list" | "events") => mode = true,
            "follow" if !follow && value == "0" => follow = true,
            "rooms" if !rooms => {
                let valid_ids = value.split(',').all(|id| {
                    (1..=12).contains(&id.len())
                        && !id.starts_with('0')
                        && id.bytes().all(|digit| digit.is_ascii_digit())
                });
                if !valid_ids || value.split(',').count() > 16 {
                    return false;
                }
                rooms = true;
            }
            _ => return false,
        }
    }
    view
}

fn require_workbench(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" && window.url().is_ok_and(|url| local_page(&url)) {
        Ok(())
    } else {
        Err("当前窗口没有此权限。".into())
    }
}

#[tauri::command]
async fn dd_account_status(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    require_workbench(&window)?;
    Ok(account::status(&app))
}

#[tauri::command]
async fn dd_account_followings(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    require_workbench(&window)?;
    Ok(account::followings(&app))
}

#[tauri::command]
async fn dd_account_list(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::list_accounts(&app))
        .await
        .map_err(|_| "无法读取本机 B 站账号。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
async fn dd_account_select(
    window: WebviewWindow,
    app: AppHandle,
    uid: String,
) -> Result<(), String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::select_account(&app, &uid))
        .await
        .map_err(|_| "无法切换本机 B 站账号。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
async fn dd_account_add(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::add_account(&app))
        .await
        .map_err(|_| "无法添加本机 B 站账号。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
async fn dd_account_action(
    window: WebviewWindow,
    app: AppHandle,
    operation: String,
) -> Result<(), String> {
    require_workbench(&window)?;
    if !matches!(
        operation.as_str(),
        "authorize" | "refresh" | "refresh-if-stale" | "forget"
    ) {
        return Err("操作无效。".into());
    }
    account::action(&app, &operation);
    Ok(())
}

#[tauri::command]
async fn dd_account_emotes(
    window: WebviewWindow,
    app: AppHandle,
    room_id: String,
) -> Result<Value, String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::emotes(&app, &room_id))
        .await
        .map_err(|_| "直播间表情暂不可用。".into())
}

#[tauri::command]
async fn dd_account_danmaku_text_limit(
    window: WebviewWindow,
    app: AppHandle,
    room_id: String,
) -> Result<Value, String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::danmaku_text_limit(&app, &room_id))
        .await
        .map_err(|_| "文字弹幕上限暂不可用。".into())
}

#[tauri::command]
async fn dd_account_playback(
    window: WebviewWindow,
    app: AppHandle,
    room_id: String,
    all_qualities: bool,
) -> Result<Value, String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::playback(&app, &room_id, all_qualities))
        .await
        .map_err(|_| "直播画面暂不可用。".into())
}

#[tauri::command]
async fn dd_account_send_authorization(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    require_workbench(&window)?;
    account::set_send_authorization(&app, enabled)
}

fn require_commerce_workbench(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main"
        && window
            .url()
            .is_ok_and(|url| local_page(&url) && url.query().is_none() && url.fragment().is_none())
    {
        Ok(())
    } else {
        Err("请从 DD 主窗口打开消费面板。".into())
    }
}

#[tauri::command]
async fn dd_commerce(
    window: WebviewWindow,
    app: AppHandle,
    operation: String,
    payload: Value,
    control: Option<String>,
) -> Result<Value, String> {
    require_commerce_workbench(&window)?;
    let control = control.filter(|_| window.is_focused().unwrap_or(false));
    tauri::async_runtime::spawn_blocking(move || {
        account::commerce::invoke(&app, &operation, &payload, control.as_deref())
    })
    .await
    .map_err(|_| "消费连接中断，请核对原始记录。".to_string())?
}

#[tauri::command]
async fn dd_account_send(
    window: WebviewWindow,
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    require_workbench(&window)?;
    tauri::async_runtime::spawn_blocking(move || account::send(&app, payload))
        .await
        .map_err(|_| "弹幕发送结果未确认，请到直播间核对。".into())
}

fn open_external(url: &Url) {
    if url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (matches!(
            url.host_str(),
            Some(
                "live.bilibili.com"
                    | "www.bilibili.com"
                    | "space.bilibili.com"
                    | "openvup.app"
                    | "dd.openvup.app"
            )
        ) || (url.host_str() == Some("vr287.com")
            && url.path() == "/openvup-app/DD/feedback"
            && url.query().is_none()
            && url.fragment().is_none()))
    {
        let _ = open::that_detached(url.as_str());
    }
}

// All windows sharing the workbench WebView2 profile need identical arguments.
// Wry 0.57 replaces (rather than appends to) its defaults when custom args are set.
// Keep its menu and autoplay policies. Rasterize page tiles on CPU to avoid a
// cold GPU raster flush when the studio panels first appear. Video decoding
// and compositing stay accelerated. The account profile uses its own builder.
#[cfg(windows)]
fn workbench_webview(
    builder: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>,
) -> WebviewWindowBuilder<'_, tauri::Wry, AppHandle> {
    let software =
        std::env::var_os("DD_GPU_RASTERIZATION").as_deref() != Some(std::ffi::OsStr::new("1"));
    let Some(args) = network::browser_args(software, network::direct()) else {
        return builder;
    };
    let builder = builder.additional_browser_args(&args);
    if !software {
        return builder;
    }
    builder.initialization_script(
        "if (window === window.top && location.origin === 'http://127.0.0.1:5341' \
             && ['/', '/index.html'].includes(location.pathname)) { \
             Object.defineProperty(window, 'openvupDDSoftwareRaster', {value: true}); }",
    )
}

fn open_workbench(app: &AppHandle, label: &str, url: Url) -> tauri::Result<()> {
    let owner = label == "main";
    let app_handle = app.clone();
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::External(Url::parse("about:blank").expect("fixed initial URL")),
    )
    .title(if owner {
        "OpenVUP DD"
    } else {
        "OpenVUP DD · 弹幕墙"
    })
    .inner_size(1380.0, 860.0)
    .min_inner_size(800.0, 540.0)
    .on_navigation(|url| {
        if local_page(url) || url.as_str() == "about:blank" {
            true
        } else {
            open_external(url);
            false
        }
    })
    .on_new_window(move |url, _| {
        if danmaku_wall_url(&url) {
            let app = app_handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(window) = app.get_webview_window("danmaku-wall") {
                    // The wall can change its rooms and mode without changing its URL.
                    if url.query() != Some("view=danmaku")
                        || !window.url().is_ok_and(|current| current == url)
                    {
                        let _ = window.navigate(url);
                    }
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                } else {
                    let _ = open_workbench(&app, "danmaku-wall", url);
                }
            });
        } else {
            open_external(&url);
        }
        NewWindowResponse::Deny
    });
    #[cfg(windows)]
    let builder = workbench_webview(builder)
        .initialization_script(include_str!("window-api.js"))
        .on_page_load(|window, page| {
            // Only relinquish the system caption after the page mounts the
            // replacement. A failed navigation must leave a closable window.
            if matches!(page.event(), tauri::webview::PageLoadEvent::Started) {
                let _ = window.set_decorations(true);
            }
        });
    let builder = if owner {
        let feedback_environment = serde_json::json!({
            "client": "desktop",
            "version": app.package_info().version.to_string(),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        });
        builder
            .initialization_script(account::commerce::workbench_script())
            .initialization_script(format!(
                "if (window === window.top && location.origin === 'http://127.0.0.1:5341' \
                 && ['/', '/index.html'].includes(location.pathname)) {{ \
                 Object.defineProperty(window, 'openvupDDFeedbackEnvironment', \
                 {{value: Object.freeze({feedback_environment})}}); }}"
            ))
    } else {
        builder.initialization_script(
            "if (window === window.top && location.origin === 'http://127.0.0.1:5341' \
             && ['/', '/index.html'].includes(location.pathname)) { \
             Object.defineProperty(window, 'openvupDDOpenDanmaku', {value: ticket => \
             window.__TAURI_INTERNALS__.invoke('dd_open_danmaku', {ticket})}); }",
        )
    };
    let window = builder.build()?;
    #[cfg(windows)]
    diagnostics::watch_webview(&window);
    let key = app
        .state::<Mutex<Option<Service>>>()
        .lock()
        .unwrap()
        .as_ref()
        .map(|s| s.workbench_key.clone())
        .ok_or(tauri::Error::Io(io::Error::other("页面服务已退出")))?;
    let view = window.clone();
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cookie = tauri::webview::Cookie::build(("dd_workbench", key.clone()))
            .domain("127.0.0.1")
            .path("/api/dd/live/")
            .http_only(true)
            .same_site(tauri::webview::cookie::SameSite::Strict)
            .build();
        // Keep the workbench cookie off static assets and all unrelated routes.
        for path in ["/api/dd/dvr/", "/api/dd/clips/"] {
            let mut scoped = cookie.clone();
            scoped.set_path(path);
            let _ = view.set_cookie(scoped);
        }
        // Wry's WKWebView URL filter omits IPv4 hosts. Check the exact local scope ourselves.
        let installed = view.set_cookie(cookie).is_ok()
            && (0..30).any(|_| {
                if view.cookies().is_ok_and(|cookies| {
                    cookies.iter().any(|c| {
                        c.name() == "dd_workbench"
                            && c.value() == key
                            && c.domain()
                                .is_some_and(|d| d.trim_start_matches('.') == "127.0.0.1")
                            && c.path() == Some("/api/dd/live/")
                    })
                }) {
                    return true;
                }
                thread::sleep(Duration::from_millis(100));
                false
            });
        if !installed || view.navigate(url).is_err() {
            let _ = show_unavailable(&handle);
        }
    });
    if owner {
        let app = app.clone();
        window.on_window_event(move |event| {
            #[cfg(any(target_os = "macos", windows))]
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                update::wake();
            }
            #[cfg(any(target_os = "macos", windows))]
            if matches!(event, tauri::WindowEvent::Destroyed) {
                update::begin_close();
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                #[cfg(any(target_os = "macos", windows))]
                if !update::begin_close() {
                    api.prevent_close();
                    return;
                }
                app.exit(0);
            }
        });
    }
    Ok(())
}

fn show_unavailable(app: &AppHandle) -> tauri::Result<()> {
    let builder =
        WebviewWindowBuilder::new(app, "unavailable", WebviewUrl::App("index.html".into()));
    #[cfg(windows)]
    let builder = workbench_webview(builder);
    builder
        .title("OpenVUP DD · 页面服务")
        .inner_size(640.0, 320.0)
        .build()?;
    Ok(())
}

fn supervise(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(500));
        let state = app.state::<Mutex<Option<Service>>>();
        let mut slot = state.lock().unwrap();
        let Some(service) = slot.as_mut() else { break };
        if let Ok(Some(status)) = service.child.try_wait() {
            diagnostics::incident(
                "service-unexpected-exit",
                serde_json::json!({"status":status.to_string()}),
            );
            slot.take();
            drop(slot);
            let windows = app.webview_windows();
            if show_unavailable(&app).is_err() {
                app.exit(1);
            }
            for window in windows.into_values() {
                let _ = window.destroy();
            }
            break;
        }
    });
}

#[cfg(any(target_os = "macos", windows))]
fn is_authorization_window(label: &str) -> bool {
    label.starts_with("dd-bili-login-") || label.starts_with("sc-review-")
}

#[cfg(any(target_os = "macos", windows))]
fn focus_existing_window(app: &AppHandle) {
    update::wake();
    let authorization = app
        .webview_windows()
        .into_iter()
        .find_map(|(label, window)| {
            (is_authorization_window(&label)
                && (window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false)))
            .then_some(window)
        });
    let Some(window) = authorization
        .or_else(|| app.get_webview_window("main"))
        .or_else(|| app.get_webview_window("unavailable"))
    else {
        return;
    };

    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

fn main() {
    match std::env::args_os().nth(1).as_deref() {
        Some(mode) if mode == "--dd-fault-probe" => {
            let Some(dir) = std::env::args_os().nth(2) else {
                return;
            };
            if diagnostics::listen(Path::new(&dir), io::stdin().lock()).is_err() {
                std::process::exit(1);
            }
            return;
        }
        Some(mode) if mode == "--dd-clipper" => {
            #[cfg(windows)]
            let result = std::env::current_exe().and_then(|exe| {
                dd_clipper::run_with_dvr_root(Some(exe.with_file_name("DVRCache")))
            });
            #[cfg(not(windows))]
            let result = dd_clipper::run();
            if result.is_err() {
                std::process::exit(1);
            }
            return;
        }
        Some(mode) if mode == "--dd-decode-ws" => {
            if ws_core::serve(io::stdin().lock(), io::stdout().lock()).is_err() {
                std::process::exit(1);
            }
            return;
        }
        Some(mode) if mode == "--dd-describe-sdk" => {
            let descriptor = serde_json::json!({
                "name": openvup_pulse::sdk::NAME,
                "signature": openvup_pulse::sdk::SIGNATURE,
            });
            if serde_json::to_writer(io::stdout().lock(), &descriptor).is_err() {
                std::process::exit(1);
            }
            return;
        }
        _ => {}
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|view| {
        diagnostics::incident(
            "web-content-terminated",
            serde_json::json!({"view":diagnostics::view_kind(view.label())}),
        );
        // Preserve Tauri's default WKWebView recovery for every view.
        let _ = view.reload();
    });
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || focus_existing_window(&handle));
    }));
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .invoke_handler(tauri::generate_handler![
            #[cfg(any(target_os = "macos", windows))]
            update::dd_update_snapshot,
            #[cfg(any(target_os = "macos", windows))]
            update::dd_update_respond,
            handoff::dd_open_danmaku,
            #[cfg(windows)]
            window_frame::dd_window_action,
            clip_library::dd_clip_library,
            dd_account_status,
            dd_account_list,
            dd_account_select,
            dd_account_add,
            dd_account_action,
            dd_account_followings,
            dd_account_emotes,
            dd_account_danmaku_text_limit,
            dd_account_playback,
            dd_account_send_authorization,
            dd_commerce,
            sc_review::dd_sc_review,
            dd_account_send
        ])
        .setup(|app| {
            let data = app.path().app_local_data_dir()?;
            if let Err(error) = diagnostics::start(&data.join("diagnostics")) {
                eprintln!("DD diagnostics unavailable: {}", error.kind());
            }
            #[cfg(windows)]
            update::disable_legacy_task();
            #[cfg(any(windows, target_os = "macos"))]
            network::initialize();
            match start_service(app.handle(), &app.path().resource_dir()?, &data) {
                Ok(service) => {
                    let out = service.out.clone();
                    app.manage(Mutex::new(Some(service)));
                    account::initialize(app.handle(), out)?;
                    open_workbench(app.handle(), "main", Url::parse(HOME_PAGE)?)?;
                    supervise(app.handle());
                    #[cfg(any(target_os = "macos", windows))]
                    update::check_at_launch(app.handle().clone());
                }
                Err(error) => {
                    diagnostics::record(
                        "service-start-failed",
                        serde_json::json!({"kind":format!("{:?}",error.kind())}),
                    );
                    show_unavailable(app.handle())?
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("初始化 OpenVUP DD 桌面宿主")
        .run(|app, event| match event {
            #[cfg(any(target_os = "macos", windows))]
            tauri::RunEvent::ExitRequested { api, code, .. }
                if code != Some(tauri::RESTART_EXIT_CODE) && !update::begin_close() =>
            {
                api.prevent_exit();
            }
            tauri::RunEvent::Exit => {
                account::shutdown(app);
                if let Some(service) = app.try_state::<Mutex<Option<Service>>>() {
                    service.lock().unwrap().take();
                }
                diagnostics::stop();
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => focus_existing_window(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(any(target_os = "macos", windows))]
    fn login_and_sc_review_take_priority_over_the_workbench_and_update_prompts() {
        assert!(is_authorization_window("dd-bili-login-1"));
        assert!(is_authorization_window("sc-review-123"));
        assert!(!is_authorization_window("main"));
        assert!(!is_authorization_window("danmaku-wall"));
    }

    #[test]
    fn danmaku_wall_accepts_desktop_toolbar_and_event_links() {
        for query in [
            "view=danmaku",
            "view=danmaku&rooms=123%2C456",
            "view=danmaku&mode=events",
            "view=danmaku&mode=events&rooms=123%2C456",
            "view=danmaku&mode=events&rooms=123%2C456&follow=0",
            "mode=list&view=danmaku",
            "view=danmaku&mode=flow",
        ] {
            let url = Url::parse(&format!("{HOME_PAGE}?{query}")).unwrap();
            assert!(danmaku_wall_url(&url), "{url}");
        }
    }

    #[test]
    fn danmaku_wall_rejects_other_pages_and_ambiguous_queries() {
        for value in [
            "https://127.0.0.1:5341/?view=danmaku",
            "http://127.0.0.1:5342/?view=danmaku",
            "http://localhost:5341/?view=danmaku",
            "http://user@127.0.0.1:5341/?view=danmaku",
            "http://127.0.0.1:5341/other?view=danmaku",
            "http://127.0.0.1:5341/?mode=events",
            "http://127.0.0.1:5341/?view=danmaku&view=danmaku",
            "http://127.0.0.1:5341/?view=danmaku&mode=events&mode=flow",
            "http://127.0.0.1:5341/?view=danmaku&mode=unknown",
            "http://127.0.0.1:5341/?view=danmaku&follow=0&follow=0",
            "http://127.0.0.1:5341/?view=danmaku&follow=1",
            "http://127.0.0.1:5341/?view=danmaku&rooms=1&rooms=2",
            "http://127.0.0.1:5341/?view=danmaku&rooms=1%2C",
            "http://127.0.0.1:5341/?view=danmaku&other=value",
            "http://127.0.0.1:5341/?view=danmaku#remote",
        ] {
            let url = Url::parse(value).unwrap();
            assert!(!danmaku_wall_url(&url), "{url}");
        }
    }
}
