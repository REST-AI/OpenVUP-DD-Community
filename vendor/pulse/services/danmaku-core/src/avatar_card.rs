use axum::http::StatusCode;
use serde_json::Value;

use crate::{provider_http::Error, public_subject};

const FACE_BYTES: usize = 2048;

pub(crate) fn normalize_face(avatar: &str) -> Option<String> {
    if avatar.len() > FACE_BYTES {
        return None;
    }
    let avatar = if avatar.starts_with("//") {
        format!("https:{avatar}")
    } else {
        avatar.into()
    };
    let mut url = url::Url::parse(&avatar).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !url
            .host_str()
            .is_some_and(|host| host == "hdslb.com" || host.ends_with(".hdslb.com"))
        || !url.path().starts_with("/bfs/face/")
    {
        return None;
    }
    url.set_scheme("https").ok()?;
    (url.as_str().len() <= FACE_BYTES).then(|| url.into())
}

pub(crate) fn card(reply: Result<Value, Error>, uid: &str) -> (&'static str, Option<String>) {
    match reply {
        Err(Error::Status {
            status: StatusCode::TOO_MANY_REQUESTS | StatusCode::PRECONDITION_FAILED,
            ..
        }) => ("rate-limited", None),
        Ok(value)
            if value["code"]
                .as_f64()
                .is_some_and(|code| code == -352.0 || code == -412.0) =>
        {
            ("rate-limited", None)
        }
        Ok(value) if value["code"].as_f64() == Some(0.0) => {
            let card = &value["data"]["card"];
            let face = public_subject(&card["mid"])
                .filter(|mid| mid == uid)
                .and_then(|_| card["face"].as_str())
                .and_then(normalize_face);
            (
                if face.is_some() {
                    "resolved"
                } else {
                    "unavailable"
                },
                face,
            )
        }
        _ => ("unavailable", None),
    }
}
