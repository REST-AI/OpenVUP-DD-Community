// Only model explicit loopback endpoints. Unknown, remote, authenticated and
// script-managed configurations stay with the platform and existing clients.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Endpoint {
    scheme: &'static str,
    address: SocketAddr,
    localhost: bool,
}

impl Endpoint {
    pub(super) fn parse(value: &str) -> Option<Self> {
        let value = value.trim().to_ascii_lowercase();
        let (scheme, authority) = value.split_once("://").unwrap_or(("http", &value));
        let scheme = ["http", "socks4", "socks4a", "socks5", "socks5h"]
            .into_iter()
            .find(|known| *known == scheme)?;
        let authority = authority.strip_suffix('/').unwrap_or(authority);
        let (host, port) = authority.rsplit_once(':')?;
        if !port.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let port = port.parse::<u16>().ok().filter(|p| *p != 0)?;
        let localhost = host == "localhost";
        let ip = if localhost {
            Ipv4Addr::LOCALHOST.into()
        } else {
            host.strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(host)
                .parse::<IpAddr>()
                .ok()?
        };
        ip.is_loopback().then_some(Self {
            scheme,
            address: SocketAddr::new(ip, port),
            localhost,
        })
    }

    pub(super) fn addresses(&self) -> impl Iterator<Item = SocketAddr> {
        std::iter::once(self.address).chain(
            self.localhost
                .then(|| SocketAddr::new(Ipv6Addr::LOCALHOST.into(), self.address.port())),
        )
    }

    pub(super) fn at(&self, addr: SocketAddr) -> String {
        format!("{}://{addr}", self.scheme)
    }

    fn url(&self) -> String {
        if self.localhost {
            format!("{}://localhost:{}", self.scheme, self.address.port())
        } else {
            self.at(self.address)
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Site {
    Account,
    Live,
}

impl Site {
    pub(crate) fn from_host(host: &str) -> Option<Self> {
        match host {
            "api.bilibili.com" => Some(Self::Account),
            "api.live.bilibili.com" => Some(Self::Live),
            _ => None,
        }
    }

    pub(super) fn host(self) -> &'static str {
        match self {
            Self::Account => "api.bilibili.com",
            Self::Live => "api.live.bilibili.com",
        }
    }
}

#[derive(Default)]
pub(super) struct System {
    pub endpoint: Option<Endpoint>,
    pub exceptions: String,
}

#[cfg(any(windows, test))]
impl System {
    pub fn windows(manual: &str, pac: bool, exceptions: String) -> Option<Self> {
        if pac {
            return None;
        }
        let s = manual.trim();
        let endpoint = if s.is_empty() {
            None
        } else if !s.contains('=') {
            Some(Endpoint::parse(s)?)
        } else {
            let (mut http, mut https, mut socks, mut ftp) = (None, None, None, None);
            for part in s.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                let (key, value) = part.split_once('=')?;
                let value = value.trim();
                let (slot, endpoint) = match key.trim().to_ascii_lowercase().as_str() {
                    "http" => (&mut http, Endpoint::parse(value)?),
                    "ftp" => (&mut ftp, Endpoint::parse(value)?),
                    "https" => (&mut https, Endpoint::parse(value)?),
                    // WinINET's unqualified SOCKS entry uses SOCKS4.
                    "socks" if !value.contains("://") => {
                        (&mut socks, Endpoint::parse(&format!("socks4://{value}"))?)
                    }
                    "socks" => (&mut socks, Endpoint::parse(value)?),
                    _ => return None,
                };
                if slot.replace(endpoint).is_some() {
                    return None;
                }
            }
            // DD's authenticated API and updater are HTTPS only.
            https.or(socks)
        };
        Some(Self {
            endpoint,
            exceptions,
        })
    }
}

// These clients use HTTPS DNS names on the default port. Match complete
// suffixes, not substrings. A rule for one Bilibili host must not disable
// recovery on the other.
fn excluded(list: &str, host: &str) -> bool {
    list.split([',', ';']).any(|entry| {
        let rule = entry.trim().to_ascii_lowercase();
        let name = rule.strip_suffix(":443").unwrap_or(&rule);
        let suffix = name
            .strip_prefix("*.")
            .or_else(|| name.strip_prefix('.'))
            .unwrap_or(name);
        name == "*"
            || (!suffix.is_empty()
                && (host == suffix
                    || host
                        .strip_suffix(suffix)
                        .is_some_and(|prefix| prefix.ends_with('.'))))
    })
}

#[derive(Default, PartialEq, Eq)]
pub(super) struct Routes {
    browser: Option<Endpoint>,
    native: Option<Endpoint>,
    shared_nav: bool,
    exceptions: String,
}

impl Routes {
    pub fn resolve(system: System, env: impl Fn(&str) -> Option<String>) -> Self {
        let read = |key: &str| {
            env(key)
                .or_else(|| env(&key.to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
        };
        let System {
            endpoint,
            exceptions,
        } = system;
        let bypassed = |rules: &str| {
            [Site::Account, Site::Live]
                .iter()
                .all(|s| excluded(rules, s.host()))
        };
        let browser = endpoint.clone().filter(|_| !bypassed(&exceptions));
        let browser_nav = browser
            .as_ref()
            .filter(|_| !excluded(&exceptions, Site::Account.host()));
        // Match the locked connector's CGI guard, uppercase precedence and
        // HTTPS > system HTTPS > all-protocol fallback. HTTP_PROXY is unrelated.
        let (native, defaults) = if env("REQUEST_METHOD").is_some() {
            (None, String::new())
        } else if let Some(value) = read("HTTPS_PROXY") {
            (Endpoint::parse(&value), String::new())
        } else if endpoint.is_some() {
            (endpoint, exceptions)
        } else {
            (
                read("ALL_PROXY").and_then(|v| Endpoint::parse(&v)),
                String::new(),
            )
        };
        // A dormant system exception must never bypass an explicit env proxy.
        let exceptions = read("NO_PROXY").unwrap_or(defaults);
        // Remember the shared proxy before any runtime bypass is applied.
        // A host excluded by either client is never a runtime grant.
        let shared_nav = browser_nav.is_some()
            && browser_nav == native.as_ref()
            && !excluded(&exceptions, Site::Account.host());
        Self {
            browser,
            native,
            shared_nav,
            exceptions,
        }
    }

    pub fn shared_nav(&self) -> Option<&Endpoint> {
        self.native.as_ref().filter(|_| self.shared_nav)
    }

    pub fn verify_nav_natively(&self, current: impl FnOnce() -> Routes) -> bool {
        self.shared_nav().is_some_and(|shared| {
            self.room(Site::Account).is_none() && current().shared_nav() == Some(shared)
        })
    }

    pub fn bypass(&mut self, site: Site) {
        self.exceptions.push(',');
        self.exceptions.push_str(site.host());
    }

    pub fn room(&self, site: Site) -> Option<&Endpoint> {
        self.native
            .as_ref()
            .filter(|_| !excluded(&self.exceptions, site.host()))
    }

    pub fn startup(&self) -> Option<Vec<Endpoint>> {
        let mut routes = Vec::new();
        for endpoint in [
            self.browser.as_ref(),
            self.room(Site::Account),
            self.room(Site::Live),
        ]
        .into_iter()
        .flatten()
        {
            if !routes.contains(endpoint) {
                routes.push(endpoint.clone());
            }
        }
        (!routes.is_empty()).then_some(routes)
    }

    // Supply the same endpoint to the request and probe. In particular,
    // hyper-util 0.1.21 cannot parse a per-protocol WinINET string by itself.
    pub fn native_proxy(&self) -> Option<reqwest::Proxy> {
        let proxy = self.native.as_ref()?.url();
        let exceptions = self.exceptions.clone();
        Some(reqwest::Proxy::custom(move |url| {
            (url.scheme() == "https" && !excluded(&exceptions, url.host_str()?))
                .then(|| proxy.clone())
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(manual: &str, vars: &[(&str, &str)]) -> Routes {
        Routes::resolve(
            System::windows(manual, false, String::new()).unwrap(),
            |key| {
                vars.iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| v.to_string())
            },
        )
    }

    fn selected(routes: &Routes) -> Option<String> {
        routes.room(Site::Live).map(Endpoint::url)
    }

    const LOCAL: &str = "127.0.0.1:7890";
    const HTTPS: &str = "http://127.0.0.1:7890";
    const SOCKS: &str = "socks5h://127.0.0.1:1080";

    #[test]
    fn parse_only_known_uncredentialed_loopback_proxies() {
        for s in [
            "",
            "host:8080",
            "0.0.0.0:1080",
            "192.168.0.1:1080",
            "127.0.0.1:0",
            "localhost:65536",
            "localhost:1/proxy.pac",
            "http://user@127.0.0.1:1080",
            "socks5://user:pass@localhost:1080",
            "https=127.0.0.1:1080",
            "socks://localhost:1080",
            "http://localhost:80?debug",
            "localhost.invalid:1080",
        ] {
            assert!(Endpoint::parse(s).is_none(), "{s}");
        }
        assert_eq!(
            Endpoint::parse("HTTP://LOCALHOST:7890/")
                .unwrap()
                .addresses()
                .count(),
            2
        );
        assert_eq!(
            Endpoint::parse("socks5://[::1]:1080").unwrap().url(),
            "socks5://[::1]:1080"
        );
        assert_ne!(
            Endpoint::parse(SOCKS),
            Endpoint::parse("socks5://127.0.0.1:1080")
        );
    }

    #[test]
    fn wininet_separate_http_https_socks_and_no_https() {
        for setting in [
            LOCAL,
            "HTTP=localhost:9988; https=127.0.0.1:7890; ftp=localhost:8888; socks=localhost:1080;",
        ] {
            assert_eq!(selected(&resolve(setting, &[])).as_deref(), Some(HTTPS));
        }
        assert_eq!(
            selected(&resolve("socks=127.0.0.1:1234", &[])).unwrap(),
            "socks4://127.0.0.1:1234"
        );
        assert!(resolve("http=127.0.0.1:7890", &[]).startup().is_none());
        for ambiguous in [
            "https=127.0.0.1:1;https=127.0.0.1:2",
            "http=host:80;https=localhost:443",
            "unknown=localhost:7890",
        ] {
            assert!(System::windows(ambiguous, false, String::new()).is_none());
        }
        assert!(System::windows(LOCAL, true, String::new()).is_none());
    }

    #[test]
    fn socks5h_forwards_the_hostname_to_the_selected_proxy() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let proxy = format!("socks5h://{address}");
        let routes = resolve("", &[("all_proxy", &proxy)]);
        let limit = Duration::from_secs(4);
        let client = reqwest::blocking::Client::builder()
            .proxy(routes.native_proxy().unwrap())
            .timeout(limit)
            .retry(reqwest::retry::never())
            .build()
            .unwrap();
        // A reserved name makes a local DNS lookup an observable failure.
        let request = std::thread::spawn(move || client.get("https://dd.invalid/").send());
        listener.set_nonblocking(true).unwrap();
        let start = Instant::now();
        let mut socket = loop {
            if let Ok((socket, _)) = listener.accept() {
                break socket;
            }
            assert!(start.elapsed() < limit && !request.is_finished());
            std::thread::sleep(Duration::from_millis(5));
        };
        socket.set_nonblocking(false).unwrap();
        socket.set_read_timeout(Some(limit)).unwrap();
        let mut greeting = [0; 3];
        socket.read_exact(&mut greeting).unwrap();
        assert_eq!(greeting, [5, 1, 0]);
        socket.write_all(&[5, 0]).unwrap();
        let expected = b"\x05\x01\x00\x03\x0add.invalid\x01\xbb";
        let mut connect = [0; 17];
        socket.read_exact(&mut connect).unwrap();
        assert_eq!(&connect, expected);
        // Refuse CONNECT after inspecting its target. Nothing leaves loopback.
        socket.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).unwrap();
        assert!(request.join().unwrap().is_err());
    }

    #[test]
    fn env_precedence_across_mixed_and_separate_ports() {
        let vars = [
            ("HTTP_PROXY", "http://localhost:8888"),
            ("https_proxy", HTTPS),
            ("ALL_PROXY", SOCKS),
        ];
        assert_eq!(selected(&resolve("", &vars)).unwrap(), HTTPS);
        assert_eq!(
            selected(&resolve(LOCAL, &[("ALL_PROXY", SOCKS)])).unwrap(),
            HTTPS
        );
        assert_eq!(
            selected(&resolve("", &[("all_proxy", SOCKS)])).unwrap(),
            SOCKS
        );
        assert_eq!(
            selected(&resolve(
                "",
                &[("HTTPS_PROXY", HTTPS), ("https_proxy", SOCKS)]
            ))
            .unwrap(),
            HTTPS
        );
        assert!(resolve("", &[("HTTP_PROXY", HTTPS)]).startup().is_none());
        assert!(
            resolve("", &[("HTTPS_PROXY", HTTPS), ("REQUEST_METHOD", "GET")])
                .startup()
                .is_none()
        );
        assert!(resolve(
            "",
            &[
                ("HTTPS_PROXY", "http://user@127.0.0.1:7890"),
                ("ALL_PROXY", SOCKS)
            ]
        )
        .startup()
        .is_none());
    }

    #[test]
    fn bypass_is_per_host_and_does_not_change_the_system_browser_route() {
        let rules = "localhost, .example.org, API.BILIBILI.COM:443";
        let r = resolve("", &[("HTTPS_PROXY", HTTPS), ("no_proxy", rules)]);
        assert!(r.room(Site::Account).is_none());
        assert!(r.room(Site::Live).is_some());
        for rules in ["*", "localhost,*,::/0", ".bilibili.com", "*.bilibili.com"] {
            assert!(resolve("", &[("all_proxy", SOCKS), ("NO_PROXY", rules)])
                .startup()
                .is_none());
        }
        assert!(resolve(LOCAL, &[("NO_PROXY", "*")]).startup().is_some());
        for rules in [
            "<local>;*.bilibili.com",
            "api.live.bilibili.com;api.bilibili.com",
        ] {
            let sys = System::windows(LOCAL, false, rules.into()).unwrap();
            assert!(Routes::resolve(sys, |_| None).startup().is_none());
        }
        assert!(!excluded(
            "ilibili.com, localhost, ::1, api.bilibili.com:80",
            Site::Account.host()
        ));
        assert!(Site::from_host("api.bilibili.com.example.org").is_none());
    }

    #[test]
    fn dual_routes_are_distinct_but_identical_entries_are_deduplicated() {
        for (env, n) in [(HTTPS, 1), (SOCKS, 2)] {
            assert_eq!(
                resolve(LOCAL, &[("HTTPS_PROXY", env)])
                    .startup()
                    .unwrap()
                    .len(),
                n
            );
        }
    }

    #[test]
    fn stale_system_exceptions_are_not_authority_to_bypass_an_env_proxy() {
        for manual in ["", LOCAL] {
            let sys = System::windows(manual, false, "*.bilibili.com".into()).unwrap();
            let r = Routes::resolve(sys, |key| (key == "HTTPS_PROXY").then(|| SOCKS.into()));
            assert_eq!(selected(&r).unwrap(), SOCKS);
        }
    }

    #[test]
    fn shared_nav_requires_the_same_non_exempt_endpoint() {
        assert!(resolve("", &[("HTTPS_PROXY", HTTPS)])
            .shared_nav()
            .is_none());
        assert!(resolve(LOCAL, &[("HTTPS_PROXY", SOCKS)])
            .shared_nav()
            .is_none());
        assert!(resolve(LOCAL, &[("NO_PROXY", Site::Account.host())])
            .shared_nav()
            .is_none());
        let system = System::windows(LOCAL, false, Site::Account.host().to_owned()).unwrap();
        assert!(
            Routes::resolve(system, |k| (k == "HTTPS_PROXY").then(|| HTTPS.into()))
                .shared_nav()
                .is_none()
        );
        let mut routes = resolve(LOCAL, &[("HTTPS_PROXY", HTTPS)]);
        assert_eq!(routes.shared_nav(), routes.room(Site::Account));
        assert!(!routes.verify_nav_natively(|| panic!()));
        routes.bypass(Site::Live);
        assert!(!routes.verify_nav_natively(|| panic!()));
        routes.bypass(Site::Account);
        assert!(routes.verify_nav_natively(|| resolve(LOCAL, &[])));
        assert!(!routes.verify_nav_natively(|| resolve(SOCKS, &[])));
        assert!(!routes.verify_nav_natively(Routes::default));
        assert!(routes.room(Site::Account).is_none());
        assert_eq!(routes.shared_nav(), Endpoint::parse(HTTPS).as_ref());
    }

    #[test]
    fn recovery_bypasses_only_the_affected_host() {
        let mut r = resolve(LOCAL, &[]);
        r.bypass(Site::Live);
        assert!(r.room(Site::Live).is_none());
        assert!(r.room(Site::Account).is_some());
    }
}
