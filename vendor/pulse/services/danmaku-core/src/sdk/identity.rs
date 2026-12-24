use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::protobuf::UInfoAnon;

/// Site IDs, anonymous room identities, and open-platform IDs have distinct scopes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "kebab-case")]
pub enum Identity {
    Bilibili(String),
    Anonymous(i64),
    OpenPlatform(String),
    Unknown,
}

pub fn anonymous_info(uinfo: &Value) -> Option<UInfoAnon> {
    let anon: UInfoAnon = serde_json::from_value(uinfo.get("anon")?.clone()).ok()?;
    (!anon.anon_uid.is_empty()).then_some(anon)
}

pub fn resolve_identity(uid: Option<u64>, anon: Option<&UInfoAnon>) -> Identity {
    if let Some(uid) = uid.filter(|uid| *uid > 0) {
        return Identity::Bilibili(uid.to_string());
    }
    anon.filter(|value| !value.anon_uid.is_empty())
        .map(|value| Identity::Anonymous(anonymous_uid(&value.anon_uid)))
        .unwrap_or(Identity::Unknown)
}

/// A stable local-only value. UTF-16 matches LAPLACE's documented UID derivation.
pub fn anonymous_uid(value: &str) -> i64 {
    // cyrb53 by bryc (public domain).
    let mut low = 0xdead_beef_u32;
    let mut high = 0x41c6_ce57_u32;
    for code in value.encode_utf16().map(u32::from) {
        low = (low ^ code).wrapping_mul(2_654_435_761);
        high = (high ^ code).wrapping_mul(1_597_334_677);
    }
    low = (low ^ (low >> 16)).wrapping_mul(2_246_822_507)
        ^ (high ^ (high >> 13)).wrapping_mul(3_266_489_909);
    high = (high ^ (high >> 16)).wrapping_mul(2_246_822_507)
        ^ (low ^ (low >> 13)).wrapping_mul(3_266_489_909);
    -(((i64::from(high) & 0x1f_ffff) << 32) | i64::from(low)).max(1)
}

pub fn is_anonymous_uid(uid: i64) -> bool {
    uid < 0
}

/// LAPLACE-compatible numeric projection for matching older local records.
/// The native open ID remains the source identity.
pub fn open_platform_compat_uid(open_id: &str, fallback: Option<u64>) -> Option<u64> {
    if open_id.is_empty() {
        return Some(fallback.unwrap_or(0));
    }
    let limit = if open_id.encode_utf16().count() > 16 {
        15
    } else {
        16
    };
    let transformed: String = open_id
        .chars()
        .take(limit)
        .map(|ch| match ch {
            'a' => '9',
            'b' => '8',
            'c' => '7',
            'd' => '6',
            'e' => '5',
            'f' => '4',
            other => other,
        })
        .collect();
    let digits = transformed.trim_start().trim_start_matches('+');
    let end = digits.bytes().take_while(u8::is_ascii_digit).count();
    digits[..end]
        .parse::<u64>()
        .ok()
        .map(|id| (id as f64) as u64)
}

/// Bilibili advertised guard tiers. Prices are denominated in milli-yuan.
pub fn guard_tier(level: u64) -> Option<(&'static str, u64)> {
    match level {
        1 => Some(("总督", 19_998_000)),
        2 => Some(("提督", 1_998_000)),
        3 => Some(("舰长", 138_000)),
        _ => None,
    }
}
