// Only the authenticated gateway may push fragments, and only to an admitted
// Bilibili source. Never let media bytes select an input URL or demuxer.
use super::*;
use axum::{body::Bytes, extract::Path};
use tokio::{
    io::AsyncWriteExt,
    sync::mpsc,
    time::{Duration, timeout},
};

pub struct Feed {
    pub format: &'static str,
    receiver: mpsc::Receiver<Bytes>,
}

pub struct Port {
    start: mpsc::Sender<Feed>,
    current: Option<(String, u64, mpsc::Sender<Bytes>)>,
    blocked_until: i64,
}

pub fn channel() -> (Port, mpsc::Receiver<Feed>) {
    let (start, rx) = mpsc::channel(1);
    (
        Port {
            start,
            current: None,
            blocked_until: 0,
        },
        rx,
    )
}

impl Port {
    pub fn reset(&mut self) {
        self.current = None;
        self.blocked_until = now() + 60_000;
    }

    fn push(&mut self, stream: String, seq: u64, data: Bytes) -> Result<()> {
        if now() < self.blocked_until {
            return Err(BUSY);
        }
        if seq == 0 {
            let format = if data.get(4..8) == Some(b"ftyp") {
                "mov"
            } else if data.first() == Some(&0x47) && data.get(188) == Some(&0x47) {
                "mpegts"
            } else {
                return Err(BAD);
            };
            let (tx, receiver) = mpsc::channel(2);
            tx.try_send(data).map_err(|_| BUSY)?;
            self.start
                .try_send(Feed { format, receiver })
                .map_err(|_| BUSY)?;
            self.current = Some((stream, 1, tx));
        } else {
            let Some((id, next, tx)) = &mut self.current else {
                return Err(EXPIRED);
            };
            if *id != stream || *next != seq {
                return Err(EXPIRED);
            }
            tx.try_send(data).map_err(|_| BUSY)?;
            *next += 1;
        }
        Ok(())
    }
}

pub async fn fragment(
    State(app): State<Shared>,
    Path((room, stream, seq)): Path<(String, String, u64)>,
    data: Bytes,
) -> Result<StatusCode> {
    if stream.len() != 32 || !stream.bytes().all(|b| b.is_ascii_hexdigit()) || data.is_empty() {
        return Err(BAD);
    }
    let mut map = app.sources.lock().unwrap();
    let src = map
        .get_mut(&format!("bili-{room}"))
        .filter(|s| s.input.source_type == "bilibili")
        .ok_or(MISSING)?;
    src.port.push(stream, seq, data)?;
    Ok(StatusCode::NO_CONTENT)
}

impl Feed {
    pub async fn write(mut self, mut pipe: tokio::process::ChildStdin) -> io::Result<()> {
        while let Some(data) = timeout(Duration::from_secs(15), self.receiver.recv()).await? {
            pipe.write_all(&data).await?;
        }
        Err(io::Error::other("playback feed stopped"))
    }
}
