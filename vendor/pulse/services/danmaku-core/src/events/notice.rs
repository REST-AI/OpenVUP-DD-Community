use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::{
    array, coalesce, entry, field, nonempty, strict_integer, strict_text, text, timestamp, truthy,
    valid_uid, BusinessEvent, Message, MessageContent, Timed, MAX_SAFE_INTEGER,
};

static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());

fn visible(value: &Value, max: usize) -> String {
    TAG.replace_all(strict_text(value, max), "").into_owned()
}

fn id(value: &Value) -> Option<String> {
    let id = text(value, 24);
    valid_uid(&id).map(str::to_owned)
}

fn integer(value: &Value) -> Option<u64> {
    strict_integer(value, MAX_SAFE_INTEGER)
}

fn money(value: &Value) -> String {
    let Some(value) = integer(value) else {
        return String::new();
    };
    let cents = (value + 5) / 10;
    let base = (cents / 100).to_string();
    let mut display = String::from("¥");
    for (index, ch) in base.chars().enumerate() {
        if index != 0 && (base.len() - index).is_multiple_of(3) {
            display.push(',');
        }
        display.push(ch);
    }
    match cents % 100 {
        0 => display,
        fraction if fraction % 10 == 0 => format!("{display}.{}", fraction / 10),
        fraction => format!("{display}.{fraction:02}"),
    }
}

pub fn notice_fields(raw: &Value) -> Option<Value> {
    let category = field(raw, "category").as_str()?;
    if !matches!(
        category,
        "red-envelope" | "lottery" | "moderation" | "room" | "live"
    ) {
        return None;
    }
    let title = nonempty(visible(field(raw, "title"), 80))?;
    let mut value = json!({ "category": category, "title": title, "detail": visible(field(raw, "detail"), 1000) });
    if let Some(event_id) = id(field(raw, "eventId")) {
        value["eventId"] = json!(event_id);
    }
    if let Some(total) = integer(field(raw, "total")) {
        value["total"] = json!(total);
    }
    if let Some(winners) = field(raw, "winners").as_array() {
        value["winners"] = json!(winners.iter().take(100).filter_map(|user| {
            let name = nonempty(visible(field(user, "name"), 64))?;
            Some(json!({ "uid": id(field(user, "uid")), "name": name, "award": visible(field(user, "award"), 80) }))
        }).collect::<Vec<_>>());
    }
    Some(value)
}

pub(super) fn normalize_notice(raw: &Value, received_ms: u64) -> Option<BusinessEvent> {
    let d = field(raw, "data");
    let mut category = "room";
    let cmd = raw.get("cmd")?.as_str()?;
    let event_id = id(coalesce(field(d, "lot_id"), field(d, "id")));
    let mut user = json!({ "uid": "0", "name": "直播间", "role": null, "guard": 0 });
    let mut winners = None;
    let mut total = None;
    let mut detail = String::new();
    let title = match cmd {
        "POPULARITY_RED_POCKET_START" => {
            category = "red-envelope";
            user["uid"] = json!(id(field(d, "sender_uid")).as_deref().unwrap_or("0"));
            user["name"] = json!(
                nonempty(visible(field(d, "sender_name"), 64)).unwrap_or_else(|| "红包".into())
            );
            let awards: Vec<_> = array(field(d, "awards"))
                .iter()
                .take(20)
                .map(|award| {
                    with_count(
                        visible(field(award, "gift_name"), 64),
                        integer(field(award, "num")),
                    )
                })
                .collect();
            detail = join(
                [
                    money(field(d, "total_price")),
                    visible(field(d, "danmu"), 300),
                    join(awards, " · "),
                ],
                " · ",
            );
            "送了红包"
        }
        "POPULARITY_RED_POCKET_WINNER_LIST" => {
            category = "red-envelope";
            total = integer(field(d, "total_num"));
            winners = Some(array(field(d, "winner_info")).iter().take(100).map(|winner| {
                if let Some(row) = winner.as_array() {
                    let award = award_at(field(d, "awards"), entry(row, 3));
                    json!({
                        "uid": id(entry(row, 0)), "name": visible(entry(row, 1), 64),
                        "award": visible(field(award, "award_name"), 80),
                    })
                } else {
                    json!({
                        "uid": id(field(winner, "uid")),
                        "name": visible(coalesce(field(winner, "name"), field(winner, "uname")), 64),
                        "award": visible(field(winner, "award_name"), 80),
                    })
                }
            }).collect::<Vec<_>>());
            "红包中奖名单"
        }
        "ANCHOR_LOT_START" | "ANCHOR_LOT_AWARD" | "ANCHOR_LOT_END" => {
            category = "lottery";
            let prize = visible(field(d, "award_name"), 80);
            let count = integer(field(d, "award_num"));
            let mut entry = String::new();
            if truthy(field(d, "gift_id")) {
                entry = with_count(
                    format!("需投喂 {}", visible(field(d, "gift_name"), 64)),
                    integer(field(d, "gift_num")),
                );
                if let Some(price) = nonempty(money(field(d, "gift_price"))) {
                    entry.push_str(&format!("（单价 {price}）"));
                }
            }
            detail = join(
                [
                    with_count(prize.clone(), count),
                    visible(field(d, "danmu"), 300),
                    visible(field(d, "require_text"), 300),
                    entry,
                ],
                " · ",
            );
            if let Some(users) = field(d, "award_users").as_array() {
                total = count;
                winners = Some(users.iter().take(100).map(|winner| json!({
                    "uid": id(field(winner, "uid")), "name": visible(field(winner, "uname"), 64), "award": prize,
                })).collect());
            }
            match cmd {
                "ANCHOR_LOT_START" => "天选时刻",
                "ANCHOR_LOT_AWARD" => "天选中奖名单",
                _ => "天选已结束",
            }
        }
        "ROOM_BLOCK_MSG" => {
            category = "moderation";
            detail = nonempty(visible(
                coalesce(field(d, "uname"), field(raw, "uname")),
                64,
            ))
            .unwrap_or_else(|| {
                id(coalesce(field(d, "uid"), field(raw, "uid")))
                    .map_or_else(|| "用户身份未提供".into(), |id| format!("UID {id}"))
            });
            "用户被禁言"
        }
        "ROOM_SILENT_ON" | "ROOM_SILENT_OFF" => {
            category = "moderation";
            if cmd == "ROOM_SILENT_OFF" {
                "房间禁言已关闭"
            } else {
                let level = integer(field(d, "level"));
                detail = match (field(d, "type").as_str(), level) {
                    (Some("member"), _) => "全体成员".into(),
                    (Some("medal"), Some(level)) => format!("粉丝勋章 {level} 级以下"),
                    (Some("level"), Some(level)) => format!("用户等级 {level} 级以下"),
                    _ => "限制条件未提供".into(),
                };
                "房间禁言已开启"
            }
        }
        "ROOM_CHANGE" => {
            let area = join(
                [
                    visible(field(d, "parent_area_name"), 64),
                    visible(field(d, "area_name"), 64),
                ],
                " · ",
            );
            detail = nonempty(join([visible(field(d, "title"), 300), area], "\n"))?;
            "直播间信息更新"
        }
        "WARNING" | "CUT_OFF" => {
            detail = visible(
                coalesce(
                    field(raw, "msg"),
                    coalesce(field(d, "msg"), field(d, "message")),
                ),
                500,
            );
            if cmd == "WARNING" {
                "直播间警告"
            } else {
                "直播已被切断"
            }
        }
        "LIVE" | "PREPARING" => {
            category = "live";
            if cmd == "LIVE" {
                "开播了"
            } else {
                "下播了"
            }
        }
        _ => return None,
    };
    let message = if detail.is_empty() {
        title.to_owned()
    } else {
        format!("{title}：{detail}")
    };
    let part = if detail.is_empty() { title } else { &detail };
    let notice = notice_fields(&json!({
        "category": category, "title": title, "detail": detail, "eventId": event_id,
        "winners": winners, "total": total,
    }));
    Some(BusinessEvent::Message(Timed {
        data: Message {
            user,
            text: message,
            parts: vec![json!({ "t": "text", "v": part })],
            content: MessageContent::Notice {
                notice,
                amount_fen: (),
            },
        },
        time: timestamp(
            coalesce(
                field(d, "timestamp"),
                coalesce(field(d, "current_time"), field(raw, "timestamp")),
            ),
            1000,
            received_ms,
        ),
    }))
}

fn award_at<'a>(awards: &'a Value, selector: &Value) -> &'a Value {
    if !(selector.is_number() || selector.is_string()) {
        return &Value::Null;
    }
    let key = super::javascript_text(selector, usize::MAX);
    if let Some(awards) = awards.as_array() {
        let canonical_index = matches!(key.as_ref(), "0") || valid_uid(&key).is_some();
        if let Some(index) = canonical_index.then(|| key.parse::<usize>().ok()).flatten() {
            return entry(awards, index);
        }
        return &Value::Null;
    }
    field(awards, &key)
}

fn with_count(mut title: String, count: Option<u64>) -> String {
    if let Some(count) = count {
        title.push_str(&format!(" ×{count}"));
    }
    title
}

fn join(values: impl IntoIterator<Item = String>, separator: &str) -> String {
    values
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(separator)
}
