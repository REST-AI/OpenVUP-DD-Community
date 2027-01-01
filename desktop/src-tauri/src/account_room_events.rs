use super::*;
use crate::network::RoomClient;
use md5::{Digest, Md5};
use reqwest::header::{HeaderValue, COOKIE, ORIGIN, REFERER, USER_AGENT};
use std::{io::Read, sync::atomic::AtomicBool};

#[path = "account_room_queries.rs"]
mod queries;
#[path = "account_room_trace.rs"]
pub(super) mod trace;
pub use queries::room_queries;

const LIVE_ORIGIN: &str = "https://live.bilibili.com";
const UA: &str = concat!("OpenVUP-DD/", env!("CARGO_PKG_VERSION"));
const ORDER: [usize; 32] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13,
];

impl Account {
    pub(super) fn publish_room_source(&self) {
        let mode = if self.consent.uid.is_none() {
            "guest"
        } else {
            match self.phase {
                "ready" => "account",
                "expired" => "expired",
                _ => "verifying",
            }
        };
        let _ = self
            .event_pipe
            .send(json!({"type":"source","generation":self.generation,"mode":mode}));
    }
}

fn cookie_field<'a>(cookies: &'a [(String, String)], name: &str) -> Result<Option<&'a str>, Fault> {
    let mut values = cookies
        .iter()
        .filter(|(key, _)| key == name)
        .map(|(_, v)| v.as_str());
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if first.is_empty()
        || first.len() > 4096
        || !first
            .bytes()
            .all(|c| matches!(c, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
        || values.any(|v| v != first)
    {
        return Err(Fault::InvalidResponse);
    }
    Ok(Some(first))
}

fn device_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn room_headers(
    profile: &web::Probe,
    target: Url,
    uid: &str,
    device: Option<&str>,
    generation: u64,
) -> Result<HeaderValue, Fault> {
    let cookies = profile
        .cookies_for_request(target)
        .inspect_err(|_| trace::credentials("credentials-unavailable"))?;
    headers(&cookies, uid, device).inspect_err(|error| {
        let reason = match error {
            Fault::Expired => "missing-session",
            Fault::AccountChanged => "account-mismatch",
            _ => "invalid-credentials",
        };
        trace::credentials(reason);
        profile.retire();
        let present = |field: &str| {
            cookies
                .iter()
                .any(|(key, value)| key == field && !value.is_empty())
        };
        crate::diagnostics::record(
            "room.credentials",
            json!({
                "generation":generation,"probe":profile.id,"ageMs":profile.age_ms(),
                "sessionPresent":present("SESSDATA"),"uidPresent":present("DedeUserID"),
                "reason":reason
            }),
        );
    })
}

fn headers(
    cookies: &[(String, String)],
    uid: &str,
    device: Option<&str>,
) -> Result<HeaderValue, Fault> {
    let session = cookie_field(cookies, "SESSDATA")?.ok_or(Fault::Expired)?;
    if cookie_field(cookies, "DedeUserID")? != Some(uid) {
        return Err(Fault::AccountChanged);
    }
    let mut header = format!("SESSDATA={session}; DedeUserID={uid}");
    let stored = cookie_field(cookies, "buvid3")?;
    if device.is_some() && stored.is_some() && device != stored {
        return Err(Fault::InvalidResponse);
    }
    if let Some(id) = stored.or(device) {
        if !device_id(id) {
            return Err(Fault::InvalidResponse);
        }
        header.push_str("; buvid3=");
        header.push_str(id);
    }
    if let Some(id) = cookie_field(cookies, "buvid4")? {
        header.push_str("; buvid4=");
        header.push_str(id);
    }
    let mut value = HeaderValue::from_str(&header).map_err(|_| Fault::InvalidResponse)?;
    value.set_sensitive(true);
    Ok(value)
}

const MAX_ROOM_DATA: u64 = 1024 * 1024;

fn read(
    client: &RoomClient,
    endpoint: Url,
    cookies: HeaderValue,
    active: &(dyn Fn() -> bool + Sync),
    generation: u64,
) -> Result<Value, Fault> {
    if !active() {
        return Err(Fault::Cancelled);
    }
    let path = endpoint.path().to_owned();
    let room = endpoint
        .query_pairs()
        .find(|(k, v)| {
            matches!(k.as_ref(), "id" | "room_id" | "roomid" | "room_ids") && numeric_id(v, 12)
        })
        .map(|(_, v)| v.into_owned());
    let started = Instant::now();
    let trace = |http: Option<u16>, raw: Option<&Value>, detail, retry, login| {
        trace::response(http, raw, detail, retry, started.elapsed(), "native", login);
        let code = raw.and_then(Value::as_i64);
        crate::diagnostics::record(
            "room.http",
            json!({"endpoint":path,"room":room,"generation":generation,"http":http,"code":code}),
        )
    };
    #[cfg(any(windows, target_os = "macos"))]
    let host = endpoint.host_str().unwrap_or_default().to_owned();
    let response = client
        .http
        .get(endpoint)
        .header(USER_AGENT, UA)
        .header(COOKIE, cookies)
        .header(ORIGIN, LIVE_ORIGIN)
        .header(REFERER, "https://live.bilibili.com/")
        .send();
    #[cfg(any(windows, target_os = "macos"))]
    if active() {
        client.observe(&host, &response);
    }
    let response = response.map_err(|_| {
        trace(None, None, Some("no-response"), None, None);
        Fault::Unavailable
    })?;
    let status = response.status();
    let retry = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(trace::retry_after);
    // Keep status and business code together, even for a non-2xx response.
    // Never treat an error page or a malformed response as sign-out.
    let mut bytes = Vec::new();
    let read = response.take(MAX_ROOM_DATA + 1).read_to_end(&mut bytes);
    if !active() {
        return Err(Fault::Cancelled);
    }
    let decoded = match read {
        Err(_) => Err("read-error"),
        Ok(_) if bytes.len() as u64 > MAX_ROOM_DATA => Err("oversize"),
        Ok(_) => serde_json::from_slice::<Value>(&bytes).map_err(|_| "invalid-json"),
    };
    trace(
        Some(status.as_u16()),
        decoded.as_ref().ok().and_then(|v| v.get("code")),
        decoded.as_ref().err().copied().or_else(|| {
            let body = decoded.as_ref().ok()?;
            if body["code"] != 0 {
                return None;
            }
            let data = &body["data"];
            if !data.is_object() && !data.is_array() {
                return Some("missing-data");
            }
            match path.as_str() {
                "/x/web-interface/nav" if !data["isLogin"].is_boolean() => Some("invalid-login"),
                "/x/web-interface/nav"
                    if data["isLogin"] == true && decimal(&data["mid"], 20).is_none() =>
                {
                    Some("invalid-identity")
                }
                "/room/v1/Room/room_init" if decimal(&data["room_id"], 12).is_none() => {
                    Some("invalid-room")
                }
                "/x/frontend/finger/spi" if !data["b_3"].as_str().is_some_and(device_id) => {
                    Some("invalid-device")
                }
                "/xlive/web-room/v1/index/getDanmuInfo"
                    if !data["token"].is_string() || !data["host_list"].is_array() =>
                {
                    Some("invalid-ticket")
                }
                _ => None,
            }
        }),
        retry,
        decoded
            .as_ref()
            .ok()
            .and_then(|v| v["data"]["isLogin"].as_bool()),
    );
    if matches!(status.as_u16(), 403 | 412 | 429) {
        return Err(Fault::Limited);
    }
    if !status.is_success() {
        return Err(Fault::Unavailable);
    }
    let mut body = decoded.map_err(|reason| {
        if reason == "read-error" {
            Fault::Unavailable
        } else {
            Fault::InvalidResponse
        }
    })?;
    match body["code"].as_i64() {
        Some(0) if body["data"].is_object() || body["data"].is_array() => Ok(body["data"].take()),
        Some(-101) if path == "/x/web-interface/nav" && body["data"]["isLogin"] == true => {
            Err(Fault::InvalidResponse)
        }
        Some(-101) => Err(Fault::Expired),
        Some(-352 | -412 | -509 | -799 | 429) => Err(Fault::Limited),
        None | Some(0) => Err(Fault::InvalidResponse),
        _ => Err(Fault::Rejected),
    }
}

fn wbi_image(value: &Value) -> Option<&str> {
    let name = value
        .as_str()?
        .split('?')
        .next()?
        .rsplit('/')
        .next()?
        .strip_suffix(".png")?;
    (name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())).then_some(name)
}

fn ticket_endpoint(nav: &Value, room: &str, now: u64) -> Result<Url, Fault> {
    let target = url(
        LIVE_API,
        "/xlive/web-room/v1/index/getDanmuInfo",
        &[("id", room), ("type", "0"), ("wts", &now.to_string())],
    );
    sign_query(nav, target)
}

fn sign_query(nav: &Value, mut target: Url) -> Result<Url, Fault> {
    let image = wbi_image(&nav["wbi_img"]["img_url"]).ok_or(Fault::InvalidResponse)?;
    let sub = wbi_image(&nav["wbi_img"]["sub_url"]).ok_or(Fault::InvalidResponse)?;
    let keys = format!("{image}{sub}");
    let canonical = target
        .query()
        .ok_or(Fault::InvalidResponse)?
        .replace('+', "%20");
    target.set_query(Some(&canonical));
    let mut digest = Md5::new();
    digest.update(target.query().ok_or(Fault::InvalidResponse)?);
    digest.update(ORDER.map(|i| keys.as_bytes()[i]));
    target
        .query_pairs_mut()
        .append_pair("w_rid", &format!("{:x}", digest.finalize()));
    Ok(target)
}

fn decimal(value: &Value, limit: usize) -> Option<String> {
    let s = match value {
        Value::String(v) => v.clone(),
        _ => value.as_u64()?.to_string(),
    };
    numeric_id(&s, limit).then_some(s)
}

fn binding(data: &Value, room: &str, uid: &str, buvid: &str, now: u64) -> Result<Value, Fault> {
    let uid = uid
        .parse::<u64>()
        .ok()
        .filter(|v| (1..=9_007_199_254_740_991).contains(v))
        .ok_or(Fault::InvalidResponse)?;
    let roomid = room.parse::<u64>().map_err(|_| Fault::InvalidResponse)?;
    let key = data["token"]
        .as_str()
        .filter(|s| {
            !s.is_empty() && s.len() <= 8192 && s.bytes().all(|b| (0x21..=0x7e).contains(&b))
        })
        .ok_or(Fault::InvalidResponse)?;
    let (host, port) = data["host_list"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|h| {
            let host = h["host"].as_str()?;
            let prefix = host.strip_suffix(".chat.bilibili.com")?;
            let port = h["wss_port"].as_u64()?;
            (matches!(port, 443 | 2245)
                && host.len() <= 253
                && prefix.split('.').all(|p| {
                    !p.is_empty()
                        && p.len() <= 63
                        && !p.starts_with('-')
                        && !p.ends_with('-')
                        && p.bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                }))
            .then_some((host, port))
        })
        .ok_or(Fault::InvalidResponse)?;
    Ok(
        json!({"url":format!("wss://{host}:{port}/sub"),"ua":UA,"expiresAt":now+300_000,"auth":{"uid":uid,"roomid":roomid,"protover":3,"platform":"web","type":2,"buvid":buvid,"key":key}}),
    )
}

// A room endpoint can reject this request while the WebView session remains valid.
pub(super) fn verified_room_result<T>(
    result: Result<T, Fault>,
    verify: impl FnOnce() -> Result<(), Fault>,
) -> Result<T, Fault> {
    match result {
        Err(Fault::Expired | Fault::AccountChanged) => {
            verify()?;
            Err(Fault::RoomDenied)
        }
        Ok(value) => {
            verify()?;
            Ok(value)
        }
        Err(other) => Err(other),
    }
}

// Match the hidden WebView's nav contract. Never treat a missing login
// field, a malformed UID, or an ambiguous numeric ID as an account match.
fn room_identity(data: &Value) -> Result<Identity, Fault> {
    match data["isLogin"].as_bool() {
        Some(true) => {}
        Some(false) => return Err(Fault::Expired),
        None => return Err(Fault::InvalidResponse),
    }
    if data["mid"]
        .as_u64()
        .is_some_and(|mid| mid > 9_007_199_254_740_991)
    {
        return Err(Fault::InvalidResponse);
    }
    let uid = decimal(&data["mid"], 20).ok_or(Fault::InvalidResponse)?;
    let name = data["uname"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .ok_or(Fault::InvalidResponse)?;
    Ok(Identity {
        uid,
        name: name.chars().take(64).collect(),
        avatar: None,
    })
}

// A new, blank WebView can briefly have an empty cookie store. Wait only
// for local cookie availability, never retry the authenticated HTTP request.
fn recovery_identity(
    uid: &str,
    fresh: bool,
    active: &impl Fn() -> bool,
    mut cookies: impl FnMut() -> Result<Vec<(String, String)>, Fault>,
    wait: impl Fn(Duration),
    request: impl FnOnce(HeaderValue) -> Result<Value, Fault>,
) -> Result<Identity, Fault> {
    let mut delays = [50, 150, 300].into_iter();
    let header = loop {
        if !active() {
            return Err(Fault::Cancelled);
        }
        let jar = cookies()?;
        if fresh && cookie_field(&jar, "SESSDATA")?.is_none() {
            if let Some(delay) = delays.next() {
                wait(Duration::from_millis(delay));
                continue;
            }
        }
        break headers(&jar, uid, None)?;
    };
    if !active() {
        return Err(Fault::Cancelled);
    }
    let found = room_identity(&request(header)?)?;
    if found.uid != uid {
        return Err(Fault::AccountChanged);
    }
    Ok(found)
}

// A native check must not certify this window for a send or a WebView
// operation. Re-read the current profile's cookies on every nav.
pub(super) fn native_identity(
    client: &RoomClient,
    probe: &web::Probe,
    uid: &str,
    opening: bool,
    active: &(impl Fn() -> bool + Sync),
    generation: u64,
) -> Result<Identity, Fault> {
    probe.retire();
    let endpoint = url(
        API,
        "/x/web-interface/nav",
        &[("_", &epoch_millis().to_string())],
    );
    recovery_identity(
        uid,
        opening,
        active,
        || probe.cookies_for_request(endpoint.clone()),
        thread::sleep,
        |cookies| read(client, endpoint.clone(), cookies, active, generation),
    )
}

// Use the same lease and revision checks before and after the operation,
// including when the shared proxy prevents WebView navigation.
fn checked_room_batch<P, T>(
    profile: &mut P,
    reused: bool,
    active: &impl Fn() -> bool,
    mut verify: impl FnMut(&mut P) -> Result<(), Fault>,
    operation: impl FnOnce(&P) -> Result<T, Fault>,
) -> Result<T, Fault> {
    if !active() {
        return Err(Fault::Cancelled);
    }
    if !reused {
        verify(profile)?;
    }
    if !active() {
        return Err(Fault::Cancelled);
    }
    let result = operation(profile);
    if !active() {
        return Err(Fault::Cancelled);
    }
    let result = verified_room_result(result, || verify(profile));
    if result.is_ok() && !active() {
        return Err(Fault::Cancelled);
    }
    result
}

fn with_room_identity<T>(
    app: &AppHandle,
    generation: u64,
    canceled: &AtomicBool,
    queries: usize,
    operation: impl FnOnce(
        &web::Probe,
        &str,
        &RoomClient,
        &(dyn Fn() -> bool + Sync),
    ) -> Result<T, Fault>,
) -> Result<T, Fault> {
    let (op, root, uid) = room_read(app)?;
    let active = || {
        !canceled.load(Ordering::Acquire) && op.generation == generation && current(app, generation)
    };
    if !active() {
        return Err(Fault::Cancelled);
    }
    trace::stage("lease");
    let mut profile = session::lease(app, &root, generation)?;
    trace::lease(profile.reusable());
    crate::diagnostics::record(
        "room.batch",
        json!({
            "generation":generation,"probe":profile.id,"ageMs":profile.age_ms(),
            "reused":profile.reusable(),"queries":queries,
        }),
    );
    let client = RoomClient::new().map_err(|_| Fault::Unavailable)?;
    let reused = profile.reusable();
    let mut fresh = !reused;
    checked_room_batch(
        &mut profile,
        reused,
        &active,
        |lease| {
            let native = client.verify_nav_natively();
            let opening = std::mem::take(&mut fresh);
            trace::stage(if opening { "precheck" } else { "final-check" });
            let result = lease
                .verify_with(&uid, &active, Some(canceled), |probe| {
                    if !native {
                        let response = identity(probe, &active);
                        if active() {
                            match &response {
                                Ok(_) | Err(Fault::Expired | Fault::Limited | Fault::Rejected) => {
                                    client.observe_webview_nav(true);
                                }
                                Err(Fault::Unavailable | Fault::InvalidResponse) => {
                                    client.observe_webview_nav(false);
                                }
                                _ => {}
                            }
                        }
                        return response;
                    }
                    native_identity(&client, probe, &uid, opening, &active, generation)
                })
                .map(|_| ());
            crate::diagnostics::record(
                "account.identity",
                json!({"generation":generation,"probe":lease.id,
                    "result":result.as_ref().err().map(|f|format!("{f:?}")).unwrap_or_else(||"match".into())}),
            );
            result
        },
        |profile| operation(profile, &uid, &client, &active),
    )
}

fn check_nav(nav: &Value, uid: &str) -> Result<(), Fault> {
    match nav["isLogin"].as_bool() {
        Some(false) => return Err(Fault::Expired),
        None => return Err(Fault::InvalidResponse),
        Some(true) => {}
    }
    if decimal(&nav["mid"], 20).ok_or(Fault::InvalidResponse)? != uid {
        return Err(Fault::AccountChanged);
    }
    Ok(())
}

fn issue(
    app: &AppHandle,
    room: &str,
    generation: u64,
    canceled: &AtomicBool,
) -> Result<Value, Fault> {
    if !numeric_id(room, 12) {
        return Err(Fault::Rejected);
    }
    with_room_identity(
        app,
        generation,
        canceled,
        0,
        |profile, uid, client, active| {
            let get = |target: Url, device: Option<&str>| {
                let cookies = room_headers(profile, target.clone(), uid, device, generation)?;
                read(client, target, cookies, active, generation)
            };
            trace::stage("nav");
            let nav = get(url(API, "/x/web-interface/nav", &[]), None)?;
            check_nav(&nav, uid)?;
            trace::stage("room-init");
            let init = get(
                url(LIVE_API, "/room/v1/Room/room_init", &[("id", room)]),
                None,
            )?;
            let real = decimal(&init["room_id"], 12).ok_or(Fault::InvalidResponse)?;
            trace::resolved(&real);
            trace::stage("sign");
            let target = ticket_endpoint(&nav, &real, epoch_millis() / 1000)?;
            trace::stage("device");
            let cookies = profile.cookies_for_request(target.clone())?;
            let device = match cookie_field(&cookies, "buvid3")? {
                Some(id) if device_id(id) => id.to_owned(),
                Some(_) => return Err(Fault::InvalidResponse),
                None => {
                    trace::stage("spi");
                    get(url(API, "/x/frontend/finger/spi", &[]), None)?["b_3"]
                        .as_str()
                        .filter(|id| device_id(id))
                        .ok_or(Fault::InvalidResponse)?
                        .to_owned()
                }
            };
            trace::stage("getDanmuInfo");
            let data = get(target, Some(&device))?;
            trace::stage("validate-ticket");
            binding(&data, &real, uid, &device, epoch_millis())
        },
    )
}

pub fn room_ticket(
    id: u64,
    app: &AppHandle,
    room: &str,
    generation: u64,
    canceled: &AtomicBool,
) -> Value {
    trace::run(id, generation, Some(room), || {
        issue(app, room, generation, canceled)
    })
}

fn fault_code(fault: Fault) -> &'static str {
    match fault {
        Fault::Expired | Fault::AccountChanged => "expired",
        Fault::RoomDenied => "room-denied",
        Fault::Limited => "limited",
        Fault::Cancelled => "canceled",
        Fault::Unavailable | Fault::Busy => "unavailable",
        _ => "rejected",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_nav_requires_login_an_unambiguous_uid_and_a_name() {
        for invalid in [
            json!({"isLogin":true,"mid":0,"uname":"测试"}),
            json!({"isLogin":true,"mid":9007199254740993_u64,"uname":"测试"}),
            json!({"isLogin":true,"mid":"42","uname":"  "}),
            json!({"isLogin":true,"mid":"0042","uname":"测试"}),
            json!({"mid":42,"uname":"测试"}),
        ] {
            assert!(matches!(
                room_identity(&invalid),
                Err(Fault::InvalidResponse)
            ));
        }
        assert!(matches!(
            room_identity(&json!({"isLogin":false})),
            Err(Fault::Expired)
        ));
        for mid in [json!("42"), json!(42)] {
            let found = room_identity(&json!({"isLogin":true,"mid":mid,"uname":" 测试 "})).unwrap();
            assert_eq!(found.uid, "42");
            assert_eq!(found.name, "测试");
        }
    }

    #[test]
    fn recovered_nav_waits_for_local_cookies_and_sends_only_once() {
        let mut polls = 0;
        let mut sends = 0;
        let found = recovery_identity(
            "42",
            true,
            &|| true,
            || {
                polls += 1;
                if polls == 1 {
                    return Ok(vec![]);
                }
                Ok(vec![
                    ("SESSDATA".into(), "fixture".into()),
                    ("DedeUserID".into(), "42".into()),
                    ("bili_jct".into(), "never-forward".into()),
                ])
            },
            |_| {},
            |header| {
                sends += 1;
                assert!(header.is_sensitive());
                assert_eq!(header.to_str().unwrap(), "SESSDATA=fixture; DedeUserID=42");
                Ok(json!({"isLogin":true,"mid":42,"uname":"测试"}))
            },
        )
        .unwrap();
        assert_eq!(found.uid, "42");
        assert_eq!((polls, sends), (2, 1));
    }

    #[test]
    fn recovered_nav_rejects_cancellation_missing_session_and_identity_changes() {
        let jar = || {
            Ok(vec![
                ("SESSDATA".into(), "fixture".into()),
                ("DedeUserID".into(), "42".into()),
            ])
        };
        assert!(matches!(
            recovery_identity("43", true, &|| true, jar, |_| panic!(), |_| panic!()),
            Err(Fault::AccountChanged)
        ));
        assert!(matches!(
            recovery_identity(
                "42",
                false,
                &|| true,
                jar,
                |_| panic!(),
                |_| Ok(json!({"isLogin":true,"mid":43,"uname":"另一个账号"}))
            ),
            Err(Fault::AccountChanged)
        ));
        assert!(matches!(
            recovery_identity("42", true, &|| true, || Ok(vec![]), |_| {}, |_| panic!()),
            Err(Fault::Expired)
        ));
        let active = std::cell::Cell::new(true);
        assert!(matches!(
            recovery_identity(
                "42",
                true,
                &|| active.get(),
                || Ok(vec![]),
                |_| active.set(false),
                |_| panic!()
            ),
            Err(Fault::Cancelled)
        ));
    }

    #[test]
    fn shared_proxy_outage_still_requires_a_verified_room_batch() {
        for reused in [false, true] {
            for approved in [false, true] {
                let mut checks = 0;
                let mut called = false;
                let result = checked_room_batch(
                    &mut checks,
                    reused,
                    &|| true,
                    |n| {
                        *n += 1;
                        if approved {
                            Ok(())
                        } else {
                            Err(Fault::Unavailable)
                        }
                    },
                    |_| {
                        called = true;
                        Ok(42)
                    },
                );
                assert_eq!(called, reused || approved);
                assert_eq!(
                    result,
                    if approved {
                        Ok(42)
                    } else {
                        Err(Fault::Unavailable)
                    }
                );
                assert_eq!(checks, if approved && !reused { 2 } else { 1 });
            }
        }
    }

    #[test]
    fn changed_or_revoked_session_discards_the_successful_native_read() {
        for reused in [false, true] {
            for fault in [Fault::Expired, Fault::AccountChanged, Fault::Unavailable] {
                let done = std::cell::Cell::new(false);
                assert_eq!(
                    checked_room_batch(
                        &mut (),
                        reused,
                        &|| true,
                        |_| if done.get() { Err(fault) } else { Ok(()) },
                        |_| {
                            done.set(true);
                            Ok(42)
                        },
                    ),
                    Err(fault)
                );
            }
            let active = std::cell::Cell::new(true);
            assert_eq!(
                checked_room_batch(
                    &mut (),
                    reused,
                    &|| active.get(),
                    |_| Ok(()),
                    |_| {
                        active.set(false);
                        Ok(42)
                    }
                ),
                Err(Fault::Cancelled)
            );
        }
    }

    #[test]
    fn a_room_rejection_only_expires_an_independently_rejected_identity() {
        for room in [Fault::Expired, Fault::AccountChanged] {
            assert_eq!(
                verified_room_result::<()>(Err(room), || Ok(())),
                Err(Fault::RoomDenied)
            );
            assert_eq!(
                verified_room_result::<()>(Err(room), || Err(Fault::Unavailable)),
                Err(Fault::Unavailable)
            );
            assert_eq!(
                verified_room_result::<()>(Err(room), || Err(Fault::Expired)),
                Err(Fault::Expired)
            );
        }
    }
    #[test]
    fn signing_uses_canonical_room_and_nav_material() {
        let nav = json!({"wbi_img":{"img_url":"https://i0.hdslb.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png","sub_url":"https://i0.hdslb.com/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png"}});
        let target = ticket_endpoint(&nav, "123", 1234567).unwrap();
        assert_eq!(
            target.query_pairs().find(|(k, _)| k == "id").unwrap().1,
            "123"
        );
        let signing: String = ORDER
            .iter()
            .map(|&i| if i < 32 { 'a' } else { 'b' })
            .collect();
        let expected = format!(
            "{:x}",
            Md5::digest(format!("id=123&type=0&wts=1234567{signing}"))
        );
        assert_eq!(target.query_pairs().last().unwrap().1, expected);
        assert!(ticket_endpoint(&Value::Null, "123", 1).is_err());
    }
    #[test]
    fn binds_ticket_to_verified_identity_and_platform_endpoint() {
        let mut body = json!({"host_list":[{"host":"test.chat.bilibili.com","wss_port":443}],"token":"fixture"});
        let ticket = binding(&body, "1001", "42", "test", 1000).unwrap();
        assert_eq!(ticket["auth"]["uid"], 42);
        assert_eq!(ticket["auth"]["roomid"], 1001);
        assert_eq!(ticket["expiresAt"], 301000);
        assert!(binding(&body, "1001", "9007199254740993", "test", 1000).is_err());
        body["host_list"][0]["host"] = json!("test.chat.bilibili.com.other.invalid");
        assert!(binding(&body, "1001", "42", "test", 1000).is_err());
    }
    #[test]
    fn cookies_are_minimal_unambiguous_and_match_the_active_account() {
        let mut cookies = vec![
            ("SESSDATA".into(), "fixture".into()),
            ("DedeUserID".into(), "42".into()),
            ("unrelated".into(), "omit".into()),
        ];
        assert_eq!(
            headers(&cookies, "42", Some("device"))
                .unwrap()
                .to_str()
                .unwrap(),
            "SESSDATA=fixture; DedeUserID=42; buvid3=device"
        );
        assert!(headers(&cookies, "43", None).is_err());
        cookies.push(("SESSDATA".into(), "other".into()));
        assert!(headers(&cookies, "42", None).is_err());
    }
}
