// Scope every probe and every runtime grant to one configured loopback endpoint.
// No background timer. Requests already in flight keep the client they started with.
use std::{
    net::TcpStream,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use super::routes::{Endpoint, Routes, Site};

pub(super) fn reachable(proxy: &Endpoint) -> bool {
    proxy
        .addresses()
        .any(|addr| TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok())
}

pub(super) fn startup(
    mut configured: impl FnMut() -> Option<Vec<Endpoint>>,
    mut reachable: impl FnMut(&Endpoint) -> bool,
    mut wait: impl FnMut(Duration),
    confirm: impl FnOnce() -> bool,
) -> Option<bool> {
    let routes = configured()?;
    let mut ready = || routes.iter().all(|route| reachable(route));
    if ready() {
        return None;
    }
    // Clash may be starting at logon or replacing its system proxy setting.
    for delay in [250, 750, 1500] {
        wait(Duration::from_millis(delay));
        if configured().as_ref() != Some(&routes) || ready() {
            return None;
        }
    }
    if configured().as_ref() != Some(&routes) {
        return None;
    }
    let answer = confirm();
    (configured().as_ref() == Some(&routes)).then_some(answer)
}

// A listening port alone cannot establish that the proxy can tunnel HTTPS.
// Pin the proxy to the literal loopback address. Never use a request URL,
// account headers, cookies, redirects, system fallback or the default proxy.
fn tunnel_works(proxy: &Endpoint, site: Site) -> bool {
    let Some(address) = proxy
        .addresses()
        .find(|addr| TcpStream::connect_timeout(addr, Duration::from_millis(150)).is_ok())
    else {
        return false;
    };
    let Ok(tunnel) = reqwest::Proxy::https(proxy.at(address)) else {
        return false;
    };
    let Ok(client) = reqwest::blocking::Client::builder()
        .no_proxy()
        .proxy(tunnel)
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
    else {
        return false;
    };
    // Even a rate limit or an authentication challenge proves connectivity.
    let url = match site {
        Site::Account => "https://api.bilibili.com/x/web-interface/nav",
        Site::Live => "https://api.live.bilibili.com/",
    };
    client.head(url).send().is_ok()
}

#[derive(Default, PartialEq)]
enum Consent {
    #[default]
    Ask,
    Declined,
    Allow(Endpoint),
}

#[derive(Default)]
struct Monitor {
    consent: Consent,
    checking: Option<(Site, Endpoint)>,
    // Coalesce only identical failures. A second domain can fail while the
    // first is waiting for a tunnel, the user, or its recovery check.
    pending: [Option<Endpoint>; 2],
    down: [bool; 2],
    revision: u64,
    next: [Option<Instant>; 2],
}

impl Monitor {
    fn allowed(&self, endpoint: &Endpoint) -> bool {
        matches!(&self.consent, Consent::Allow(approved) if approved == endpoint)
    }

    fn begin(&mut self, site: Site, proxy: &Endpoint, now: Instant) -> Option<u64> {
        if self.next[site as usize].is_some_and(|at| now < at)
            || (self.consent != Consent::Ask && !self.allowed(proxy))
        {
            return None;
        }
        if let Some((current, endpoint)) = &self.checking {
            if *current != site || endpoint != proxy {
                self.pending[site as usize] = Some(proxy.clone());
            }
            return None;
        }
        self.pending[site as usize] = None;
        self.checking = Some((site, proxy.clone()));
        Some(self.revision)
    }

    fn take_pending(&mut self, now: Instant) -> Option<(Site, Endpoint, u64)> {
        if self.checking.is_some() {
            return None;
        }
        for site in [Site::Account, Site::Live] {
            if let Some(endpoint) = self.pending[site as usize].take() {
                if let Some(revision) = self.begin(site, &endpoint, now) {
                    return Some((site, endpoint, revision));
                }
            }
        }
        None
    }

    // A response received after an error invalidates a pending warning, even
    // if the server responded with an HTTP error. Never count bypass traffic.
    fn connected(&mut self, site: Site, proxy: &Endpoint) {
        if self.pending[site as usize].as_ref() == Some(proxy) {
            self.pending[site as usize] = None;
        }
        if self
            .checking
            .as_ref()
            .is_some_and(|(s, p)| *s == site && p == proxy)
        {
            self.revision = self.revision.wrapping_add(1);
        }
    }

    fn finish(&mut self, now: Instant, down: bool, answer: Option<bool>, proxy: Endpoint) {
        let Some((site, _)) = self.checking.take() else {
            return;
        };
        self.next[site as usize] = Some(now + Duration::from_secs(15));
        if let Some(yes) = answer {
            self.consent = if yes {
                Consent::Allow(proxy.clone())
            } else {
                Consent::Declined
            };
        }
        self.down[site as usize] = down && self.allowed(&proxy);
    }

    fn recovering(&self) -> bool {
        self.checking
            .as_ref()
            .is_some_and(|(site, _)| self.down[*site as usize])
    }
}

fn check(
    monitor: &Mutex<Monitor>,
    revision: u64,
    proxy: Endpoint,
    configured: impl Fn() -> Option<Endpoint>,
    mut probe: impl FnMut(&Endpoint) -> bool,
    wait: impl FnOnce(Duration),
    confirm: impl FnOnce() -> bool,
) {
    // Neither a network operation nor the user decision holds the mutex.
    let current =
        || configured().as_ref() == Some(&proxy) && monitor.lock().unwrap().revision == revision;
    let mut down = current() && !probe(&proxy);
    if down && !monitor.lock().unwrap().recovering() {
        wait(Duration::from_secs(2));
        down = current() && !probe(&proxy);
    }
    let ask = down && current() && monitor.lock().unwrap().consent == Consent::Ask;
    let answer = ask.then(confirm);
    // A manual launch can finish while the user reads the dialog.
    if answer == Some(true) && current() {
        down = !probe(&proxy);
    }
    let unchanged = configured().as_ref() == Some(&proxy);
    let mut state = monitor.lock().unwrap();
    if !unchanged {
        // A superseded endpoint must not put the replacement on cooldown.
        state.checking = None;
        return;
    }
    let down = down && state.revision == revision;
    state.finish(Instant::now(), down, answer, proxy);
}

static MONITOR: LazyLock<Mutex<Monitor>> = LazyLock::new(Mutex::default);

pub(super) fn declined_at_startup() {
    MONITOR.lock().unwrap().consent = Consent::Declined;
}

fn schedule(site: Site, proxy: &Endpoint) {
    let Some(revision) = MONITOR.lock().unwrap().begin(site, proxy, Instant::now()) else {
        return;
    };
    let proxy = proxy.clone();
    if std::thread::Builder::new()
        .name("dd-proxy-check".into())
        .spawn(move || {
            let mut next = Some((site, proxy, revision));
            while let Some((site, proxy, revision)) = next {
                check(
                    &MONITOR,
                    revision,
                    proxy,
                    || super::configured().room(site).cloned(),
                    |endpoint| tunnel_works(endpoint, site),
                    std::thread::sleep,
                    || super::confirm(true),
                );
                next = MONITOR.lock().unwrap().take_pending(Instant::now());
            }
        })
        .is_err()
    {
        MONITOR.lock().unwrap().checking = None;
    }
}

// Retry the oldest failed host first. One slow domain must not prevent
// recovery of the other, or remove its proxy from the rest of the batch.
pub(super) fn apply_fallback(routes: &mut Routes) {
    let state = MONITOR.lock().unwrap();
    let mut sites = [Site::Account, Site::Live];
    sites.sort_by_key(|s| state.next[*s as usize]);
    let mut pending = Vec::new();
    for site in sites {
        if state.down[site as usize] {
            if let Some(proxy) = routes.room(site).filter(|p| state.allowed(p)) {
                pending.push((site, proxy.clone()));
                routes.bypass(site);
            }
        }
    }
    drop(state);
    for (site, proxy) in pending {
        schedule(site, &proxy);
    }
}

pub(super) fn webview_nav(proxy: &Endpoint, reached: bool) {
    if reached {
        MONITOR.lock().unwrap().connected(Site::Account, proxy);
    } else {
        schedule(Site::Account, proxy);
    }
}

pub(super) fn result(
    site: Site,
    proxy: &Endpoint,
    response: &reqwest::Result<reqwest::blocking::Response>,
) {
    match response {
        Ok(_) => MONITOR.lock().unwrap().connected(site, proxy),
        Err(error) if error.is_connect() || error.is_timeout() => schedule(site, proxy),
        Err(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::Mutex,
    };

    fn endpoint() -> Endpoint {
        Endpoint::parse("127.0.0.1:7901").unwrap()
    }

    #[test]
    fn unrelated_listener_cannot_pass_as_a_working_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(6) {
                let Ok((mut conn, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                conn.set_nonblocking(false).unwrap();
                conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut data = [0; 4096];
                let mut n = 0;
                while n < data.len() && !data[..n].ends_with(b"\r\n\r\n") {
                    let read = conn.read(&mut data[n..]).unwrap();
                    if read == 0 {
                        break;
                    }
                    n += read;
                }
                if n == 0 {
                    continue;
                }
                assert!(data[..n].ends_with(b"\r\n\r\n"));
                let headers = String::from_utf8_lossy(&data[..n]).to_lowercase();
                assert!(headers.starts_with("connect api.bilibili.com:443 "));
                assert!(!headers.contains("cookie") && !headers.contains("authorization"));
                conn.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                    .unwrap();
                return;
            }
            panic!("did not use the specified proxy");
        });
        assert!(!tunnel_works(
            &Endpoint::parse(&address.to_string()).unwrap(),
            Site::Account
        ));
        server.join().unwrap();
        assert!(!tunnel_works(
            &Endpoint::parse(&address.to_string()).unwrap(),
            Site::Account
        ));
    }

    fn start(state: &Mutex<Monitor>) -> u64 {
        let mut state = state.lock().unwrap();
        let now = state.next[Site::Live as usize].unwrap_or_else(Instant::now);
        state.begin(Site::Live, &endpoint(), now).unwrap()
    }

    #[test]
    fn concurrent_room_failures_share_a_single_decision_and_cooldown() {
        let state = Mutex::new(Monitor::default());
        let revision = start(&state);
        let mut attempts = 0;
        check(
            &state,
            revision,
            endpoint(),
            || Some(endpoint()),
            |_| {
                attempts += 1;
                assert!(state
                    .lock()
                    .unwrap()
                    .begin(Site::Live, &endpoint(), Instant::now())
                    .is_none());
                false
            },
            |_| {},
            || {
                assert!(!state.lock().unwrap().down[Site::Live as usize]);
                true
            },
        );
        let mut state = state.lock().unwrap();
        assert_eq!(attempts, 3);
        assert!(state.down[Site::Live as usize] && state.allowed(&endpoint()));
        assert!(state
            .begin(Site::Live, &endpoint(), Instant::now())
            .is_none());
        let other = Endpoint::parse("127.0.0.1:7902").unwrap();
        assert!(!state.allowed(&other));
        let next = state.next[Site::Live as usize].unwrap();
        assert!(state.begin(Site::Live, &other, next).is_none());
    }

    #[test]
    fn refusal_is_final_for_this_session() {
        let state = Mutex::new(Monitor::default());
        check(
            &state,
            start(&state),
            endpoint(),
            || Some(endpoint()),
            |_| false,
            |_| {},
            || false,
        );
        let mut state = state.lock().unwrap();
        assert!(!state.down[Site::Live as usize]);
        assert!(state
            .begin(
                Site::Live,
                &endpoint(),
                Instant::now() + Duration::from_secs(3600)
            )
            .is_none());
    }

    #[test]
    fn proxy_recovers_then_fails_again_without_another_prompt() {
        let state = Mutex::new(Monitor::default());
        check(
            &state,
            start(&state),
            endpoint(),
            || Some(endpoint()),
            |_| false,
            |_| {},
            || true,
        );
        for healthy in [false, true, false, true] {
            check(
                &state,
                start(&state),
                endpoint(),
                || Some(endpoint()),
                |_| healthy,
                |_| {},
                || panic!(),
            );
            assert_eq!(state.lock().unwrap().down[Site::Live as usize], !healthy);
        }
    }

    #[test]
    fn quick_recovery_and_real_responses_suppress_stale_warnings() {
        for after_first in [true, false] {
            let state = Mutex::new(Monitor::default());
            let mut probes = 0;
            check(
                &state,
                start(&state),
                endpoint(),
                || Some(endpoint()),
                |_| {
                    probes += 1;
                    probes > 1
                },
                |_| {
                    if after_first {
                        state.lock().unwrap().connected(Site::Live, &endpoint());
                    }
                },
                || panic!(),
            );
            assert_eq!(probes, if after_first { 1 } else { 2 });
            assert!(!state.lock().unwrap().down[Site::Live as usize]);
        }
    }

    #[test]
    fn late_launch_during_confirmation_keeps_working_proxy() {
        let state = Mutex::new(Monitor::default());
        let started = std::cell::Cell::new(false);
        check(
            &state,
            start(&state),
            endpoint(),
            || Some(endpoint()),
            |_| started.get(),
            |_| {},
            || {
                started.set(true);
                true
            },
        );
        assert!(!state.lock().unwrap().down[Site::Live as usize]);
    }

    #[test]
    fn change_during_check_or_confirmation_never_enables_direct() {
        for during_dialog in [true, false] {
            let state = Mutex::new(Monitor::default());
            let active = std::cell::Cell::new(true);
            check(
                &state,
                start(&state),
                endpoint(),
                || active.get().then(endpoint),
                |_| false,
                |_| {
                    if !during_dialog {
                        active.set(false);
                    }
                },
                || {
                    assert!(during_dialog);
                    active.set(false);
                    true
                },
            );
            assert!(!state.lock().unwrap().down[Site::Live as usize]);
            assert!(!state.lock().unwrap().allowed(&endpoint()));
        }
    }

    #[test]
    fn startup_handles_all_launch_orders_and_no_proxy() {
        for (after, expected) in [(0, 1), (250, 2), (1000, 3), (2500, 4)] {
            let elapsed = std::cell::Cell::new(0);
            let mut count = 0;
            assert!(startup(
                || Some(vec![endpoint()]),
                |_| {
                    count += 1;
                    elapsed.get() >= after
                },
                |wait| elapsed.set(elapsed.get() + wait.as_millis()),
                || panic!()
            )
            .is_none());
            assert_eq!((elapsed.get(), count), (after, expected));
        }
        assert!(startup(|| None, |_| panic!(), |_| panic!(), || panic!()).is_none());
    }

    #[test]
    fn changed_route_or_removal_suppresses_startup_prompt() {
        for new in [
            None,
            Some(vec![Endpoint::parse("socks5h://127.0.0.1:7901").unwrap()]),
        ] {
            let mut routes = [Some(vec![endpoint()]), new].into_iter();
            assert!(startup(|| routes.next().unwrap(), |_| false, |_| {}, || panic!()).is_none());
        }
    }

    #[test]
    fn validate_both_ports_and_respect_answer() {
        let first = TcpListener::bind("127.0.0.1:0").unwrap();
        let second = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoints = [&first, &second]
            .map(|s| Endpoint::parse(&s.local_addr().unwrap().to_string()).unwrap());
        let config = || Some(endpoints.to_vec());
        assert!(startup(config, reachable, |_| panic!(), || panic!()).is_none());
        drop(second);
        for grant in [false, true] {
            assert_eq!(startup(config, reachable, |_| {}, || grant), Some(grant));
        }
    }

    #[test]
    fn successful_nav_does_not_cancel_a_live_host_failure_or_share_consent_with_socks() {
        let state = Mutex::new(Monitor::default());
        check(
            &state,
            start(&state),
            endpoint(),
            || Some(endpoint()),
            |_| false,
            |_| {
                state.lock().unwrap().connected(Site::Account, &endpoint());
            },
            || true,
        );
        let state = state.lock().unwrap();
        assert!(state.down[Site::Live as usize] && !state.down[Site::Account as usize]);
        assert!(!state.allowed(&Endpoint::parse("socks5://127.0.0.1:7901").unwrap()));
    }
    #[test]
    fn changing_config_in_startup_dialog_invalidates_both_answers() {
        for answer in [true, false] {
            let changed = std::cell::Cell::new(false);
            let replacement = Endpoint::parse("127.0.0.1:7902").unwrap();
            let result = startup(
                || {
                    Some(vec![if changed.get() {
                        replacement.clone()
                    } else {
                        endpoint()
                    }])
                },
                |_| false,
                |_| {},
                || {
                    changed.set(true);
                    answer
                },
            );
            assert_eq!(result, None);
        }
    }

    #[test]
    fn a_slow_nav_recheck_queues_live_failures_once_and_preserves_consent() {
        let proxy = endpoint();
        let mut monitor = Monitor::default();
        let now = Instant::now();
        monitor.begin(Site::Account, &proxy, now).unwrap();
        monitor.finish(now, true, Some(true), proxy.clone());
        let next = now + Duration::from_millis(16_300);
        monitor.begin(Site::Account, &proxy, next).unwrap();
        for _ in 0..16 {
            assert!(monitor
                .begin(Site::Live, &proxy, next + Duration::from_millis(250))
                .is_none());
        }
        assert!(monitor.take_pending(next).is_none());
        monitor.finish(next + Duration::from_secs(1), true, None, proxy.clone());
        let (site, queued, revision) = monitor.take_pending(next + Duration::from_secs(1)).unwrap();
        assert_eq!((site, &queued), (Site::Live, &proxy));
        let state = Mutex::new(monitor);
        check(
            &state,
            revision,
            queued,
            || Some(endpoint()),
            |_| false,
            |_| {},
            || panic!(),
        );
        let mut state = state.lock().unwrap();
        assert_eq!(state.down, [true, true]);
        assert!(state.take_pending(next + Duration::from_secs(60)).is_none());
    }

    #[test]
    fn queued_failures_are_invalidated_by_success_refusal_or_route_change() {
        for case in ["healthy", "declined", "reconfigured"] {
            let proxy = endpoint();
            let mut monitor = Monitor::default();
            let now = Instant::now();
            monitor.begin(Site::Live, &proxy, now).unwrap();
            assert!(monitor.begin(Site::Account, &proxy, now).is_none());
            if case == "healthy" {
                monitor.connected(Site::Account, &proxy);
            }
            monitor.finish(now, false, (case == "declined").then_some(false), proxy);
            let pending = monitor.take_pending(now);
            if case == "reconfigured" {
                let (site, queued, revision) = pending.unwrap();
                assert_eq!(site, Site::Account);
                let state = Mutex::new(monitor);
                let other = Endpoint::parse("127.0.0.1:7902").unwrap();
                check(
                    &state,
                    revision,
                    queued,
                    || Some(other.clone()),
                    |_| panic!(),
                    |_| panic!(),
                    || panic!(),
                );
                let mut state = state.lock().unwrap();
                assert!(state.begin(site, &other, now).is_some());
                assert_eq!(state.down, [false, false]);
            } else {
                assert!(pending.is_none());
            }
        }
    }
}
