//! Normalize only the fields the desktop panels and the final quote check need.
//! Amounts used for settlement stay in integer gold. 100 gold = 1 电池 = ¥0.10.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const INVALID_GIFT: &str = "B 站礼物目录格式异常，请刷新。";
const INVALID_SC: &str = "B 站醒目留言档位格式异常，请刷新。";
const JS_SAFE: u64 = (1 << 53) - 1;

fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        let s = value.as_str()?;
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    })
}

fn positive(value: &Value) -> Option<u64> {
    number(value).filter(|n| *n > 0)
}

fn flag(value: &Value) -> bool {
    value == true || number(value) == Some(1)
}

fn off(value: &Value) -> bool {
    value == false || number(value) == Some(0)
}

fn text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
}

fn context(
    room: &str,
    uid: &str,
    info: &Value,
    wallet: Option<&Value>,
    now: u64,
) -> Result<Value, String> {
    if !flag(&info["live_status"]) {
        return Err("直播间未开播，请重新选择消费目标。".into());
    }
    let canonical = positive(&info["room_id"]).ok_or("无法确认直播间。")?;
    let anchor = positive(&info["uid"]).ok_or("无法确认收件主播。")?;
    let gold = wallet
        .filter(|_| !uid.is_empty())
        .and_then(|w| number(&w["gold"]))
        .filter(|g| *g <= JS_SAFE);
    let mut data = json!({
        "mode": "bridge", "roomId": room, "accountUid": uid,
        "canonicalRoomId": canonical.to_string(), "anchorUid": anchor.to_string(),
        "gold": gold, "fetchedAt": now,
    });
    if uid.is_empty() {
        data["sendDisabledReason"] = json!("请登录本机 B 站账号后再消费。");
    }
    Ok(data)
}

// The token is compared with a freshly read quote, never used as a credential.
// Leave out fetch timestamps and CDN URLs: their rotation does not affect the offer.
fn quote(ctx: &Value, offer: &Value) -> Value {
    Value::String(
        json!([
            ctx["accountUid"],
            ctx["canonicalRoomId"],
            ctx["anchorUid"],
            ctx["gold"],
            ctx["goodsId"],
            offer["id"],
            offer["name"],
            offer["category"],
            offer["platformGiftId"],
            offer["priceGold"],
            offer["unitLabel"],
            offer["maxQuantity"],
            offer["allowCustomQuantity"],
            offer["quickQuantities"],
            offer["bagStock"],
            offer["bagExpiresAt"],
            offer["bagScopeLabel"],
            offer["level"],
            offer["amount"],
            offer["durationSec"],
            offer["maxLength"],
            offer["unavailableReason"]
        ])
        .to_string(),
    )
}

fn rows(value: &Value) -> Result<&[Value], String> {
    if value.is_null() {
        return Ok(&[]);
    }
    value
        .as_array()
        .filter(|list| list.iter().all(Value::is_object))
        .map(Vec::as_slice)
        .ok_or_else(|| INVALID_GIFT.into())
}

type Configs = BTreeMap<u64, Value>;

fn overlay(base: &mut Value, row: &Value) {
    if let (Some(base), Some(row)) = (base.as_object_mut(), row.as_object()) {
        base.extend(row.clone());
    }
}

fn add_configs(configs: &mut Configs, data: &Value) -> Result<(), String> {
    for row in rows(data.get("list").unwrap_or(data))? {
        let id = positive(&row["id"])
            .or_else(|| positive(&row["gift_id"]))
            .ok_or(INVALID_GIFT)?;
        overlay(configs.entry(id).or_insert_with(|| json!({})), row);
    }
    Ok(())
}

fn icon(row: &Value) -> Option<String> {
    ["img_basic", "img_dynamic", "gif"]
        .into_iter()
        .find_map(|field| {
            let raw = row[field].as_str()?;
            let mut url = tauri::Url::parse(&format!(
                "https://{}",
                raw.strip_prefix("https://")
                    .or_else(|| raw.strip_prefix("http://"))
                    .or_else(|| raw.strip_prefix("//"))?
            ))
            .ok()?;
            if !url.host_str()?.ends_with(".hdslb.com")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.port().is_some()
            {
                return None;
            }
            url.set_fragment(None);
            Some(url.into())
        })
}

fn quantity(row: &Value, room_limit: Option<u64>, stock: Option<u64>) -> (u64, bool, Vec<u64>) {
    let cap = [room_limit, positive(&row["max_send_limit"]), stock]
        .into_iter()
        .flatten()
        .min();
    let mut preset = BTreeSet::new();
    let mut push = |n: u64| {
        if n > 0 && n <= cap.unwrap_or(JS_SAFE) {
            preset.insert(n);
        }
    };
    match &row["count_map"] {
        Value::Array(list) => {
            for value in list {
                if let Some(n) = number(value.get("num").unwrap_or(value)) {
                    push(n);
                }
            }
        }
        Value::Object(map) => {
            for key in map.keys() {
                if let Ok(n) = key.parse() {
                    push(n);
                }
            }
        }
        _ => {}
    }
    let custom = flag(&row["diy_count_map"]) && cap.is_some();
    if preset.is_empty() && (custom || stock == Some(1)) && cap != Some(0) {
        preset.insert(1);
    }
    let max = cap.or_else(|| preset.last().copied()).unwrap_or(0);
    (max, custom, preset.into_iter().collect())
}

// These PC flows may replace the room, the recipient, or the billing
// business. Do not submit a normal Live gift to the apparent anchor.
pub(super) fn special_recipient(info: &Value, detail: &Value) -> bool {
    let team = &detail["anchor_team"];
    flag(&info["is_studio"])
        || positive(&info["official_room_id"]).is_some()
        || positive(&info["official_room_info"]["official_type"]).is_some()
        || positive(&info["official_room_info"]["official_room_id"]).is_some()
        || detail["universal_interact_info_v2"]["business_label"] == "multi_voice"
        || [&info["all_special_types"], &detail["all_special_types"]]
            .iter()
            .any(|v| {
                v.as_array()
                    .is_some_and(|types| types.iter().any(|t| number(t) == Some(208)))
            })
        || number(&info["special_type"]) == Some(208)
        || positive(&team["team_id"]).is_some()
        || team.as_object().is_some_and(|fields| {
            fields
                .values()
                .any(|v| v.as_array().is_some_and(|items| !items.is_empty()))
        })
}

fn gift_restriction<'a>(ctx: &Value, row: &'a Value, id: u64, bag: bool) -> Option<&'a str> {
    if !bag && ctx["accountUid"] == ctx["anchorUid"] {
        return Some("无法向自己赠送付费礼物。");
    }
    let special = &row["special"];
    let scene = &row["gift_scene"];
    if !row["is_locked"].is_null() && !off(&row["is_locked"]) {
        return Some(text(&row["locked_text"]).unwrap_or("当前批次已锁定。"));
    }
    if !special.is_null() && (!special.is_object() || !flag(&special["is_use"])) {
        return Some(text(&special["tips"]).unwrap_or("当前账号尚未解锁。"));
    }
    if ["perm", "is_use"]
        .iter()
        .any(|k| !row[*k].is_null() && !flag(&row[*k]))
    {
        return Some("当前账号没有赠送权限。");
    }
    if !scene.is_null()
        && (!scene.is_object()
            || scene["pay_type"] != "send_gift"
            || !matches!(scene["scene"].as_str(), Some("default_gift" | ""))
            || flag(&scene["hide_price"]))
    {
        return Some("本礼物使用特殊购买流程，请前往 B 站。");
    }
    let ordinary = |v: &Value| v.is_null() || off(v);
    let light = matches!(id, 31164 | 34001) && number(&special["special_type"]) == Some(3);
    if !ordinary(&row["type"])
        || !ordinary(&row["interactive_pay"])
        || (!ordinary(&special["special_type"]) && !light)
        || (!ordinary(&row["gift_type"]) && (bag || number(&row["gift_type"]) != Some(6)))
    {
        return Some("暂不支持此特殊礼物，请前往 B 站。");
    }
    if !bag && row["coin_type"] != "gold" {
        return Some("暂不支持此支付方式。");
    }
    for (key, expected) in [
        ("bind_roomid", "canonicalRoomId"),
        ("room_id", "canonicalRoomId"),
        ("bind_ruid", "anchorUid"),
    ] {
        if !ordinary(&row[key]) && positive(&row[key]) != positive(&ctx[expected]) {
            return Some("仅限指定直播间或主播。");
        }
    }
    if bag
        && !ordinary(&row["rule"])
        && row["rule"] != ""
        && row["rule"] != json!({})
        && row["rule"] != json!([])
    {
        return Some("此批次有额外使用规则，请前往 B 站。");
    }
    None
}

struct Catalog {
    configs: Configs,
    discounts: BTreeMap<u64, u64>,
    limit: Option<u64>,
}

impl Catalog {
    fn item(
        &self,
        ctx: &Value,
        reference: &Value,
        group: &str,
        batch: Option<u64>,
    ) -> Result<Value, String> {
        let id = positive(&reference["gift_id"])
            .or_else(|| positive(&reference["id"]))
            .ok_or(INVALID_GIFT)?;
        let mut row = self.configs.get(&id).cloned().unwrap_or_else(|| json!({}));
        overlay(&mut row, reference);
        let bag = batch.is_some();
        let blind = !bag && number(&row["gift_type"]) == Some(6);
        let stock = batch
            .and_then(|_| number(row.get("gift_num").unwrap_or(&row["num"])))
            .filter(|stock| *stock <= JS_SAFE);
        let (max, custom, preset) = quantity(&row, self.limit, stock);
        let mut reason = gift_restriction(ctx, &row, id, bag);
        let base = number(&row["price"]).filter(|p| *p <= JS_SAFE);
        let price = if bag {
            base
        } else {
            match self.discounts.get(&id) {
                None | Some(0) => base,
                Some(p) => base.filter(|b| p <= b).map(|_| *p),
            }
        };
        let name = text(&row["alias"])
            .or_else(|| text(&row["gift_name"]))
            .or_else(|| text(&row["name"]));
        if name.is_none() || price.is_none() || (!bag && price == Some(0)) {
            reason.get_or_insert("商品名称或报价无法确认，请前往 B 站。");
        }
        if bag && stock.is_none() {
            reason.get_or_insert("无法确认此批次的库存。");
        }
        if (!row["max_send_limit"].is_null() && number(&row["max_send_limit"]).is_none())
            || max > JS_SAFE
            || max == 0
            || preset.is_empty()
        {
            reason.get_or_insert("当前没有可用的赠送数量。");
        }
        let gold = row["coin_type"] == "gold";
        let mut item = json!({
            "id": batch.map_or_else(|| id.to_string(), |b| format!("bag:{b}")),
            "platformGiftId": id.to_string(), "name": name.unwrap_or("未知礼物"),
            "category": if bag {"bag"} else if blind {"blindbox"} else {"catalog"},
            "categoryLabel": group, "priceGold": price,
            "unitPrice": if bag {0.0} else if gold {price.unwrap_or(0) as f64 / 100.0} else {price.unwrap_or(0) as f64},
            "unitLabel": if bag {"背包"} else if price.is_none() {"价格未知"} else if gold {"电池"}
                else if row["coin_type"] == "silver" {"银瓜子"} else {"单位未知"},
            "glyph": "box", "allowCustomQuantity": custom, "quickQuantities": preset, "maxQuantity": max,
        });
        if let Some(url) = icon(&row) {
            item["iconUrl"] = json!(url);
        }
        if gold && !bag {
            item["cnyPerUnit"] = json!(0.1);
        }
        if blind && price.is_some() && gold {
            item["blindboxNote"] = json!(format!(
                "实付 {} 电池/个，奖品面值以开箱结果为准。",
                item["unitPrice"]
            ));
        }
        if let Some(batch) = batch {
            item["bagBatchId"] = json!(batch.to_string());
            item["bagStock"] = json!(stock);
            let scope = text(&row["bind_room_text"]).unwrap_or_else(|| {
                if positive(&row["bind_roomid"]).is_some() || positive(&row["bind_ruid"]).is_some()
                {
                    "仅限指定直播间或主播"
                } else {
                    "平台未标明使用范围"
                }
            });
            item["bagScopeLabel"] = json!(scope.replace("<%", "").replace("%>", ""));
            match number(row.get("expire_at").unwrap_or(&row["expire_time"]))
                .and_then(|v| v.checked_mul(1000))
            {
                Some(0) => item["bagExpiresLabel"] = json!("长期有效"),
                Some(expiry) if expiry <= JS_SAFE => {
                    item["bagExpiresAt"] = json!(expiry);
                    if expiry <= number(&ctx["fetchedAt"]).unwrap_or_default() {
                        reason = Some("此背包批次已过期。");
                    }
                }
                _ => {
                    item["bagExpiresLabel"] = json!("有效期未知");
                    reason.get_or_insert("无法确认此批次的有效期。");
                }
            }
        }
        if let Some(reason) = reason {
            item["unavailableReason"] = json!(reason);
        }
        Ok(item)
    }

    fn add_group(
        &self,
        ctx: &Value,
        refs: &Value,
        group: &str,
        items: &mut Vec<Value>,
    ) -> Result<(), String> {
        let mut sorted: Vec<_> = rows(refs)?.iter().collect();
        sorted.sort_by_key(|r| number(&r["position"]));
        for row in sorted {
            let item = self.item(ctx, row, group, None)?;
            let parent = item["platformGiftId"].clone();
            let parent_reason = item["unavailableReason"].clone();
            items.push(item);
            // Upgrades have their own ID and price but inherit the parent's purchase route.
            for variant in rows(&row["upgrade_gift"])? {
                if positive(&variant["gift_id"]) == positive(&parent) {
                    continue;
                }
                let mut child = variant.clone();
                child["gift_scene"] = row["gift_scene"].clone();
                let mut choice = self.item(ctx, &child, group, None)?;
                if !off(&variant["locked"]) {
                    choice["unavailableReason"] =
                        json!(text(&variant["lock_tip"]).unwrap_or("此款式尚未解锁。"));
                } else if !parent_reason.is_null() {
                    choice["unavailableReason"] = parent_reason.clone();
                }
                items.push(choice);
            }
        }
        Ok(())
    }

    fn bag(&mut self, ctx: &Value, bag: &Value) -> Result<Vec<Value>, String> {
        add_configs(&mut self.configs, &bag["gift_config"])?;
        let mut batches = BTreeSet::new();
        rows(bag.get("list").ok_or(INVALID_GIFT)?)?
            .iter()
            .map(|row| {
                let batch = positive(&row["bag_id"]).ok_or(INVALID_GIFT)?;
                if !batches.insert(batch) || positive(&row["gift_id"]).is_none() {
                    return Err(INVALID_GIFT.into());
                }
                self.item(ctx, row, "背包", Some(batch))
            })
            .collect()
    }
}

pub(super) fn gifts(
    room: &str,
    uid: &str,
    info: &Value,
    list: &Value,
    bag: Option<&Value>,
    wallet: Option<&Value>,
    now: u64,
) -> Result<Value, String> {
    let mut ctx = context(room, uid, info, wallet, now)?;
    let data = &list["gift_data"];
    let refs = &data["room_gift_list"];
    let configs = &list["gift_config"];
    if !refs.is_object() || !configs.is_object() {
        return Err(INVALID_GIFT.into());
    }
    let limit = data
        .get("max_send_gift")
        .map(|v| positive(v).ok_or(INVALID_GIFT))
        .transpose()?;
    let mut catalog = Catalog {
        configs: BTreeMap::new(),
        discounts: BTreeMap::new(),
        limit,
    };
    add_configs(&mut catalog.configs, &configs["base_config"])?;
    add_configs(&mut catalog.configs, &configs["room_config"])?;
    for row in rows(&data["discount_gift_list"])? {
        let id = positive(&row["gift_id"]).ok_or(INVALID_GIFT)?;
        let price = number(&row["discount_price"]).ok_or(INVALID_GIFT)?;
        if catalog.discounts.insert(id, price).is_some() {
            return Err(INVALID_GIFT.into());
        }
    }
    let mut items = vec![];
    catalog.add_group(&ctx, &refs["gold_list"], "礼物", &mut items)?;
    catalog.add_group(&ctx, &refs["silver_list"], "银瓜子", &mut items)?;
    let mut tabs: Vec<_> = rows(&data["tab_list"])?.iter().collect();
    tabs.sort_by_key(|t| number(&t["position"]));
    for tab in tabs {
        catalog.add_group(
            &ctx,
            &tab["list"],
            text(&tab["tab_name"]).unwrap_or("礼物"),
            &mut items,
        )?;
    }
    let mut warnings = vec![];
    if !uid.is_empty() {
        if ctx["gold"].is_null() {
            warnings.push("电池余额读取失败，暂不可购买。");
        }
        if flag(&data["bag_tab_disable"]) {
            warnings.push("当前直播间未开放背包。");
        } else if let Some(batches) = bag.and_then(|value| catalog.bag(&ctx, value).ok()) {
            items.extend(batches);
        } else {
            warnings.push("背包读取失败，请刷新。");
        }
    }
    if !warnings.is_empty() {
        ctx["warning"] = json!(warnings.join(" "));
    }
    if off(&info["new_switch_info"]["room-prop-send"]) {
        ctx["sendDisabledReason"] = json!("本房未开放礼物赠送。");
    }
    // A gift may occur in multiple tabs. Conflicting permissions or prices
    // cannot be resolved by silently preferring whichever tab arrived first.
    let mut seen = BTreeMap::new();
    let mut unique: Vec<Value> = Vec::new();
    for mut item in items {
        let id = item["id"].as_str().ok_or(INVALID_GIFT)?.to_owned();
        item["quoteVersion"] = quote(&ctx, &item);
        let slot = *seen.entry(id).or_insert(unique.len());
        if let Some(previous) = unique.get_mut(slot) {
            if previous["quoteVersion"] != item["quoteVersion"] {
                previous["unavailableReason"] =
                    json!("此礼物有多份不同报价或限制，请前往 B 站核对。");
            }
        } else {
            unique.push(item);
        }
    }
    ctx["balance"] = json!(number(&ctx["gold"]).map(|g| g as f64 / 100.0));
    ctx["balanceUnit"] = json!("电池");
    ctx["balanceCnyRate"] = json!(0.1);
    ctx["items"] = Value::Array(unique);
    Ok(ctx)
}

fn sc_tier(ctx: &Value, config: &Value, row: &Value) -> Result<Value, String> {
    let id = number(&row["id"]).ok_or(INVALID_SC)?;
    let level = number(&row["level"]).ok_or(INVALID_SC)?;
    let price = positive(&row["price"]).ok_or(INVALID_SC)?;
    let duration = positive(&row["second"]).ok_or(INVALID_SC)?;
    let limit = positive(&row["limit"]).ok_or(INVALID_SC)?;
    if price > JS_SAFE / 1000 || level > JS_SAFE || duration > JS_SAFE || limit > JS_SAFE {
        return Err(INVALID_SC.into());
    }
    let label = if duration % 3600 == 0 {
        format!("{}h", duration / 3600)
    } else if duration % 60 == 0 {
        format!("{}m", duration / 60)
    } else {
        format!("{duration}s")
    };
    let mut tier = json!({
        "id": id.to_string(), "level": level, "amount": price, "currencySymbol": "¥", "unitLabel": "元",
        "durationSec": duration, "durationLabel": label, "maxLength": limit,
        "visualTier": if price >= 1000 {"high"} else if price >= 100 {"mid"} else {"base"},
    });
    let detail = &row["type_detail"];
    if !detail.is_null() && !flag(&detail["can_buy"]) {
        tier["unavailableReason"] =
            json!(text(&detail["not_buy_desc"]).unwrap_or("此账号无法购买该档位。"));
    } else if detail.is_null() && price == 2 {
        let medal = &config["medal_info"];
        if positive(&medal["target_id"]) != positive(&ctx["anchorUid"])
            || positive(&medal["medal_level"]).is_none()
            || !flag(medal.get("is_lighted").unwrap_or(&medal["is_light"]))
        {
            tier["unavailableReason"] = json!("请先点亮当前直播间的粉丝牌。");
        }
    }
    tier["quoteVersion"] = quote(ctx, &tier);
    Ok(tier)
}

pub(super) fn super_chat(
    room: &str,
    uid: &str,
    info: &Value,
    config: &Value,
    wallet: Option<&Value>,
    now: u64,
) -> Result<Value, String> {
    let mut ctx = context(room, uid, info, wallet, now)?;
    // The official PC order form uses goods_id || 12 for Super Chat.
    let goods = if config["goods_id"].is_null() || number(&config["goods_id"]) == Some(0) {
        12
    } else {
        positive(&config["goods_id"]).ok_or(INVALID_SC)?
    };
    ctx["goodsId"] = json!(goods);
    ctx["balanceCny"] = json!(number(&ctx["gold"]).map(|g| g as f64 / 1000.0));
    let closed = off(&info["super_chat_info"]["status"])
        || off(&info["new_switch_info"]["room-super-chat"])
        || off(&config["is_open"]);
    let mut tiers = vec![];
    if !closed {
        let mut prices = BTreeSet::new();
        let mut ids = BTreeSet::new();
        for row in rows(config.get("price_configs").ok_or(INVALID_SC)?).map_err(|_| INVALID_SC)? {
            let tier = sc_tier(&ctx, config, row)?;
            if !prices.insert(number(&tier["amount"])) || !ids.insert(number(&tier["id"])) {
                return Err(INVALID_SC.into());
            }
            tiers.push(tier);
        }
        tiers.sort_by_key(|t| number(&t["amount"]));
    }
    ctx["enabled"] = json!(!tiers.is_empty());
    if tiers.is_empty() {
        ctx["disabledReason"] = json!(if closed {
            "本房未开放醒目留言。"
        } else {
            "本房当前没有醒目留言档位。"
        });
    }
    let ban = &config["user_ban_info"];
    if !ban["limited"].is_null() && !off(&ban["limited"]) {
        ctx["sendDisabledReason"] =
            json!(text(&ban["limited_tip"]).unwrap_or("B 站限制了当前账号发送醒目留言。"));
    } else if !uid.is_empty() && ctx["gold"].is_null() {
        ctx["sendDisabledReason"] = json!("电池余额读取失败，请刷新后再购买。");
    }
    ctx["tiers"] = Value::Array(tiers);
    Ok(ctx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room() -> Value {
        json!({"room_id": 99, "uid": 88, "live_status": 1})
    }

    fn gifts_fixture() -> Value {
        json!({
            "gift_data": {
                "max_send_gift": 40,
                "room_gift_list": {"gold_list": [
                    {"gift_id": 7, "upgrade_gift": [{"gift_id": 8, "alias":"星光", "locked":true, "lock_tip":"未解锁"}]},
                    {"gift_id": 9, "gift_scene":{"pay_type":"interactive_pay","scene":"guard_gift"}}
                ]},
                "tab_list": [{"tab_name": "限定", "list":[{"gift_id": 10}]}],
                "discount_gift_list": [{"gift_id":7, "discount_price": 123}]
            },
            "gift_config": {
                "base_config": {"list": [
                    {"id":7,"name":"星星","price":200,"coin_type":"gold","max_send_limit":10,
                     "img_basic":"//i0.hdslb.com/star.png","count_map":[{"num":1},{"num":10},{"num":20}]},
                    {"id":8,"name":"星星","price":300,"coin_type":"gold","diy_count_map":1},
                    {"id":9,"name":"月卡","price":500,"coin_type":"gold","count_map":[1]},
                    {"id":10,"name":"礼盒","price":1000,"coin_type":"gold","gift_type":6,"diy_count_map":1,
                     "img_basic":"https://i0.hdslb.com.example.org/untrusted.png"}
                ]},
                "room_config": [{"id":10, "price":700}]
            }
        })
    }

    #[test]
    fn room_prices_variants_and_quantity_permissions_are_not_global_defaults() {
        let wallet = json!({"gold":"10205"});
        let data = gifts("9", "12", &room(), &gifts_fixture(), None, Some(&wallet), 1).unwrap();
        assert_eq!(data["canonicalRoomId"], "99");
        assert_eq!(data["roomId"], "9");
        assert_eq!(data["balance"], 102.05);
        let items = data["items"].as_array().unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["priceGold"], 123);
        assert_eq!(items[0]["unitPrice"], 1.23);
        assert_eq!(items[0]["iconUrl"], "https://i0.hdslb.com/star.png");
        assert_eq!(items[0]["quickQuantities"], json!([1, 10]));
        assert_eq!(items[0]["maxQuantity"], 10);
        assert_eq!(items[0]["allowCustomQuantity"], false);
        assert_eq!(items[1]["unavailableReason"], "未解锁");
        assert!(items[2]["unavailableReason"].is_string());
        assert_eq!(items[3]["category"], "blindbox");
        assert_eq!(items[3]["categoryLabel"], "限定");
        assert_eq!(items[3]["priceGold"], 700);
        assert!(items[3]["iconUrl"].is_null());
        assert_eq!(items[3]["maxQuantity"], 40);
        assert!(items[3]["unavailableReason"].is_null());
    }

    #[test]
    fn batches_stay_separate_and_never_turn_into_paid_stock() {
        let mut bag = json!({"list":[
            {"gift_id":7,"bag_id":"9007199254740993","gift_num":4,"expire_at":10,"bind_roomid":99},
            {"gift_id":7,"bag_id":2,"gift_num":3,"expire_at":2},
            {"gift_id":7,"bag_id":3,"gift_num":3,"expire_at":0,"bind_roomid":98},
            {"gift_id":7,"bag_id":4,"gift_num":3,"expire_at":0,"is_locked":1,"locked_text":"当前分区不可用"}
        ]});
        let load = |bag: &Value, uid: &str| {
            gifts("9", uid, &room(), &gifts_fixture(), Some(bag), None, 2000).unwrap()
        };
        let current = load(&bag, "12");
        let items = &current["items"];
        assert_eq!(items[4]["id"], "bag:9007199254740993");
        assert_eq!(items[4]["platformGiftId"], "7");
        assert_eq!(items[4]["bagExpiresAt"], 10000);
        assert_eq!(items[4]["maxQuantity"], 4);
        assert_eq!(items[4]["unitPrice"], 0.0);
        assert!(items[4]["unavailableReason"].is_null());
        assert!(items[5]["unavailableReason"].is_string());
        assert!(items[6]["unavailableReason"].is_string());
        assert_eq!(items[7]["unavailableReason"], "当前分区不可用");
        bag["list"][0]["gift_num"] = json!(3);
        assert_ne!(
            load(&bag, "12")["items"][4]["quoteVersion"],
            items[4]["quoteVersion"]
        );
        let guest = load(&bag, "");
        assert!(guest["sendDisabledReason"].is_string());
        assert_eq!(guest["items"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn bad_responses_are_not_empty_catalogs_or_zero_balances() {
        let load = |value: &Value| {
            gifts(
                "9",
                "12",
                &room(),
                value,
                None,
                Some(&json!({"gold":false})),
                1,
            )
        };
        assert!(load(&json!({})).is_err());
        let mut list = json!({"gift_data":{"room_gift_list":{"gold_list":[]}},"gift_config":{}});
        let empty = load(&list).unwrap();
        assert_eq!(empty["items"], json!([]));
        assert!(empty["balance"].is_null());
        list["gift_data"]["room_gift_list"]["gold_list"] = json!("invalid");
        assert!(load(&list).is_err());
        let mut offline = room();
        offline["live_status"] = json!(0);
        assert!(gifts("9", "12", &offline, &gifts_fixture(), None, None, 1).is_err());
    }

    #[test]
    fn super_chat_reprices_when_limits_or_receiver_change_and_honors_bans() {
        let mut config = json!({"price_configs": [
            {"id":20,"level":3,"price":40,"limit":51,"second":80},
            {"id":10,"level":1,"price":2,"limit":10,"second":15,"type_detail":{"can_buy":false,"not_buy_desc":"需要粉丝牌"}}
        ]});
        let wallet = json!({"gold": 75000});
        let load =
            |info: &Value, cfg: &Value| super_chat("9", "12", info, cfg, Some(&wallet), 1).unwrap();
        let data = load(&room(), &config);
        assert_eq!(data["enabled"], true);
        assert_eq!(data["goodsId"], 12);
        assert_eq!(data["balanceCny"], 75.0);
        assert_eq!(data["tiers"][0]["unavailableReason"], "需要粉丝牌");
        let tier = &data["tiers"][1];
        assert_eq!(tier["id"], "20");
        assert_eq!(tier["level"], 3);
        assert_eq!(tier["maxLength"], 51);
        assert_eq!(tier["durationSec"], 80);
        let mut other = room();
        other["uid"] = json!(89);
        assert_ne!(
            tier["quoteVersion"],
            load(&other, &config)["tiers"][1]["quoteVersion"]
        );
        config["price_configs"][0]["limit"] = json!(50);
        assert_ne!(
            tier["quoteVersion"],
            load(&room(), &config)["tiers"][1]["quoteVersion"]
        );
        config["user_ban_info"] = json!({"limited":1,"limited_tip":"禁止发言"});
        assert_eq!(load(&room(), &config)["sendDisabledReason"], "禁止发言");
        config["price_configs"][0]["limit"] = json!(0);
        assert!(super_chat("9", "12", &room(), &config, None, 1).is_err());
        other["super_chat_info"] = json!({"status":0});
        let closed = load(&other, &json!({}));
        assert_eq!(closed["enabled"], false);
        assert_eq!(closed["tiers"], json!([]));
    }
}
