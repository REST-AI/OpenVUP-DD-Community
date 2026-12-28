// WebView2 profiles must keep their startup arguments for the entire process.
// On macOS, WKWebView remains under system control.
static DIRECT: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos::{confirm, settings};
#[cfg(any(windows, target_os = "macos", test))]
mod recovery;
mod routes;
use routes::{Routes, Site};

pub fn direct() -> bool {
    DIRECT.get().copied().unwrap_or(false)
}

fn configured() -> Routes {
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(system) = settings() {
        return Routes::resolve(system, |key| std::env::var(key).ok());
    }
    Routes::default()
}

#[derive(PartialEq, Eq)]
pub(crate) struct AccountRoute(Option<Routes>);

pub(crate) fn account_route() -> AccountRoute {
    AccountRoute((!direct()).then(configured))
}

pub fn account_client() -> reqwest::blocking::ClientBuilder {
    let client = reqwest::blocking::Client::builder();
    if direct() {
        client.no_proxy()
    } else if let Some(proxy) = configured().native_proxy() {
        client.proxy(proxy)
    } else {
        client
    }
}

pub fn update_client(client: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    if direct() {
        client.no_proxy()
    } else if let Some(proxy) = configured().native_proxy() {
        client.proxy(proxy)
    } else {
        client
    }
}

#[cfg(windows)]
fn settings() -> Option<routes::System> {
    use windows_sys::Win32::{
        Foundation::GlobalFree,
        Networking::WinHttp::{
            WinHttpGetIEProxyConfigForCurrentUser, WINHTTP_CURRENT_USER_IE_PROXY_CONFIG,
        },
    };

    let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    // SAFETY: WinHTTP supplies NUL-terminated strings on success. Copy the
    // manual setting, then release all three WinHTTP allocations exactly once.
    let (manual, bypass, has_pac) = unsafe {
        if WinHttpGetIEProxyConfigForCurrentUser(&mut config) == 0 {
            return None;
        }
        let has_pac = !config.lpszAutoConfigUrl.is_null();
        let copy = |ptr: windows_sys::core::PWSTR| {
            if ptr.is_null() {
                Ok(String::new())
            } else {
                windows_core::PCWSTR::from_raw(ptr).to_string()
            }
        };
        let manual = copy(config.lpszProxy);
        let bypass = copy(config.lpszProxyBypass);
        for ptr in [
            config.lpszProxy,
            config.lpszProxyBypass,
            config.lpszAutoConfigUrl,
        ] {
            if !ptr.is_null() {
                GlobalFree(ptr.cast());
            }
        }
        (manual, bypass, has_pac)
    };
    routes::System::windows(&manual.ok()?, has_pac, bypass.ok()?)
}

#[cfg(all(test, not(any(windows, target_os = "macos"))))]
fn confirm(_: bool) -> bool {
    false
}

#[cfg(windows)]
fn confirm(runtime: bool) -> bool {
    use windows_sys::core::w;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO,
    };
    let text = if runtime {
        w!("通过本机代理连续连接 B 站失败，也可能是网络暂时中断。\n\n允许房间查询在这个代理不可用时临时直连吗？代理恢复后会自动切回。登录窗口、视频、发送弹幕和更新保持原设置。")
    } else {
        w!("DD 等待后仍无法连接本机代理。\n\n仅本次让 DD 直连吗？登录、播放、弹幕和更新都将绕过代理。不会更改 Windows 或浏览器设置。\n\n如需代理，请先启动代理软件，再选“否”。")
    };
    // SAFETY: both strings are static, NUL-terminated UTF-16.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text,
            w!("OpenVUP DD · 本机代理连接失败"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
        ) == IDYES
    }
}

#[cfg(any(windows, target_os = "macos"))]
pub fn initialize() {
    let force = std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--direct"));
    let direct = force
        || match recovery::startup(
            || configured().startup(),
            recovery::reachable,
            std::thread::sleep,
            || confirm(false),
        ) {
            Some(true) => true,
            Some(false) => {
                recovery::declined_at_startup();
                false
            }
            None => false,
        };
    let _ = DIRECT.set(direct);
}

pub struct RoomClient {
    pub http: reqwest::blocking::Client,
    #[cfg(target_os = "macos")]
    startup_direct: bool,
    #[cfg(any(windows, target_os = "macos"))]
    routes: Routes,
}

impl RoomClient {
    pub fn new() -> reqwest::Result<Self> {
        let bypass = direct();
        let routes = if bypass {
            Routes::default()
        } else {
            configured()
        };
        Self::build(routes, bypass)
    }

    fn build(mut routes: Routes, bypass: bool) -> reqwest::Result<Self> {
        #[cfg(any(windows, target_os = "macos"))]
        if !bypass {
            recovery::apply_fallback(&mut routes);
        }
        let builder = reqwest::blocking::Client::builder();
        let builder = if bypass {
            builder.no_proxy()
        } else if let Some(proxy) = routes.native_proxy() {
            builder.proxy(proxy)
        } else {
            builder
        };
        let http = builder
            .timeout(std::time::Duration::from_secs(8))
            .connect_timeout(std::time::Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?;
        Ok(Self {
            http,
            #[cfg(target_os = "macos")]
            startup_direct: bypass,
            #[cfg(any(windows, target_os = "macos"))]
            routes,
        })
    }

    // WKWebView does not honor the process's explicit startup choice.
    // Never infer it from an empty proxy table or a runtime bypass.
    pub fn verify_nav_natively(&self) -> bool {
        #[cfg(target_os = "macos")]
        if self.startup_direct {
            return true;
        }
        #[cfg(any(windows, target_os = "macos"))]
        {
            self.routes.verify_nav_natively(configured)
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        false
    }

    // A fresh profile may see only the browser's error page, before any
    // native GET. A listening port alone does not establish HTTPS health.
    pub fn observe_webview_nav(&self, reached: bool) {
        #[cfg(any(windows, target_os = "macos"))]
        if let Some(proxy) = self.routes.shared_nav() {
            if self.routes.room(Site::Account) == Some(proxy) {
                recovery::webview_nav(proxy, reached);
            }
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    pub fn observe(&self, host: &str, response: &reqwest::Result<reqwest::blocking::Response>) {
        if let Some(site) = Site::from_host(host) {
            if let Some(proxy) = self.routes.room(site) {
                recovery::result(site, proxy, response);
            }
        }
    }
}

// Wry replaces its defaults when additional arguments are supplied.
#[cfg(any(windows, test))]
pub fn browser_args(software_raster: bool, direct: bool) -> Option<String> {
    if !software_raster && !direct {
        return None;
    }
    let mut args = String::from(concat!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection ",
        "--autoplay-policy=no-user-gesture-required"
    ));
    if software_raster {
        args.push_str(" --disable-gpu-rasterization");
    }
    if direct {
        args.push_str(" --no-proxy-server");
    }
    Some(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explicit_macos_startup_direct_changes_nav_without_a_shared_proxy() {
        for bypass in [false, true] {
            let client = RoomClient::build(Routes::default(), bypass).unwrap();
            assert_eq!(
                client.verify_nav_natively(),
                cfg!(target_os = "macos") && bypass
            );
        }
    }

    #[test]
    fn direct_mode_preserves_workbench_and_account_rendering_policies() {
        assert_eq!(browser_args(false, false), None);
        for software in [true, false] {
            for direct in [true, false] {
                if let Some(args) = browser_args(software, direct) {
                    assert!(args.contains(
                        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"
                    ));
                    assert!(args.contains("--autoplay-policy=no-user-gesture-required"));
                    assert_eq!(args.contains("--disable-gpu-rasterization"), software);
                    assert_eq!(args.contains("--no-proxy-server"), direct);
                } else {
                    assert!(!software && !direct);
                }
            }
        }
    }
}
