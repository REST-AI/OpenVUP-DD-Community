use super::{
    begin, dismiss_login, identity, numeric_id, probe, state, update_timestamp, web, write_json,
    Account, Consent, Fault, Identity, LOGIN_LIMIT, PROBE_ID,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, WindowEvent};

const MAX_SAVED: usize = 16;
const MAX_RETIRED: usize = 32;
const PROFILE_LOOKUP_LIMIT: Duration = Duration::from_secs(14);

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Catalog {
    pub(super) active: u32,
    next: u32,
    saved: Vec<u32>,
    retired: Vec<u32>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self {
            active: 0,
            next: 1,
            saved: vec![0],
            retired: Vec::new(),
        }
    }
}

impl Catalog {
    pub(super) fn load(directory: &Path) -> Self {
        let path = directory.join("profiles.json");
        if !fs::metadata(&path).is_ok_and(|meta| meta.len() <= 8192) {
            return Self::default();
        }
        fs::read(path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<Self>(&raw).ok())
            .filter(Self::valid)
            .unwrap_or_default()
    }

    fn valid(&self) -> bool {
        let mut unique = BTreeSet::new();
        self.saved.len() <= MAX_SAVED + 1
            && self.retired.len() <= MAX_RETIRED
            && self.saved.contains(&self.active)
            && self
                .saved
                .iter()
                .chain(&self.retired)
                .all(|id| *id < self.next && unique.insert(*id))
    }
}

pub(super) fn profile_root(directory: &Path, id: u32) -> PathBuf {
    if id == 0 {
        directory.to_owned()
    } else {
        directory.join(format!("profile-{id}"))
    }
}

struct Work {
    app: AppHandle,
    write: bool,
}

impl Work {
    fn start(app: &AppHandle, write: bool) -> Result<Self, Fault> {
        let state = state(app);
        let mut account = state.lock().unwrap();
        if !account.supported {
            return Err(Fault::Unsupported);
        }
        if account.consent.purge_pending {
            return Err(Fault::Purge);
        }
        if account.phase == "revoking"
            || if write {
                account.profile_write || account.interactive_login.is_some() || account.sending
            } else {
                account.profile_read
            }
        {
            return Err(Fault::Busy);
        }
        if write {
            account.profile_write = true;
        } else {
            account.profile_read = true;
        }
        account.workers += 1;
        Ok(Self {
            app: app.clone(),
            write,
        })
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        let state = state(&self.app);
        let mut account = state.lock().unwrap();
        account.workers -= 1;
        if self.write {
            account.profile_write = false;
        } else {
            account.profile_read = false;
        }
    }
}

struct Candidate {
    id: u32,
    root: PathBuf,
    consent: Consent,
    uid: String,
}

fn candidates(account: &Account) -> Vec<Candidate> {
    std::iter::once(&account.profiles.active)
        .chain(
            account
                .profiles
                .saved
                .iter()
                .rev()
                .filter(|id| **id != account.profiles.active),
        )
        .filter_map(|&id| {
            let root = profile_root(&account.directory, id);
            let consent = if id == account.profiles.active {
                account.consent.clone()
            } else {
                Consent::load(&root)
            };
            let uid = consent.uid.clone()?;
            Some(Candidate {
                id,
                root,
                consent,
                uid,
            })
        })
        .collect()
}

fn verified(
    app: &AppHandle,
    candidate: &Candidate,
    active: &impl Fn() -> bool,
) -> Result<(Identity, web::Probe), Fault> {
    if !active() {
        return Err(Fault::Cancelled);
    }
    let client = probe(app, &candidate.root)?;
    let identity = identity(&client, active)?;
    if identity.uid != candidate.uid {
        return Err(Fault::AccountChanged);
    }
    Ok((identity, client))
}

pub fn list_accounts(app: &AppHandle) -> Result<Value, &'static str> {
    let _work = Work::start(app, false).map_err(Fault::message)?;
    let (active_profile, active_uid, candidates) = {
        let state = state(app);
        let account = state.lock().unwrap();
        (
            account.profiles.active,
            account.consent.uid.clone(),
            candidates(&account),
        )
    };
    let unchanged = || {
        let state = state(app);
        let account = state.lock().unwrap();
        account.profiles.active == active_profile
            && account.consent.uid == active_uid
            && !account.consent.purge_pending
    };
    let deadline = Instant::now() + PROFILE_LOOKUP_LIMIT;
    let active = || Instant::now() < deadline && unchanged();
    let mut seen = BTreeSet::new();
    let mut identities = Vec::new();
    let mut unavailable = None;
    for batch in candidates.chunks(3) {
        if !active() {
            unavailable = Some(Fault::Unavailable);
            break;
        }
        let results = thread::scope(|scope| {
            let active = &active;
            batch
                .iter()
                .map(|candidate| {
                    scope.spawn(move || verified(app, candidate, active).map(|(id, _)| id))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|worker| worker.join().unwrap_or(Err(Fault::Unavailable)))
                .collect::<Vec<_>>()
        });
        for result in results {
            match result {
                Ok(identity) if seen.insert(identity.uid.clone()) => identities.push(identity),
                Ok(_) | Err(Fault::Expired | Fault::AccountChanged) => {}
                Err(fault) => unavailable = Some(fault),
            }
        }
    }
    if !unchanged() {
        return Err(Fault::Cancelled.message());
    }
    match unavailable {
        Some(fault) if identities.is_empty() => Err(fault.message()),
        _ => Ok(json!(identities)),
    }
}

fn commit_catalog(account: &mut Account, catalog: Catalog) -> Result<(), Fault> {
    write_json(&account.directory, "profiles", &catalog).map_err(|_| Fault::Storage)?;
    account.profiles = catalog;
    Ok(())
}

fn activate(
    account: &mut Account,
    mut catalog: Catalog,
    candidate: Candidate,
    identity: Identity,
) -> Result<(), Fault> {
    if account.sending {
        return Err(Fault::Busy);
    }
    let previous = account.profiles.active;
    if previous != candidate.id && account.consent.uid.is_none() && previous != 0 {
        catalog.saved.retain(|id| *id != previous);
    }
    catalog.active = candidate.id;
    commit_catalog(account, catalog)?;
    account.next_generation();
    account.root = candidate.root;
    account.consent = candidate.consent;
    account.identity = Some(identity);
    account.phase = "ready";
    account.publish_room_source();
    account.error = None;
    update_timestamp(account);
    account.following_status = "permission";
    account.followings_revision += 1;
    account.followings_updated_at = None;
    account.anchors.clear();
    account.refreshed_at = None;
    Ok(())
}

pub fn select_account(app: &AppHandle, uid: &str) -> Result<(), &'static str> {
    let select = || {
        if !numeric_id(uid, 20) {
            return Err(Fault::Rejected);
        }
        let _work = Work::start(app, true)?;
        let state = state(app);
        let candidate = candidates(&state.lock().unwrap())
            .into_iter()
            .find(|candidate| candidate.uid == uid)
            .ok_or(Fault::Expired)?;
        let (identity, client) = verified(app, &candidate, &|| true)?;
        let mut account = state.lock().unwrap();
        if candidate.id == account.profiles.active && account.phase == "ready" {
            account.identity = Some(identity);
            return Ok(());
        }
        let catalog = account.profiles.clone();
        activate(&mut account, catalog, candidate, identity)?;
        account.session.adopt_profile_probe(client);
        drop(account);
        begin(app, false, false);
        Ok(())
    };
    select().map_err(Fault::message)
}

fn reserve(app: &AppHandle) -> Result<(u32, PathBuf), Fault> {
    let state = state(app);
    let mut account = state.lock().unwrap();
    let mut catalog = account.profiles.clone();
    if catalog.retired.len() >= MAX_RETIRED {
        return Err(Fault::Storage);
    }
    let id = catalog.next;
    catalog.next = id.checked_add(1).ok_or(Fault::Storage)?;
    // Record the candidate before opening its browser so interrupted scans can be purged.
    catalog.retired.push(id);
    commit_catalog(&mut account, catalog)?;
    Ok((id, profile_root(&account.directory, id)))
}

fn scanned_identity(
    app: &AppHandle,
    id: u32,
    root: &Path,
) -> Result<(Identity, web::Probe), Fault> {
    let client = probe(app, root)?;
    let label = (1u64 << 63) | u64::from(id);
    let window = web::show_login(app, root, label)?;
    let cancelled = Arc::new(AtomicBool::new(false));
    let closed = Arc::clone(&cancelled);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            closed.store(true, Ordering::Relaxed);
        }
    });
    let result = (|| {
        window.show().map_err(|_| Fault::Window)?;
        let _ = window.set_focus();
        let deadline = Instant::now() + LOGIN_LIMIT;
        let active = || !cancelled.load(Ordering::Relaxed) && Instant::now() < deadline;
        while active() {
            match identity(&client, &active) {
                Err(Fault::Expired) => {}
                result => return result,
            }
            for _ in 0..15 {
                if !active() {
                    break;
                }
                thread::sleep(Duration::from_millis(200));
            }
        }
        Err(if cancelled.load(Ordering::Relaxed) {
            Fault::Cancelled
        } else {
            Fault::Expired
        })
    })();
    let result = if cancelled.load(Ordering::Relaxed) {
        Err(Fault::Cancelled)
    } else {
        result
    };
    dismiss_login(app, label);
    result.map(|identity| (identity, client))
}

fn commit_scan(
    app: &AppHandle,
    id: u32,
    root: &Path,
    (identity, client): (Identity, web::Probe),
) -> Result<(), Fault> {
    let state = state(app);
    let mut account = state.lock().unwrap();
    let mut catalog = account.profiles.clone();
    let known = candidates(&account);
    let previous = known.iter().find(|profile| profile.uid == identity.uid);
    if previous.is_none() && known.len() >= MAX_SAVED {
        return Err(Fault::Capacity);
    }
    let consent = Consent {
        uid: Some(identity.uid.clone()),
        purge_pending: false,
        send_authorized: previous.is_some_and(|profile| profile.consent.send_authorized),
    };
    consent.save(root).map_err(|_| Fault::Storage)?;
    catalog.retired.retain(|profile| *profile != id);
    if let Some(previous) = previous {
        catalog.saved.retain(|profile| *profile != previous.id);
        catalog.retired.push(previous.id);
    }
    catalog.saved.push(id);
    activate(
        &mut account,
        catalog,
        Candidate {
            id,
            root: root.to_owned(),
            uid: identity.uid.clone(),
            consent,
        },
        identity,
    )?;
    account.session.adopt_profile_probe(client);
    drop(account);
    begin(app, false, false);
    Ok(())
}

pub fn add_account(app: &AppHandle) -> Result<(), &'static str> {
    let _work = Work::start(app, true).map_err(Fault::message)?;
    let (id, root) = reserve(app).map_err(Fault::message)?;
    let result =
        scanned_identity(app, id, &root).and_then(|verified| commit_scan(app, id, &root, verified));
    if result.is_err() {
        let _ = clear_retired(app, id, &root);
    }
    result.map_err(Fault::message)
}

fn clear_retired(app: &AppHandle, id: u32, root: &Path) -> Result<(), Fault> {
    let label = (1u64 << 63) | PROBE_ID.fetch_add(1, Ordering::Relaxed);
    web::purge(app, root, label)?;
    Consent::default().save(root).map_err(|_| Fault::Storage)?;
    let state = state(app);
    let mut account = state.lock().unwrap();
    let mut catalog = account.profiles.clone();
    catalog.retired.retain(|profile| *profile != id);
    commit_catalog(&mut account, catalog)
}

pub(super) fn purge_retired(app: &AppHandle) -> Result<(), Fault> {
    let (directory, retired) = {
        let state = state(app);
        let account = state.lock().unwrap();
        (account.directory.clone(), account.profiles.retired.clone())
    };
    for id in retired {
        clear_retired(app, id, &profile_root(&directory, id))?;
    }
    Ok(())
}

pub(super) fn cleanup_on_launch(app: &AppHandle) {
    let (directory, retired) = {
        let state = state(app);
        let mut account = state.lock().unwrap();
        if !account.supported || account.profiles.retired.is_empty() {
            return;
        }
        account.workers += 1;
        (account.directory.clone(), account.profiles.retired.clone())
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        for id in retired {
            if state(&app).lock().unwrap().phase == "revoking" {
                break;
            }
            let _ = clear_retired(&app, id, &profile_root(&directory, id));
        }
        state(&app).lock().unwrap().workers -= 1;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_installation_keeps_legacy_store() {
        let directory = Path::new("bilibili-account");
        let catalog = Catalog::default();
        assert!(catalog.valid());
        assert_eq!(profile_root(directory, catalog.active), directory);
        assert_eq!(profile_root(directory, 1), directory.join("profile-1"));
    }

    #[test]
    fn catalog_rejects_colliding_or_unallocated_profile_ids() {
        let mut catalog = Catalog {
            active: 2,
            next: 4,
            saved: vec![0, 2],
            retired: vec![1, 3],
        };
        assert!(catalog.valid());
        catalog.retired.push(2);
        assert!(!catalog.valid());
        catalog.retired.pop();
        catalog.saved.push(4);
        assert!(!catalog.valid());
    }
}
