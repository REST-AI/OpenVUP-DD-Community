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

    fn begin(&mut self, stream: String, data: Bytes) -> Result<()> {
        if now() < self.blocked_until {
            return Err(BUSY);
        }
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
        Ok(())
    }

    fn continuation(&mut self, stream: &str, seq: u64) -> Result<(&mut u64, &mpsc::Sender<Bytes>)> {
        if now() < self.blocked_until {
            return Err(BUSY);
        }
        let Some((id, next, tx)) = &mut self.current else {
            return Err(EXPIRED);
        };
        if id != stream || *next != seq {
            return Err(EXPIRED);
        }
        Ok((next, tx))
    }
}

// FFmpeg may still be starting when the first GOP arrives in a burst.
// Wait only on the recorder POST, never under the shared sources lock.
async fn reserve(tx: &mpsc::Sender<Bytes>) -> Result<mpsc::Permit<'_, Bytes>> {
    timeout(Duration::from_millis(500), tx.reserve())
        .await
        .map_err(|_| BUSY)?
        .map_err(|_| BUSY)
}

pub async fn fragment(
    State(app): State<Shared>,
    Path((room, stream, seq)): Path<(String, String, u64)>,
    data: Bytes,
) -> Result<StatusCode> {
    if stream.len() != 32 || !stream.bytes().all(|b| b.is_ascii_hexdigit()) || data.is_empty() {
        return Err(BAD);
    }
    let key = format!("bili-{room}");
    let tx = {
        let mut map = app.sources.lock().unwrap();
        let src = map
            .get_mut(&key)
            .filter(|s| s.input.source_type == "bilibili")
            .ok_or(MISSING)?;
        if seq == 0 {
            src.port.begin(stream, data)?;
            return Ok(StatusCode::NO_CONTENT);
        }
        src.port.continuation(&stream, seq)?.1.clone()
    };
    let slot = reserve(&tx).await?;
    // The room can be removed, replaced or reset while the sender waits.
    let mut map = app.sources.lock().unwrap();
    let src = map.get_mut(&key).ok_or(MISSING)?;
    let (next, current) = src.port.continuation(&stream, seq)?;
    if !tx.same_channel(current) || tx.is_closed() {
        return Err(EXPIRED);
    }
    slot.send(data);
    *next += 1;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn temporary_pressure_waits_but_a_stuck_or_replaced_receiver_cannot_take_the_slot() {
        let (mut port, mut feeds) = channel();
        assert!(
            port.begin("first".into(), Bytes::from_static(b"0000ftyp"))
                .is_ok()
        );
        let mut feed = feeds.recv().await.unwrap();
        let tx = port.continuation("first", 1).ok().unwrap().1.clone();
        tx.try_send(Bytes::from_static(b"second")).unwrap();
        assert!(matches!(
            reserve(&tx).await,
            Err(Error(StatusCode::SERVICE_UNAVAILABLE, _))
        ));
        let release = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            feed.receiver.recv().await.unwrap()
        };
        let (slot, _) = tokio::join!(reserve(&tx), release);
        let slot = slot.ok().unwrap();
        assert!(
            port.begin("new".into(), Bytes::from_static(b"0000ftyp"))
                .is_ok()
        );
        assert!(port.continuation("first", 1).is_err());
        assert!(
            !port
                .continuation("new", 1)
                .ok()
                .unwrap()
                .1
                .same_channel(&tx)
        );
        drop(slot);
    }
}
