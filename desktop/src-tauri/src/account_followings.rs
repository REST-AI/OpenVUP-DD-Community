use super::{probe, url, web, Anchor, Fault, LIVE_API};
use std::{collections::BTreeMap, path::Path, thread};
use tauri::AppHandle;

fn page(
    probe: &web::Probe,
    page: usize,
    active: &impl Fn() -> bool,
) -> Result<(usize, Vec<Anchor>), Fault> {
    let mut response = probe.read(
        url(
            LIVE_API,
            "/xlive/web-ucenter/user/following",
            &[
                ("page", &page.to_string()),
                // The upstream accepts a larger value but may return only the first
                // ten rooms with a successful response.
                ("page_size", "10"),
                ("ignoreRecord", "1"),
                ("hit_ab", "true"),
            ],
        ),
        "following",
        active,
    )?;
    let pages = response["pages"]
        .as_u64()
        .filter(|pages| *pages <= 500)
        .ok_or(Fault::InvalidResponse)? as usize;
    let rows =
        serde_json::from_value(response["rows"].take()).map_err(|_| Fault::InvalidResponse)?;
    Ok((pages, rows))
}

pub(super) fn read_followings(
    app: &AppHandle,
    root: &Path,
    client: &web::Probe,
    active: &(impl Fn() -> bool + Sync),
) -> Result<Vec<Anchor>, Fault> {
    let (count, first) = page(client, 1, active)?;
    let readers = count.saturating_sub(1).min(4);
    let (batches, live) = thread::scope(|scope| {
        let workers: Vec<_> = (0..readers)
            .map(|index| {
                scope.spawn(move || {
                    let client = probe(app, root)?;
                    let mut rows = Vec::new();
                    for number in (index + 2..=count).step_by(readers) {
                        let (_, page) = page(&client, number, active)?;
                        rows.push((number, page));
                    }
                    Ok::<_, Fault>(rows)
                })
            })
            .collect();
        // Use the original WebView while the other four are loading followings pages.
        let live = client.read(
            url(
                LIVE_API,
                "/xlive/web-ucenter/v1/xfetter/GetWebList",
                &[("hit_ab", "true")],
            ),
            "live",
            active,
        );
        let batches = workers
            .into_iter()
            .map(|worker| worker.join().unwrap_or(Err(Fault::Unavailable)))
            .collect::<Result<Vec<_>, _>>();
        (batches, live)
    });
    let mut pages = BTreeMap::from([(1, first)]);
    pages.extend(batches?.into_iter().flatten());
    let mut popularity = BTreeMap::new();
    match live {
        Ok(value) => {
            for entry in value["rooms"].as_array().into_iter().flatten() {
                if let Some(id) = entry["id"].as_str() {
                    popularity.insert(id.to_owned(), entry["popularity"].as_u64());
                }
            }
        }
        Err(Fault::Expired) => return Err(Fault::Expired),
        Err(Fault::Cancelled) => return Err(Fault::Cancelled),
        Err(_) => {}
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut anchors = Vec::new();
    for mut anchor in pages.into_values().flatten() {
        if seen.insert(anchor.id.clone()) {
            if anchor.live == Some(true) {
                anchor.popularity = popularity.get(&anchor.id).copied().flatten();
            }
            anchors.push(anchor);
            if anchors.len() == 5000 {
                break;
            }
        }
    }
    Ok(anchors)
}
