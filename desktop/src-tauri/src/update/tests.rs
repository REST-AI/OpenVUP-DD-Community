use super::*;
use serde_json::{json, Value};

#[test]
fn release_urls_are_versioned_platform_specific_and_direct() {
    let cdn = "https://assets.openvup.app/dd/desktop/0.4.1/OpenVUP-DD-x64-setup.exe";
    let mac = "https://openvup.app/apps/dd/updates/0.4.1/OpenVUP-DD-0.4.1-arm64.app.tar.gz";
    let allowed = |url: &str, target| download_allowed(&Url::parse(url).unwrap(), "0.4.1", target);
    assert!(allowed(cdn, "windows"));
    assert!(allowed(mac, "darwin"));
    assert!(!allowed(mac, "windows"));
    assert!(!allowed(cdn, "darwin"));
    for invalid in [
        cdn.replace("https:", "http:"),
        cdn.replace("assets.", "assets.bad."),
        cdn.replace("assets.", "someone@assets."),
        cdn.replace(".app/", ".app:5341/"),
        cdn.replace("/dd/", "/other/"),
        cdn.replace("0.4.1", "0.4.2"),
        cdn.replace("OpenVUP", "remote/OpenVUP"),
        cdn.replace("OpenVUP", "remote%2fOpenVUP"),
        cdn.replace("OpenVUP", "%2e%2e%5cOpenVUP"),
        cdn.replace(".exe", ".msi"),
        format!("{cdn}?location=elsewhere"),
        format!("{cdn}#fragment"),
    ] {
        assert!(!allowed(&invalid, "windows"), "{invalid}");
    }
    for invalid in ["0.4.1-rc.1", "0.4.1+build", "0.4", "0.4.65536", "00.4.1"] {
        let url = Url::parse(&cdn.replace("0.4.1", invalid)).unwrap();
        assert!(!download_allowed(&url, invalid, "windows"));
    }
}

#[test]
fn deferral_does_not_hide_a_newer_release_or_survive_a_fresh_launch() {
    let now = Instant::now();
    let schedule = Schedule {
        later: Some(("0.4.1".into(), now)),
        ..Schedule::default()
    };
    assert!(schedule.deferred("0.4.1", now + CHECK_INTERVAL));
    assert!(!schedule.deferred("0.4.2", now + CHECK_INTERVAL));
    assert!(!schedule.deferred("0.4.1", now + REMIND_LATER));
    assert!(!Schedule::default().deferred("0.4.1", now));
}

#[test]
fn transient_failure_backoff_is_bounded_and_resets_after_recovery() {
    let mut schedule = Schedule::default();
    for seconds in [60, 120, 240, 480, 900, 900] {
        assert_eq!(schedule.delay(true), Duration::from_secs(seconds));
    }
    for _ in 0..300 {
        assert_eq!(schedule.delay(true), CHECK_INTERVAL);
    }
    assert_eq!(schedule.delay(false), CHECK_INTERVAL);
    assert_eq!(schedule.delay(true), FOCUS_COOLDOWN);
}

#[test]
fn package_download_handles_unknown_length_and_rejects_oversize_transfers() {
    assert!(valid_size(1, None));
    assert!(valid_size(MAX_PACKAGE, Some(MAX_PACKAGE)));
    assert!(!valid_size(MAX_PACKAGE + 1, None));
    assert!(!valid_size(0, Some(MAX_PACKAGE + 1)));
    assert!(!valid_size(0, Some(0)));
    assert!(!valid_size(101, Some(100)));
}

#[test]
fn desktop_config_requires_signed_versions_and_quiet_restart() {
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let update = &config["plugins"]["updater"];
    assert_eq!(
        update["endpoints"],
        json!(["https://openvup.app/apps/dd/updates/{{target}}-{{arch}}.json"])
    );
    assert_eq!(update["requireSignedVersion"], true);
    assert_eq!(update["windows"]["installMode"], "quiet");
    assert_eq!(update["allowDowngrades"], false);
    assert_eq!(config["bundle"]["windows"]["allowDowngrades"], false);
    assert!(!include_str!("../../updater.pub").trim().is_empty());
}

fn offline_release(version: &str) -> Option<Update> {
    // Public test vector from tauri-plugin-updater 2.14.1 offline_tests.
    // This is the signature of the four bytes "test" for version 2.0.0.
    const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE0OUVGNDc0NkZBNkU2RDcKUldUWDVxWnZkUFNlcERHV2cyYno4bjZBclFuQk13Z1FLMWdlVm9zb3JjYkx6Y3VuRCtLSitjWWU=";
    const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUWDVxWnZkUFNlcFBGMnpzanZQL0wvVFF0QkxSbldSdmFxKzRvbUsxVUV1Z3RRcC9VU3JHaUkxdjc2MnNEeTNpZDNhb3I3YlJDOUVUeWVvdDZsTUhIcldvWjVoalVNMVFjPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzkxNjQ5MDUxCWZpbGU6cGF5bG9hZAl2ZXJzaW9uOjIuMC4wCkREcTJDTE9FbDVjUW1DMmVKUkhsblpQVlZpT1pzdTFDanBQS1FvZWk0QS9YQmZrRHFHTzBCK1FNcmNySGdFUTVxVjNtbmU3NXRkRldoSnBxVVhoOUFBPT0=";
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), config["plugins"]["updater"].clone());
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap();
    let updater = app
        .updater_builder()
        .pubkey(KEY)
        .executable_path("test-path/OpenVUP DD.app/Contents/MacOS/openvup-dd")
        .configure_client(|_| panic!("offline test attempted a network request"))
        .build()
        .unwrap();
    updater
        .restore_update(json!({
            "version":version,
            "url":format!("https://assets.openvup.app/dd/desktop/{version}/DD.exe"),
            "signature":SIGNATURE
        }))
        .unwrap()
}

#[test]
fn actual_updater_verifies_bytes_version_and_revocation_without_installing() {
    let signed = offline_release("2.0.0").unwrap();
    signed.verify(b"test").unwrap();
    assert!(signed.verify(b"truncated").is_err());
    let wrong = offline_release("2.0.1").unwrap();
    assert!(matches!(
        wrong.verify(b"test"),
        Err(tauri_plugin_updater::Error::SignedVersionMismatch { .. })
    ));
    assert!(offline_release("0.0.1").is_none());
    assert!(still_published(&signed, Some(&signed)));
    assert!(!still_published(&signed, None));
    assert!(!still_published(&signed, Some(&wrong)));
    let mut replaced = signed.clone();
    replaced.signature = "other".into();
    assert!(!still_published(&signed, Some(&replaced)));
    replaced = signed.clone();
    replaced.download_url =
        Url::parse("https://assets.openvup.app/dd/desktop/2.0.0/DD-2.exe").unwrap();
    assert!(!still_published(&signed, Some(&replaced)));
}

#[test]
fn only_complete_signed_responses_can_finish_the_download() {
    let signed = offline_release("2.0.0").unwrap();
    let mut stages = Vec::new();
    let response = |status, body: &'static str| {
        tauri::http::Response::builder()
            .status(status)
            .body(body)
            .unwrap()
            .into()
    };
    tauri::async_runtime::block_on(async {
        let bytes = read_package(&signed, response(200, "test"), |stage| stages.push(stage))
            .await
            .unwrap();
        assert_eq!(&bytes, b"test");
        assert!(matches!(
            stages.as_slice(),
            [
                Stage::Download {
                    received: 4,
                    total: Some(4)
                },
                Stage::Verifying
            ]
        ));
        for status in [204, 206, 302, 403, 404, 500] {
            assert!(matches!(
                read_package(&signed, response(status, "test"), |_| panic!(
                    "unexpected progress"
                ))
                .await,
                Err(Failure::Download)
            ));
        }
        assert!(matches!(
            read_package(&signed, response(200, ""), |_| {}).await,
            Err(Failure::Download)
        ));
        assert!(matches!(
            read_package(&signed, response(200, "bad bytes"), |_| {}).await,
            Err(Failure::Signature)
        ));
    });
}

#[test]
fn only_the_top_level_workbench_location_is_eligible_for_update_commands() {
    for path in ["/", "/index.html"] {
        let url = Url::parse(&format!("http://127.0.0.1:5341{path}")).unwrap();
        assert!(update_origin("main", &url));
        for label in [
            "unavailable",
            "dd-bili-login-1",
            "danmaku-wall",
            "main-window",
        ] {
            assert!(!update_origin(label, &url));
        }
    }
    for url in [
        "about:blank",
        "tauri://localhost/index.html",
        "http://127.0.0.1:5341/?view=danmaku",
        "http://127.0.0.1:5341/index.html#other",
        "http://127.0.0.1:5341/another.html",
        "http://127.0.0.1:4173/",
        "http://localhost:5341/",
        "http://other@127.0.0.1:5341/",
        "https://127.0.0.1:5341/",
        "https://openvup.app/",
    ] {
        assert!(!update_origin("main", &Url::parse(url).unwrap()), "{url}");
    }
}

fn snapshot(panel: &progress::Panel) -> Value {
    serde_json::to_value(panel.snapshot()).unwrap()
}

#[test]
fn silent_handoff_only_annotates_the_same_still_available_offer_without_consent() {
    let mut candidate = offline_release("2.0.0").unwrap();
    candidate.body = Some("更新说明".into());
    let pending = Some("2.0.0".to_string());
    assert!(quiet::resume_notice(pending.clone(), None).is_none());
    for target in [None, Some("2.0.1".to_string())] {
        let other = quiet::resume_notice(target, Some(candidate.clone())).unwrap();
        assert_eq!(other.body, candidate.body);
    }
    let retry = quiet::resume_notice(pending, Some(candidate)).unwrap();
    let panel = progress::Panel::new();
    let id = prompt(&panel, &retry);
    let notes = snapshot(&panel)["notes"].as_str().unwrap().to_string();
    assert!(notes.starts_with("上次安装未完成") && notes.ends_with("\n更新说明"));
    assert!(!panel.respond(&id, Action::Retry));
    assert!(panel.respond(&id, Action::Accept));
}

fn prompt(panel: &progress::Panel, update: &Update) -> String {
    assert!(panel.offer(update));
    let offer = snapshot(panel);
    assert_eq!(offer["phase"], "offer");
    let id = offer["id"].as_str().unwrap();
    assert!(!id.is_empty());
    id.to_owned()
}

#[test]
fn snapshot_is_replayable_plain_data_without_release_or_installer_authority() {
    let panel = progress::Panel::new();
    let mut update = offline_release("2.0.0").unwrap();
    update.body = Some(format!(
        "第一行\n\u{2066}第二行\u{202e}\u{0000}{}",
        "字".repeat(600)
    ));
    assert!(snapshot(&panel).is_null());
    let id = prompt(&panel, &update);
    assert!(!panel.offer(&update));
    let mut expected = json!({
        "id": id, "phase":"offer", "version": update.version, "currentVersion": update.current_version,
        "notes": format!("第一行\n第二行{}", "字".repeat(493)),
    });
    assert_eq!(snapshot(&panel), expected);
    assert!(panel.respond(&id, Action::Accept));
    expected["phase"] = json!("download");
    expected["received"] = json!(0);
    expected["total"] = Value::Null;
    assert_eq!(snapshot(&panel), expected);
    assert!(panel.set(Stage::Download {
        received: 500,
        total: Some(2000)
    }));
    expected["received"] = json!(500);
    expected["total"] = json!(2000);
    assert_eq!(snapshot(&panel), expected);
    assert_eq!(snapshot(&panel), expected);
    for (stage, label) in [
        (Stage::Verifying, "verifying"),
        (Stage::Waiting, "waiting"),
        (Stage::Dialog, "dialog"),
        (Stage::Confirming, "confirming"),
        (Stage::Installing, "installing"),
    ] {
        assert!(panel.set(stage));
        let current = snapshot(&panel);
        assert_eq!(current["phase"], label);
        assert_eq!(current["id"], id);
        assert!(current.get("received").is_none() && current.get("total").is_none());
    }
    assert!(!panel.set(Stage::Installing));
    assert!(!panel.respond(&id, Action::Cancel));
    assert!(!panel.begin_close());
    assert!(panel.fail(Failure::Install));
    assert!(panel.begin_close());
    assert!(!panel.offer(&update));
}

#[test]
fn consent_is_bound_to_the_active_prompt_and_retry_gets_a_fresh_id() {
    let panel = progress::Panel::new();
    let update = offline_release("2.0.0").unwrap();
    let old = prompt(&panel, &update);
    assert!(panel.respond(&old, Action::Later));
    let id = prompt(&panel, &update);
    assert_ne!(old, id);
    assert!(!panel.respond(&old, Action::Accept));
    for value in ["cancel", "dismiss", "retry", "install", "open"] {
        assert!(!panel.respond(&id, serde_json::from_value(json!(value)).unwrap()));
    }
    assert!(!panel.set(Stage::Installing));
    assert!(panel.respond(&id, Action::Accept));
    for action in [
        Action::Accept,
        Action::Retry,
        Action::Later,
        Action::Dismiss,
    ] {
        assert!(!panel.respond(&id, action));
    }
    assert!(!panel.set(Stage::Installing));
    assert!(panel.fail(Failure::Signature));
    let error = snapshot(&panel);
    let error_id = error["id"].as_str().unwrap();
    assert_ne!(error_id, id);
    assert_eq!(error["phase"], "error");
    assert_eq!(error["message"], "此更新暂时无法安装，请稍后重试。");
    assert_eq!(error["message"], Failure::InvalidRelease.message());
    assert!(!panel.respond(&id, Action::Retry));
    for action in [Action::Accept, Action::Cancel, Action::Dismiss] {
        assert!(!panel.respond(error_id, action));
    }
    assert!(panel.respond(error_id, Action::Retry));
    assert!(!panel.respond(error_id, Action::Retry));
    assert!(!panel.respond(error_id, Action::Cancel));
    assert_eq!(snapshot(&panel)["phase"], "confirming");
    assert_ne!(snapshot(&panel)["id"], error_id);
    assert!(panel.fail(Failure::Withdrawn));
    let withdrawal = snapshot(&panel);
    assert_eq!(withdrawal["phase"], "withdrawn");
    let withdrawal_id = withdrawal["id"].as_str().unwrap();
    for action in [Action::Accept, Action::Cancel, Action::Retry, Action::Later] {
        assert!(!panel.respond(withdrawal_id, action));
    }
    assert!(panel.respond(withdrawal_id, Action::Dismiss));
    assert!(snapshot(&panel).is_null());
    let next = prompt(&panel, &update);
    assert!(panel.respond(&next, Action::Accept));
    assert!(panel.fail(Failure::Check));
    assert!(panel.respond(snapshot(&panel)["id"].as_str().unwrap(), Action::Later));
    assert!(snapshot(&panel).is_null());
}

#[test]
fn cancellation_or_shutdown_cannot_be_overwritten_by_late_progress_and_errors() {
    let update = offline_release("2.0.0").unwrap();
    for stage in [
        Stage::Download {
            received: 1,
            total: None,
        },
        Stage::Verifying,
        Stage::Waiting,
        Stage::Dialog,
        Stage::Confirming,
    ] {
        let panel = progress::Panel::new();
        let id = prompt(&panel, &update);
        assert!(panel.respond(&id, Action::Accept));
        assert!(panel.set(stage));
        assert!(panel.respond(&id, Action::Cancel));
        assert!(!panel.respond(&id, Action::Cancel));
        assert!(!panel.set(Stage::Confirming));
        assert!(!panel.set(Stage::Installing));
        assert!(!panel.fail(Failure::Download));
        assert!(snapshot(&panel).is_null());
        let id = prompt(&panel, &update);
        assert!(panel.respond(&id, Action::Accept));
        assert!(panel.set(stage));
        assert!(panel.begin_close());
        assert!(!panel.set(Stage::Installing));
        assert!(!panel.offer(&update));
    }
}

#[test]
fn an_install_racing_cancellation_has_exactly_one_winner() {
    let update = offline_release("2.0.0").unwrap();
    let barrier = std::sync::Barrier::new(2);
    for _ in 0..12 {
        let panel = progress::Panel::new();
        let id = prompt(&panel, &update);
        assert!(panel.respond(&id, Action::Accept));
        assert!(panel.set(Stage::Confirming));
        std::thread::scope(|scope| {
            let cancel = scope.spawn(|| {
                barrier.wait();
                panel.respond(&id, Action::Cancel)
            });
            barrier.wait();
            let installing = panel.set(Stage::Installing);
            assert_ne!(installing, cancel.join().unwrap());
            assert_eq!(installing, snapshot(&panel)["phase"] == "installing");
        });
    }
}

#[test]
fn early_or_coalesced_replies_do_not_leave_the_scheduler_blocked() {
    let update = offline_release("2.0.0").unwrap();
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(2), async {
            let panel = progress::Panel::new();
            let id = prompt(&panel, &update);
            assert!(panel.respond(&id, Action::Accept));
            assert!(panel.respond(&id, Action::Cancel));
            assert!(!panel.accepted().await);
            let id = prompt(&panel, &update);
            assert!(panel.respond(&id, Action::Accept));
            assert!(panel.accepted().await);
            let ((), ()) = tokio::join!(panel.cancelled(), async {
                tokio::task::yield_now().await;
                assert!(panel.respond(&id, Action::Cancel));
            });
            let id = prompt(&panel, &update);
            assert!(panel.respond(&id, Action::Accept));
            assert!(panel.fail(Failure::Withdrawn));
            let ((), ()) = tokio::join!(panel.dismissed(), async {
                tokio::task::yield_now().await;
                assert!(panel.respond(snapshot(&panel)["id"].as_str().unwrap(), Action::Dismiss));
            });
            prompt(&panel, &update);
            assert!(panel.begin_close());
            assert!(!panel.accepted().await);
        })
        .await
        .unwrap();
    });
}
