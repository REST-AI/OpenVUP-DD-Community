//! Project a server quote onto exactly one of the supported PC purchase forms.
//! All prices below are integer gold except user-facing amounts.
use super::{epoch_millis, numeric_id, HELP, INVALID, STALE};
use serde_json::{json, Value};

pub(super) struct Purchase {
    pub charge_gold: u64,
    pub path: &'static str,
    pub form: Vec<(&'static str, String)>,
    pub receipt: Value,
    pub summary: String,
}

fn field<'a>(data: &'a Value, key: &str) -> Result<&'a str, String> {
    data[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| INVALID.into())
}

fn positive(data: &Value, key: &str) -> Result<u64, String> {
    data[key]
        .as_u64()
        .filter(|v| *v > 0)
        .ok_or_else(|| INVALID.into())
}

// Keep user-controlled text on one line and prevent bidirectional overrides
// from moving the price or the recipient in the review window.
fn label(value: &str) -> String {
    value
        .chars()
        .map(|ch| match ch {
            '\n' => '↵',
            '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect()
}

pub(super) fn stock_validity(item: &Value) -> std::time::Duration {
    item["bagExpiresAt"]
        .as_u64()
        .map_or(std::time::Duration::MAX, |end| {
            std::time::Duration::from_millis(end.saturating_sub(epoch_millis()))
        })
}

// Project the already validated quote for a separate, local-only document.
// Names and message are text nodes. Numeric fields never use workbench labels.
pub(super) fn review(
    sc: bool,
    data: &Value,
    item: &Value,
    payload: &Value,
    account: &str,
) -> Result<Value, String> {
    let mut detail = json!({
        "account": label(account), "uid": field(data, "accountUid")?,
        "anchor": label(field(data, "anchorName")?), "anchorUid": field(data, "anchorUid")?,
        "room": field(data, "roomId")?, "canonicalRoom": field(data, "canonicalRoomId")?,
        "theme": match payload["reviewTheme"].as_str() { Some("light") => "light", Some("black") => "black", _ => "dark" },
    });
    if sc {
        let amount = positive(item, "amount")?;
        detail["kind"] = json!("sc");
        detail["text"] = json!(field(payload, "text")?);
        detail["duration"] = json!(field(item, "durationLabel")?);
        detail["amount"] = json!(amount);
        detail["batteries"] = json!(amount.checked_mul(10).ok_or(INVALID)?);
    } else {
        let quantity = positive(payload, "quantity")?;
        detail["kind"] = json!("gift");
        detail["category"] = item["category"].clone();
        detail["gift"] = json!(label(field(item, "name")?));
        detail["giftId"] = json!(field(item, "platformGiftId")?);
        detail["quantity"] = json!(quantity);
        if item["category"] == "bag" {
            detail["batch"] = json!(field(item, "bagBatchId")?);
            detail["stock"] = json!(positive(item, "bagStock")?);
            detail["scope"] = json!(label(item["bagScopeLabel"].as_str().unwrap_or("范围未知")));
            detail["expiry"] = item["bagExpiresAt"].clone();
            detail["expiryLabel"] = item["bagExpiresLabel"].clone();
            return Ok(detail);
        }
        let price = positive(item, "priceGold")?;
        let total = price.checked_mul(quantity).ok_or(INVALID)?;
        detail["unit"] = json!(price as f64 / 100.);
        detail["amount"] = json!(total as f64 / 1000.);
        detail["batteries"] = json!(total as f64 / 100.);
    }
    detail["balance"] = json!(data["gold"].as_u64().ok_or(INVALID)? as f64 / 100.);
    Ok(detail)
}

pub(super) fn prepare(
    sc: bool,
    data: &Value,
    item: &Value,
    payload: &Value,
    account: &str,
) -> Result<Purchase, String> {
    if !item["unavailableReason"].is_null()
        || !data["sendDisabledReason"].is_null()
        || data["accountUid"] != payload["accountUid"]
        || data["roomId"] != payload["roomId"]
        || item["id"] != payload[if sc { "tierId" } else { "giftId" }]
    {
        return Err(STALE.into());
    }
    let uid = field(data, "accountUid")?;
    let room = field(data, "canonicalRoomId")?;
    let anchor = field(data, "anchorUid")?;
    let name = field(data, "anchorName")?;
    let request = field(payload, "clientRequestId")?;
    if !numeric_id(uid, 20)
        || !numeric_id(room, 12)
        || !numeric_id(anchor, 20)
        || request.len() > 96
        || !request.starts_with(if sc { "sc-" } else { "gift-" })
        || !request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(INVALID.into());
    }
    let wallet = data["gold"].as_u64();
    let mut receipt = json!({
        "orderId":request,"clientRequestId":request,"accountUid":uid,"roomId":data["roomId"],
        "canonicalRoomId":room,"anchorUid":anchor,"roomName":name,"updatedAt":epoch_millis(),
        "status":"uncertain","officialCheckUrl":HELP,
        "message":"暂未确认结果，已锁定本机请求。请在 B 站消费记录核对，不要重复提交。"
    });
    let mut form = vec![("platform", "pc".to_string()), ("ruid", anchor.into())];
    let (path, detail, charge) = if sc {
        let text = field(payload, "text")?;
        let amount = positive(item, "amount")?;
        let cost = amount.checked_mul(1000).ok_or(INVALID)?;
        let id = field(item, "id")?.parse::<u64>().map_err(|_| INVALID)?;
        if data["enabled"] != true
            || payload["amount"] != amount
            || text.trim() != text
            || text.encode_utf16().count() as u64 > positive(item, "maxLength")?
            || text.chars().any(|c| c.is_control() && c != '\n')
            || !item["level"].is_u64()
        {
            return Err(INVALID.into());
        }
        let extra =
            json!({"msg":text,"level":item["level"],"biz_id":id,"trans_key":"","sc_image_id":0});
        form.extend([
            ("context_id", room.into()),
            ("context_type", "1".into()),
            ("goods_id", positive(data, "goodsId")?.to_string()),
            ("goods_num", "1".into()),
            ("pay_gold", cost.to_string()),
            ("biz_extra", extra.to_string()),
            ("visit_id", String::new()),
        ]);
        receipt["text"] = json!(text);
        receipt["amount"] = json!(amount);
        receipt["currencySymbol"] = json!("¥");
        receipt["durationLabel"] = item["durationLabel"].clone();
        receipt["stages"] = json!({
            "submit":{"state":"warn","label":"待核对"},"charge":{"state":"pending","label":"扣费未知"},
            "audit":{"state":"pending","label":"审核未知"},"display":{"state":"pending","label":"展示未知"}
        });
        (
            "/xlive/revenue/v1/order/createOrder",
            format!(
                "醒目留言 · 预计 {} 秒\n「{}」",
                positive(item, "durationSec")?,
                label(text)
            ),
            cost,
        )
    } else {
        let quantity = positive(payload, "quantity")?;
        let gift = field(item, "platformGiftId")?;
        let bag = item["category"] == "bag";
        if !numeric_id(gift, 20)
            || quantity > positive(item, "maxQuantity")?
            || payload["expectedUnitPrice"].as_f64() != item["unitPrice"].as_f64()
            || (item["allowCustomQuantity"] != true
                && !item["quickQuantities"]
                    .as_array()
                    .is_some_and(|q| q.contains(&json!(quantity))))
        {
            return Err(INVALID.into());
        }
        let (path, batch, price, source) = if bag {
            let batch = field(item, "bagBatchId")?;
            if !numeric_id(batch, 20)
                || payload["bagBatchId"] != batch
                || quantity > positive(item, "bagStock")?
                || stock_validity(item).is_zero()
            {
                return Err("背包批次无效、已过期或库存不足，不会补购。".into());
            }
            receipt["bagBatchId"] = json!(batch);
            (
                "/xlive/revenue/v2/gift/sendBagMultiUser",
                batch,
                0,
                format!("背包批次 {batch}，库存 {}", item["bagStock"]),
            )
        } else {
            if !payload["bagBatchId"].is_null()
                || item["unitLabel"] != "电池"
                || !matches!(item["category"].as_str(), Some("catalog" | "blindbox"))
            {
                return Err(INVALID.into());
            }
            (
                "/xlive/revenue/v2/gift/sendGoldMultiUser",
                "0",
                positive(item, "priceGold")?,
                if item["category"] == "blindbox" {
                    "盲盒，奖品面值以开箱为准"
                } else {
                    "礼物目录"
                }
                .to_string(),
            )
        };
        let cost = price.checked_mul(quantity).ok_or(INVALID)?;
        let recipients = json!([{"uid":anchor.parse::<u64>().map_err(|_|INVALID)?}]);
        form.extend([
            ("uid", uid.into()),
            ("gift_id", gift.into()),
            ("gift_num", quantity.to_string()),
            ("price", price.to_string()),
            ("bag_id", batch.into()),
            ("biz_id", room.into()),
            ("biz_code", "Live".into()),
            ("send_ruid", "0".into()),
            ("storm_beat_id", "0".into()),
            ("receive_users", recipients.to_string()),
            ("all_flag", "0".into()),
            ("web_location", "444.8".into()),
        ]);
        if !bag {
            form.push(("coin_type", "gold".into()));
        }
        receipt["category"] = item["category"].clone();
        receipt["priceGold"] = json!(price);
        receipt["giftId"] = item["id"].clone();
        receipt["platformGiftId"] = json!(gift);
        receipt["giftName"] = item["name"].clone();
        receipt["quantity"] = json!(quantity);
        receipt["isBag"] = json!(bag);
        receipt["unitLabel"] = item["unitLabel"].clone();
        receipt["actualCost"] = json!(cost as f64 / 100.0);
        (
            path,
            format!("{} × {quantity} · {source}", label(field(item, "name")?)),
            cost,
        )
    };
    if charge > 0 && wallet.is_none_or(|g| charge > g) {
        return Err("余额不足或暂时不可用。".into());
    }
    let payment = if charge > 0 {
        format!(
            "实付 {} 电池（¥{}），当前余额 {} 电池",
            charge as f64 / 100.0,
            charge as f64 / 1000.0,
            wallet.unwrap_or_default() as f64 / 100.0
        )
    } else {
        "仅扣减背包库存，不消耗电池".into()
    };
    let summary=format!("{payment}\n账号 {}（UID {uid}）\n收件主播 {}（UID {anchor}）· 房间 {room}\n{detail}\n\n确认后将立即向 B 站提交本次消费。",label(account),label(name));
    Ok(Purchase {
        charge_gold: charge,
        path,
        form,
        receipt,
        summary,
    })
}
