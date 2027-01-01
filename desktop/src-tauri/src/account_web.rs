use super::Fault;
use serde_json::Value;
use std::{
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};

const LOGIN_URL: &str = "https://passport.bilibili.com/login";
const BLANK: &str = "about:blank";
#[cfg(target_os = "macos")]
const PROFILE_ID: [u8; 16] = [
    0x09, 0x58, 0xa0, 0x74, 0x27, 0xb5, 0x41, 0x76, 0xb2, 0x74, 0x93, 0x25, 0x7a, 0x1f, 0xfb, 0x1a,
];

#[cfg(target_os = "macos")]
thread_local! {
    static RETAINED_PROFILE_VIEWS: std::cell::RefCell<std::collections::BTreeMap<
        [u8; 16], objc2::rc::Retained<objc2_web_kit::WKWebView>,
    >> = const { std::cell::RefCell::new(std::collections::BTreeMap::new()) };
}

#[cfg(target_os = "macos")]
fn profile_id(root: &Path) -> [u8; 16] {
    let numeric = root
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("profile-"))
        .and_then(|id| id.parse::<u32>().ok())
        .unwrap_or_default();
    let mut identifier = PROFILE_ID;
    for (byte, mask) in identifier[12..].iter_mut().zip(numeric.to_be_bytes()) {
        *byte ^= mask;
    }
    identifier
}

pub(super) fn supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        // A custom WKWebsiteDataStore requires 14+. Wry otherwise uses the
        // default (workbench) store, which must never host this login.
        std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .and_then(|v| {
                String::from_utf8_lossy(&v.stdout)
                    .trim()
                    .split('.')
                    .next()?
                    .parse::<u32>()
                    .ok()
            })
            .is_some_and(|major| major >= 14)
    }
    #[cfg(not(target_os = "macos"))]
    {
        cfg!(windows)
    }
}

fn profile<'a>(
    app: &'a AppHandle,
    _root: &Path,
    label: String,
    url: &str,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::External(Url::parse(url).expect("fixed initial browser URL")),
    )
    .devtools(false)
    .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(profile_id(_root));
    #[cfg(windows)]
    let builder = {
        let builder = builder.data_directory(_root.join("bilibili-webview"));
        match crate::network::browser_args(false, crate::network::direct()) {
            Some(args) => builder.additional_browser_args(&args),
            None => builder,
        }
    };
    builder
}

fn official_login_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "passport.bilibili.com"
                    | "account.bilibili.com"
                    | "www.bilibili.com"
                    | "live.bilibili.com"
                    | "m.bilibili.com"
                    | "bilibili.com"
            )
        )
}

pub(super) fn login_label(generation: u64) -> String {
    format!("dd-bili-login-{generation}")
}

pub(super) fn show_login(
    app: &AppHandle,
    root: &Path,
    generation: u64,
) -> Result<WebviewWindow, Fault> {
    let window = profile(app, root, login_label(generation), LOGIN_URL)
        .title("登录哔哩哔哩 · 官方页面")
        .visible(false)
        .focused(false)
        .inner_size(990.0, 770.0)
        .min_inner_size(760.0, 560.0)
        .center()
        .on_navigation(official_login_url)
        .build()
        .map_err(|_| Fault::Window)?;
    #[cfg(windows)]
    crate::diagnostics::watch_webview(&window);
    Ok(window)
}

struct Request {
    url: Url,
    endpoint: &'static str,
    reply: mpsc::Sender<Option<Value>>,
}

pub(super) struct Probe {
    pub(super) id: u64,
    created: Instant,
    verified: std::cell::Cell<bool>,
    retired: std::cell::Cell<bool>,
    window: WebviewWindow,
    request: Arc<Mutex<Option<Request>>>,
}

impl Probe {
    pub(super) fn new(app: &AppHandle, root: &Path, id: u64) -> Result<Self, Fault> {
        let request: Arc<Mutex<Option<Request>>> = Arc::new(Mutex::new(None));
        let navigation = request.clone();
        let completion = request.clone();
        let window = profile(app, root, format!("dd-bili-api-{id}"), BLANK)
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .on_navigation(move |url| {
                url.as_str() == BLANK
                    || navigation
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_some_and(|request| request.url == *url)
            })
            .on_page_load(move |view, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                let mut pending = completion.lock().unwrap();
                if pending
                    .as_ref()
                    .is_none_or(|request| &request.url != payload.url())
                {
                    return;
                }
                let Request {
                    url,
                    endpoint,
                    reply,
                } = pending.take().expect("matching request");
                drop(pending);
                let script = format!(
                    "{}({},{})",
                    include_str!("account-probe.js"),
                    serde_json::to_string(url.as_str()).expect("JSON string"),
                    serde_json::to_string(endpoint).expect("JSON string")
                );
                let failed = reply.clone();
                if view
                    .eval_with_callback(script, move |result| {
                        let value = if result.len() <= 1_048_576 {
                            serde_json::from_str(&result).ok()
                        } else {
                            None
                        };
                        let _ = reply.send(value);
                    })
                    .is_err()
                {
                    let _ = failed.send(None);
                }
            })
            .build()
            .map_err(|_| Fault::Window)?;
        #[cfg(windows)]
        crate::diagnostics::watch_webview(&window);
        #[cfg(target_os = "macos")]
        {
            let identifier = profile_id(root);
            window
                .with_webview(move |platform| {
                    RETAINED_PROFILE_VIEWS.with(|profiles| {
                        // A retained WebView keeps newly set cookies persistent on app exit.
                        let mut profiles = profiles.borrow_mut();
                        if let std::collections::btree_map::Entry::Vacant(slot) =
                            profiles.entry(identifier)
                        {
                            // Tauri supplies the live WKWebView on its UI thread.
                            if let Some(view) =
                                unsafe { objc2::rc::Retained::retain(platform.inner().cast()) }
                            {
                                slot.insert(view);
                            }
                        }
                    });
                })
                .map_err(|_| Fault::Window)?;
        }
        Ok(Self {
            window,
            request,
            id,
            created: Instant::now(),
            verified: std::cell::Cell::new(false),
            retired: std::cell::Cell::new(false),
        })
    }

    pub(super) fn reusable(&self) -> bool {
        self.verified.get() && !self.retired.get()
    }

    pub(super) fn retire(&self) {
        self.retired.set(true);
    }

    pub(super) fn cookies_for_request(&self, url: Url) -> Result<Vec<(String, String)>, Fault> {
        self.read_cookies(url).inspect_err(|_| self.retire())
    }

    pub(super) fn age_ms(&self) -> u128 {
        self.created.elapsed().as_millis()
    }

    #[cfg(not(target_os = "macos"))]
    fn read_cookies(&self, url: Url) -> Result<Vec<(String, String)>, Fault> {
        self.window
            .cookies_for_url(url)
            .map(|cookies| {
                cookies
                    .into_iter()
                    .map(|cookie| (cookie.name().to_owned(), cookie.value().to_owned()))
                    .collect()
            })
            .map_err(|_| Fault::Unavailable)
    }

    #[cfg(target_os = "macos")]
    fn read_cookies(&self, url: Url) -> Result<Vec<(String, String)>, Fault> {
        use block2::RcBlock;
        use objc2_foundation::{NSArray, NSHTTPCookie};
        use objc2_web_kit::WKWebView;
        use std::ptr::NonNull;

        // Wry's WKWebView URL filter compares exact domains, omitting
        // parent-domain cookies such as .bilibili.com.
        let (completed, result) = mpsc::channel();
        self.window
            .with_webview(move |platform| unsafe {
                let view = &*platform.inner().cast::<WKWebView>();
                let store = view.configuration().websiteDataStore().httpCookieStore();
                let handler = RcBlock::new(move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                    let values = cookies
                        .as_ref()
                        .to_vec()
                        .into_iter()
                        .filter(|cookie| {
                            let domain = cookie.domain().to_string();
                            let path = cookie.path().to_string();
                            let not_expired = cookie
                                .expiresDate()
                                .is_none_or(|date| date.timeIntervalSinceNow() > 0.0);
                            not_expired
                                && send_cookie_scope(&url, &domain, &path, cookie.isSecure())
                        })
                        .map(|cookie| (cookie.name().to_string(), cookie.value().to_string()))
                        .collect();
                    let _ = completed.send(values);
                });
                store.getAllCookies(&handler);
            })
            .map_err(|_| Fault::Unavailable)?;
        result
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| Fault::Unavailable)
    }

    pub(super) fn read(
        &self,
        url: Url,
        endpoint: &'static str,
        current: &impl Fn() -> bool,
    ) -> Result<Value, Fault> {
        if !current() {
            return Err(Fault::Cancelled);
        }
        self.verified.set(false);
        let (reply, result) = mpsc::channel();
        *self.request.lock().unwrap() = Some(Request {
            url: url.clone(),
            endpoint,
            reply,
        });
        let started = Instant::now();
        let failed = |detail: &'static str, fault| {
            if endpoint == "nav" {
                super::events::trace::response(
                    None,
                    None,
                    Some(detail),
                    None,
                    started.elapsed(),
                    "webview",
                    None,
                );
            }
            Err(fault)
        };
        if self.window.navigate(url).is_err() {
            self.request.lock().unwrap().take();
            return failed("navigation", Fault::Unavailable);
        }
        let deadline = started + Duration::from_secs(12);
        while Instant::now() < deadline && current() {
            match result.recv_timeout(Duration::from_millis(150)) {
                Ok(Some(value)) => {
                    if endpoint == "nav" {
                        let detail = match value["detail"].as_str() {
                            Some("missing") => Some("missing"),
                            Some("invalid-json") => Some("invalid-json"),
                            Some("oversize") => Some("oversize"),
                            Some("empty") => Some("empty"),
                            Some("invalid-identity") => Some("invalid-identity"),
                            _ if value["rawCode"] == 0 && !value["isLogin"].is_boolean() => {
                                Some("invalid-login")
                            }
                            Some("invalid-type") => Some("invalid-type"),
                            _ => None,
                        };
                        super::events::trace::response(
                            None,
                            value.get("rawCode"),
                            detail,
                            None,
                            started.elapsed(),
                            "webview",
                            value["isLogin"].as_bool(),
                        );
                    }
                    crate::diagnostics::record(
                        "webview.api",
                        serde_json::json!({"operation":endpoint,"probe":self.id,"ageMs":self.age_ms(),
                            "probeCode":value["code"].as_i64(),"rawCode":value["rawCode"].as_i64(),
                            "isLogin":value["isLogin"].as_bool()}),
                    );
                    if endpoint == "nav" && value["code"] == -101 && value["isLogin"] == true {
                        return Err(Fault::InvalidResponse);
                    }
                    let result = checked_response(value);
                    self.verified.set(endpoint == "nav" && result.is_ok());
                    return result;
                }
                Ok(None) => return failed("no-result", Fault::InvalidResponse),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return failed("no-response", Fault::Unavailable)
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        self.request.lock().unwrap().take();
        self.retire();
        if current() {
            failed("timeout", Fault::Unavailable)
        } else {
            Err(Fault::Cancelled)
        }
    }
}

impl Drop for Probe {
    fn drop(&mut self) {
        let _ = self.window.destroy();
    }
}

#[cfg(target_os = "macos")]
fn send_cookie_scope(url: &Url, domain: &str, path: &str, secure: bool) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let domain_matches = if let Some(parent) = domain.strip_prefix('.') {
        host == parent
            || host
                .strip_suffix(parent)
                .is_some_and(|prefix| prefix.ends_with('.'))
    } else {
        host == domain
    };
    let path = if path.is_empty() { "/" } else { path };
    let path_matches = url
        .path()
        .strip_prefix(path)
        .is_some_and(|rest| rest.is_empty() || path.ends_with('/') || rest.starts_with('/'));
    domain_matches && path_matches && (!secure || url.scheme() == "https")
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn parent_cookie_scope_matches_bilibili_send_endpoint() {
    let endpoint = Url::parse("https://api.live.bilibili.com/msg/send").unwrap();
    assert!(send_cookie_scope(&endpoint, ".bilibili.com", "/", true));
    assert!(send_cookie_scope(
        &endpoint,
        "api.live.bilibili.com",
        "/msg",
        true
    ));
    assert!(!send_cookie_scope(&endpoint, "bilibili.com", "/", true));
    assert!(!send_cookie_scope(&endpoint, ".libili.com", "/", true));
    assert!(!send_cookie_scope(&endpoint, ".bilibili.com", "/m", true));
}

fn checked_response(value: Value) -> Result<Value, Fault> {
    match value.get("code").and_then(Value::as_i64) {
        Some(0) => Ok(value),
        Some(-101) => Err(Fault::Expired),
        Some(-352 | -412 | -509 | -799 | 429) => Err(Fault::Limited),
        Some(_) => Err(Fault::Rejected),
        None => Err(Fault::InvalidResponse),
    }
}

pub(super) fn purge(app: &AppHandle, root: &Path, generation: u64) -> Result<(), Fault> {
    let window = profile(app, root, format!("dd-bili-purge-{generation}"), BLANK)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .on_navigation(|url| url.as_str() == BLANK)
        .build()
        .map_err(|_| Fault::Purge)?;
    let (completed, result) = mpsc::channel();
    #[cfg(target_os = "macos")]
    let identifier = profile_id(root);
    let cleared = window
        .with_webview(move |webview| {
            #[cfg(target_os = "macos")]
            RETAINED_PROFILE_VIEWS.with(|profiles| {
                profiles.borrow_mut().remove(&identifier);
            });
            clear_profile(webview, completed);
        })
        .is_ok()
        && result
            .recv_timeout(Duration::from_secs(15))
            .is_ok_and(|completed| completed);
    let _ = window.destroy();
    if cleared {
        Ok(())
    } else {
        Err(Fault::Purge)
    }
}

#[cfg(target_os = "macos")]
fn clear_profile(webview: tauri::webview::PlatformWebview, completed: mpsc::Sender<bool>) {
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_foundation::NSDate;
    use objc2_web_kit::{WKWebView, WKWebsiteDataStore};

    let Some(main) = MainThreadMarker::new() else {
        let _ = completed.send(false);
        return;
    };
    // Tauri runs this callback on the main thread with the live WKWebView.
    unsafe {
        let webview = &*(webview.inner().cast::<WKWebView>());
        let store = webview.configuration().websiteDataStore();
        let handler = RcBlock::new(move || {
            let _ = completed.send(true);
        });
        store.removeDataOfTypes_modifiedSince_completionHandler(
            &WKWebsiteDataStore::allWebsiteDataTypes(main),
            &NSDate::dateWithTimeIntervalSince1970(0.0),
            &handler,
        );
    }
}

#[cfg(windows)]
fn clear_profile(webview: tauri::webview::PlatformWebview, completed: mpsc::Sender<bool>) {
    use webview2_com::{
        ClearBrowsingDataCompletedHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2Profile2, ICoreWebView2_13},
    };
    use windows_core::Interface;

    // The dedicated WebView2 controller and its profile are used on their UI thread.
    let callback = completed.clone();
    let initiated = unsafe {
        (|| -> windows_core::Result<()> {
            webview
                .controller()
                .CoreWebView2()?
                .cast::<ICoreWebView2_13>()?
                .Profile()?
                .cast::<ICoreWebView2Profile2>()?
                .ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(Box::new(
                    move |result| {
                        let _ = callback.send(result.is_ok());
                        Ok(())
                    },
                )))
        })()
    };
    if initiated.is_err() {
        let _ = completed.send(false);
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn clear_profile(_: tauri::webview::PlatformWebview, completed: mpsc::Sender<bool>) {
    let _ = completed.send(false);
}
