// A bind (or the identity checks around a metadata batch) stays on one
// synchronous room_service worker. Query fan-out threads never inherit this
// context. Only allow-listed scalars cross the diagnostic boundary.
use super::*;
use std::cell::RefCell;

struct Attempt {
    id: u64,
    generation: u64,
    room: Option<String>,
    canonical: Option<String>,
    reused: Option<bool>,
    stage: &'static str,
    start: Instant,
    response: (Option<u16>, Option<i64>, Option<u64>),
}

thread_local! {
    static CURRENT: RefCell<Option<Attempt>> = const { RefCell::new(None) };
}

pub(super) fn stage(stage: &'static str) {
    CURRENT.with_borrow_mut(|slot| {
        if let Some(a) = slot {
            a.stage = stage;
            a.response = (None, None, None);
        }
    });
}

// A credential failure can happen before an HTTP request is sent. Persist
// it at the original stage before verified_room_result starts a new check.
pub(super) fn credentials(detail: &'static str) {
    CURRENT.with_borrow(|slot| {
        if let Some(a) = slot {
            a.log(json!({"source":"credentials","detail":detail,"outcome":"unknown"}));
        }
    });
}

pub(super) fn resolved(id: &str) {
    CURRENT.with_borrow_mut(|slot| {
        if let Some(a) = slot {
            a.canonical = Some(id.to_owned());
        }
    });
}

pub(super) fn lease(reused: bool) {
    CURRENT.with_borrow_mut(|slot| {
        if let Some(a) = slot {
            a.reused = Some(reused);
        }
    });
}

pub(super) fn retry_after(value: &str) -> Option<u64> {
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(seconds.saturating_mul(1000).min(9_007_199_254_740_991));
    }
    let end = httpdate::parse_http_date(value).ok()?;
    Some(
        end.duration_since(SystemTime::now())
            .unwrap_or_default()
            .as_millis() as u64,
    )
}

pub(in crate::account) fn response(
    http: Option<u16>,
    raw: Option<&Value>,
    missing: Option<&'static str>,
    retry: Option<u64>,
    elapsed: Duration,
    source: &'static str,
    login: Option<bool>,
) {
    CURRENT.with_borrow_mut(|slot| {
        let Some(a) = slot else { return };
        let code = raw
            .and_then(Value::as_i64)
            .filter(|c| c.unsigned_abs() <= 9_007_199_254_740_991);
        let detail = missing.or_else(|| match raw {
            None => Some("missing"),
            Some(Value::Null) => Some("null"),
            _ if code.is_none() => Some("invalid-type"),
            _ => None,
        });
        let scalar = raw.filter(|v| crate::diagnostics::safe_code_scalar(v));
        a.response = (http, code, retry);
        if a.room.is_some() || code != Some(0) {
            a.log(
                json!({"source":source,"isLogin":login,"http":http,"code":code,"scalar":scalar,
                "detail":detail,"outcome":if detail.is_some() {"unknown"} else {"response"},
                "retryAfterMs":retry,"requestMs":elapsed.as_millis()}),
            );
        }
    });
}

impl Attempt {
    fn log(&self, mut data: Value) {
        data["id"] = json!(self.id);
        data["generation"] = json!(self.generation);
        data["room"] = json!(self.room);
        data["canonical"] = json!(self.canonical);
        data["stage"] = json!(self.stage);
        data["reused"] = json!(self.reused);
        data["elapsedMs"] = json!(self.start.elapsed().as_millis());
        crate::diagnostics::room("room.attempt", data);
    }

    fn finish(&self, fault: Fault) -> Value {
        let (http, code, retry) = self.response;
        let error = match fault {
            Fault::Limited | Fault::Rejected if code == Some(-352) => "challenge",
            Fault::Limited | Fault::Rejected if http == Some(403) || code == Some(-403) => "denied",
            Fault::InvalidResponse | Fault::Rejected => "unknown",
            _ => fault_code(fault),
        };
        let scope = match self.stage {
            "precheck" | "nav" | "final-check" => "identity",
            _ => "ticket",
        };
        self.log(json!({"outcome":error,"fault":format!("{fault:?}"),"scope":scope}));
        let mut reply = json!({"error":error});
        if matches!(error, "limited" | "challenge" | "denied") || retry.is_some() {
            reply["scope"] = json!(scope);
            reply["retryAfterMs"] = json!(retry);
        }
        if let Some(real) = &self.canonical {
            reply["canonical"] = json!(real);
        }
        reply
    }
}

pub(super) fn run<T: Serialize>(
    id: u64,
    generation: u64,
    room: Option<&str>,
    action: impl FnOnce() -> Result<T, Fault>,
) -> Value {
    CURRENT.set(Some(Attempt {
        id,
        generation,
        room: room.map(str::to_owned),
        canonical: None,
        reused: None,
        stage: "admission",
        start: Instant::now(),
        response: (None, None, None),
    }));
    let result = action();
    let attempt = CURRENT.take().expect("synchronous room operation");
    match result {
        Ok(ticket) if room.is_some() => {
            attempt.log(json!({"outcome":"issued"}));
            json!({"ticket":ticket})
        }
        Ok(results) => json!({"results":results}),
        Err(fault) => attempt.finish(fault),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_verification_has_its_own_status_and_preserves_the_resolved_room() {
        let reply = run::<Value>(8, 2, Some("1"), || {
            lease(true);
            stage("room-init");
            resolved("123");
            stage("getDanmuInfo");
            response(
                Some(200),
                Some(&json!(0)),
                None,
                None,
                Duration::ZERO,
                "native",
                None,
            );
            stage("final-check");
            response(
                Some(429),
                None,
                Some("invalid-json"),
                retry_after("80"),
                Duration::ZERO,
                "native",
                None,
            );
            Err(Fault::Limited)
        });
        assert_eq!(
            reply,
            json!({"error":"limited","scope":"identity","canonical":"123","retryAfterMs":80000})
        );
        assert_eq!(
            run::<Value>(9, 2, Some("2"), || Err(Fault::InvalidResponse)),
            json!({"error":"unknown"})
        );
        assert!(CURRENT.with_borrow(Option::is_none));
    }

    #[test]
    fn permission_challenge_and_malformed_status_stay_distinct() {
        for (http, code, fault, expected) in [
            (Some(403), Value::Null, Fault::Limited, "denied"),
            (None, json!(-352), Fault::Limited, "challenge"),
            (Some(200), json!(-403), Fault::Rejected, "denied"),
            (Some(200), json!("0"), Fault::InvalidResponse, "unknown"),
            (Some(200), json!(12345), Fault::Rejected, "unknown"),
        ] {
            let reply = run::<Value>(42, 2, Some("1"), || {
                stage("getDanmuInfo");
                response(
                    http,
                    Some(&code),
                    None,
                    None,
                    Duration::ZERO,
                    "native",
                    None,
                );
                Err(fault)
            });
            assert_eq!(reply["error"], expected);
            assert!(reply.get("ticket").is_none());
        }
        assert_eq!(retry_after("Sun, 06 Nov 1994 08:49:37 GMT"), Some(0));
        assert_eq!(retry_after("later"), None);
        assert_eq!(
            retry_after("18446744073709551615"),
            Some(9_007_199_254_740_991)
        );
    }
}
