use super::{confirm_room_read, epoch_millis, numeric_id, session, state, Fault, LIVE_API};
use reqwest::header::{COOKIE, ORIGIN, REFERER, RETRY_AFTER};
use serde_json::{json, Value};
use std::{io::Read, path::PathBuf, time::Duration};
use tauri::AppHandle;

const SEND_PATH: &str = "/msg/send";
const LIVE_ORIGIN: &str = "https://live.bilibili.com";
const MAX_REPLY: u64 = 128 * 1024;
const NETWORK_ERROR: &str = "暂时无法连接 B 站发送弹幕。";

fn failure(code: &str, error: &str) -> Value {
    json!({ "ok": false, "code": code, "error": error })
}

fn unknown(detail: Option<String>) -> Value {
    let mut error = "B 站未确认发送结果，请到直播间核对。".to_owned();
    if let Some(detail) = detail {
        error.push_str(&format!("（{detail}）"));
    }
    json!({ "ok": false, "code": "unavailable", "error": error, "delivery": "unknown" })
}

fn signed_out() -> Value {
    failure(
        "bili-signed-out",
        "请在顶部工具栏登录或重新授权本机 B 站账号。",
    )
}

pub fn set_send_authorization(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let state = state(app);
    let mut account = state.lock().unwrap();
    if account.profile_write {
        return Err(Fault::Busy.message().into());
    }
    if enabled && (account.phase != "ready" || account.consent.uid.is_none()) {
        return Err("请先完成本机 B 站登录。".into());
    }
    if enabled == account.consent.send_authorized {
        return Ok(());
    }
    let mut consent = account.consent.clone();
    consent.send_authorized = enabled;
    consent
        .save(&account.root)
        .map_err(|_| Fault::Storage.message().to_owned())?;
    account.consent = consent;
    account.send_revision += 1;
    Ok(())
}

struct SendOperation {
    app: AppHandle,
    generation: u64,
    revision: u64,
    session_revision: u64,
}

impl SendOperation {
    fn begin(
        app: &AppHandle,
        expected_uid: Option<&str>,
    ) -> Result<(Self, PathBuf, String), Value> {
        let state = state(app);
        let mut account = state.lock().unwrap();
        let Some(uid) = account.consent.uid.clone() else {
            return Err(signed_out());
        };
        if expected_uid.is_some_and(|expected| expected != uid) {
            return Err(failure(
                "permission",
                "本机 B 站账号已切换，请确认账号后重新发送。",
            ));
        }
        if account.phase == "expired" {
            return Err(signed_out());
        }
        if !account.consent.send_authorized {
            return Err(failure(
                "permission",
                "请在本机 B 站账号菜单中开启弹幕发送授权。",
            ));
        }
        if account.phase != "ready"
            || account.session.checking
            || account.sending
            || account.profile_write
        {
            return Err(failure(
                "unavailable",
                "本机账号正在验证、切换或发送弹幕，请稍候。",
            ));
        }
        account.sending = true;
        account.workers += 1;
        Ok((
            Self {
                app: app.clone(),
                generation: account.generation,
                revision: account.send_revision,
                session_revision: account.session.revision,
            },
            account.root.clone(),
            uid,
        ))
    }

    fn active(&self) -> bool {
        let state = state(&self.app);
        let account = state.lock().unwrap();
        self.authorized(&account)
    }

    fn can_submit(&self, profile: &session::Lease<'_>) -> bool {
        let state = state(&self.app);
        let account = state.lock().unwrap();
        self.authorized(&account) && profile.can_send(&account, self.session_revision)
    }

    fn authorized(&self, account: &super::Account) -> bool {
        account.generation == self.generation
            && account.send_revision == self.revision
            && account.consent.send_authorized
    }
}

impl Drop for SendOperation {
    fn drop(&mut self) {
        let state = state(&self.app);
        let mut account = state.lock().unwrap();
        account.sending = false;
        account.workers -= 1;
    }
}

struct Draft<'a> {
    room: &'a str,
    message: &'a str,
    emote: bool,
    color: u64,
    size: u64,
    mode: u64,
    bubble: u64,
}

fn integer(payload: &Value, key: &str, default: u64) -> Option<u64> {
    payload.get(key).map_or(Some(default), Value::as_u64)
}

impl<'a> Draft<'a> {
    fn parse(payload: &'a Value) -> Result<Self, Value> {
        let invalid = || failure("invalid", "直播间、弹幕内容或样式参数无效。");
        let room = payload["roomId"]
            .as_str()
            .filter(|room| numeric_id(room, 12))
            .ok_or_else(invalid)?;
        let text = payload["text"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty() && !text.chars().any(|c| c.is_ascii_control()))
            .ok_or_else(invalid)?;
        if text.chars().count() > 100 {
            return Err(failure("too-long", "弹幕超过字数上限。"));
        }
        let (message, emote) = match integer(payload, "dmType", 0) {
            Some(0) if payload.get("emoticonUnique").is_none() => (text, false),
            Some(1) => {
                let unique = payload["emoticonUnique"]
                    .as_str()
                    .filter(|unique| {
                        !unique.is_empty()
                            && unique.len() <= 128
                            && unique
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                    .ok_or_else(invalid)?;
                if let Some((owner, _)) =
                    unique.strip_prefix("room_").and_then(|s| s.split_once('_'))
                {
                    if owner.bytes().all(|b| b.is_ascii_digit()) && owner != room {
                        return Err(invalid());
                    }
                }
                (unique, true)
            }
            _ => return Err(invalid()),
        };
        let color = integer(payload, "color", 0xffffff)
            .filter(|n| *n <= 0xffffff)
            .ok_or_else(invalid)?;
        let size = integer(payload, "fontSize", 25)
            .filter(|n| (12..=64).contains(n))
            .ok_or_else(invalid)?;
        let mode = integer(payload, "mode", 1)
            .filter(|n| matches!(*n, 1 | 4 | 5))
            .ok_or_else(invalid)?;
        let bubble = integer(payload, "bubble", 0)
            .filter(|n| *n <= 0x7fffffff)
            .ok_or_else(invalid)?;
        Ok(Self {
            room,
            message,
            emote,
            color,
            size,
            mode,
            bubble,
        })
    }

    fn form(&self, csrf: &str) -> Vec<(&'static str, String)> {
        let mut form = vec![
            ("roomid", self.room.into()),
            ("msg", self.message.into()),
            ("color", self.color.to_string()),
            ("fontsize", self.size.to_string()),
            ("mode", self.mode.to_string()),
            ("bubble", self.bubble.to_string()),
            ("rnd", (epoch_millis() / 1000).to_string()),
            ("csrf", csrf.into()),
            ("csrf_token", csrf.into()),
        ];
        if self.emote {
            form.extend([("dm_type", "1".into()), ("emoticon_options", "{}".into())]);
        }
        form
    }
}

fn cookie_value(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| matches!(byte, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
}

pub(super) fn credentials(cookies: &[(String, String)], uid: &str) -> Option<(String, String)> {
    let cookie = |name: &str| {
        let mut matches = cookies.iter().filter(|entry| entry.0 == name);
        let (_, value) = matches.next()?;
        (matches.all(|entry| entry.1 == *value) && !value.is_empty() && cookie_value(value))
            .then_some(value.as_str())
    };
    let csrf = cookie("bili_jct")?;
    if csrf.len() != 32
        || !csrf.bytes().all(|b| b.is_ascii_hexdigit())
        || cookie("DedeUserID")? != uid
        || cookie("SESSDATA").is_none()
    {
        return None;
    }
    let header = cookies
        .iter()
        .filter(|(name, value)| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                && cookie_value(value)
        })
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
    Some((header, csrf.to_owned()))
}

fn before_submit(error: Fault) -> Value {
    match error {
        Fault::Expired | Fault::AccountChanged => signed_out(),
        Fault::Cancelled => failure("permission", "弹幕发送已取消，请确认本机账号和发送授权。"),
        _ => failure("unavailable", NETWORK_ERROR),
    }
}

pub fn send(app: &AppHandle, payload: Value) -> Value {
    let send = || -> Result<Value, Value> {
        let draft = Draft::parse(&payload)?;
        let expected_uid = payload
            .get("accountUid")
            .map(|value| {
                value
                    .as_str()
                    .filter(|uid| numeric_id(uid, 20))
                    .ok_or_else(|| failure("invalid", "本机 B 站账号无效。"))
            })
            .transpose()?;
        let (operation, root, uid) = SendOperation::begin(app, expected_uid)?;
        let active = || operation.active();
        let mut profile =
            session::lease(app, &root, operation.generation).map_err(before_submit)?;
        confirm_room_read(&mut profile, operation.generation, &uid, &active, None)
            .map_err(before_submit)?;
        let endpoint = super::url(LIVE_API, SEND_PATH, &[]);
        let cookies = profile
            .cookies_for_request(endpoint.clone())
            .map_err(before_submit)?;
        let refused = |profile: &mut session::Lease| match confirm_room_read(
            profile,
            operation.generation,
            &uid,
            &active,
            None,
        ) {
            Ok(()) => failure("unavailable", "B 站暂未接受该房间的发送凭据。"),
            Err(fault) => before_submit(fault),
        };
        let (cookie, csrf) = credentials(&cookies, &uid).ok_or_else(|| {
            profile.retire();
            refused(&mut profile)
        })?;
        let client = crate::network::account_client()
            .timeout(Duration::from_secs(8))
            .connect_timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| failure("unavailable", NETWORK_ERROR))?;
        let request = client
            .post(endpoint)
            .header(COOKIE, cookie)
            .header(ORIGIN, LIVE_ORIGIN)
            .header(REFERER, format!("{LIVE_ORIGIN}/{}", draft.room))
            .form(&draft.form(&csrf))
            .build()
            .map_err(|_| failure("unavailable", NETWORK_ERROR))?;
        if !operation.can_submit(&profile) {
            return Err(before_submit(Fault::Cancelled));
        }
        let response = match client.execute(request) {
            Ok(response) => response,
            Err(_) => return Ok(unknown(None)),
        };
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        let mut bytes = Vec::new();
        let envelope = if response.take(MAX_REPLY + 1).read_to_end(&mut bytes).is_ok()
            && bytes.len() as u64 <= MAX_REPLY
        {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let result = read_result(status, retry_after, &envelope, &csrf);
        // Recheck identity only; the POST is never repeated.
        if result["code"] == "bili-signed-out" {
            Ok(refused(&mut profile))
        } else {
            Ok(result)
        }
    };
    send().unwrap_or_else(|failure| failure)
}

fn message_id(value: &Value) -> Option<String> {
    if let Some(number) = value
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
    {
        return Some(number.to_string());
    }
    let text = value.as_str()?;
    let valid = (1..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())
        || (32..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
        || text.len() == 36
            && text.bytes().enumerate().all(|(index, byte)| {
                if [8, 13, 18, 23].contains(&index) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            });
    valid.then(|| text.to_owned())
}

fn read_result(status: u16, retry_after: Option<u64>, body: &Value, csrf: &str) -> Value {
    let code = body["code"]
        .as_i64()
        .or_else(|| body["code"].as_str()?.parse().ok())
        .filter(|code| (-9_999_999..=9_999_999).contains(code));
    let messages: Vec<_> = ["msg", "message"]
        .into_iter()
        .filter_map(|key| body[key].as_str().map(str::trim))
        .filter(|text| {
            !text.is_empty()
                && !["0", "ok", "success", "成功", "发送成功"]
                    .iter()
                    .any(|known| text.eq_ignore_ascii_case(known))
        })
        .map(|text| {
            text.chars()
                .take(256)
                .collect::<String>()
                .to_ascii_lowercase()
        })
        .collect();
    let has = |words: &[&str]| {
        messages
            .iter()
            .any(|text| words.iter().any(|word| text.contains(word)))
    };
    let is = |words: &[&str]| messages.iter().any(|text| words.contains(&text.as_str()));
    let reason = code
        .filter(|code| *code != 0)
        .map(|code| format!("B 站返回 {code}"));
    let http_ok = (200..300).contains(&status);
    if code == Some(-352) {
        return failure("unavailable", "B 站拒绝了发送请求（-352）。");
    }
    if status == 401
        || code == Some(-101)
        || has(&["未登录", "请先登录", "not logged in", "no login"])
    {
        return signed_out();
    }
    if matches!(code, Some(-102 | 1003200 | 1003201 | 1003205 | 1003207))
        || has(&["禁言", "封禁", "封停", "muted"])
        || is(&["u"])
    {
        return failure("muted", "当前账号在该直播间受到禁言限制。");
    }
    if status == 429
        || matches!(
            code,
            Some(-412 | -509 | 10030 | 10031 | 1003209 | 1003210 | 1003211)
        )
        || has(&[
            "msg in ",
            "msg repeat",
            "频繁",
            "频率",
            "过快",
            "太快",
            "限流",
            "too many requests",
        ])
        || is(&["max limit", "max limit exceeded"])
    {
        let legacy_wait = messages.iter().find_map(|message| {
            let tail = message.strip_prefix("msg in ")?;
            tail.trim_end_matches('s').trim().parse::<u64>().ok()
        });
        let delay = retry_after
            .or(legacy_wait)
            .filter(|wait| *wait > 0)
            .unwrap_or(3)
            .min(86_400);
        return json!({
            "ok": false, "code": "rate-limited", "error": "发送过快或内容重复，请稍候再试。", "retryAfterMs": delay * 1000
        });
    }
    if status == 413
        || code == Some(1003212)
        || (http_ok && code == Some(-500) && messages.is_empty())
        || has(&[
            "字数",
            "长度上限",
            "太长",
            "太長",
            "too long",
            "length limit",
        ])
    {
        return failure("too-long", "弹幕超过该直播间字数上限。");
    }
    if code == Some(-111) {
        return failure("permission", "B 站登录校验失败，请重新登录后再试。");
    }
    if status == 403
        || matches!(
            code,
            Some(
                -403 | 1003202
                    | 1003203
                    | 1003204
                    | 1003208
                    | 1003214
                    | 1003215
                    | 1003216
                    | 1003217
            )
        )
        || has(&[
            "权限",
            "等级不足",
            "勋章不足",
            "未解锁",
            "绑定手机",
            "不允许发言",
            "permission",
            "forbidden",
        ])
    {
        return failure("permission", "当前账号没有在该直播间发送此弹幕的权限。");
    }
    if status == 400
        || matches!(code, Some(-400 | 1003206 | 1003213))
        || has(&[
            "参数错误",
            "无效",
            "非法",
            "不存在",
            "不匹配",
            "屏蔽词",
            "违规",
            "invalid",
        ])
        || is(&["f", "fire", "k"])
    {
        return failure("invalid", "B 站拒绝了这条弹幕的内容或格式。");
    }
    if !http_ok {
        return unknown(reason.or_else(|| Some(format!("B 站 HTTP {status}"))));
    }
    if code != Some(0) {
        return unknown(reason);
    }
    let data = &body["data"];
    let extra: Value = data["mode_info"]["extra"]
        .as_str()
        .filter(|raw| raw.len() <= 16_384)
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or(Value::Null);
    let id = [&extra["id_str"], &data["id_str"], &data["dmid"]]
        .into_iter()
        .filter_map(message_id)
        .find(|id| !id.eq_ignore_ascii_case(csrf));
    if let Some(id) = id {
        return json!({ "ok": true, "messageId": id });
    }
    if messages.is_empty() || extra["send_from_me"] == true {
        return json!({ "ok": true });
    }
    unknown(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_text_and_room_emote_use_distinct_forms() {
        let plain = json!({ "roomId": "12", "text": " 看看 " });
        let form = Draft::parse(&plain).unwrap().form("fake-csrf");
        assert!(form.contains(&("msg", "看看".into())));
        assert!(!form.iter().any(|field| field.0 == "dm_type"));
        let emote =
            json!({ "roomId": "12", "text": "[赞]", "dmType": 1, "emoticonUnique": "room_12_zan" });
        let form = Draft::parse(&emote).unwrap().form("fake-csrf");
        assert!(form.contains(&("msg", "room_12_zan".into())));
        assert!(form.contains(&("dm_type", "1".into())));
        assert!(form.contains(&("csrf_token", "fake-csrf".into())));
        let wrong_room =
            json!({ "roomId": "13", "text": "[赞]", "dmType": 1, "emoticonUnique": "room_12_zan" });
        assert_eq!(Draft::parse(&wrong_room).err().unwrap()["code"], "invalid");
    }

    #[test]
    fn profile_credentials_require_matching_account() {
        let csrf = "12".repeat(16);
        let cookies = vec![
            ("bili_jct".into(), csrf.clone()),
            ("DedeUserID".into(), "12".into()),
            ("SESSDATA".into(), "a%2Cb".into()),
        ];
        assert_eq!(credentials(&cookies, "12").unwrap().1, csrf);
        assert!(credentials(&cookies, "13").is_none());
        let mut ambiguous = cookies;
        ambiguous.push(("DedeUserID".into(), "13".into()));
        assert!(credentials(&ambiguous, "12").is_none());
    }

    #[test]
    fn every_http_status_requires_a_positive_send_receipt_or_a_known_rejection() {
        for status in 100..=599 {
            for body in [Value::Null, json!({"code": 0}), json!({"code": 8765432})] {
                let receipt = read_result(status, None, &body, "test");
                let rejection = match status {
                    400 => Some("invalid"),
                    401 => Some("bili-signed-out"),
                    403 => Some("permission"),
                    413 => Some("too-long"),
                    429 => Some("rate-limited"),
                    _ => None,
                };
                if let Some(reason) = rejection {
                    assert_eq!(receipt["code"], reason, "HTTP {status}");
                    assert_eq!(receipt["ok"], false);
                    assert!(receipt.get("delivery").is_none());
                } else if (200..300).contains(&status) && body["code"] == 0 {
                    assert_eq!(receipt["ok"], true, "HTTP {status}");
                } else {
                    assert_eq!(receipt["ok"], false, "HTTP {status}");
                    assert_eq!(receipt["delivery"], "unknown", "HTTP {status}");
                }
            }
        }
    }

    #[test]
    fn response_distinguishes_success_rejection_and_uncertainty() {
        let response = |http, body| read_result(http, None, &body, "12");
        assert_eq!(
            response(
                200,
                json!({ "code": 0, "data": {
                    "mode_info": { "extra": "{\"id_str\":\"9007199254740996\"}" }
                }})
            )["messageId"],
            "9007199254740996"
        );
        assert_eq!(
            response(200, json!({ "code": 0, "data": { "id_str": "12" } })),
            json!({"ok":true})
        );
        assert_eq!(
            response(200, json!({ "code": -101 }))["code"],
            "bili-signed-out"
        );
        assert_eq!(
            response(200, json!({ "code": 0, "msg": "msg in 2s" }))["retryAfterMs"],
            2000
        );
        assert_eq!(response(200, json!({ "code": 1003201 }))["code"], "muted");
        assert_eq!(
            response(200, json!({ "code": -352 }))["code"],
            "unavailable"
        );
        assert_eq!(response(502, Value::Null)["delivery"], "unknown");
        assert_eq!(response(200, Value::Null)["delivery"], "unknown");
    }
}
