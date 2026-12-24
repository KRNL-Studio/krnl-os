//! A per-caller limit on /api/rpc: calls per minute. A signed-in caller is counted by their account,
//! anyone else by network address. TS: hub/server/rpcLimit.ts, which counts in Postgres so every
//! hosted instance shares one count; a device is one process, so the count is kept in memory here
//! and starts again when the app does.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const WINDOW_MS: f64 = 60_000.0;
/// Calls (not requests: a batch counts each call) per caller per minute. ATLAS_RPC_LIMIT overrides
/// it. TS: rpcLimit.ts:8
pub(crate) const RPC_CALLS_PER_MINUTE: u64 = 1200;
/// What a refused batch says for each of its calls. TS: hub/server/handler.ts:385
pub(crate) const TOO_MANY: &str = "Too many requests. Wait a moment and try again.";

/// What a call that did not run for this answers. A window keeps what it shows, and asks again after a pause.
pub(crate) fn refused() -> Value {
    json!({ "status": "error", "errorMessage": TOO_MANY, "code": "rate_limited" })
}

/// Each caller's window and the calls counted in it, and the limit, read once.
#[derive(Default)]
pub(crate) struct RpcLimit {
    callers: Mutex<Callers>,
    pub(crate) ceiling: std::sync::OnceLock<u64>,
    /// A moment a test pins the limit's clock to, so a count cannot run into the next minute part way.
    #[cfg(test)]
    pub(crate) pinned_now: std::sync::OnceLock<f64>,
}

/// Each caller's window start and count, and when callers were last forgotten.
#[derive(Default)]
struct Callers {
    counts: HashMap<String, (f64, u64)>,
    /// When the last purge ran; `None` before the first.
    purged_at: Option<f64>,
    /// Purges run, for tests.
    purges: u64,
}

fn hash(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))[..32].to_owned()
}

/// TS: rpcLimit.ts:12 rpcCaller
pub(crate) fn rpc_caller(token_identifier: Option<&str>, ip: Option<&str>) -> String {
    match (token_identifier, ip) {
        (Some(who), _) => format!("u:{}", hash(who)),
        (None, Some(ip)) => format!("ip:{}", hash(ip)),
        (None, None) => "ip:unknown".into(),
    }
}

impl RpcLimit {
    /// `Number(process.env.ATLAS_RPC_LIMIT) || RPC_CALLS_PER_MINUTE`. TS: rpcLimit.ts:24
    pub(crate) fn limit(&self) -> u64 {
        *self.ceiling.get_or_init(|| {
            let set = std::env::var("ATLAS_RPC_LIMIT").ok().and_then(|v| v.trim().parse::<f64>().ok());
            set.filter(|n| n.is_finite() && *n != 0.0).map_or(RPC_CALLS_PER_MINUTE, |n| n as u64)
        })
    }

    /// The clock the limit counts by: `Date.now()`, or in a test the moment it pinned.
    pub(crate) fn now(&self) -> f64 {
        #[cfg(test)]
        {
            if let Some(at) = self.pinned_now.get() {
                return *at;
            }
        }
        crate::functions::now_ms()
    }

    /// Count `calls` against the caller's window. `Err` holds the seconds to wait.
    /// TS: rpcLimit.ts:17 takeRpcCalls
    pub(crate) fn take(&self, caller: &str, calls: u64, now: f64, limit: u64) -> Result<(), u64> {
        let window = (now / WINDOW_MS).floor() * WINDOW_MS;
        let mut guard = self.callers.lock().unwrap_or_else(|e| e.into_inner());
        let callers = &mut *guard;
        // Forget callers not seen for an hour. TS: rpcLimit.ts:43 purgeRpcCalls, run by the jobs sweep.
        // At most once a minute: a scan of every caller on every call, under the one lock each
        // request takes, made a busy hosted core's calls quadratic once it had 1024 callers.
        if callers.counts.len() >= 1024 && callers.purged_at.is_none_or(|at| now - at >= WINDOW_MS) {
            callers.counts.retain(|_, (from, _)| *from >= now - 60.0 * WINDOW_MS);
            callers.purged_at = Some(now);
            callers.purges += 1;
        }
        let entry = callers.counts.entry(caller.to_owned()).or_insert((window, 0));
        *entry = if entry.0 == window { (window, entry.1.saturating_add(calls)) } else { (window, calls) };
        if entry.1 <= limit {
            return Ok(());
        }
        Err((((window + WINDOW_MS - now) / 1000.0).ceil() as u64).max(1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // TS: hub/server/handler-platform.test.ts:44-57 and rpcLimit.ts:27-34.
    #[test]
    fn a_caller_is_refused_past_the_limit_until_the_next_minute_and_others_are_not() {
        let limit = RpcLimit::default();
        let (ana, bo) = (rpc_caller(Some("test|ana"), Some("203.0.113.7")), rpc_caller(None, Some("203.0.113.7")));
        assert!(ana.starts_with("u:") && ana.len() == 34 && bo.starts_with("ip:") && ana[2..] != bo[3..]);
        assert_eq!(rpc_caller(None, None), "ip:unknown");
        let t = 1_800_000_000_000.0 + 15_000.0;
        // A batch counts each of its calls, and the call that reaches the limit is still answered.
        assert_eq!(limit.take(&ana, 3, t, 5), Ok(()));
        assert_eq!(limit.take(&ana, 2, t + 1_000.0, 5), Ok(()));
        assert_eq!(limit.take(&ana, 1, t + 2_000.0, 5), Err(43));
        assert_eq!(limit.take(&ana, 1, t + 44_999.0, 5), Err(1));
        // Someone else at the same address has their own count.
        assert_eq!(limit.take(&bo, 5, t, 5), Ok(()));
        // The next minute starts again.
        assert_eq!(limit.take(&ana, 5, t + 45_000.0, 5), Ok(()));
        assert_eq!(limit.take(&ana, 1, t + 45_001.0, 5), Err(60));
    }

    #[test]
    fn callers_not_seen_for_an_hour_are_forgotten() {
        let limit = RpcLimit::default();
        let t = 1_800_000_000_000.0;
        for i in 0..1024 {
            assert_eq!(limit.take(&format!("ip:{i}"), 1, t, 5), Ok(()));
        }
        assert_eq!(limit.take("ip:late", 1, t + 61.0 * WINDOW_MS, 5), Ok(()));
        assert_eq!(limit.callers.lock().unwrap().counts.len(), 1);
    }

    #[test]
    fn many_callers_are_purged_at_most_once_a_minute() {
        let limit = RpcLimit::default();
        let t = 1_800_000_000_000.0;
        for i in 0..1100 {
            assert_eq!(limit.take(&format!("ip:{i}"), 1, t + i as f64, 5), Ok(()));
        }
        assert_eq!(limit.callers.lock().unwrap().purges, 1);
        assert_eq!(limit.take("ip:next", 1, t + WINDOW_MS + 2_000.0, 5), Ok(()));
        assert_eq!(limit.callers.lock().unwrap().purges, 2);
        // Counts are still kept between purges.
        assert_eq!(limit.take("ip:5", 5, t + WINDOW_MS + 3_000.0, 5), Ok(()));
        assert_eq!(limit.take("ip:5", 1, t + WINDOW_MS + 4_000.0, 5), Err(56));
    }
}
