// Each private-pipe request holds complete WebSocket messages from a single source.
use openvup_pulse::sdk::{RawFrameDecoder, RawMessage};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::LazyLock;

const LIMIT: usize = 2 * 1024 * 1024;
// Both desktop and portable Web readers use this same command registry.
static CATALOG: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../web/server/room-event-catalog.json"))
        .expect("invalid bundled room event catalog")
});

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid live frame")
}

#[derive(Clone, Copy, PartialEq)]
enum Projection {
    Viewer,
    Registered,
    All,
}

struct Scan<'a> {
    projection: Projection,
    remaining: usize,
    out: &'a mut Vec<u8>,
}

impl Scan<'_> {
    fn push(&mut self, op: u8, value: &[u8]) {
        if self.projection != Projection::Viewer {
            // Binary records preserve the original JSON without quoting it a second time.
            self.out.push(op);
            self.out
                .extend_from_slice(&(value.len() as u32).to_be_bytes());
            self.out.extend_from_slice(value);
        } else {
            if self.out.len() > 5 {
                self.out.push(b',');
            }
            self.out.extend_from_slice(&[b'[', b'0' + op, b',']);
            self.out.extend_from_slice(value);
            self.out.push(b']');
        }
    }

    fn frame(&mut self, decoder: &mut RawFrameDecoder, bytes: &[u8]) -> io::Result<()> {
        let remaining = self
            .remaining
            .checked_sub(bytes.len())
            .ok_or_else(invalid)?;
        let stats = decoder
            .visit(bytes, remaining, |message| match message {
                RawMessage::Heartbeat { .. } => self.push(3, b"null"),
                RawMessage::Auth { code } => self.push(8, code.to_string().as_bytes()),
                RawMessage::Command {
                    name: Some(name),
                    wire_json,
                } => self.command(name, wire_json),
                RawMessage::Command { name: None, .. } => {}
            })
            .map_err(|_| invalid())?;
        // The portable reader handles frames outside the SDK's wire limits. Reject
        // the entire batch before replying, so the caller can replay it once.
        if stats.malformed != 0 || stats.ignored_packets != 0 {
            return Err(invalid());
        }
        self.remaining = remaining - stats.decompressed_bytes;
        Ok(())
    }

    fn command(&mut self, name: &str, json: &str) {
        let cmd = name.split_once(':').map_or(name, |(cmd, _)| cmd);
        let keep = match self.projection {
            Projection::All => !cmd.is_empty(),
            Projection::Registered => CATALOG.contains_key(cmd),
            Projection::Viewer => matches!(
                cmd,
                "DANMU_MSG"
                    | "SEND_GIFT"
                    | "SEND_GIFT_V2"
                    | "SUPER_CHAT_MESSAGE"
                    | "SUPER_CHAT_MESSAGE_JPN"
                    | "LOG_IN_NOTICE"
                    | "ONLINE_RANK_COUNT"
                    | "PREPARING"
                    | "LIVE"
            ),
        };
        if keep {
            self.push(5, json.as_bytes());
        }
    }
}

fn encode_reply(
    mut batch: &[u8],
    projection: Projection,
    decoder: &mut RawFrameDecoder,
    out: &mut Vec<u8>,
) -> io::Result<()> {
    if batch.is_empty() || batch.len() > LIMIT + 4 {
        return Err(invalid());
    }
    out.clear();
    out.extend_from_slice(&[0; 4]);
    out.push(if projection == Projection::Viewer {
        b'['
    } else {
        1
    });
    let mut scan = Scan {
        projection,
        remaining: LIMIT,
        out,
    };
    while !batch.is_empty() {
        let size =
            u32::from_be_bytes(batch.get(..4).ok_or_else(invalid)?.try_into().unwrap()) as usize;
        if size < 16 || size > batch.len() - 4 {
            return Err(invalid());
        }
        scan.frame(decoder, &batch[4..4 + size])?;
        batch = &batch[4 + size..];
    }
    if projection == Projection::Viewer {
        scan.out.push(b']');
    }
    let len = (scan.out.len() - 4) as u32;
    scan.out[..4].copy_from_slice(&len.to_be_bytes());
    Ok(())
}

pub fn serve(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut buf = Vec::new();
    let mut reply = Vec::new();
    let mut decoder = RawFrameDecoder::default();
    loop {
        let mut len = [0; 4];
        if input.read(&mut len[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut len[1..])?;
        let header = u32::from_be_bytes(len);
        // The existing registered-archive format uses bit 31. Bit 30 adds unknown commands.
        let projection = match header >> 30 {
            0 => Projection::Viewer,
            2 => Projection::Registered,
            3 => Projection::All,
            _ => return Err(invalid()),
        };
        let size = (header & 0x3fff_ffff) as usize;
        if size > LIMIT + 4 {
            return Err(invalid());
        }
        buf.resize(size, 0);
        input.read_exact(&mut buf)?;
        // A rejected batch has no partial output. The next request has its own limits.
        if encode_reply(&buf, projection, &mut decoder, &mut reply).is_ok() {
            output.write_all(&reply)?;
        } else {
            output.write_all(b"\0\0\0\x04null")?;
        }
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::ZlibEncoder, Compression};

    fn decode(batch: &[u8], projection: Projection) -> io::Result<Vec<u8>> {
        let mut reply = Vec::new();
        encode_reply(
            batch,
            projection,
            &mut RawFrameDecoder::default(),
            &mut reply,
        )?;
        Ok(reply.split_off(4))
    }

    fn frame(version: u16, op: u32, payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::new();
        frame.extend_from_slice(&(16 + payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(&16u16.to_be_bytes());
        frame.extend_from_slice(&version.to_be_bytes());
        frame.extend_from_slice(&op.to_be_bytes());
        frame.extend_from_slice(&1u32.to_be_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    fn wrap(bytes: &[u8]) -> Vec<u8> {
        let mut buffer = (bytes.len() as u32).to_be_bytes().to_vec();
        buffer.extend_from_slice(bytes);
        buffer
    }

    fn compress(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn op8_missing_or_invalid_code_requests_portable_replay() {
        for (body, expected) in [
            (r#"{"code":0}"#, "[[8,0]]"),
            (r#"{"code":-101}"#, "[[8,-101]]"),
            (r#"{}"#, "null"),
            (r#"{"code":"0"}"#, "null"),
            (r#"{"code":false}"#, "null"),
            (r#"{"code":null}"#, "null"),
            (r#"{"code":0.5}"#, "null"),
            ("{", "null"),
        ] {
            let packet = wrap(&wrap(&frame(1, 8, body.as_bytes())));
            let mut out = Vec::new();
            serve(&packet[..], &mut out).unwrap();
            assert_eq!(out, wrap(expected.as_bytes()), "{body}");
        }
    }

    #[test]
    fn enforces_sdk_frame_and_shared_decompression_budgets() {
        let raw = br#"{"cmd":"DANMU_MSG"}"#;
        let once = frame(2, 5, &compress(&frame(0, 5, raw)));
        assert_eq!(
            decode(&wrap(&once), Projection::Viewer).unwrap(),
            format!("[[5,{}]]", std::str::from_utf8(raw).unwrap()).as_bytes()
        );
        let twice = frame(2, 5, &compress(&once));
        assert!(decode(&wrap(&twice), Projection::Viewer).is_err());
        let many = frame(1, 3, &[0; 4]).repeat(1025);
        assert!(decode(&wrap(&many), Projection::Viewer).is_err());
        let raw = frame(0, 5, br#"{"cmd":"LIVE"}"#).repeat(500);
        let compressed = wrap(&frame(2, 5, &compress(&raw)));
        assert!(decode(&compressed, Projection::Viewer).is_ok());
        let over_budget = compressed.repeat(LIMIT / raw.len() + 1);
        assert!(decode(&over_budget, Projection::Viewer).is_err());
        let large = frame(2, 5, &compress(&vec![0; LIMIT + 1]));
        assert!(decode(&wrap(&large), Projection::Viewer).is_err());
    }

    #[test]
    fn bad_batch_does_not_commit_its_ack_or_poison_the_next_request() {
        let ack = wrap(&frame(0, 8, br#"{"code":0}"#));
        let raw = br#"{"cmd":"DANMU_MSG"}"#;
        let compressed = compress(&frame(0, 5, raw));
        let truncated = wrap(&frame(2, 5, &compressed[..compressed.len() - 1]));
        let valid = wrap(&frame(2, 5, &compressed));
        let broken = [ack.as_slice(), &truncated].concat();
        let requests = [wrap(&valid), wrap(&broken), wrap(&valid)].concat();
        let mut output = Vec::new();
        serve(&requests[..], &mut output).unwrap();
        let event = wrap(&[b"[[5,".as_slice(), raw, b"]]"].concat());
        assert_eq!(output, [event.as_slice(), &wrap(b"null"), &event].concat());
    }

    #[test]
    fn forwards_audience_counts_and_session_boundaries_in_viewer_mode() {
        let count = br#"{"cmd":"ONLINE_RANK_COUNT","data":{"online_count":0}}"#;
        let watched = br#"{"cmd":"WATCHED_CHANGE","data":{"num":42}}"#;
        let end = br#"{"cmd":"PREPARING"}"#;
        let start = br#"{"cmd":"LIVE"}"#;
        let bytes = [
            count.as_slice(),
            watched.as_slice(),
            end.as_slice(),
            start.as_slice(),
        ]
        .into_iter()
        .flat_map(|json| frame(0, 5, json))
        .collect::<Vec<_>>();
        assert_eq!(
            decode(&wrap(&bytes), Projection::Viewer).unwrap(),
            [
                b"[[5,".as_slice(),
                count,
                b"],[5,",
                end,
                b"],[5,",
                start,
                b"]]"
            ]
            .concat()
        );
    }

    #[test]
    fn projects_borrowed_commands_without_reserializing_them() {
        let ordinary = br#"  {"cmd":"DANMU_MSG\u003a0","id":9223372036854775807}  "#;
        let unknown = br#"{"cmd":"FUTURE_EVENT"}"#;
        let ambiguous = br#"{"cmd":"LIVE","cmd":"DANMU_MSG"}"#;
        let bytes = [
            ordinary.as_slice(),
            unknown.as_slice(),
            ambiguous.as_slice(),
        ]
        .into_iter()
        .flat_map(|json| frame(0, 5, json))
        .collect::<Vec<_>>();
        let input = wrap(&frame(2, 5, &compress(&bytes)));
        assert_eq!(
            decode(&input, Projection::Viewer).unwrap(),
            [b"[[5,".as_slice(), ordinary, b"]]"].concat()
        );
        let archive_record =
            |json: &[u8]| [&[5], &(json.len() as u32).to_be_bytes()[..], json].concat();
        assert_eq!(
            decode(&input, Projection::Registered).unwrap(),
            [&[1][..], &archive_record(ordinary)].concat()
        );
        assert_eq!(
            decode(&input, Projection::All).unwrap(),
            [
                &[1][..],
                &archive_record(ordinary),
                &archive_record(unknown)
            ]
            .concat()
        );
    }
}
