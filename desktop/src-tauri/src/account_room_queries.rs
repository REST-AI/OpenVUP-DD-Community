// Only these read-only platform calls may use profile credentials. The service
// supplies unsigned search parameters; the native host owns WBI and all cookies.
use super::*;

fn query_target(raw: &str) -> Result<Url, Fault> {
    let target = Url::parse(raw).map_err(|_| Fault::Rejected)?;
    if raw.len() > 4096
        || target.scheme() != "https"
        || !target.username().is_empty()
        || target.password().is_some()
        || target.port().is_some()
        || target.fragment().is_some()
    {
        return Err(Fault::Rejected);
    }
    let pairs = target.query_pairs().collect::<Vec<_>>();
    let args = pairs
        .iter()
        .map(|(k, v)| (k.as_ref(), v.as_ref()))
        .collect::<Vec<_>>();
    let valid = match (target.host_str(), target.path(), args.as_slice()) {
        (Some("api.live.bilibili.com"), "/av/v1/SuperChat/getMessageList", [("room_id", id)])
        | (Some("api.live.bilibili.com"), "/room/v1/Room/room_init", [("id", id)])
        | (
            Some("api.live.bilibili.com"),
            "/live_user/v1/UserInfo/get_anchor_in_room",
            [("roomid", id)],
        )
        | (
            Some("api.live.bilibili.com"),
            "/xlive/web-room/v1/index/getRoomBaseInfo",
            [("req_biz", "web_room_componet"), ("room_ids", id)],
        ) => numeric_id(id, 12),
        (
            Some("api.live.bilibili.com"),
            "/xlive/web-room/v2/index/getRoomPlayInfo",
            [("room_id", id), ("protocol", "1"), ("format", "1,2"), ("codec", "0"), ("qn", qn), ("platform", "web")],
        ) => numeric_id(id, 12) && qn.parse::<u32>().is_ok_and(|v| (1..=100000).contains(&v)),
        (
            Some("api.live.bilibili.com"),
            "/xlive/web-interface/v1/index/getList",
            [("platform", "web"), ("parent_area_id", "0" | "2" | "6" | "9"), ("area_id", "0"), ("page", "1" | "2")],
        ) => true,
        (Some("api.live.bilibili.com"), "/room/v1/Room/get_status_info_by_uids", values) => {
            (1..=30).contains(&values.len())
                && values
                    .iter()
                    .all(|(k, v)| *k == "uids[]" && numeric_id(v, 20))
        }
        (
            Some("api.bilibili.com"),
            "/x/web-interface/wbi/search/type",
            [("keyword", keyword), ("page", page), ("search_type", "live_user" | "live_room")]
            | [("keyword", keyword), ("order", "online"), ("page", page), ("search_type", "live_user" | "live_room")],
        ) => {
            !keyword.trim().is_empty()
                && keyword.chars().count() <= 64
                && !keyword
                    .chars()
                    .any(|c| c.is_control() || "!'()*".contains(c))
                && page.parse::<u8>().is_ok_and(|v| (1..=50).contains(&v))
        }
        _ => false,
    };
    if valid {
        Ok(target)
    } else {
        Err(Fault::Rejected)
    }
}

fn room_reply(result: Result<Value, Fault>) -> Value {
    match result {
        Ok(data) => json!({"data":data}),
        Err(Fault::Expired | Fault::AccountChanged) => {
            json!({"error":fault_code(Fault::RoomDenied)})
        }
        Err(other) => json!({"error":fault_code(other)}),
    }
}

fn batch_width(targets: &[Result<Url, Fault>]) -> Result<usize, Fault> {
    if targets.is_empty() || targets.len() > 16 || targets.iter().all(Result::is_err) {
        return Err(Fault::Rejected);
    }
    if targets.iter().all(|target| {
        target
            .as_ref()
            .is_ok_and(|url| url.path() == "/room/v1/Room/room_init")
    }) {
        Ok(5)
    } else if targets.len() <= 8 {
        Ok(8)
    } else {
        Err(Fault::Rejected)
    }
}

fn fetch_batch(
    app: &AppHandle,
    urls: &[String],
    generation: u64,
    canceled: &AtomicBool,
) -> Result<Vec<Value>, Fault> {
    if !(1..=16).contains(&urls.len()) {
        return Err(Fault::Rejected);
    }
    let targets = urls.iter().map(|s| query_target(s)).collect::<Vec<_>>();
    let width = batch_width(&targets)?;
    with_room_identity(
        app,
        generation,
        canceled,
        urls.len(),
        |profile, uid, client, active| {
            let nav_url = url(API, "/x/web-interface/nav", &[]);
            let nav = read(
                client,
                nav_url.clone(),
                room_headers(profile, nav_url, uid, None, generation)?,
                active,
                generation,
            )?;
            if nav["isLogin"] != true || decimal(&nav["mid"], 20).as_deref() != Some(uid) {
                return Err(Fault::AccountChanged);
            }
            let prepare = |target: Result<Url, Fault>| -> Result<_, Fault> {
                if !active() {
                    return Err(Fault::Cancelled);
                }
                let mut target = target?;
                if target.host_str() == Some("api.bilibili.com") {
                    target
                        .query_pairs_mut()
                        .append_pair("wts", &(epoch_millis() / 1000).to_string());
                    target = sign_query(&nav, target)?;
                }
                let cookies = room_headers(profile, target.clone(), uid, None, generation)?;
                Ok((target, cookies))
            };
            let mut results = Vec::with_capacity(targets.len());
            for chunk in targets.chunks(width) {
                if !active() {
                    return Err(Fault::Cancelled);
                }
                let requests = chunk.iter().cloned().map(prepare).collect::<Vec<_>>();
                thread::scope(|scope| {
                    let handles = requests
                        .into_iter()
                        .map(|request| {
                            request.map(|(target, cookies)| {
                                scope.spawn(move || {
                                    read(client, target, cookies, active, generation)
                                })
                            })
                        })
                        .collect::<Vec<_>>();
                    results.extend(handles.into_iter().map(|result| {
                        result.and_then(|job| job.join().unwrap_or(Err(Fault::Unavailable)))
                    }));
                });
            }
            if !active() {
                return Err(Fault::Cancelled);
            }
            Ok(results.into_iter().map(room_reply).collect())
        },
    )
}

pub fn room_queries(
    app: &AppHandle,
    urls: &[String],
    generation: u64,
    canceled: &AtomicBool,
) -> Value {
    match fetch_batch(app, urls, generation, canceled) {
        Ok(results) => json!({"results":results}),
        Err(fault) => json!({"error":fault_code(fault)}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn larger_batches_are_only_for_valid_status_queries_and_bound_io() {
        let mut targets =
            vec![query_target(&format!("{LIVE_API}/room/v1/Room/room_init?id=1")); 17];
        assert_eq!(batch_width(&targets), Err(Fault::Rejected));
        targets.pop();
        assert_eq!(batch_width(&targets), Ok(5));
        targets[0] = Err(Fault::Rejected);
        assert_eq!(batch_width(&targets), Err(Fault::Rejected));
        targets[0] = query_target(&format!(
            "{LIVE_API}/av/v1/SuperChat/getMessageList?room_id=42"
        ));
        assert_eq!(batch_width(&targets), Err(Fault::Rejected));
        assert_eq!(batch_width(&targets[..8]), Ok(8));
    }

    #[test]
    fn a_room_denial_preserves_the_other_batch_results() {
        let results = [
            Ok(json!({"live_status":1})),
            Err(Fault::Expired),
            Err(Fault::AccountChanged),
            Err(Fault::Limited),
        ];
        let replies = verified_room_result(
            Ok(results.into_iter().map(room_reply).collect::<Vec<_>>()),
            || Ok(()),
        )
        .unwrap();
        assert_eq!(
            Value::Array(replies),
            json!([{"data":{"live_status":1}},{"error":"room-denied"},{"error":"room-denied"},{"error":"limited"}])
        );
    }
    #[test]
    fn private_reads_only_accept_prescribed_platform_operations() {
        for path in [
            "/av/v1/SuperChat/getMessageList?room_id=123",
            "/room/v1/Room/room_init?id=123",
            "/room/v1/Room/get_status_info_by_uids?uids%5B%5D=123&uids%5B%5D=42",
            "/xlive/web-room/v2/index/getRoomPlayInfo?room_id=42&protocol=1&format=1,2&codec=0&qn=10000&platform=web",
            "/xlive/web-room/v1/index/getRoomBaseInfo?req_biz=web_room_componet&room_ids=42",
            "/xlive/web-interface/v1/index/getList?platform=web&parent_area_id=9&area_id=0&page=1",
            "/live_user/v1/UserInfo/get_anchor_in_room?roomid=42",
        ] { assert!(query_target(&format!("{LIVE_API}{path}")).is_ok()); }
        assert!(query_target(&format!(
            "{API}/x/web-interface/wbi/search/type?keyword=测试&page=1&search_type=live_user"
        ))
        .is_ok());
        for target in [
            "https://example.com/room/v1/Room/room_init?id=42",
            "https://api.live.bilibili.com/msg/send?room_id=42",
            "https://api.live.bilibili.com/room/v1/Room/room_init?id=42&id=43",
            "https://api.live.bilibili.com/room/v1/Room/room_init?id=0",
            "https://api.live.bilibili.com/room/v1/Room/room_init?id=42#junk",
            "https://api.bilibili.com/x/web-interface/wbi/search/type?keyword=x&page=3&search_type=live_user&w_rid=other",
        ] { assert!(query_target(target).is_err()); }
    }
}
