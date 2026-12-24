use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::events::{strict_integer, truncate, MAX_SAFE_INTEGER};

use crate::public_subject;

pub(crate) const DAY: u64 = 86_400_000;
const CST: u64 = 8 * 3_600_000;
const FIRST_DATE: u64 = 946_684_800_000;
const LAST_DATE: u64 = 4_102_444_800_000;
const TYPES: [&str; 4] = ["message", "gift", "guard", "sc"];
const BAD_FOLLOWING: &str = "公开关注来源字段已变化，暂时无法读取";
const BAD_MEDAL: &str = "第三方牌子条目字段已变化";

static HISTORY_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").expect("history id")
});
static ISO_TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})$").expect("following source time")
});

pub(crate) struct History {
    sessions: Vec<Session>,
    pub total: u64,
    pub has_more: bool,
}

struct Session {
    id: String,
    host: String,
    name: String,
    events: Vec<Seen>,
}

struct Seen {
    at: u64,
    kind: usize,
    amount: Option<u64>,
}

#[derive(Default)]
struct Host {
    name: String,
    days: HashSet<u64>,
    sessions: usize,
    counts: [u64; 4],
    last_at: u64,
    amount: u64,
    unknown: u64,
}

fn time(value: &Value) -> Option<u64> {
    strict_integer(value, LAST_DATE - 1).filter(|at| *at > FIRST_DATE)
}

fn text(value: &Value, max: usize) -> &str {
    truncate(value.as_str().unwrap_or_default(), max)
}

pub(crate) fn history(payload: &Value, target: &str) -> Result<History, &'static str> {
    const PAGE: &str = "历史分页字段已变化";
    const SESSION: &str = "历史场次字段已变化";
    let data = &payload["data"]["history"];
    if strict_integer(&payload["code"], 200) != Some(200) {
        return Err("来源暂不可用或需要验证");
    }
    let has_more = data["hasMore"].as_bool().ok_or(PAGE)?;
    let total = strict_integer(&data["total"], MAX_SAFE_INTEGER).ok_or(PAGE)?;
    let items = data["items"]
        .as_array()
        .filter(|items| items.len() <= 10)
        .ok_or(PAGE)?;
    if strict_integer(&data["page"], 1) != Some(1)
        || strict_integer(&data["pageSize"], 10) != Some(10)
    {
        return Err(PAGE);
    }
    let mut rows = 0;
    let mut sessions = Vec::new();
    for item in items {
        let live = &item["live"];
        let channel = &item["channel"];
        let block = &item["danmakus"];
        let id = live["liveId"]
            .as_str()
            .filter(|id| HISTORY_ID.is_match(id))
            .ok_or(SESSION)?;
        let host = public_subject(&channel["uId"]).ok_or(SESSION)?;
        let name = text(&channel["uName"], 160);
        if time(&live["startDate"]).is_none() {
            return Err(SESSION);
        }
        let actors = block["actors"].as_array().ok_or(SESSION)?;
        let records = block["records"].as_array().ok_or(SESSION)?;
        rows += records.len();
        if rows > 100_000 || actors.len() > 100_000 {
            return Err("历史事件超过读取上限");
        }
        let mut events = Vec::new();
        for record in records {
            let kind = strict_integer(&record["type"], 3).map(|kind| kind as usize);
            if kind.is_none() && !matches!(record["type"].as_str(), Some("0" | "1" | "2" | "3")) {
                continue;
            }
            let actor = strict_integer(&record["actorId"], 100_000)
                .and_then(|index| actors.get(index as usize))
                .ok_or("历史账号索引不正确")?;
            let uid = public_subject(&actor["uid"]).ok_or("需要有效的 B 站数字 UID")?;
            if uid != target {
                continue;
            }
            let kind = kind.ok_or("历史事件类型已变化")?;
            let at = time(&record["ts"]).ok_or("历史时间字段已变化")?;
            let payload_kind = strict_integer(&record["payloadKind"], 5);
            let matches = match kind {
                0 => matches!(payload_kind, Some(1 | 2)),
                1 => payload_kind == Some(3),
                2 => payload_kind == Some(4),
                _ => payload_kind == Some(5),
            };
            if !matches {
                return Err("历史事件类型已变化");
            }
            let amount = (kind != 0)
                .then(|| {
                    record["payload"]["price"]
                        .as_f64()
                        .filter(|amount| *amount >= 0.0)
                        .map(|amount| (amount * 100.0).round())
                        .filter(|amount| *amount <= MAX_SAFE_INTEGER as f64)
                        .map(|amount| amount as u64)
                })
                .flatten();
            events.push(Seen { at, kind, amount });
        }
        sessions.push(Session {
            id: id.to_owned(),
            host,
            name: name.to_owned(),
            events,
        });
    }
    Ok(History {
        sessions,
        total,
        has_more,
    })
}

pub(crate) fn summarize(history: &History, start: u64, end: u64) -> Result<Value, &'static str> {
    let mut hosts: HashMap<&str, Host> = HashMap::new();
    let mut seen = HashSet::new();
    let (mut events, mut known, mut unknown, mut amount, mut paid, mut free) =
        (0, 0, 0, 0_u64, 0, 0);
    for session in &history.sessions {
        if !seen.insert(session.id.as_str()) {
            continue;
        }
        let mut visited = false;
        for event in session
            .events
            .iter()
            .filter(|event| (start..end).contains(&event.at))
        {
            let host = hosts.entry(&session.host).or_insert_with(|| Host {
                name: session.name.clone(),
                ..Host::default()
            });
            if !visited {
                host.sessions += 1;
                visited = true;
            }
            host.days.insert((event.at + CST) / DAY);
            host.last_at = host.last_at.max(event.at);
            host.counts[event.kind] += 1;
            events += 1;
            if event.kind != 0 {
                if let Some(value) = event.amount {
                    amount = amount
                        .checked_add(value)
                        .filter(|value| *value <= MAX_SAFE_INTEGER)
                        .ok_or("金额合计超过安全范围")?;
                    host.amount += value;
                    known += 1;
                    if value > 0 {
                        paid += 1;
                    } else {
                        free += 1;
                    }
                } else {
                    host.unknown += 1;
                    unknown += 1;
                }
            }
        }
    }
    let mut hosts: Vec<_> = hosts.into_iter().collect();
    hosts.sort_by(|(uid_a, a), (uid_b, b)| {
        b.days
            .len()
            .cmp(&a.days.len())
            .then(b.sessions.cmp(&a.sessions))
            .then(b.last_at.cmp(&a.last_at))
            .then(uid_a.cmp(uid_b))
    });
    let hosts: Vec<_> = hosts.into_iter().map(|(uid, host)| {
        let counts = TYPES.into_iter().zip(host.counts).map(|(kind, n)| (kind.to_owned(), json!(n)))
            .collect::<serde_json::Map<_, _>>();
        json!({
            "hostKey":format!("bilibili:uid:{uid}"), "hostUid":uid,"hostName":host.name,
            "days":host.days.len(),"sessions":host.sessions,"events":host.counts.iter().sum::<u64>(),
            "lastAt":host.last_at,"counts":counts,"knownAmountFen":host.amount,"unknownAmountEvents":host.unknown,
        })
    }).collect();
    Ok(json!({
        "events":events,"knownAmountFen":(known > 0).then_some(amount),"knownAmountEvents":known,
        "unknownAmountEvents":unknown,"paidEvents":paid,"freeEvents":free,"hosts":hosts,
        "partial":history.has_more,"source":"danmakus-history","scannedSessions":history.sessions.len(),
        "totalSessions":history.total,
    }))
}

pub(crate) fn archived_medals(data: &Value, fetched: u64) -> Result<Value, &'static str> {
    if data.get("items").is_some_and(Value::is_null) {
        return Err("第三方未返回可用牌子列表，数量未知");
    }
    let list = data["list"]
        .as_array()
        .filter(|list| list.len() <= 1000)
        .ok_or("第三方牌子字段已变化")?;
    let mut items = Vec::new();
    for row in list {
        let name = row["MedalName"]
            .as_str()
            .filter(|name| !name.is_empty() && name.encode_utf16().count() <= 40)
            .ok_or(BAD_MEDAL)?;
        let host = row["Liver"]
            .as_str()
            .filter(|name| name.encode_utf16().count() <= 160)
            .ok_or(BAD_MEDAL)?;
        let uid = public_subject(&row["LiverID"]).ok_or(BAD_MEDAL)?;
        let level = strict_integer(&row["Level"], 999).ok_or(BAD_MEDAL)?;
        items.push(json!({
            "hostUid":uid,"hostName":host,"name":name,"level":level,"firstObservedAt":null,"lastObservedAt":null,
        }));
    }
    Ok(json!({"source":"vtb-cat","fetchedAt":fetched,"items":items,"complete":false}))
}

#[derive(Default)]
struct Relation<'a> {
    name: &'a str,
    state: &'static str,
    end: Option<u64>,
    include: bool,
}

fn following_time(value: &Value, fetched: u64) -> Option<u64> {
    let at = if let Some(value) = value.as_str().filter(|value| ISO_TIME.is_match(value)) {
        let offset = OffsetDateTime::parse(value, &Rfc3339).ok()?;
        u64::try_from(offset.unix_timestamp_nanos() / 1_000_000).ok()?
    } else {
        strict_integer(value, MAX_SAFE_INTEGER)?
    };
    (at <= fetched && (FIRST_DATE..LAST_DATE).contains(&at)).then_some(at)
}

pub(crate) fn following(payload: &Value, fetched: u64) -> Result<Value, &'static str> {
    let evidence = &payload["laplace"];
    if strict_integer(&payload["code"], 0) != Some(0) || !evidence.is_object() {
        return Err(BAD_FOLLOWING);
    }
    let users = evidence["users"].as_array().ok_or(BAD_FOLLOWING)?;
    let unfollowed = evidence["unfollowed"].as_array().ok_or(BAD_FOLLOWING)?;
    if users.len() + unfollowed.len() > 10_000 {
        return Err("公开关注记录超过读取上限");
    }
    let stale = &evidence["stale"];
    if !stale.is_null() && !stale.is_object() {
        return Err(BAD_FOLLOWING);
    }
    let mut records: HashMap<String, Relation<'_>> = HashMap::new();
    for row in users {
        let uid = public_subject(&row["uid"]).ok_or(BAD_FOLLOWING)?;
        let relation = strict_integer(&row["relation"], MAX_SAFE_INTEGER).ok_or(BAD_FOLLOWING)?;
        let name = &row["username"];
        let name = if name.is_null() {
            ""
        } else {
            name.as_str()
                .filter(|name| name.encode_utf16().count() <= 160)
                .ok_or(BAD_FOLLOWING)?
        };
        let state = if matches!(relation, 2 | 6) {
            "following"
        } else {
            "unknown"
        };
        records
            .entry(uid)
            .and_modify(|old| {
                if old.name.is_empty()
                    || !name.is_empty() && name.encode_utf16().cmp(old.name.encode_utf16()).is_lt()
                {
                    old.name = name;
                }
                if old.state != state {
                    old.state = "unknown";
                }
                old.include |= relation != 0;
            })
            .or_insert(Relation {
                name,
                state,
                end: None,
                include: relation != 0,
            });
    }
    for row in unfollowed {
        let uid = public_subject(&row["uid"]).ok_or(BAD_FOLLOWING)?;
        let at = following_time(&row["unfollowedAt"], fetched);
        let old = records.entry(uid).or_default();
        old.end = if old.state == "unfollowed" && old.end != at {
            None
        } else {
            at
        };
        old.state = "unfollowed";
        old.include = true;
    }
    let mut items: Vec<_> = records
        .into_iter()
        .filter(|(_, relation)| relation.include)
        .collect();
    items.sort_by(|(a, _), (b, _)| a.len().cmp(&b.len()).then(a.cmp(b)));
    let items: Vec<_> = items
        .into_iter()
        .map(|(uid, row)| {
            json!({
                "uid":uid,"name":row.name,"relation":row.state,"unfollowedAt":row.end,
            })
        })
        .collect();
    let updated = stale["lastFetchedAt"]
        .is_number()
        .then(|| following_time(&stale["lastFetchedAt"], fetched))
        .flatten();
    Ok(json!({
        "source":"laplace-cherrynova","fetchedAt":fetched,"sourceUpdatedAt":updated,
        "sourceStale":!stale.is_null(),"complete":false,"items":items,
    }))
}
