use super::{
    confirm_room_read, current, events, numeric_id, room_read, session, url, web, Fault, LIVE_API,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Url};

fn unavailable(code: &'static str, text: &'static str) -> Value {
    json!({ "ok": false, "code": code, "error": text })
}

fn read_room_resource(
    app: &AppHandle,
    url: Url,
    resource: &'static str,
) -> Result<(Value, String), Fault> {
    let (operation, root, uid) = room_read(app)?;
    let generation = operation.generation;
    let active = || current(app, generation);
    let mut client = session::lease(app, &root, generation)?;
    let result = events::verified_room_result(client.read(url, resource, &active), || {
        confirm_room_read(&mut client, generation, &uid, &active, None)
    })?;
    Ok((result, uid))
}

pub fn emotes(app: &AppHandle, room: &str) -> Value {
    if !numeric_id(room, 12) {
        return unavailable("invalid-room", "直播间号无效。");
    }
    let result = read_room_resource(
        app,
        url(
            LIVE_API,
            "/xlive/web-ucenter/v2/emoticon/GetEmoticons",
            &[("platform", "pc"), ("room_id", room)],
        ),
        "emotes",
    );
    match result {
        Ok((response, _)) => json!({ "ok": true, "catalog": response["catalog"] }),
        Err(Fault::Expired | Fault::AccountChanged) => {
            unavailable("bili-signed-out", "请重新授权哔哩哔哩登录。")
        }
        Err(Fault::Cancelled | Fault::Rejected) => {
            unavailable("permission", "请先授权 DD 读取直播间表情。")
        }
        Err(_) => unavailable("unavailable", "直播间表情暂不可用。"),
    }
}

pub fn danmaku_text_limit(app: &AppHandle, room: &str) -> Value {
    if !numeric_id(room, 12) {
        return unavailable("invalid-room", "直播间号无效。");
    }
    let result = read_room_resource(
        app,
        url(
            LIVE_API,
            "/xlive/web-room/v1/index/getInfoByUser",
            &[("room_id", room)],
        ),
        "danmaku-text-limit",
    );
    match result {
        Ok((response, uid)) => {
            json!({ "ok": true, "roomId": room, "uid": uid, "maxLength": response["maxLength"] })
        }
        Err(Fault::Expired | Fault::AccountChanged) => {
            unavailable("bili-signed-out", "请重新授权哔哩哔哩登录。")
        }
        Err(Fault::Cancelled | Fault::Rejected) => {
            unavailable("permission", "请先登录 B 站以读取文字弹幕上限。")
        }
        Err(_) => unavailable("unavailable", "文字弹幕上限暂不可用。"),
    }
}

fn play_info(
    client: &web::Probe,
    room: &str,
    qn: u64,
    active: &impl Fn() -> bool,
) -> Result<Value, Fault> {
    client.read(
        url(
            LIVE_API,
            "/xlive/web-room/v2/index/getRoomPlayInfo",
            &[
                ("room_id", room),
                ("protocol", "1"),
                ("format", "1,2"),
                ("codec", "0"),
                ("qn", &qn.to_string()),
                ("platform", "web"),
            ],
        ),
        "playback",
        active,
    )
}

const ORIGINAL_QN: u64 = 10000;
const FALLBACK_QN: u64 = 150;

pub fn playback(app: &AppHandle, room: &str, all_qualities: bool) -> Value {
    if !numeric_id(room, 12) {
        return Value::Null;
    }
    let load = || -> Result<Value, Fault> {
        let (operation, root, uid) = room_read(app)?;
        let generation = operation.generation;
        let active = || current(app, generation);
        let mut client = session::lease(app, &root, generation)?;
        let mut requested = ORIGINAL_QN;
        let mut first = play_info(&client, room, requested, &active);
        if first.as_ref().is_err_and(|error| *error == Fault::Expired) {
            confirm_room_read(&mut client, generation, &uid, &active, None)?;
        }
        if active()
            && (first
                .as_ref()
                .is_err_and(|error| matches!(error, Fault::Unavailable | Fault::InvalidResponse))
                || first.as_ref().is_ok_and(|result| {
                    result["playable"] == true && result["variant"]["url"].is_null()
                }))
        {
            requested = FALLBACK_QN;
            first = play_info(&client, room, requested, &active);
            if first.as_ref().is_err_and(|error| *error == Fault::Expired) {
                confirm_room_read(&mut client, generation, &uid, &active, None)?;
            }
        }
        let first = first?;
        let id = first["id"].as_str().ok_or(Fault::InvalidResponse)?;
        let variant = &first["variant"];
        let Some(url) = variant["url"].as_str() else {
            confirm_room_read(&mut client, generation, &uid, &active, None)?;
            return Ok(json!({"id":id,"live":first["live"]}));
        };
        let mut options = BTreeMap::new();
        let current = variant["qn"].as_u64();
        if let Some(qn) = current {
            options.insert(qn, json!({"qn":qn,"url":url,"label":variant["label"]}));
        }
        let accepted: Vec<_> = variant["accepted"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .collect();
        if all_qualities {
            let deadline = Instant::now() + Duration::from_secs(22);
            let candidate_active = || active() && Instant::now() < deadline;
            for candidate_qn in accepted
                .iter()
                .copied()
                .filter(|qn| Some(*qn) != current && *qn != requested)
            {
                if !candidate_active() {
                    break;
                }
                let Ok(result) = play_info(&client, id, candidate_qn, &candidate_active) else {
                    continue;
                };
                if result["id"] != id {
                    continue;
                }
                let candidate = &result["variant"];
                if let (Some(qn), Some(url)) = (candidate["qn"].as_u64(), candidate["url"].as_str())
                {
                    options
                        .entry(qn)
                        .or_insert_with(|| json!({"qn":qn,"url":url,"label":candidate["label"]}));
                }
            }
        }
        confirm_room_read(&mut client, generation, &uid, &active, None)?;
        let mut result = json!({
            "id": id, "live": first["live"], "playback": url,
            "qualityOptions": options.into_values().collect::<Vec<_>>(),
            "hasQualityChoices": !all_qualities && accepted.len() > 1,
        });
        if let Some(qn) = current {
            result["currentQn"] = json!(qn);
        }
        Ok(result)
    };
    load().unwrap_or(Value::Null)
}
