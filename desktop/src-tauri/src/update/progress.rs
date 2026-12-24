//! The updater task is the sole producer. The workbench may read the current
//! prompt and answer it once. Never put a URL, signature or installer in IPC.
use super::{Failure, Update};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub(super) enum Stage {
    Offer,
    Download { received: u64, total: Option<u64> },
    Verifying,
    Waiting,
    Dialog,
    Confirming,
    Installing,
    Error { message: &'static str },
    Withdrawn { message: &'static str },
}

impl Stage {
    fn cancellable(self) -> bool {
        matches!(
            self,
            Self::Download { .. }
                | Self::Verifying
                | Self::Waiting
                | Self::Dialog
                | Self::Confirming
        )
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    id: String,
    version: String,
    current_version: String,
    notes: String,
    #[serde(flatten)]
    stage: Stage,
}

impl Snapshot {
    fn offer(update: &Update) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            version: update.version.clone(),
            current_version: update.current_version.clone(),
            notes: update
                .body
                .as_deref()
                .unwrap_or_default()
                .chars()
                .filter(|c| {
                    (!c.is_control() || *c == '\n')
                        && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                })
                .take(500)
                .collect(),
            stage: Stage::Offer,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Accept,
    Later,
    Cancel,
    Retry,
    Dismiss,
    #[serde(other)]
    Unknown,
}

enum State {
    Idle,
    Active(Snapshot),
    Closing,
}

// Cancellation, handing off the verified package and closing the app compete
// under this same lock. No callback, network or filesystem work holds it.
pub(super) struct Panel {
    state: Mutex<State>,
    response: Notify,
}

pub(super) static PANEL: Panel = Panel::new();

impl Panel {
    pub(super) const fn new() -> Self {
        Self {
            state: Mutex::new(State::Idle),
            response: Notify::const_new(),
        }
    }

    pub(super) fn snapshot(&self) -> Option<Snapshot> {
        match &*self.state.lock().unwrap() {
            State::Active(snapshot) => Some(snapshot.clone()),
            _ => None,
        }
    }

    fn stage(&self) -> Option<Stage> {
        match &*self.state.lock().unwrap() {
            State::Active(snapshot) => Some(snapshot.stage),
            _ => None,
        }
    }

    pub(super) fn offer(&self, update: &Update) -> bool {
        let mut state = self.state.lock().unwrap();
        if !matches!(*state, State::Idle) {
            return false;
        }
        *state = State::Active(Snapshot::offer(update));
        true
    }

    pub(super) fn respond(&self, id: &str, action: Action) -> bool {
        let mut state = self.state.lock().unwrap();
        let State::Active(snapshot) = &mut *state else {
            return false;
        };
        if snapshot.id != id {
            return false;
        }
        match (snapshot.stage, action) {
            (Stage::Offer, Action::Accept) => {
                snapshot.stage = Stage::Download {
                    received: 0,
                    total: None,
                };
            }
            (Stage::Error { .. }, Action::Retry) => {
                snapshot.id = uuid::Uuid::new_v4().to_string();
                snapshot.stage = Stage::Confirming;
            }
            (Stage::Offer | Stage::Error { .. }, Action::Later)
            | (Stage::Withdrawn { .. }, Action::Dismiss) => *state = State::Idle,
            (stage, Action::Cancel) if stage.cancellable() => *state = State::Idle,
            _ => return false,
        }
        drop(state);
        self.response.notify_one();
        true
    }

    pub(super) fn begin_close(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if matches!(&*state, State::Active(s) if s.stage == Stage::Installing) {
            return false;
        }
        *state = State::Closing;
        drop(state);
        self.response.notify_one();
        true
    }

    // Notifications are hints. Re-read the state so a fast accept + cancel,
    // a reload, or a notification preceding the await cannot lose a decision.
    pub(super) async fn accepted(&self) -> bool {
        loop {
            match self.stage() {
                Some(Stage::Offer | Stage::Error { .. }) => self.response.notified().await,
                Some(stage) => return stage.cancellable(),
                None => return false,
            }
        }
    }

    pub(super) async fn cancelled(&self) {
        while self.stage().is_some() {
            self.response.notified().await;
        }
    }

    pub(super) fn set(&self, next: Stage) -> bool {
        let mut state = self.state.lock().unwrap();
        let State::Active(snapshot) = &mut *state else {
            return false;
        };
        if !snapshot.stage.cancellable()
            || snapshot.stage == next
            || !(next.cancellable()
                || (next == Stage::Installing && snapshot.stage == Stage::Confirming))
        {
            return false;
        }
        snapshot.stage = next;
        true
    }

    pub(super) fn fail(&self, failure: Failure) -> bool {
        let mut state = self.state.lock().unwrap();
        let State::Active(snapshot) = &mut *state else {
            return false;
        };
        if !(snapshot.stage.cancellable() || snapshot.stage == Stage::Installing) {
            return false;
        }
        snapshot.id = uuid::Uuid::new_v4().to_string();
        let message = failure.message();
        snapshot.stage = match failure {
            Failure::Withdrawn => Stage::Withdrawn { message },
            _ => Stage::Error { message },
        };
        true
    }

    pub(super) async fn dismissed(&self) {
        while matches!(self.stage(), Some(Stage::Withdrawn { .. })) {
            self.response.notified().await;
        }
    }
}

pub(super) fn changed(app: &AppHandle) {
    if let Some(view) = app.get_webview_window("main") {
        // No external data is evaluated, even release notes are read via IPC.
        let _ = view.eval("window.dispatchEvent(new Event('dd-update-change'))");
    }
}

pub(super) struct Progress<'a>(pub(super) &'a AppHandle);

impl Progress<'_> {
    pub(super) fn set(&self, stage: Stage) -> bool {
        if !PANEL.set(stage) {
            return false;
        }
        changed(self.0);
        true
    }
}
