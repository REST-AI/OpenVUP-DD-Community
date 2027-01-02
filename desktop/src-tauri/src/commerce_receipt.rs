//! Web purchase and Super Chat message statuses belong to different protocols.
//! Missing replies and unknown status codes must never open a retry path.
use serde_json::{json, Value};

fn stage(state: &str, label: &str) -> Value {
    json!({"state":state, "label":label})
}

fn result(mut receipt: Value, status: &str, message: &str) -> Value {
    receipt["status"] = json!(status);
    receipt["message"] = json!(message);
    receipt
}

// Keep order IDs as strings across IPC, including integer IDs outside JS's exact range.
fn id(value: &Value) -> Option<String> {
    if let Some(n) = value.as_u64() {
        return (n != 0).then(|| n.to_string());
    }
    let s = value.as_str()?;
    (!s.is_empty()
        && s.len() <= 128
        && s != "0"
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    .then(|| s.to_owned())
}

fn same_if_present(value: &Value, expected: &Value) -> bool {
    value.is_null() || id(value).is_some_and(|s| Some(s) == id(expected))
}

fn same_target(receipt: &Value, data: &Value) -> bool {
    let room = receipt.get("canonicalRoomId").unwrap_or(&receipt["roomId"]);
    ["room_id", "roomid", "context_id"]
        .iter()
        .all(|k| same_if_present(&data[*k], room))
        && ["ruid", "anchor_id"]
            .iter()
            .all(|k| same_if_present(&data[*k], &receipt["anchorUid"]))
        && [
            &data["uid"],
            &data["uinfo"]["uid"],
            &data["user_info"]["uid"],
        ]
        .into_iter()
        .all(|uid| same_if_present(uid, &receipt["accountUid"]))
}

fn same_sc(receipt: &Value, data: &Value) -> bool {
    same_target(receipt, data)
        && same_if_present(&data["price"], &receipt["amount"])
        && (data["pay_gold"].is_null()
            || receipt["amount"]
                .as_u64()
                .and_then(|n| n.checked_mul(1000))
                .is_some_and(|gold| data["pay_gold"] == gold))
        && (data["message"].is_null() || data["message"] == receipt["text"])
}

fn rejected(mut receipt: Value, message: &str, payment_failed: bool) -> Value {
    if receipt.get("giftId").is_none() {
        receipt["stages"] = json!({
            "submit": if payment_failed {stage("done", "已受理")} else {stage("error", "未受理")},
            "charge": if payment_failed {stage("error", "支付失败")} else {stage("pending", "未进入支付")},
            "audit":stage("pending","未审核"), "display":stage("pending","未展示")
        });
    }
    result(receipt, "rejected", message)
}

pub(super) fn cancelled(original: Value, reason: &str) -> Value {
    rejected(original, &format!("未提交。{reason}"), false)
}

fn has_failure(data: &Value) -> bool {
    !data.is_object()
        || data["success"] == false
        || data["success"] == 0
        || ["partial", "is_partial"]
            .iter()
            .any(|k| data[*k] == true || data[*k] == 1)
        || ["code", "fail_count", "failed_count"]
            .iter()
            .any(|k| !data[*k].is_null() && data[*k] != 0)
        || ["fail_list", "failed_list", "failed_users"]
            .iter()
            .any(|k| !data[*k].is_null() && !data[*k].as_array().is_some_and(Vec::is_empty))
}

fn amount_matches(value: &Value, expected: Option<u64>) -> bool {
    value.is_null() || (expected.is_some() && value.as_u64() == expected)
}

fn gift_reply(original: &Value, data: &Value) -> bool {
    if has_failure(data) || !same_target(original, data) {
        return false;
    }
    let gift = original
        .get("platformGiftId")
        .unwrap_or(&original["giftId"]);
    let bag = original["isBag"] == true;
    let quoted = original["priceGold"].as_u64();
    let total = if bag {
        Some(0)
    } else {
        quoted.and_then(|p| p.checked_mul(original["quantity"].as_u64()?))
    };
    let blind = &data["blind_gift"];
    let award = original["category"] == "blindbox" && !blind["original_gift_id"].is_null();
    if !same_if_present(&blind["original_gift_id"], gift)
        || !amount_matches(&blind["original_gift_price"], quoted)
        || (!award && !same_if_present(&data["gift_id"], gift))
        || !same_if_present(&data["gift_num"], &original["quantity"])
        || (bag && !same_if_present(&data["bag_id"], &original["bagBatchId"]))
        || ["pay_gold", "paid_gold", "actual_pay_gold"]
            .iter()
            .any(|k| !amount_matches(&data[*k], total))
        || (!bag && !award && !amount_matches(&data["total_coin"], total))
    {
        return false;
    }
    let Some(list) = data.get("gift_list") else {
        return id(&data["order_id"])
            .or_else(|| id(&data["transaction_id"]))
            .is_some()
            || (!data["gift_id"].is_null()
                && (!data["gift_num"].is_null() || (bag && !data["bag_id"].is_null())));
    };
    let Some(rows) = list.as_array() else {
        return false;
    };
    let mut count = 0u64;
    for row in rows {
        // A blind-box prize's gift_price is its face value, not the sender's cost.
        if has_failure(row)
            || !same_if_present(&row["receive_user_info"]["uid"], &original["anchorUid"])
            || !same_if_present(&row["receiver_uinfo"]["uid"], &original["anchorUid"])
            || (!award && !same_if_present(&row["gift_id"], gift))
            || (!bag && !award && !amount_matches(&row["gift_price"], quoted))
            || (bag
                && !same_if_present(&row["extra"]["gift_bag"]["bag_id"], &original["bagBatchId"]))
        {
            return false;
        }
        let Some(num) = row["gift_num"].as_u64().filter(|n| *n > 0) else {
            return false;
        };
        let Some(next) = count.checked_add(num) else {
            return false;
        };
        count = next;
    }
    count > 0 && original["quantity"] == count
}

pub(super) fn submitted(mut original: Value, envelope: &Value) -> Value {
    // Do not pass arbitrary upstream errors back to the page or persist them.
    match envelope["code"].as_i64() {
        Some(0) => {}
        Some(200013) if original.get("giftId").is_some() => {
            return rejected(original, "电池余额不足，请核对余额。", false)
        }
        Some(1300012) if original.get("giftId").is_none() => {
            return rejected(original, "电池余额不足，请核对余额。", false)
        }
        Some(-101 | -111 | 3) => return rejected(original, "B 站登录失效，请重新登录。", false),
        Some(-400 | -403 | -412 | -352) => {
            return rejected(original, "B 站拒绝了这次请求，请到官方页面核对。", false)
        }
        _ => return original,
    }
    let data = &envelope["data"];
    if original.get("giftId").is_some() {
        if !gift_reply(&original, data)
            || ["message", "msg"].iter().any(|key| {
                let value = &envelope[*key];
                !value.is_null()
                    && value != 0
                    && !matches!(value.as_str(), Some("" | "0" | "success" | "ok" | "成功"))
            })
        {
            return original;
        }
        if let Some(order) = id(&data["order_id"])
            .or_else(|| id(&data["transaction_id"]))
            .or_else(|| {
                data["gift_list"]
                    .as_array()?
                    .iter()
                    .find_map(|line| id(&line["extra"]["wallet"]["order_id"]))
            })
        {
            original["orderId"] = json!(order);
        }
        return result(
            original,
            "confirmed",
            "B 站已受理，房间广播可能延迟，请勿重复赠送。",
        );
    }

    if has_failure(data) || !same_sc(&original, data) {
        return original;
    }
    let order = id(&data["order_id"]);
    if let Some(ref order) = order {
        original["orderId"] = json!(order);
    }
    let (audit, display, message) = match data["status"].as_u64() {
        Some(3 | 12) => return rejected(original, "平台返回支付失败，请核对官方账单。", true),
        Some(2) => ("待确认", "等待发货", "已支付，等待平台发货，请核对原单。"),
        Some(4) => ("审核中", "待展示", "已支付，平台审核中，请勿重复发送。"),
        Some(5) => (
            "待核验",
            "待核验",
            "平台已发货，请核对原单确认审核和展示结果。",
        ),
        _ => return original,
    };
    original["stages"] = json!({
        "submit":stage("done", "已受理"),
        "charge":stage("done", &format!("已扣 ¥{}",original["amount"])),
        "audit":stage("warn",audit), "display":stage("pending",display)
    });
    if order.is_none() {
        return result(
            original,
            "uncertain",
            "平台已受理但未返回有效单号，请到官方账单核对。",
        );
    }
    result(original, "auditing", message)
}

// Older releases persisted post-display reviews as "auditing". Delivery and
// payment can be final even when the platform never returns an audit verdict.
pub(super) fn delivered_during_review(r: &Value) -> bool {
    r.get("giftId").is_none()
        && r["status"] == "auditing"
        && id(&r["orderId"]).is_some()
        && r["orderId"] != r["clientRequestId"]
        && r["stages"]["submit"]["state"] == "done"
        && r["stages"]["charge"]["state"] == "done"
        && r["stages"]["audit"]["state"] == "warn"
        && matches!(
            r["stages"]["display"]["state"].as_str(),
            Some("active" | "done")
        )
}

fn matches_message(receipt: &Value, data: &Value) -> bool {
    if id(&receipt["orderId"]).is_none()
        || receipt["orderId"] == receipt["clientRequestId"]
        || !same_sc(receipt, data)
        || !same_if_present(&data["order_id"], &receipt["orderId"])
    {
        return false;
    }
    if !receipt["messageId"].is_null() {
        return same_if_present(&data["id"], &receipt["messageId"])
            && (!data["id"].is_null() || !data["order_id"].is_null());
    }
    // getMessage can omit order_id. The message ID is a separate identifier:
    // accept the initial mapping only with an exact author, price and text.
    !data["order_id"].is_null()
        || (id(&data["id"]).is_some()
            && [
                &data["uid"],
                &data["uinfo"]["uid"],
                &data["user_info"]["uid"],
            ]
            .into_iter()
            .any(|uid| !uid.is_null())
            && !data["price"].is_null()
            && !data["message"].is_null())
}

pub(super) fn checked(mut original: Value, data: &Value, now: u64) -> Value {
    if original.get("giftId").is_some() || has_failure(data) || !matches_message(&original, data) {
        return original;
    }
    let Some(status @ 0..=4) = data["status"].as_u64() else {
        return original;
    };
    let displayed = matches!(
        original["stages"]["display"]["state"].as_str(),
        Some("active" | "done")
    );
    // A late old read cannot undo a known removal or completed review.
    if matches!(original["status"].as_str(), Some("recalled" | "rejected"))
        || (status <= 1 && original["stages"]["audit"]["state"] == "done")
        || (status == 1 && displayed)
    {
        return original;
    }
    if let Some(message) = id(&data["id"]) {
        original["messageId"] = json!(message);
    }
    if original.get("firstCheckedAt").is_none() {
        original["firstCheckedAt"] = original["updatedAt"].clone();
    }
    original["updatedAt"] = json!(now);
    // A message lookup can establish delivery, never a new charge or a refund.
    let stages = &mut original["stages"];
    if stages["charge"]["state"] != "done" {
        return result(
            original,
            "uncertain",
            "扣费状态尚未确认，请到官方账单核对。",
        );
    }
    stages["submit"] = stage("done", "已受理");
    if status == 1 {
        stages["audit"] = stage("active", "审核中");
        stages["display"] = stage("pending", "待展示");
        return result(original, "auditing", "平台正在审核，请稍后核对原单。");
    }
    if status == 3 || status == 4 {
        stages["display"] = stage("error", if displayed { "已撤回" } else { "未展示" });
        if displayed {
            return result(original, "recalled", "留言已被移除，费用请以官方账单为准。");
        }
        stages["audit"] = stage(
            "error",
            if status == 4 {
                "已禁止"
            } else {
                "未通过"
            },
        );
        return result(
            original,
            "rejected",
            "平台未通过或已移除此留言，费用请以官方账单为准。",
        );
    }
    let approved = status == 2;
    stages["audit"] = if approved {
        stage("done", "已通过")
    } else {
        stage("warn", "先展示后审核")
    };
    if data["end_time"].as_u64().unwrap_or_default() == 0 && !displayed {
        stages["display"] = stage("pending", "展示待核验");
        return result(original, "auditing", "平台未返回展示截止时间，请核对原单。");
    }
    let ended = data["end_time"]
        .as_u64()
        .is_some_and(|end| end > 0 && end <= now / 1000)
        || stages["display"]["state"] == "done";
    if !displayed
        && !ended
        && data["start_time"]
            .as_u64()
            .is_some_and(|start| start > now / 1000)
    {
        stages["display"] = stage("pending", "待展示");
        return result(original, "auditing", "留言尚未到展示时间，请稍后核对。");
    }
    stages["display"] = if ended {
        stage("done", "展示结束")
    } else {
        stage("active", "展示中")
    };
    if !approved {
        return result(original, "auditing", "平台允许先展示，审核结果仍待确认。");
    }
    if ended {
        result(original, "display_ended", "留言已通过审核，展示已结束。")
    } else {
        result(original, "displaying", "留言已通过审核，处于平台展示期。")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending() -> Value {
        json!({
            "roomId":"1","canonicalRoomId":"11","anchorUid":"2","accountUid":"3",
            "orderId":"local-id","clientRequestId":"local-id","amount":30,"text":"你好",
            "status":"uncertain","stages":{"charge":{"state":"warn","label":"待核对"}},
            "officialCheckUrl":"https://link.bilibili.com/"
        })
    }

    fn paid(status: u64) -> Value {
        submitted(
            pending(),
            &json!({"code":0,"data":{"order_id":9007199254740993_u64,"status":status}}),
        )
    }

    fn message(status: u64) -> Value {
        json!({"id":4,"room_id":11,"uid":"3","message":"你好","price":30,"status":status,"end_time":100})
    }

    #[test]
    fn gifts_accept_platform_receipts_without_inventing_a_broadcast() {
        let gift = json!({"giftId":"bag:5","platformGiftId":"6","bagBatchId":"5","isBag":true,
            "quantity":1,"accountUid":"3","orderId":"local","clientRequestId":"local","status":"uncertain"});
        let submit = |reply: Value| submitted(gift.clone(), &reply);
        let accepted = submit(json!({"code":0,"data":{"uid":3,"gift_id":6,"bag_id":5}}));
        assert_eq!(accepted["status"], "confirmed");
        assert_eq!(accepted["orderId"], "local");
        assert!(accepted["message"].as_str().unwrap().contains("可能延迟"));
        assert_eq!(submit(json!({"code":-101}))["status"], "rejected");
        for invalid in [
            json!({"code":"0"}),
            json!({"code":0,"message":"fail"}),
            json!({"code":-500}),
            json!({"code":0,"data":{"bag_id":6}}),
            json!({"code":0,"data":{"gift_num":2}}),
        ] {
            assert_eq!(submit(invalid), gift);
        }
    }

    #[test]
    fn only_complete_matching_multi_user_gifts_unlock_the_order() {
        let gift = json!({"giftId":"6","quantity":2,"priceGold":150,"anchorUid":"7",
            "orderId":"request","clientRequestId":"request","status":"uncertain"});
        let data = json!({"pay_gold":300,"gift_list":[{"gift_id":6,"gift_num":2,"gift_price":150,
            "receive_user_info":{"uid":7},"extra":{"wallet":{"order_id":"order-42"}}}]});
        let send = |data: Value| submitted(gift.clone(), &json!({"code":0,"data":data}));
        let receipt = send(data.clone());
        assert_eq!(receipt["orderId"], "order-42");
        assert_eq!(receipt["status"], "confirmed");
        for bad in [Value::Null, json!({}), json!({"gift_list":[]})] {
            assert_eq!(send(bad), gift);
        }
        for (path, wrong) in [
            ("/pay_gold", 299),
            ("/gift_list/0/gift_num", 1),
            ("/gift_list/0/gift_id", 5),
            ("/gift_list/0/receive_user_info/uid", 9),
        ] {
            let mut bad = data.clone();
            *bad.pointer_mut(path).unwrap() = json!(wrong);
            assert_eq!(send(bad), gift);
        }
        let mut bad = data;
        bad["failed_list"] = json!([{"uid":7}]);
        assert_eq!(send(bad), gift);
    }

    #[test]
    fn award_value_does_not_replace_the_box_price() {
        let gift = json!({"giftId":"6","category":"blindbox","quantity":1,"priceGold":150,
            "orderId":"request","clientRequestId":"request","status":"uncertain"});
        let reply = json!({"code":0,"data":{"pay_gold":150,
            "blind_gift":{"original_gift_id":6,"original_gift_price":150},
            "gift_list":[{"gift_id":84,"gift_num":1,"gift_price":9000}]}});
        assert_eq!(submitted(gift, &reply)["status"], "confirmed");
    }

    #[test]
    fn paid_does_not_mean_approved_or_displayed() {
        for status in [2, 4, 5] {
            let receipt = paid(status);
            assert_eq!(receipt["status"], "auditing");
            assert_eq!(receipt["orderId"], "9007199254740993");
            assert_eq!(receipt["stages"]["charge"]["state"], "done");
            assert_eq!(receipt["stages"]["display"]["state"], "pending");
        }
        for status in [3, 12] {
            assert_eq!(paid(status)["status"], "rejected");
        }
        for status in [1, 6, 7, 8, 9, 999] {
            assert_eq!(paid(status)["status"], "uncertain");
        }
        let no_id = submitted(pending(), &json!({"code":0,"data":{"status":4}}));
        assert_eq!(no_id["status"], "uncertain");
        assert_eq!(checked(no_id.clone(), &message(2), 5), no_id);
        assert_eq!(
            submitted(pending(), &json!({"code":1300012}))["status"],
            "rejected"
        );
    }

    #[test]
    fn lookups_verify_the_bound_order_message_author_amount_and_text() {
        let pending = paid(4);
        for field in [
            "order_id", "room_id", "uid", "ruid", "price", "message", "pay_gold", "status",
        ] {
            let mut wrong = message(2);
            wrong[field] = json!(999);
            assert_eq!(checked(pending.clone(), &wrong, 1), pending);
        }
        assert_eq!(checked(pending.clone(), &json!({"status":2}), 1), pending);
        let reviewing = checked(pending, &message(1), 1);
        assert_eq!(reviewing["messageId"], "4");
        assert_eq!(reviewing["status"], "auditing");
        let mut other = message(2);
        other["id"] = json!(5);
        assert_eq!(checked(reviewing.clone(), &other, 2), reviewing);
    }

    #[test]
    fn premoderation_removal_is_not_a_refund_or_a_recall_after_display() {
        for status in [3, 4] {
            let rejected = checked(paid(4), &message(status), 5000);
            assert_eq!(rejected["status"], "rejected");
            assert_eq!(rejected["stages"]["charge"]["state"], "done");
            let shown = checked(paid(5), &message(0), 5000);
            assert_eq!(shown["status"], "auditing");
            assert_eq!(shown["stages"]["display"]["state"], "active");
            let removed = checked(shown, &message(status), 6000);
            assert_eq!(removed["status"], "recalled");
            assert_eq!(removed["stages"]["charge"]["state"], "done");
            assert_eq!(removed["officialCheckUrl"], pending()["officialCheckUrl"]);
            assert_eq!(checked(removed.clone(), &message(2), 7000), removed);
        }
    }

    #[test]
    fn a_delayed_start_time_cannot_relock_a_delivered_order() {
        let shown = checked(paid(5), &message(0), 5_000);
        let mut later = message(0);
        later["start_time"] = json!(9);
        let checked_again = checked(shown, &later, 6_000);
        assert!(delivered_during_review(&checked_again));
        assert_eq!(checked_again["stages"]["display"]["state"], "active");
    }

    #[test]
    fn end_time_is_seconds_and_message_reads_never_infer_payment() {
        let shown = checked(paid(5), &message(2), 99_999);
        assert_eq!(shown["status"], "displaying");
        let ended = checked(shown, &message(2), 100_000);
        assert_eq!(ended["status"], "display_ended");
        assert_eq!(checked(ended.clone(), &message(1), 101_000), ended);
        let unknown = checked(paid(999), &message(2), 200_000);
        assert_eq!(unknown["stages"]["charge"]["state"], "warn");
        assert_eq!(unknown["status"], "uncertain");
    }
}
