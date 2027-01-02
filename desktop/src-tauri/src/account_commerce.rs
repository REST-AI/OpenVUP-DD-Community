//! Desktop-only viewer commerce. No endpoint, cookie, recipient or payment
//! method is accepted from the WebView. A purchase is authorized once, natively.
use super::{
    epoch_millis, numeric_id, room_read, send, session, state, url, write_json, Fault, Operation,
    LIVE_API,
};
use crate::network::{account_client, account_route, AccountRoute};
use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    header::{COOKIE, ORIGIN, REFERER},
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs,
    io::Read,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

#[path = "commerce_catalog.rs"]
mod catalog;
#[path = "commerce_purchase.rs"]
mod purchase;
#[path = "commerce_receipt.rs"]
mod receipt;

const ORIGIN_URL: &str = "https://live.bilibili.com";
const HELP: &str =
    "https://live.bilibili.com/p/html/live-app-protocol/help-android.html?is_live_webview=1";
const NETWORK: &str = "无法读取 B 站消费信息，请检查网络或代理后刷新。";
const LOGIN: &str = "请确认当前本机 B 站账号并重新登录。";
const STALE: &str = "账号、网络、房间或报价已变化，请刷新后重新核对。";
const INVALID: &str = "商品、金额或数量无效，请刷新后重新核对。";
const STORAGE: &str = "无法核实本机订单记录，已阻止再次提交。";
const BUSY: &str = "上一笔操作仍在处理中，请先核对回执。";

fn fault(error: Fault) -> String {
    match error {
        Fault::Rejected | Fault::Expired | Fault::AccountChanged => LOGIN,
        Fault::Cancelled => STALE,
        _ => error.message(),
    }
    .into()
}

struct Auth<'a> {
    _operation: Operation,
    profile: session::Lease<'a>,
    revision: u64,
}

struct Connection<'a> {
    app: &'a AppHandle,
    uid: &'a str,
    room: &'a str,
    generation: u64,
    auth: Option<Auth<'a>>,
    route: AccountRoute,
    client: Client,
}

// PC responses may encode an ID as a number or its decimal string.
fn matches_id(value: &Value, expected: &str) -> bool {
    value.as_str() == Some(expected)
        || value
            .as_u64()
            .is_some_and(|id| expected.parse::<u64>() == Ok(id))
}

fn json_body(response: Response, max: u64) -> Option<Value> {
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    response.take(max + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > max {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

impl<'a> Connection<'a> {
    fn connect(app: &'a AppHandle, room: &'a str, uid: &'a str) -> Result<Self, String> {
        let route = account_route();
        let generation = state(app).lock().unwrap().generation;
        let auth = if uid.is_empty() {
            None
        } else {
            let (operation, root, actual) = room_read(app).map_err(fault)?;
            if actual != uid || generation != operation.generation {
                return Err(STALE.into());
            }
            let mut profile = session::lease(app, &root, generation).map_err(fault)?;
            profile
                .verify(uid, &|| super::current(app, generation), None)
                .map_err(fault)?;
            let revision = state(app).lock().unwrap().session.revision;
            Some(Auth {
                _operation: operation,
                profile,
                revision,
            })
        };
        let client = account_client()
            .user_agent(concat!("OpenVUP-DD/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(8))
            .connect_timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| NETWORK)?;
        let connection = Self {
            app,
            room,
            uid,
            generation,
            auth,
            route,
            client,
        };
        connection.check()?;
        Ok(connection)
    }

    fn check(&self) -> Result<(), String> {
        if account_route() != self.route {
            return Err(STALE.into());
        }
        let state = state(self.app);
        let account = state.lock().unwrap();
        if account.generation != self.generation {
            return Err(STALE.into());
        }
        if let Some(auth) = &self.auth {
            if account.consent.uid.as_deref() != Some(self.uid)
                || account.phase != "ready"
                || account.profile_write
                || account.consent.purge_pending
                || !auth.profile.can_send(&account, auth.revision)
            {
                return Err(STALE.into());
            }
        }
        Ok(())
    }

    fn credentials(&self, path: &str) -> Result<(String, String), String> {
        let auth = self.auth.as_ref().ok_or(LOGIN)?;
        let cookies = auth
            .profile
            .cookies_for_request(url(LIVE_API, path, &[]))
            .map_err(fault)?;
        send::credentials(&cookies, self.uid).ok_or_else(|| LOGIN.into())
    }

    fn headers(&self, request: RequestBuilder) -> RequestBuilder {
        request
            .header(ORIGIN, ORIGIN_URL)
            .header(REFERER, format!("{ORIGIN_URL}/{}", self.room))
    }

    fn prepare_read(&self, path: &str, args: &[(&str, &str)]) -> Result<RequestBuilder, String> {
        self.check()?;
        let mut req = self.headers(self.client.get(url(LIVE_API, path, args)));
        if self.auth.is_some() {
            req = req.header(COOKIE, self.credentials(path)?.0);
        }
        Ok(req)
    }

    fn read(&self, path: &str, args: &[(&str, &str)]) -> Result<Value, String> {
        let result = Self::send_read(self.prepare_read(path, args)?);
        self.check()?;
        result
    }

    fn send_read(req: RequestBuilder) -> Result<Value, String> {
        let mut body = req
            .send()
            .ok()
            .and_then(|r| json_body(r, 4 * 1024 * 1024))
            .ok_or(NETWORK)?;
        match body["code"].as_i64() {
            Some(0) if body["data"].is_object() => Ok(body["data"].take()),
            Some(-101 | -111 | 3) => Err(LOGIN.into()),
            Some(-403 | -352 | -412 | -400) => Err("B 站暂不允许当前账号或网络读取此项。".into()),
            Some(code) if code != 0 => Err(format!("B 站未开放这项操作或暂时不可用（{code}）。")),
            _ => Err("B 站消费信息格式异常，请刷新。".into()),
        }
    }

    fn optional(result: Result<Value, String>) -> Result<Option<Value>, String> {
        match result {
            Ok(value) => Ok(Some(value)),
            Err(e) if e == LOGIN || e == STALE => Err(e),
            Err(_) => Ok(None),
        }
    }

    fn wallet_request(&self) -> Result<RequestBuilder, String> {
        self.prepare_read(
            "/xlive/revenue/v1/wallet/myWallet",
            &[
                ("platform", "pc"),
                ("need_bp", "0"),
                ("need_metal", "0"),
                ("bp_with_decimal", "0"),
                ("ios_bp_afford_party", "0"),
            ],
        )
    }

    fn context(&self, sc: bool) -> Result<Value, String> {
        let mut detail = self.read(
            "/xlive/web-room/v1/index/getInfoByRoom",
            &[("room_id", self.room), ("platform", "pc")],
        )?;
        let mut info = detail["room_info"].take();
        let id = |key: &str| {
            info[key]
                .as_u64()
                .filter(|v| *v > 0)
                .map(|v| v.to_string())
                .ok_or(STALE)
        };
        let room = id("room_id")?;
        let ruid = id("uid")?;
        if !numeric_id(&room, 12)
            || (room != self.room && !matches_id(&info["short_id"], self.room))
            || info["live_status"] != 1
        {
            return Err("目标直播间已下播或房号已变更。".into());
        }
        let area = id("area_id")?;
        let parent = id("parent_area_id")?;
        info["new_switch_info"] = detail["new_switch_info"].take();
        info["super_chat_info"] = detail["super_chat_info"].take();
        let name = detail["anchor_info"]["base_info"]["uname"]
            .as_str()
            .filter(|s| !s.trim().is_empty());
        let mut data = if sc {
            let switch = &info["super_chat_info"]["status"];
            let config = if switch == 0 || switch == false {
                json!({})
            } else {
                self.read(
                    "/av/v1/SuperChat/config",
                    &[
                        ("room_id", &room),
                        ("ruid", &ruid),
                        ("parent_area_id", &parent),
                        ("area_id", &area),
                    ],
                )?
            };
            if let Some(id) = config["uinfo"].get("uid").filter(|v| !v.is_null()) {
                let expected = if self.uid.is_empty() { "0" } else { self.uid };
                if !matches_id(id, expected) {
                    return Err(STALE.into());
                }
            }
            let wallet = if self.auth.is_some() {
                Self::optional(self.wallet_request().and_then(Self::send_read))?
            } else {
                None
            };
            catalog::super_chat(
                self.room,
                self.uid,
                &info,
                &config,
                wallet.as_ref(),
                epoch_millis(),
            )?
        } else {
            let list = self.prepare_read(
                "/xlive/web-room/v1/giftPanel/roomGiftList",
                &[
                    ("room_id", &room),
                    ("ruid", &ruid),
                    ("area_id", &area),
                    ("area_parent_id", &parent),
                    ("platform", "pc"),
                    ("source", "live"),
                    ("build", "0"),
                ],
            )?;
            // The profile lease stays on its owner thread. Only read-only GETs
            // with path-specific credentials leave it, after verifying the room.
            let stock = || {
                self.prepare_read(
                    "/xlive/web-room/v1/gift/bag_list",
                    &[
                        ("room_id", &room),
                        ("mobi_app", "web"),
                        ("t", &epoch_millis().to_string()),
                    ],
                )
            };
            let (list, bag, wallet) = if self.auth.is_none() {
                (Self::send_read(list)?, None, None)
            } else if let Ok(_slot) = GIFT_READS.try_lock() {
                let bag = stock();
                let wallet = self.wallet_request();
                self.check()?;
                let (items, stock, balance) = gift_reads(
                    || Self::send_read(list),
                    || bag.and_then(Self::send_read),
                    || wallet.and_then(Self::send_read),
                )?;
                self.check()?;
                (items?, Self::optional(stock)?, Self::optional(balance)?)
            } else {
                // A concurrent refresh must still take fresh credentials per
                // request and short-circuit on a failed catalog or lost login.
                let items = Self::send_read(list)?;
                self.check()?;
                let stock = Self::optional(stock().and_then(Self::send_read))?;
                self.check()?;
                let balance = Self::optional(self.wallet_request().and_then(Self::send_read))?;
                (items, stock, balance)
            };
            catalog::gifts(
                self.room,
                self.uid,
                &info,
                &list,
                bag.as_ref(),
                wallet.as_ref(),
                epoch_millis(),
            )?
        };
        if let Some(name) = name {
            data["anchorName"] = json!(name);
        }
        let switch = if sc {
            &info["super_chat_info"]["status"]
        } else {
            &info["new_switch_info"]["room-prop-send"]
        };
        if name.is_none() || (switch != 1 && switch != true && data["sendDisabledReason"].is_null())
        {
            data["sendDisabledReason"] = json!("无法核实收件主播或房间开关，请在官方直播间确认。");
        }
        if !sc && catalog::special_recipient(&info, &detail) {
            data["sendDisabledReason"] = json!("本房使用特殊收件方式，请前往 B 站选择收件人。");
        }
        data["liveStart"] = info["live_start_time"].clone();
        self.check()?;
        Ok(data)
    }
}

// At most two extra workers, even during a burst of refreshes. Never cache
// a wallet, stock or price across the review and the pre-dispatch reread.
static GIFT_READS: Mutex<()> = Mutex::new(());

fn gift_reads<T: Send>(
    list: impl FnOnce() -> T,
    bag: impl FnOnce() -> T + Send,
    wallet: impl FnOnce() -> T + Send,
) -> Result<(T, T, T), String> {
    std::thread::scope(|scope| {
        let stock = std::thread::Builder::new()
            .spawn_scoped(scope, bag)
            .map_err(|_| BUSY)?;
        let balance = std::thread::Builder::new()
            .spawn_scoped(scope, wallet)
            .map_err(|_| BUSY)?;
        let items = list();
        let stock = stock.join();
        let balance = balance.join();
        Ok((
            items,
            stock.map_err(|_| NETWORK)?,
            balance.map_err(|_| NETWORK)?,
        ))
    })
}

// Reads may complete out of order. Keep a bounded set of short-lived quotes;
// submitting one invalidates its siblings even if the user cancels. Every
// submission must match a fresh platform read after native confirmation.
struct Quote {
    token: String,
    sc: bool,
    created: Instant,
    generation: u64,
    revision: u64,
    route: AccountRoute,
    data: Value,
    approval: Option<PurchaseApproval>,
}

// An ordinary catalog quote cannot be used to pay. The user-approved quote is
// redeemable once, for exactly this request and only for the immediate handoff.
struct PurchaseApproval {
    at: Instant,
    request: Value,
    account: String,
}

impl PurchaseApproval {
    fn allows(&self, request: &Value, account: &str) -> bool {
        self.at.elapsed() < Duration::from_secs(5)
            && self.request == *request
            && self.account == account
    }
}

// The main-window startup script attaches the matching control only during
// a trusted activation. A catalog quote by itself is not a submit action.
static CONTROLS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    json!({
        "sc-commit-btn": uuid::Uuid::new_v4().simple().to_string(),
        "gift-send-btn": uuid::Uuid::new_v4().simple().to_string(),
        "gift-confirm-armed-btn": uuid::Uuid::new_v4().simple().to_string(),
    })
});

pub fn workbench_script() -> String {
    include_str!("desktop-api.js").replace("/*DD_CONTROLS*/{}", &CONTROLS.to_string())
}

fn inline_allowed(sc: bool, charge_gold: u64, control: Option<&str>) -> bool {
    let expected = if sc {
        "sc-commit-btn"
    } else if charge_gold >= 100_000 {
        "gift-confirm-armed-btn"
    } else {
        "gift-send-btn"
    };
    control.is_some() && control == CONTROLS[expected].as_str()
}

static QUOTES: Mutex<VecDeque<Quote>> = Mutex::new(VecDeque::new());
static TRANSACTION: Mutex<()> = Mutex::new(());
const TTL: Duration = Duration::from_secs(180);

fn offer_key(sc: bool) -> &'static str {
    if sc {
        "tiers"
    } else {
        "items"
    }
}

fn issue(conn: Connection, sc: bool) -> Result<Value, String> {
    let mut data = conn.context(sc)?;
    let Some(auth) = &conn.auth else {
        return Ok(data);
    };
    let journal = Journal::new(
        conn.app,
        conn.uid,
        data["canonicalRoomId"].as_str().ok_or(STALE)?,
        sc,
    );
    let last = journal.load()?;
    if let Some(last) = last.as_ref().filter(|r| unresolved(r)) {
        if last["roomId"] != conn.room {
            data["sendDisabledReason"] = json!(format!(
                "有待核对的原单，请在原房号 {} 查看。",
                last["roomId"].as_str().unwrap_or_default()
            ));
        } else {
            data["pendingOrder"] = last.clone();
        }
        return Ok(data);
    }
    if !data["sendDisabledReason"].is_null() {
        return Ok(data);
    }
    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut visible = data.clone();
    for (index, item) in visible[offer_key(sc)]
        .as_array_mut()
        .ok_or(INVALID)?
        .iter_mut()
        .enumerate()
    {
        item["quoteVersion"] = json!(format!("{token}.{index}"));
    }
    if let Some(previous) =
        last.filter(|r| sc && r["roomId"] == conn.room && receipt::delivered_during_review(r))
    {
        visible["lastDisplayedOrder"] = previous;
    }
    conn.check()?;
    let mut quotes = QUOTES.lock().map_err(|_| BUSY)?;
    quotes.retain(|q| q.created.elapsed() < TTL);
    if quotes.len() >= 8 {
        quotes.pop_front();
    }
    quotes.push_back(Quote {
        token,
        sc,
        created: Instant::now(),
        generation: conn.generation,
        revision: auth.revision,
        route: conn.route,
        data,
        approval: None,
    });
    Ok(visible)
}

struct Journal {
    root: PathBuf,
    key: String,
}

fn unresolved(r: &Value) -> bool {
    matches!(
        r["status"].as_str(),
        Some("uncertain" | "auditing" | "broadcast_delayed")
    ) && !receipt::delivered_during_review(r)
}

impl Journal {
    fn new(app: &AppHandle, uid: &str, canonical: &str, sc: bool) -> Self {
        let directory = state(app).lock().unwrap().directory.clone();
        let root = directory.with_file_name("commerce-orders").join(uid);
        let key = format!("{}-{canonical}", if sc { "sc" } else { "gift" });
        Self { root, key }
    }
    fn load(&self) -> Result<Option<Value>, String> {
        let path = self.root.join(format!("{}.json", self.key));
        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(STORAGE.into()),
        };
        let receipt: Value = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
        if receipt["accountUid"].as_str() != self.root.file_name().and_then(|v| v.to_str())
            || !receipt["canonicalRoomId"].as_str().is_some_and(|id| {
                numeric_id(id, 12) && self.key.split_once('-').is_some_and(|(_, v)| v == id)
            })
            || !receipt["clientRequestId"].is_string()
            || !receipt["orderId"].is_string()
            || !matches!(
                receipt["status"].as_str(),
                Some(
                    "uncertain"
                        | "auditing"
                        | "broadcast_delayed"
                        | "confirmed"
                        | "rejected"
                        | "revise_required"
                        | "displaying"
                        | "display_ended"
                        | "recalled"
                )
            )
        {
            return Err(STORAGE.into());
        }
        Ok(Some(receipt))
    }
    fn previous(&self, id: &Value) -> Result<Option<Value>, String> {
        if let Some(last) = self.load()? {
            if last["clientRequestId"] == *id {
                return Ok(Some(last));
            }
            if unresolved(&last) {
                return Err(BUSY.into());
            }
        }
        Ok(None)
    }

    // Called under TRANSACTION. The journal must reach disk before dispatch.
    // An error after dispatch cannot be represented as a preflight failure.
    fn dispatch_once(
        &self,
        original: Value,
        send_once: impl FnOnce() -> Result<Option<Value>, String>,
    ) -> Result<Value, String> {
        if let Some(last) = self.previous(&original["clientRequestId"])? {
            return Ok(last);
        }
        self.save(&original)?;
        let mut result = match send_once() {
            Ok(Some(body)) => receipt::submitted(original, &body),
            Ok(None) => return Ok(original),
            Err(reason) => receipt::cancelled(original, &reason),
        };
        result["updatedAt"] = json!(epoch_millis());
        let _ = self.save(&result);
        Ok(result)
    }

    fn save(&self, receipt: &Value) -> Result<(), String> {
        write_json(&self.root, &self.key, receipt).map_err(|_| STORAGE.into())
    }
}

fn check_offer<'a>(
    quoted: &Value,
    current: &'a Value,
    sc: bool,
    selected: &Value,
) -> Result<&'a Value, String> {
    for key in [
        "accountUid",
        "canonicalRoomId",
        "anchorUid",
        "anchorName",
        "liveStart",
        "roomId",
        "gold",
    ] {
        if quoted[key] != current[key] {
            return Err(STALE.into());
        }
    }
    current[offer_key(sc)]
        .as_array()
        .and_then(|rows| {
            rows.iter().find(|item| {
                item["id"] == selected["id"] && item["quoteVersion"] == selected["quoteVersion"]
            })
        })
        .ok_or_else(|| STALE.into())
}

#[derive(Clone, Copy, PartialEq)]
enum Step {
    ReviewGift,
    SendGift,
    ReviewSc,
    SendSc,
}

fn submit(
    app: &AppHandle,
    uid: &str,
    room: &str,
    step: Step,
    payload: &Value,
    control: Option<&str>,
) -> Result<Value, String> {
    let sc = matches!(step, Step::ReviewSc | Step::SendSc);
    let _locked = TRANSACTION.try_lock().map_err(|_| BUSY)?;
    let (token, index) = payload["quoteVersion"]
        .as_str()
        .and_then(|s| s.split_once('.'))
        .ok_or(STALE)?;
    let mut quote = {
        let mut quotes = QUOTES.lock().map_err(|_| BUSY)?;
        let pos = quotes
            .iter()
            .position(|q| {
                q.token == token
                    && q.sc == sc
                    && q.data["roomId"] == room
                    && q.data["accountUid"] == uid
            })
            .ok_or(STALE)?;
        let selected = quotes.remove(pos).ok_or(STALE)?;
        quotes.retain(|q| {
            q.sc != sc
                || q.data["accountUid"] != uid
                || q.data["canonicalRoomId"] != selected.data["canonicalRoomId"]
        });
        selected
    };
    let valid = || -> Result<String, String> {
        let state = state(app);
        let account = state.lock().unwrap();
        if account.generation != quote.generation
            || account.session.revision != quote.revision
            || account.consent.uid.as_deref() != Some(uid)
            || account.phase != "ready"
            || account.session.checking
            || account.profile_write
            || account.consent.purge_pending
            || quote.created.elapsed() >= TTL
            || account_route() != quote.route
        {
            return Err(STALE.into());
        }
        Ok(account.identity.as_ref().ok_or(LOGIN)?.name.clone())
    };
    let selected = quote.data[offer_key(sc)]
        .get(index.parse::<usize>().map_err(|_| INVALID)?)
        .ok_or(INVALID)?;
    let buyer = valid()?;
    let draft = purchase::prepare(sc, &quote.data, selected, payload, &buyer)?;
    let journal = Journal::new(
        app,
        uid,
        quote.data["canonicalRoomId"].as_str().ok_or(STALE)?,
        sc,
    );
    if let Some(last) = journal.previous(&payload["clientRequestId"])? {
        if matches!(step, Step::ReviewGift | Step::ReviewSc) {
            return Err(BUSY.into());
        }
        return Ok(last);
    }
    match step {
        Step::ReviewGift | Step::ReviewSc => {
            if quote.approval.is_some() || !cfg!(any(target_os = "macos", windows)) {
                return Err(STALE.into());
            }
            let detail = purchase::review(sc, &quote.data, selected, payload, &buyer)?;
            let remaining = TTL.saturating_sub(quote.created.elapsed());
            let remaining = remaining.min(purchase::stock_validity(selected));
            let approved = crate::sc_review::show(
                app,
                payload["clientRequestId"].as_str().ok_or(INVALID)?,
                detail,
                remaining,
            )?;
            if !approved {
                return Ok(Value::Null);
            }
            if valid()? != buyer {
                return Err(STALE.into());
            }
            quote.token = uuid::Uuid::new_v4().simple().to_string();
            let version = format!("{}.{index}", quote.token);
            let mut request = payload.clone();
            request
                .as_object_mut()
                .ok_or(INVALID)?
                .remove("reviewTheme");
            request["quoteVersion"] = json!(version);
            quote.approval = Some(PurchaseApproval {
                at: Instant::now(),
                request,
                account: buyer,
            });
            let mut quotes = QUOTES.lock().map_err(|_| BUSY)?;
            if quotes.len() >= 8 {
                quotes.pop_front();
            }
            quotes.push_back(quote);
            return Ok(json!(version));
        }
        Step::SendGift | Step::SendSc => {
            let allowed = match &quote.approval {
                Some(approval) => approval.allows(payload, &buyer),
                None => inline_allowed(sc, draft.charge_gold, control),
            };
            if !allowed {
                return Err(STALE.into());
            }
        }
    }
    let account = valid()?;
    let conn = Connection::connect(app, room, uid)?;
    let fresh = conn.context(sc)?;
    let verified = check_offer(&quote.data, &fresh, sc, selected)?;
    let mut order = purchase::prepare(sc, &fresh, verified, payload, &account)?;
    if draft.summary != order.summary || order.path != draft.path || order.form != draft.form {
        return Err(STALE.into());
    }
    let (cookie, csrf) = conn.credentials(order.path)?;
    order
        .form
        .extend([("csrf", csrf.clone()), ("csrf_token", csrf)]);
    let request = conn
        .headers(conn.client.post(url(LIVE_API, order.path, &[])))
        .header(COOKIE, cookie)
        .form(&order.form)
        .build()
        .map_err(|_| NETWORK)?;
    valid()?;
    conn.check()?;
    if crate::require_commerce_workbench(&app.get_webview_window("main").ok_or(STALE)?).is_err() {
        return Err(STALE.into());
    }
    let result = journal.dispatch_once(order.receipt, || {
        conn.check()?;
        if valid()? != buyer || purchase::stock_validity(verified).is_zero() {
            return Err(STALE.into());
        }
        Ok(conn
            .client
            .execute(request)
            .ok()
            .and_then(|r| json_body(r, 256 * 1024)))
    })?;
    if sc && result["status"] == "auditing" {
        let checked = check_message(&conn, result);
        let _ = journal.save(&checked);
        return Ok(checked);
    }
    Ok(result)
}

fn check_message(conn: &Connection, original: Value) -> Value {
    let Some(id) = original["orderId"]
        .as_str()
        .filter(|v| !v.is_empty() && original["clientRequestId"] != *v)
    else {
        return original;
    };
    let Ok(data) = conn.read("/av/v1/SuperChat/getMessage", &[("order_id", id)]) else {
        return original;
    };
    receipt::checked(original, &data, epoch_millis())
}

fn lookup(
    app: &AppHandle,
    uid: &str,
    room: &str,
    sc: bool,
    request: &Value,
) -> Result<Value, String> {
    let conn = Connection::connect(app, room, uid)?;
    let locked = TRANSACTION.try_lock().map_err(|_| BUSY)?;
    let id = request["orderId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or(INVALID)?;
    // Short room numbers can change. Resolve using the original local record,
    // never the current owner of a short number.
    let mut journal = Journal::new(app, uid, room, sc);
    let prefix = if sc { "sc-" } else { "gift-" };
    let files = fs::read_dir(&journal.root).map_err(|_| STORAGE)?;
    for file in files.flatten() {
        let Some(name) = file.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(key) = name
            .strip_suffix(".json")
            .filter(|k| k.strip_prefix(prefix).is_some_and(|s| numeric_id(s, 12)))
        else {
            continue;
        };
        journal.key = key.to_owned();
        let Some(mut result) = journal.load()? else {
            continue;
        };
        if result["roomId"] != room || (result["orderId"] != id && result["clientRequestId"] != id)
        {
            continue;
        }
        conn.check()?;
        if unresolved(&result) && result["orderId"] == result["clientRequestId"] {
            result["message"] = json!("本机尚未收到平台订单号，请在哔哩哔哩 App 的「我的直播 → 消费记录」核对，勿重复提交。");
            return Ok(result);
        }
        if sc
            && !matches!(
                result["status"].as_str(),
                Some("rejected" | "revise_required")
            )
        {
            // A slow read must not block a new purchase. Only persist a reply
            // if no other check or submission has replaced its exact input.
            drop(locked);
            let checked = check_message(&conn, result.clone());
            let _guard = TRANSACTION.try_lock().map_err(|_| BUSY)?;
            conn.check()?;
            if journal.load()?.as_ref() != Some(&result) {
                return Err(STALE.into());
            }
            if checked != result {
                journal.save(&checked)?;
            }
            return Ok(checked);
        }
        // There is no verified gift lookup by a local request ID. Never
        // approximate a match using balance changes or another viewer's event.
        return Ok(result);
    }
    Err("没有找到可核验的同账号原单，请核对 B 站消费记录。".into())
}

pub fn invoke(
    app: &AppHandle,
    op: &str,
    payload: &Value,
    control: Option<&str>,
) -> Result<Value, String> {
    if matches!(op, "cancelSuperChatReview" | "cancelGiftReview") {
        let prefix = if op == "cancelGiftReview" {
            "gift-"
        } else {
            "sc-"
        };
        let request = payload["clientRequestId"]
            .as_str()
            .filter(|id| id.starts_with(prefix))
            .ok_or(INVALID)?;
        crate::sc_review::cancel(request);
        return Ok(Value::Null);
    }
    if op == "help" {
        return open::that_detached(HELP)
            .map(|_| Value::Null)
            .map_err(|_| "无法打开官方核对说明。".into());
    }
    let room = payload["roomId"]
        .as_str()
        .filter(|v| numeric_id(v, 12))
        .ok_or(INVALID)?;
    let uid = payload["accountUid"]
        .as_str()
        .filter(|v| numeric_id(v, 20) || (v.is_empty() && matches!(op, "gifts" | "tiers")))
        .ok_or(LOGIN)?;
    match op {
        "gifts" | "tiers" => issue(Connection::connect(app, room, uid)?, op == "tiers"),
        "reviewGift" => submit(app, uid, room, Step::ReviewGift, payload, None),
        "reviewSuperChat" => submit(app, uid, room, Step::ReviewSc, payload, None),
        "sendGift" | "sendSuperChat" => {
            let step = if op == "sendSuperChat" {
                Step::SendSc
            } else {
                Step::SendGift
            };
            let result = submit(app, uid, room, step, payload, control);
            Ok(result.unwrap_or_else(|reason| {
                json!({
                    "notSubmitted": reason,
                    "clientRequestId": payload["clientRequestId"],
                    "roomId": room,
                    "accountUid": uid,
                })
            }))
        }
        "giftReceipt" | "scReceipt" => lookup(app, uid, room, op == "scReceipt", payload),
        _ => Err("不支持的消费操作。".into()),
    }
}

#[cfg(test)]
#[path = "commerce_tests.rs"]
mod tests;
