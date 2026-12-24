//! Private opt-in delivery shared by the local bridge and cloud worker.

mod danmakus;
mod extract;
mod messagepack;
mod outbox;
mod worker;

pub(crate) use danmakus::AccountClient;
pub use extract::child;
pub(crate) use outbox::Outbox;
#[cfg(feature = "cloud-service")]
pub(crate) use worker::remise_origin;
pub(crate) use worker::{tick, Access, Consumer, Job, Scope, Session, Settings, SourcePage};

pub(crate) type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Failure(pub(crate) &'static str);

impl From<rusqlite::Error> for Failure {
    fn from(_: rusqlite::Error) -> Self {
        Self("queue-unavailable")
    }
}
