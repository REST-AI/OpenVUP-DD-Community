use super::*;
use std::collections::HashMap;

fn context() -> Value {
    json!({"roomId":"9","accountUid":"101","anchorUid":"301","anchorName":"主播","canonicalRoomId":"99",
        "gold":30000,"liveStart":1651400000,"enabled":true,"goodsId":12})
}

fn flower() -> (Value, Value) {
    (
        json!({"id":"123","platformGiftId":"123","priceGold":29,"unitPrice":0.29,"category":"catalog",
        "quantity":1,"maxQuantity":10,"unitLabel":"电池","quickQuantities":[1,3],"allowCustomQuantity":false,
        "name":"花","quoteVersion":"v1"}),
        json!({"roomId":"9","accountUid":"101","clientRequestId":"gift-ab-123","giftId":"123","quantity":3,
        "expectedUnitPrice":0.29,"ruid":12345,"biz_id":99,"pay_gold":90000,"url":"https://example.invalid"}),
    )
}

#[test]
fn forms_use_only_platform_target_and_server_prices() {
    let (mut item, mut p) = flower();
    let mut data = context();
    for category in ["catalog", "blindbox"] {
        item["category"] = json!(category);
        let gift = purchase::prepare(false, &data, &item, &p, "买家").unwrap();
        let form: HashMap<_, _> = gift.form.into_iter().collect();
        assert!(gift.path.ends_with("/sendGoldMultiUser"));
        assert_eq!(form["uid"], "101");
        assert_eq!(form["ruid"], "301");
        assert_eq!(form["receive_users"], r#"[{"uid":301}]"#);
        assert_eq!(form["biz_id"], "99");
        assert_eq!(form["price"], "29");
        assert_eq!(form["gift_num"], "3");
        assert_eq!(form["coin_type"], "gold");
        assert_eq!(
            receipt::submitted(gift.receipt.clone(), &json!({"code":200013}))["status"],
            "rejected"
        );
        assert_eq!(
            receipt::submitted(gift.receipt.clone(), &json!({"code":202599}))["status"],
            "uncertain"
        );
        assert_eq!(gift.receipt["actualCost"], 0.87);
        assert!(gift.summary.contains("0.87 电池"));
        assert!(!form.contains_key("pay_gold"));
    }
    for (key, value) in [
        ("quantity", json!(2)),
        ("quantity", json!(11)),
        ("quantity", json!(0)),
        ("bagBatchId", json!("8")),
        ("expectedUnitPrice", json!(0.28)),
        ("accountUid", json!("2")),
        ("roomId", json!("22")),
    ] {
        let old = p[key].take();
        p[key] = value;
        assert!(purchase::prepare(false, &data, &item, &p, "买家").is_err());
        p[key] = old;
    }
    data["gold"] = json!(86);
    assert!(purchase::prepare(false, &data, &item, &p, "买家").is_err());
}

#[test]
fn bag_does_not_require_a_wallet_and_never_purchases_shortfalls() {
    let (mut item, mut p) = flower();
    let mut data = context();
    data["gold"] = Value::Null;
    item["id"] = json!("bag:45");
    item["category"] = json!("bag");
    item["bagBatchId"] = json!("45");
    item["bagStock"] = json!(3);
    item["unitPrice"] = json!(0);
    item["unitLabel"] = json!("背包");
    p["expectedUnitPrice"] = json!(0);
    p["giftId"] = json!("bag:45");
    p["bagBatchId"] = json!("45");
    let gift = purchase::prepare(false, &data, &item, &p, "买家").unwrap();
    item["bagScopeLabel"] = json!("本房可用");
    let review = purchase::review(false, &data, &item, &p, "买家").unwrap();
    assert_eq!(review["stock"], 3);
    assert_eq!(review["scope"], "本房可用");
    assert_eq!(review["batch"], "45");
    assert!(review["balance"].is_null() && review["batteries"].is_null());
    assert!(purchase::stock_validity(&json!({"bagExpiresAt":1})).is_zero());
    assert!(purchase::stock_validity(&item) > TTL);
    let form: HashMap<_, _> = gift.form.into_iter().collect();
    assert!(gift.path.ends_with("/sendBagMultiUser"));
    assert_eq!(form["price"], "0");
    assert_eq!(form["bag_id"], "45");
    assert!(!form.contains_key("coin_type"));
    assert_eq!(form["gift_id"], "123");
    for (key, value) in [
        ("bagStock", json!(2)),
        ("bagBatchId", json!("46")),
        ("bagExpiresAt", json!(1)),
    ] {
        let mut changed = item.clone();
        changed[key] = value;
        assert!(purchase::prepare(false, &data, &changed, &p, "买家").is_err());
    }
}

#[test]
fn sc_payment_matches_utf16_draft_and_cannot_be_retargeted() {
    let data = context();
    let tier =
        json!({"id":"8","level":1,"amount":30,"durationSec":60,"maxLength":4,"durationLabel":"1m"});
    let mut p = json!({"clientRequestId":"sc-test","roomId":"9","accountUid":"101","tierId":"8","text":"a\n🌸","amount":30});
    let sc = purchase::prepare(true, &data, &tier, &p, "买家").unwrap();
    let form: HashMap<_, _> = sc.form.into_iter().collect();
    assert!(sc.path.ends_with("/order/createOrder"));
    assert_eq!(form["pay_gold"], "30000");
    assert_eq!(form["goods_id"], "12");
    assert_eq!(form["context_id"], "99");
    assert_eq!(
        serde_json::from_str::<Value>(&form["biz_extra"]).unwrap(),
        json!({"msg":"a\n🌸","biz_id":8,"level":1,"trans_key":"","sc_image_id":0})
    );
    for text in ["a\n🌸b", "", "  ", "a\u{0}"] {
        p["text"] = json!(text);
        assert!(purchase::prepare(true, &data, &tier, &p, "买家").is_err());
    }
    p["text"] = json!("你好");
    p["amount"] = json!(2);
    assert!(purchase::prepare(true, &data, &tier, &p, "买家").is_err());
}

#[test]
fn new_quote_must_match_live_session_balance_and_anchor() {
    let (item, _) = flower();
    let mut data = context();
    data["items"] = json!([item]);
    assert!(check_offer(&data, &data, false, &item).is_ok());
    for key in [
        "roomId",
        "canonicalRoomId",
        "anchorUid",
        "anchorName",
        "accountUid",
        "gold",
        "liveStart",
    ] {
        let mut fresh = data.clone();
        fresh[key] = Value::Null;
        assert!(check_offer(&data, &fresh, false, &item).is_err());
    }
    let mut fresh = data.clone();
    fresh["items"][0]["quoteVersion"] = json!("price-changed");
    assert!(check_offer(&data, &fresh, false, &item).is_err());
}

#[test]
fn durable_record_survives_restart_and_detects_foreign_or_broken_entries() {
    let (item, p) = flower();
    let order = purchase::prepare(false, &context(), &item, &p, "买家").unwrap();
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let journal = || Journal {
        root: root.join("101"),
        key: "gift-99".into(),
    };
    assert!(journal().load().unwrap().is_none());
    journal().save(&order.receipt).unwrap();
    assert!(unresolved(&journal().load().unwrap().unwrap()));
    let result = receipt::submitted(
        order.receipt,
        &json!({"code":0,"data":{"order_id":"12345"}}),
    );
    journal().save(&result).unwrap();
    assert!(!unresolved(&journal().load().unwrap().unwrap()));
    let mut bad = result;
    bad["accountUid"] = json!("102");
    journal().save(&bad).unwrap();
    assert!(journal().load().is_err());
    fs::write(journal().root.join("gift-99.json"), b"{").unwrap();
    assert!(journal().load().is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn lost_reply_survives_restart_without_replaying_or_replacing_the_request() {
    let (item, p) = flower();
    let original = purchase::prepare(false, &context(), &item, &p, "买家")
        .unwrap()
        .receipt;
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let journal = || Journal {
        root: root.join("101"),
        key: "gift-99".into(),
    };
    let lost = journal()
        .dispatch_once(original.clone(), || {
            assert_eq!(journal().load().unwrap().unwrap(), original);
            Ok(None)
        })
        .unwrap();
    assert!(unresolved(&lost));
    let replay = journal()
        .dispatch_once(original.clone(), || panic!("duplicate POST"))
        .unwrap();
    assert_eq!(replay, lost);
    let mut other = original.clone();
    other["clientRequestId"] = json!("gift-next");
    assert_eq!(
        journal()
            .dispatch_once(other.clone(), || panic!("replaced original"))
            .unwrap_err(),
        BUSY
    );
    let late = receipt::submitted(
        original.clone(),
        &json!({"code":0,"data":{"order_id":"817"}}),
    );
    journal().save(&late).unwrap();
    assert_eq!(
        journal()
            .dispatch_once(original, || panic!("sent again"))
            .unwrap(),
        late
    );
    let cancelled = journal()
        .dispatch_once(other, || Err(STALE.to_owned()))
        .unwrap();
    assert_eq!(cancelled["status"], "rejected");
    assert!(!unresolved(&journal().load().unwrap().unwrap()));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn alternate_pc_recipients_never_use_an_ordinary_gift_form() {
    let info = json!({"official_room_id":0, "is_studio":false});
    let ordinary = json!({"anchor_team":null,"universal_interact_info_v2":{}});
    assert!(!catalog::special_recipient(&info, &ordinary));
    for special in [
        json!({"is_studio":true}),
        json!({"official_room_info":{"official_type":1}}),
        json!({"official_room_id":99}),
        json!({"all_special_types":[208]}),
    ] {
        assert!(catalog::special_recipient(&special, &ordinary));
    }
    for room in [
        json!({"anchor_team":{"members":[{"uid":42}]}}),
        json!({"universal_interact_info_v2":{"business_label":"multi_voice"}}),
    ] {
        assert!(catalog::special_recipient(&info, &room));
    }
}

#[test]
fn room_aliases_and_account_ids_accept_decimal_strings_without_rounding() {
    for id in [json!("9007199254740993"), json!(9007199254740993u64)] {
        assert!(matches_id(&id, "9007199254740993"));
        assert!(!matches_id(&id, "9007199254740992"));
    }
    for id in [Value::Null, json!("001"), json!(1.0), json!(true)] {
        assert!(!matches_id(&id, "1"));
    }
}

#[test]
fn sc_review_projects_the_quote_and_grants_only_that_request() {
    let data = context();
    let tier = json!({"id":"8","level":1,"amount":30,"durationSec":60,"maxLength":40,"durationLabel":"1m"});
    let payload = json!({"clientRequestId":"sc-example","roomId":"9","accountUid":"101",
        "tierId":"8","text":"你好\n<测试>","amount":30,"quoteVersion":"one-use.0",
        "anchorName":"wrong","balance":50000,"durationLabel":"1h"});
    let review = purchase::review(true, &data, &tier, &payload, "小林").unwrap();
    assert_eq!(
        review,
        json!({
            "kind":"sc", "account":"小林", "uid":"101", "anchor":"主播", "anchorUid":"301",
            "room":"9", "canonicalRoom":"99", "text":"你好\n<测试>",
            "duration":"1m", "amount":30, "batteries":300, "balance":300.0, "theme":"dark"
        })
    );
    let mut approval = PurchaseApproval {
        at: Instant::now(),
        request: payload.clone(),
        account: "小林".into(),
    };
    assert!(approval.allows(&payload, "小林"));
    assert!(!approval.allows(&payload, "另一账号"));
    for key in [
        "clientRequestId",
        "roomId",
        "accountUid",
        "tierId",
        "amount",
        "text",
        "quoteVersion",
    ] {
        let mut changed = payload.clone();
        changed[key] = json!("other");
        assert!(!approval.allows(&changed, "小林"));
    }
    approval.at -= Duration::from_secs(6);
    assert!(!approval.allows(&payload, "小林"));
}

#[test]
fn gift_review_projects_integer_gold_and_locks_each_purchase_field() {
    let (mut item, mut payload) = flower();
    let data = context();
    item["category"] = json!("blindbox");
    payload["giftName"] = json!("伪造礼物");
    payload["amount"] = json!(0);
    payload["reviewTheme"] = json!("light");
    let review = purchase::review(false, &data, &item, &payload, "买家").unwrap();
    assert_eq!(
        review,
        json!({
            "kind":"gift", "account":"买家", "uid":"101", "anchor":"主播", "anchorUid":"301",
            "room":"9", "canonicalRoom":"99", "gift":"花", "giftId":"123", "quantity":3,
            "category":"blindbox", "unit":0.29, "batteries":0.87, "amount":0.087, "balance":300.0, "theme":"light"
        })
    );
    payload.as_object_mut().unwrap().remove("reviewTheme");
    payload["quoteVersion"] = json!("approved.0");
    let approval = PurchaseApproval {
        at: Instant::now(),
        request: payload.clone(),
        account: "买家".into(),
    };
    assert!(approval.allows(&payload, "买家"));
    for key in [
        "clientRequestId",
        "roomId",
        "accountUid",
        "giftId",
        "quantity",
        "expectedUnitPrice",
        "bagBatchId",
        "quoteVersion",
    ] {
        let mut changed = payload.clone();
        changed[key] = json!(42);
        assert!(!approval.allows(&changed, "买家"));
    }
    payload["clientRequestId"] = json!("sc-other");
    assert!(purchase::prepare(false, &data, &item, &payload, "买家").is_err());
}

#[test]
fn gift_activation_matches_the_actual_order_total() {
    let direct = CONTROLS["gift-send-btn"].as_str();
    let armed = CONTROLS["gift-confirm-armed-btn"].as_str();
    assert!(!inline_allowed(false, 0, None));
    assert!(inline_allowed(false, 0, direct));
    assert!(inline_allowed(false, 99_999, direct));
    assert!(!inline_allowed(false, 100_000, direct));
    assert!(inline_allowed(false, 100_000, armed));
    assert!(!inline_allowed(false, 99_999, armed));
    assert!(!inline_allowed(true, 100_000, armed));
    assert!(!inline_allowed(true, 30_000, direct));
    assert!(!inline_allowed(true, 30_000, None));
    let confirm = CONTROLS["sc-commit-btn"].as_str();
    assert!(inline_allowed(true, 30_000, confirm));
    assert!(!inline_allowed(false, 30_000, confirm));
    assert!(!workbench_script().contains("/*DD_CONTROLS*/"));
}

#[test]
fn gift_reads_overlap_and_optional_auth_errors_block_the_quote() {
    let (tx, rx) = std::sync::mpsc::channel();
    let reads = gift_reads(
        || {
            for _ in 0..2 {
                rx.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            1
        },
        || {
            tx.send(()).unwrap();
            2
        },
        || {
            tx.send(()).unwrap();
            3
        },
    );
    assert_eq!(reads.unwrap(), (1, 2, 3));
    assert!(Connection::optional(Err(STALE.into())).is_err());
    assert!(Connection::optional(Err(LOGIN.into())).is_err());
    assert_eq!(Connection::optional(Err(NETWORK.into())), Ok(None));
}

#[test]
fn post_display_review_releases_only_delivered_sc_and_preserves_original_request() {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let journal = || Journal {
        root: root.join("101"),
        key: "sc-99".into(),
    };
    let old = json!({
        "clientRequestId":"sc-original","orderId":"1234567","accountUid":"101",
        "roomId":"99","canonicalRoomId":"99","status":"auditing","messageId":"93",
        "stages":{"submit":{"state":"done"},"charge":{"state":"done"},
                  "audit":{"state":"warn"},"display":{"state":"active"}}
    });
    for state in ["active", "done"] {
        let mut record = old.clone();
        record["stages"]["display"]["state"] = json!(state);
        journal().save(&record).unwrap();
        assert_eq!(
            journal().previous(&json!("sc-original")).unwrap(),
            Some(record)
        );
        assert_eq!(journal().previous(&json!("sc-next")).unwrap(), None);
    }
    for (path, value) in [
        ("/status", "uncertain"),
        ("/orderId", "sc-original"),
        ("/orderId", ""),
        ("/stages/submit/state", "pending"),
        ("/stages/charge/state", "warn"),
        ("/stages/display/state", "pending"),
        ("/stages/audit/state", "error"),
    ] {
        let mut record = old.clone();
        *record.pointer_mut(path).unwrap() = json!(value);
        journal().save(&record).unwrap();
        assert_eq!(journal().previous(&json!("sc-next")).unwrap_err(), BUSY);
    }
    fs::remove_dir_all(root).unwrap();
}
