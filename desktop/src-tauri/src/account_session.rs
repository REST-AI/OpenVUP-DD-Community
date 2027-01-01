// Each hidden WebView has one navigation slot. Only an idle, verified window
// can move between operations, and never between account generations.
use super::*;
use std::sync::atomic::AtomicBool;

#[derive(Default)]
pub(super) struct Session {
    idle: Vec<web::Probe>,
    pub(super) revision: u64,
    pub(super) checking: bool,
    uncertain: bool,
}

impl Session {
    // Only after activate() has installed a fresh generation. The incoming probe
    // belongs to that profile, never to the previous account. The normal lease
    // still rechecks its UID before and after reading followings. Recreating a
    // WebView immediately on the same macOS data store can lose its first load.
    pub(super) fn adopt_profile_probe(&mut self, client: web::Probe) {
        if self.idle.is_empty() && !self.checking && !self.uncertain && client.reusable() {
            self.idle.push(client);
        } else {
            // The account lock is held. Window destruction can dispatch to the UI.
            tauri::async_runtime::spawn_blocking(move || drop(client));
        }
    }
}

impl Account {
    pub(super) fn next_generation(&mut self) {
        self.generation += 1;
        let previous = std::mem::take(&mut self.session);
        if !previous.idle.is_empty() {
            // Destruction can dispatch to the UI thread. Never wait for it under the account lock.
            tauri::async_runtime::spawn_blocking(move || drop(previous));
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<Mutex<Account>>() {
        let mut account = state.lock().unwrap();
        account.generation += 1;
        let old = std::mem::take(&mut account.session);
        drop(account);
        drop(old);
    }
}

pub(super) struct Lease<'a> {
    app: &'a AppHandle,
    generation: u64,
    revision: u64,
    window: Option<web::Probe>,
}

impl std::ops::Deref for Lease<'_> {
    type Target = web::Probe;
    fn deref(&self) -> &Self::Target {
        self.window.as_ref().expect("live probe lease")
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if !self.reusable() {
            return;
        }
        let state = state(self.app);
        let mut account = state.lock().unwrap();
        if self.current(&account) && !account.session.uncertain && account.session.idle.len() < 2 {
            account.session.idle.push(self.window.take().unwrap());
        }
    }
}

pub(super) fn lease<'a>(
    app: &'a AppHandle,
    root: &Path,
    generation: u64,
) -> Result<Lease<'a>, Fault> {
    let state = state(app);
    let (revision, idle) = {
        let mut account = state.lock().unwrap();
        if account.generation != generation || account.root != root {
            return Err(Fault::Cancelled);
        }
        if account.session.checking {
            return Err(Fault::Unavailable);
        }
        (account.session.revision, account.session.idle.pop())
    };
    let window = match idle {
        Some(window) => window,
        None => probe(app, root)?,
    };
    let lease = Lease {
        app,
        generation,
        revision,
        window: Some(window),
    };
    if !lease.current(&state.lock().unwrap()) {
        return Err(Fault::Unavailable);
    }
    Ok(lease)
}

fn recheck<T>(
    first: Fault,
    mut fresh: impl FnMut(Duration) -> Result<T, Fault>,
) -> Result<T, Fault> {
    // Never release data read while the actual UID was ambiguous. A transient
    // mismatch may discard this operation but cannot expire the whole account.
    let mut changed = first == Fault::AccountChanged;
    for delay in [Duration::from_millis(750), Duration::from_secs(2)] {
        match fresh(delay) {
            Ok(_) if changed => return Err(Fault::Unavailable),
            Err(Fault::AccountChanged) => changed = true,
            Err(Fault::Expired) => {}
            other => return other,
        }
    }
    Err(if changed {
        Fault::AccountChanged
    } else {
        Fault::Expired
    })
}

impl Lease<'_> {
    fn current(&self, account: &Account) -> bool {
        account.generation == self.generation
            && account.session.revision == self.revision
            && !account.session.checking
    }

    pub(super) fn can_send(&self, account: &Account, revision: u64) -> bool {
        self.current(account) && !account.session.uncertain && revision == self.revision
    }

    pub(super) fn verify(
        &mut self,
        uid: &str,
        active: &impl Fn() -> bool,
        canceled: Option<&AtomicBool>,
    ) -> Result<Identity, Fault> {
        self.verify_with(uid, active, canceled, |client| identity(client, active))
    }

    // Only the first identity read may use a room-specific route. Keep all
    // session fences and require fresh WebViews before publishing sign-out.
    pub(super) fn verify_with(
        &mut self,
        uid: &str,
        active: &impl Fn() -> bool,
        canceled: Option<&AtomicBool>,
        first_read: impl FnOnce(&web::Probe) -> Result<Identity, Fault>,
    ) -> Result<Identity, Fault> {
        let check = |found: Identity| {
            if found.uid != uid {
                return Err(Fault::AccountChanged);
            }
            Ok(found)
        };
        let state = state(self.app);
        if !self.current(&state.lock().unwrap()) {
            return Err(Fault::Unavailable);
        }
        let first = first_read(self).and_then(check);
        let valid = |account: &Account| {
            account.generation == self.generation
                && !canceled.is_some_and(|flag| flag.load(Ordering::Acquire))
        };
        let still_active = active();
        let mut account = state.lock().unwrap();
        if !still_active || !valid(&account) {
            return Err(Fault::Cancelled);
        }
        if !self.current(&account) {
            return Err(Fault::Unavailable);
        }
        let reason = match first {
            Ok(found) => {
                account.session.uncertain = false;
                return Ok(found);
            }
            Err(reason @ (Fault::Expired | Fault::AccountChanged)) => reason,
            Err(other) => return Err(other),
        };

        // Fence concurrent reads and pending sends without publishing a new
        // source. Existing media, sockets and following snapshots stay alive.
        account.session.checking = true;
        account.session.uncertain = true;
        account.session.revision += 1;
        let retired = std::mem::take(&mut account.session.idle);
        let root = account.root.clone();
        drop(account);
        drop(retired);
        let result = recheck(reason, |delay| {
            crate::diagnostics::record(
                "account.recheck",
                json!({
                    "generation":self.generation,"probe":self.id,"first":format!("{reason:?}"),"delayMs":delay.as_millis()
                }),
            );
            let until = Instant::now() + delay;
            while Instant::now() < until {
                if !active() {
                    return Err(Fault::Cancelled);
                }
                thread::sleep(
                    until
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(50)),
                );
            }
            if !active() {
                return Err(Fault::Cancelled);
            }
            let fresh = probe(self.app, &root)?;
            let found = check(identity(&fresh, active)?)?;
            Ok((found, fresh))
        });
        let still_active = active();
        let mut account = state.lock().unwrap();
        if account.generation != self.generation {
            return Err(Fault::Cancelled);
        }
        account.session.checking = false;
        if !still_active || !valid(&account) {
            return Err(Fault::Cancelled);
        }
        match result {
            Ok((found, window)) => {
                account.session.uncertain = false;
                self.revision = account.session.revision;
                drop(account);
                self.window = Some(window);
                Ok(found)
            }
            Err(error @ (Fault::Expired | Fault::AccountChanged)) => {
                account.expire_room_account(error);
                Err(error)
            }
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_persistent_sign_out_expires_after_independent_delayed_observations() {
        for last in [
            Ok(()),
            Err(Fault::Expired),
            Err(Fault::Cancelled),
            Err(Fault::Limited),
            Err(Fault::Unavailable),
            Err(Fault::InvalidResponse),
            Err(Fault::AccountChanged),
        ] {
            let mut reads = vec![];
            let result = recheck(Fault::Expired, |delay| {
                reads.push(delay.as_millis());
                if reads.len() == 1 {
                    Err(Fault::Expired)
                } else {
                    last
                }
            });
            assert_eq!(result, last);
            assert_eq!(reads, [750, 2000]);
            if !matches!(last, Err(Fault::Expired | Fault::AccountChanged)) {
                let mut count = 0;
                assert_eq!(
                    recheck(Fault::Expired, |_| {
                        count += 1;
                        last
                    }),
                    last
                );
                assert_eq!(count, 1);
            }
        }
    }

    #[test]
    fn a_transient_uid_mismatch_never_releases_the_read_or_expires_the_session() {
        assert_eq!(
            recheck(Fault::AccountChanged, |_| Ok(())),
            Err(Fault::Unavailable)
        );
        let mut observations = [Err(Fault::AccountChanged), Ok(())].into_iter();
        assert_eq!(
            recheck(Fault::Expired, |_| observations.next().unwrap()),
            Err(Fault::Unavailable)
        );
        assert_eq!(
            recheck::<()>(Fault::AccountChanged, |_| Err(Fault::AccountChanged)),
            Err(Fault::AccountChanged)
        );
    }
}
