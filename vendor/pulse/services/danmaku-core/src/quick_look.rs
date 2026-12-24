use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
#[cfg(feature = "local-service")]
use axum::{
    extract::Request,
    http::Method,
    response::{IntoResponse, Response},
};
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::events::strict_integer;
use crate::receiver::now_ms;

use super::activity::{self, History, DAY};
use super::provider_http::{Error, ProviderHttp};
#[cfg(feature = "local-service")]
use crate::local::medals::{MedalHistory, Medals};
#[cfg(feature = "local-service")]
use crate::local::tools::{access, object_body, response, Failure};
use crate::public_subject;

const CACHE_MS: u64 = 300_000;
const COOLDOWN_MS: u64 = 15_000;
const SOURCE_COOLDOWN_MS: u64 = 15 * 60 * 1000;
const SOURCE_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Clone)]
pub(crate) struct QuickLook {
    sources: Sources,
    cache: Arc<Mutex<Cache>>,
}

#[cfg(feature = "local-service")]
#[derive(Clone)]
pub(crate) struct LookupReaders {
    pub medals: Medals,
    pub history: MedalHistory,
}

#[derive(Clone)]
struct Sources {
    #[cfg(feature = "local-service")]
    readers: Option<LookupReaders>,
    provider: ProviderHttp,
    following: Arc<Mutex<Option<Blocked>>>,
    medals: Arc<Mutex<Option<Blocked>>>,
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Part {
    CurrentMedals,
    History,
    ObservedMedals,
    ArchiveMedals,
    Following,
}

impl Part {
    fn parse(input: &Value) -> Option<Self> {
        Some(match input.as_str()? {
            "medals" => Self::CurrentMedals,
            "history" => Self::History,
            "medal-history" => Self::ObservedMedals,
            "medal-archive" => Self::ArchiveMedals,
            "following" => Self::Following,
            _ => return None,
        })
    }

    fn label(self) -> &'static str {
        match self {
            Self::CurrentMedals => "medals",
            Self::History => "history",
            Self::ObservedMedals => "medal-history",
            Self::ArchiveMedals => "medal-archive",
            Self::Following => "following",
        }
    }
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct Key {
    uid: String,
    part: Part,
}

struct Query {
    key: Key,
    days: u64,
    refresh: bool,
}

enum Data {
    History(History),
    Other(Value),
}

struct Entry {
    fetched: u64,
    data: Data,
}

type ResultEntry = Result<Arc<Entry>, String>;
type Watcher = watch::Sender<Option<ResultEntry>>;

#[derive(Default)]
struct Cache {
    entries: HashMap<Key, Arc<Entry>>,
    attempts: HashMap<Key, u64>,
    inflight: HashMap<Key, Watcher>,
}

#[derive(Clone, Copy)]
struct Blocked {
    until: u64,
    http: StatusCode,
    challenge: bool,
}

#[cfg(feature = "local-service")]
fn bad(message: &str) -> Failure {
    Failure(StatusCode::BAD_REQUEST, message.into())
}

fn query(input: &Value) -> Result<Query, &'static str> {
    if !input.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| matches!(key.as_str(), "uid" | "days" | "part" | "refresh"))
    }) {
        return Err("快查参数不合法");
    }
    let uid = public_subject(&input["uid"]).ok_or_else(|| {
        if input["uid"].as_f64().is_some_and(|uid| {
            uid.fract() != 0.0 || uid.abs() > crate::events::MAX_SAFE_INTEGER as f64
        }) {
            "账号标识超出安全范围"
        } else {
            "需要有效的 B 站数字 UID"
        }
    })?;
    let days = strict_integer(&input["days"], 30).filter(|days| matches!(days, 7 | 30));
    let part = Part::parse(&input["part"]);
    let refresh = &input["refresh"];
    let (Some(days), Some(part), true) = (days, part, refresh.is_null() || refresh.is_boolean())
    else {
        return Err("快查范围不合法");
    };
    Ok(Query {
        key: Key { uid, part },
        days,
        refresh: refresh == true,
    })
}

impl QuickLook {
    #[cfg(feature = "local-service")]
    pub(crate) fn new(readers: LookupReaders, provider: ProviderHttp) -> Self {
        Self {
            sources: Sources {
                readers: Some(readers),
                provider,
                following: Arc::default(),
                medals: Arc::default(),
            },
            cache: Arc::default(),
        }
    }

    #[cfg(feature = "cloud-service")]
    pub(crate) fn public(provider: ProviderHttp) -> Self {
        Self {
            sources: Sources {
                #[cfg(feature = "local-service")]
                readers: None,
                provider,
                following: Arc::default(),
                medals: Arc::default(),
            },
            cache: Arc::default(),
        }
    }

    #[cfg(feature = "cloud-service")]
    pub(crate) async fn cloud(&self, input: &Value) -> Result<Value, &'static str> {
        Ok(self.get(query(input)?).await)
    }

    #[cfg(feature = "local-service")]
    pub(crate) async fn http(&self, request: Request, page_port: u16) -> Response {
        match self.check_http(request, page_port).await {
            Ok(input) => response(StatusCode::OK, self.get(input).await),
            Err(failure) => failure.into_response(),
        }
    }

    #[cfg(feature = "local-service")]
    async fn check_http(&self, request: Request, page_port: u16) -> Result<Query, Failure> {
        if request.uri().query().is_some_and(|query| !query.is_empty()) {
            return Err(bad("不支持查询参数"));
        }
        if request.method() != Method::POST {
            return Err(Failure(
                StatusCode::METHOD_NOT_ALLOWED,
                "请提交快查请求".into(),
            ));
        }
        let forbidden = || Failure(StatusCode::FORBIDDEN, "请从主播工作台查询".into());
        let headers = request.headers();
        let allowed = access(headers, page_port, page_port).map_err(|_| forbidden())?;
        if !allowed
            || headers
                .get("sec-fetch-site")
                .is_some_and(|value| value == "cross-site")
            || headers
                .get("x-openvup-request")
                .and_then(|value| value.to_str().ok())
                != Some("1")
        {
            return Err(forbidden());
        }
        let input = object_body(request, allowed, 1024)
            .await
            .map_err(|failure| match failure.0 {
                StatusCode::UNSUPPORTED_MEDIA_TYPE => Failure(failure.0, "需要 JSON".into()),
                StatusCode::BAD_REQUEST if failure.1 == "JSON 格式无效" => bad("JSON 不合法"),
                StatusCode::BAD_REQUEST => bad("快查参数不合法"),
                _ => failure,
            })?;
        query(&input).map_err(bad)
    }

    async fn get(&self, query: Query) -> Value {
        let end = now_ms();
        let (hit, mut watcher) = {
            let mut cache = self.cache.lock().expect("quick look cache");
            let hit = cache.entries.get(&query.key).cloned();
            if !query.refresh
                && hit
                    .as_ref()
                    .is_some_and(|entry| end.saturating_sub(entry.fetched) < CACHE_MS)
            {
                drop(cache);
                return render(&query, hit.as_deref(), end, "ready", None);
            }
            if let Some(watcher) = cache.inflight.get(&query.key) {
                (hit, watcher.subscribe())
            } else {
                if cache
                    .attempts
                    .get(&query.key)
                    .is_some_and(|attempt| end.saturating_sub(*attempt) < COOLDOWN_MS)
                {
                    drop(cache);
                    return render(
                        &query,
                        hit.as_deref(),
                        end,
                        "cooldown",
                        Some("请稍后再刷新"),
                    );
                }
                if cache.inflight.len() >= 4 {
                    drop(cache);
                    return render(
                        &query,
                        hit.as_deref(),
                        end,
                        "busy",
                        Some("其他查询正在进行，请稍后重试"),
                    );
                }
                if cache.attempts.len() >= 512 {
                    if let Some(old) = cache
                        .attempts
                        .iter()
                        .min_by_key(|(_, at)| *at)
                        .map(|(key, _)| key.clone())
                    {
                        cache.attempts.remove(&old);
                    }
                }
                cache.attempts.insert(query.key.clone(), end);
                let (send, receive) = watch::channel(None);
                cache.inflight.insert(query.key.clone(), send);
                let key = query.key.clone();
                let lookup = self.clone();
                tokio::spawn(async move {
                    lookup.update(key).await;
                });
                (hit, receive)
            }
        };
        match watcher
            .wait_for(Option::is_some)
            .await
            .ok()
            .and_then(|value| value.clone())
        {
            Some(Ok(entry)) => render(&query, Some(&entry), end, "ready", None),
            Some(Err(error)) => render(&query, hit.as_deref(), end, "unavailable", Some(&error)),
            None => render(
                &query,
                hit.as_deref(),
                end,
                "unavailable",
                Some("来源暂不可用"),
            ),
        }
    }

    async fn update(&self, key: Key) {
        let result = self.sources.lookup(&key).await.map(|data| {
            Arc::new(Entry {
                fetched: now_ms(),
                data,
            })
        });
        let mut cache = self.cache.lock().expect("quick look cache");
        let send = cache.inflight.remove(&key);
        if let Ok(entry) = &result {
            if cache.entries.len() >= 128 {
                if let Some(old) = cache
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.fetched)
                    .map(|(key, _)| key.clone())
                {
                    cache.entries.remove(&old);
                }
            }
            cache.entries.insert(key, entry.clone());
        }
        if let Some(send) = send {
            send.send_replace(Some(result));
        }
    }
}

fn render(
    query: &Query,
    entry: Option<&Entry>,
    end: u64,
    status: &str,
    message: Option<&str>,
) -> Value {
    let start = end.saturating_sub(query.days * DAY);
    let window = (query.key.part != Part::Following)
        .then(|| json!({"start":start,"end":end,"days":query.days}));
    let mut output = json!({
        "schema":"openvup.quick-look.v1","uid":query.key.uid,"part":query.key.part.label(),
        "window":window,"fetchedAt":entry.map(|entry| entry.fetched),
        "stale":entry.is_some_and(|entry| end.saturating_sub(entry.fetched) >= CACHE_MS),
        "data":null,"status":status,
    });
    let data = entry.map(|entry| match &entry.data {
        Data::History(data) => activity::summarize(data, start, end),
        Data::Other(value) => Ok(value.clone()),
    });
    match data {
        Some(Ok(data)) => output["data"] = data,
        Some(Err(error)) => {
            output["status"] = json!("unavailable");
            output["message"] = json!(error);
            return output;
        }
        None => {}
    }
    if let Some(message) = message {
        output["message"] = json!(message);
    }
    output
}

impl Sources {
    async fn lookup(&self, key: &Key) -> Result<Data, String> {
        let uid = &key.uid;
        let data = match key.part {
            #[cfg(feature = "local-service")]
            Part::CurrentMedals => self
                .readers
                .as_ref()
                .ok_or_else(|| "请通过已授权的浏览器扩展读取当前粉丝牌".to_owned())?
                .medals
                .read(uid.clone())
                .await
                .map_err(|error| error.into_message())?,
            #[cfg(feature = "local-service")]
            Part::ObservedMedals => self
                .readers
                .as_ref()
                .ok_or_else(|| "工作区历史记录暂不可用".to_owned())?
                .history
                .read(uid.clone())
                .await
                .map_err(|error| error.into_message())?,
            #[cfg(not(feature = "local-service"))]
            Part::CurrentMedals | Part::ObservedMedals => return Err("来源暂不可用".into()),
            Part::History => {
                let path = format!("/api/v3/users/{uid}/bootstrap");
                let reply = self
                    .provider
                    .get(
                        "https://api.ukamnads.icu",
                        &path,
                        &[("page", "1"), ("pageSize", "10"), ("hideOnlyEnter", "true")],
                        SOURCE_TIMEOUT,
                        8 * 1024 * 1024,
                    )
                    .await
                    .map_err(history_error)?;
                return activity::history(&reply, uid)
                    .map(Data::History)
                    .map_err(str::to_owned);
            }
            Part::ArchiveMedals => self.fetch_archive(uid).await?,
            Part::Following => self.fetch_following(uid).await?,
        };
        Ok(Data::Other(data))
    }

    async fn fetch_archive(&self, uid: &str) -> Result<Value, String> {
        if let Some(blocked) = active_block(&self.medals) {
            return Err(format!(
                "第三方收录暂不可用（HTTP {}），暂停请求至 {}",
                blocked.http.as_u16(),
                cst(blocked.until)
            ));
        }
        let result = self
            .provider
            .get(
                "https://api.vtb.cat",
                "/medals",
                &[("mid", uid)],
                SOURCE_TIMEOUT,
                1024 * 1024,
            )
            .await;
        match result {
            Ok(data) => activity::archived_medals(&data, now_ms()).map_err(str::to_owned),
            Err(Error::Status { status, .. }) => {
                block(&self.medals, status, false);
                Err(format!("第三方收录返回 HTTP {}", status.as_u16()))
            }
            Err(Error::Timeout) => Err("来源响应超时".into()),
            Err(Error::TooLarge) => Err("第三方牌子超过读取上限".into()),
            Err(Error::Invalid) => Err("第三方收录返回格式不正确".into()),
            Err(Error::Unavailable) => Err("第三方收录暂时连接失败".into()),
        }
    }

    async fn fetch_following(&self, uid: &str) -> Result<Value, String> {
        if let Some(blocked) = active_block(&self.following) {
            let issue = if blocked.challenge {
                "来源要求浏览器验证，本机直连暂不可用"
            } else if blocked.http == StatusCode::TOO_MANY_REQUESTS {
                "公开关注来源正在限流"
            } else {
                "公开关注来源拒绝了本机请求"
            };
            return Err(format!(
                "{issue}（HTTP {}），暂停请求至 {}",
                blocked.http.as_u16(),
                cst(blocked.until)
            ));
        }
        let path = format!("/bilibili/following-v2/{uid}");
        let result = self
            .provider
            .get(
                "https://workers.vrp.moe",
                &path,
                &[("history", "1"), ("enrich", "1")],
                SOURCE_TIMEOUT,
                2 * 1024 * 1024,
            )
            .await;
        match result {
            Ok(data) => activity::following(&data, now_ms()).map_err(str::to_owned),
            Err(Error::Status { status, challenge }) => {
                block(
                    &self.following,
                    status,
                    status == StatusCode::FORBIDDEN && challenge,
                );
                match status {
                    StatusCode::FORBIDDEN if challenge => Err(
                        "来源要求浏览器验证（HTTP 403），本机直连暂不可用，请打开来源页查看。"
                            .into(),
                    ),
                    StatusCode::TOO_MANY_REQUESTS => {
                        Err("公开关注来源正在限流（HTTP 429），请稍后再试。".into())
                    }
                    _ => Err(format!("公开关注来源返回 HTTP {}", status.as_u16())),
                }
            }
            Err(Error::Timeout) => Err("来源响应超时".into()),
            Err(Error::TooLarge) => Err("公开关注响应超过读取上限".into()),
            Err(Error::Invalid) => Err("公开关注来源返回格式不正确".into()),
            Err(Error::Unavailable) => Err("公开关注来源暂时连接失败".into()),
        }
    }
}

fn history_error(error: Error) -> String {
    match error {
        Error::Status { status, .. } => format!("来源返回 HTTP {}", status.as_u16()),
        Error::Timeout => "来源响应超时".into(),
        Error::TooLarge => "来源数据超过读取上限".into(),
        Error::Invalid => "来源返回格式不正确".into(),
        Error::Unavailable => "来源暂不可用".into(),
    }
}

fn active_block(state: &Mutex<Option<Blocked>>) -> Option<Blocked> {
    state
        .lock()
        .expect("source cooldown")
        .filter(|blocked| now_ms() < blocked.until)
}

fn block(state: &Mutex<Option<Blocked>>, http: StatusCode, challenge: bool) {
    if matches!(http, StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS) {
        *state.lock().expect("source cooldown") = Some(Blocked {
            until: now_ms() + SOURCE_COOLDOWN_MS,
            http,
            challenge,
        });
    }
}

fn cst(time: u64) -> String {
    let seconds = (time / 1000 + 8 * 3600) % (24 * 3600);
    format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}
