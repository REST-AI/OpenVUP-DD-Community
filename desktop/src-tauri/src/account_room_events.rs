use super::*;
use md5::{Digest, Md5};
use reqwest::{
    blocking::Client,
    header::{HeaderValue, COOKIE, ORIGIN, REFERER, USER_AGENT},
};
use std::{io::Read, sync::atomic::AtomicBool};

#[path = "account_room_queries.rs"]
mod queries;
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
    let cookies = profile.cookies_for_request(target)?;
    headers(&cookies, uid, device).inspect_err(|error| {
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
                "reason":match error {
                    Fault::Expired => "missing-session",
                    Fault::AccountChanged => "account-mismatch",
                    _ => "invalid-credentials",
                }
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
    client: &Client,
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
    let trace = |http: Option<u16>, code: Option<i64>| {
        crate::diagnostics::record(
            "room.http",
            json!({"endpoint":path,"room":room,"generation":generation,"http":http,"code":code}),
        )
    };
    let response = client
        .get(endpoint)
        .header(USER_AGENT, UA)
        .header(COOKIE, cookies)
        .header(ORIGIN, LIVE_ORIGIN)
        .header(REFERER, "https://live.bilibili.com/")
        .send()
        .map_err(|_| {
            trace(None, None);
            Fault::Unavailable
        })?;
    let status = response.status();
    if !status.is_success() {
        trace(Some(status.as_u16()), None);
    }
    if matches!(status.as_u16(), 403 | 412 | 429) {
        return Err(Fault::Limited);
    }
    if !status.is_success() {
        return Err(Fault::Unavailable);
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_ROOM_DATA + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| {
            trace(Some(status.as_u16()), None);
            Fault::Unavailable
        })?;
    if !active() {
        return Err(Fault::Cancelled);
    }
    if bytes.len() as u64 > MAX_ROOM_DATA {
        trace(Some(status.as_u16()), None);
        return Err(Fault::InvalidResponse);
    }
    let mut body: Value = serde_json::from_slice(&bytes).map_err(|_| {
        trace(Some(status.as_u16()), None);
        Fault::InvalidResponse
    })?;
    trace(Some(status.as_u16()), body["code"].as_i64());
    match body["code"].as_i64() {
        Some(0) if body["data"].is_object() || body["data"].is_array() => Ok(body["data"].take()),
        Some(-101) => Err(Fault::Expired),
        Some(-352 | -412 | -509 | -799) => Err(Fault::Limited),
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

fn with_room_identity<T>(
    app: &AppHandle,
    generation: u64,
    canceled: &AtomicBool,
    queries: usize,
    operation: impl FnOnce(&web::Probe, &str, &Client, &(dyn Fn() -> bool + Sync)) -> Result<T, Fault>,
) -> Result<T, Fault> {
    let (op, root, uid) = room_read(app)?;
    let active = || {
        !canceled.load(Ordering::Acquire) && op.generation == generation && current(app, generation)
    };
    if !active() {
        return Err(Fault::Cancelled);
    }
    let mut profile = session::lease(app, &root, generation)?;
    crate::diagnostics::record(
        "room.batch",
        json!({
            "generation":generation,"probe":profile.id,"ageMs":profile.age_ms(),
            "reused":profile.reusable(),"queries":queries,
        }),
    );
    // A new WebView may not yet expose profile cookies on about:blank.
    if !profile.reusable() {
        confirm_room_read(&mut profile, generation, &uid, &active, Some(canceled))?;
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| Fault::Unavailable)?;
    let result = operation(&profile, &uid, &client, &active);
    if !active() {
        return Err(Fault::Cancelled);
    }
    let result = verified_room_result(result, || {
        confirm_room_read(&mut profile, generation, &uid, &active, Some(canceled))
    });
    if result.is_ok() && !active() {
        return Err(Fault::Cancelled);
    }
    result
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
            let nav = get(url(API, "/x/web-interface/nav", &[]), None)?;
            if nav["isLogin"] != true || decimal(&nav["mid"], 20).as_deref() != Some(uid) {
                return Err(Fault::AccountChanged);
            }
            let init = get(
                url(LIVE_API, "/room/v1/Room/room_init", &[("id", room)]),
                None,
            )?;
            let real = decimal(&init["room_id"], 12).ok_or(Fault::InvalidResponse)?;
            let target = ticket_endpoint(&nav, &real, epoch_millis() / 1000)?;
            let cookies = profile.cookies_for_request(target.clone())?;
            let device = match cookie_field(&cookies, "buvid3")? {
                Some(id) if device_id(id) => id.to_owned(),
                Some(_) => return Err(Fault::InvalidResponse),
                None => get(url(API, "/x/frontend/finger/spi", &[]), None)?["b_3"]
                    .as_str()
                    .filter(|id| device_id(id))
                    .ok_or(Fault::InvalidResponse)?
                    .to_owned(),
            };
            let data = get(target, Some(&device))?;
            binding(&data, &real, uid, &device, epoch_millis())
        },
    )
}

pub fn room_ticket(app: &AppHandle, room: &str, generation: u64, canceled: &AtomicBool) -> Value {
    match issue(app, room, generation, canceled) {
        Ok(ticket) => json!({"ticket":ticket}),
        Err(fault) => json!({"error":fault_code(fault)}),
    }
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
