use serde_json::Value;

/// Read Node-era JSON records whose text was truncated across a UTF-16 pair.
/// A lone surrogate is represented as U+FFFD. Valid pairs and escaped text stay intact.
pub fn parse_legacy_json(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    match serde_json::from_slice(bytes) {
        Ok(value) => return Ok(value),
        Err(error) if !bytes.contains(&b'\\') && std::str::from_utf8(bytes).is_ok() => {
            return Err(error)
        }
        Err(_) => {}
    }
    let source = String::from_utf8_lossy(bytes);
    let bytes = source.as_bytes();
    let mut repaired = Vec::with_capacity(bytes.len());
    let mut quoted = false;
    let mut cursor = 0;
    while cursor < bytes.len() {
        let byte = bytes[cursor];
        if quoted && byte == b'\\' && cursor + 1 < bytes.len() {
            if let Some(unit) = code_unit(&bytes[cursor..]) {
                let next = cursor + 6;
                if (0xd800..=0xdbff).contains(&unit)
                    && code_unit(&bytes[next..]).is_some_and(|low| (0xdc00..=0xdfff).contains(&low))
                {
                    repaired.extend_from_slice(&bytes[cursor..next + 6]);
                    cursor = next + 6;
                } else {
                    if (0xd800..=0xdfff).contains(&unit) {
                        repaired.extend_from_slice(br"\ufffd");
                    } else {
                        repaired.extend_from_slice(&bytes[cursor..next]);
                    }
                    cursor = next;
                }
                continue;
            }
            repaired.extend_from_slice(&bytes[cursor..cursor + 2]);
            cursor += 2;
            continue;
        }
        if byte == b'"' {
            quoted = !quoted;
        }
        repaired.push(byte);
        cursor += 1;
    }
    serde_json::from_slice(&repaired)
}

fn code_unit(bytes: &[u8]) -> Option<u16> {
    let hex = bytes.strip_prefix(br"\u")?.get(..4)?;
    let hex = std::str::from_utf8(hex).ok()?;
    hex.bytes()
        .all(|byte| byte.is_ascii_hexdigit())
        .then(|| u16::from_str_radix(hex, 16).ok())
        .flatten()
}
