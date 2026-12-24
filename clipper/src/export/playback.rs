//! Inline review, including WebKit's initial two-byte probe. Stream a single
//! bounded range from the same allowlisted output as the attachment.
use super::*;
use axum::{
    body::Body,
    http::{HeaderValue, header},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (left, right) = value.strip_prefix("bytes=")?.split_once('-')?;
    if size == 0 {
        return None;
    }
    let number = |value: &str| {
        value
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| value.parse::<u64>().ok())
            .flatten()
    };
    if left.is_empty() {
        let suffix = number(right)?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = number(left)?;
    let end = if right.is_empty() {
        size - 1
    } else {
        number(right)?.min(size - 1)
    };
    (start <= end).then_some((start, end))
}

pub(super) async fn play(
    path: &std::path::Path,
    mime: &str,
    requested: Option<&HeaderValue>,
) -> Result<Response> {
    let mut file = tokio::fs::File::open(path).await.map_err(|_| MISSING)?;
    let size = file.metadata().await.map_err(|_| IO)?.len();
    let mut res = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime);
    let len = if let Some(header) = requested {
        let Some((start, end)) = header.to_str().ok().and_then(|v| range(v, size)) else {
            return res
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .map_err(|_| IO);
        };
        file.seek(io::SeekFrom::Start(start))
            .await
            .map_err(|_| IO)?;
        res = res
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
        end - start + 1
    } else {
        size
    };
    res.header(header::CONTENT_LENGTH, len)
        .body(Body::from_stream(ReaderStream::new(file.take(len))))
        .map_err(|_| IO)
}

#[test]
fn ranges() {
    for (header, result) in [
        ("bytes=0-1", Some((0, 1))),
        ("bytes=2-", Some((2, 9))),
        ("bytes=9-20", Some((9, 9))),
        ("bytes=-3", Some((7, 9))),
        ("bytes=-30", Some((0, 9))),
        ("bytes=10-", None),
        ("bytes=0-1,3-4", None),
        ("bytes=-0", None),
        ("bytes=8-1", None),
        ("bytes=+1-4", None),
    ] {
        assert_eq!(range(header, 10), result);
        assert_eq!(range(header, 0), None);
    }
}
