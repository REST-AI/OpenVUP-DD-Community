//! OpenVUP Pulse SDK and the Bilibili event processing shared by OpenVUP applications.

pub mod archive;

#[cfg(feature = "session-delivery")]
pub mod delivery;
pub mod events;
pub mod gift;

#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod player_track;
#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod poll_rules;
pub mod receiver;
pub mod sdk;
#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod tool_config;
pub mod wire;

#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod activity;
#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod avatar_card;
#[cfg(any(feature = "cloud-service", feature = "local-service", feature = "sdk-discovery"))]
mod provider_http;
#[cfg(any(feature = "cloud-service", feature = "local-service"))]
mod quick_look;

#[cfg(any(
    feature = "cloud-service",
    feature = "local-service",
    feature = "session-delivery"
))]
pub(crate) fn public_subject(value: &serde_json::Value) -> Option<String> {
    value
        .as_str()
        .and_then(events::valid_uid)
        .map(str::to_owned)
        .or_else(|| {
            events::strict_integer(value, events::MAX_SAFE_INTEGER)
                .filter(|uid| *uid > 0)
                .map(|uid| uid.to_string())
        })
}
