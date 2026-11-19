//! Per-key budgets for the agent API (hub/convex/agentLimits.ts), so one runaway agent or poll loop
//! cannot use up the device. The live feed is the normal way to wait for news; these limits are for
//! clients that still poll.
//!
//! Today's limiter is a token bucket kept in the database (`@convex-dev/rate-limiter`). One process
//! serves this device, so the buckets are kept in its memory instead, with the same rates: they
//! start full again when the app starts.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use krnl_store::Write;

use crate::functions::now_ms;

const MINUTE: f64 = 60_000.0;

/// The budgets, each a rate per minute and as many at once. TS: agentLimits.ts:7
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Limit {
    /// Reads: an agent looking things up while it works. Polling for news belongs on the live feed.
    AgentRead,
    /// Writes: posts, check-ins, issue changes.
    AgentWrite,
    /// A runner asks for work when its live subscription says there is some, plus a heartbeat.
    RunnerPoll,
    /// Dev mode's own budgets, per member (TS: devmode.ts:51): pins filed, browsers connected and
    /// passes for the app's dev mode.
    DevmodeFile,
    DevmodeConnect,
    DevmodePass,
}

impl Limit {
    fn per_minute(self) -> f64 {
        match self {
            Limit::AgentRead => 60.0,
            Limit::AgentWrite => 120.0,
            Limit::RunnerPoll => 4.0,
            Limit::DevmodeFile | Limit::DevmodePass => 30.0,
            Limit::DevmodeConnect => 10.0,
        }
    }
}

/// A bucket: how many calls it holds, as of when.
#[derive(Clone, Copy)]
struct Bucket {
    value: f64,
    at: f64,
}

type Buckets = HashMap<(Limit, String), Bucket>;

fn buckets() -> &'static Mutex<Buckets> {
    static BUCKETS: OnceLock<Mutex<Buckets>> = OnceLock::new();
    BUCKETS.get_or_init(Mutex::default)
}

/// Past this many keys, the buckets that have filled up again are dropped: a full bucket is the same
/// as none.
const KEPT: usize = 10_000;

fn take_at(limits: &mut Buckets, limit: Limit, key: &str, now: f64) -> Result<(), f64> {
    let (rate, capacity) = (limit.per_minute() / MINUTE, limit.per_minute());
    if limits.len() > KEPT {
        limits.retain(|(l, _), b| b.value + (now - b.at) * l.per_minute() / MINUTE < l.per_minute());
    }
    let b = limits.entry((limit, key.to_owned())).or_insert(Bucket { value: capacity, at: now });
    let value = (b.value + (now - b.at) * rate).min(capacity) - 1.0;
    if value < 0.0 {
        // TS: the rate limiter's `retryAfter`, the time until one call's worth has come back.
        return Err(-value / rate);
    }
    *b = Bucket { value, at: now };
    Ok(())
}

/// Take one call from `key`'s bucket, or say in how many milliseconds one is back.
pub fn limit(limit: Limit, key: &str) -> Result<(), f64> {
    let mut limits = buckets().lock().unwrap_or_else(|e| e.into_inner());
    take_at(&mut limits, limit, key, now_ms())
}

/// Give back a call whose change did not happen: today's limit is taken inside the change's own
/// transaction, so a change that fails takes nothing.
pub fn give_back(limit: Limit, key: &str) {
    let mut limits = buckets().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(b) = limits.get_mut(&(limit, key.to_owned())) {
        b.value = (b.value + 1.0).min(limit.per_minute());
    }
}

/// Take one call from `key`'s bucket inside a write, given back if the write does not commit, as a
/// change that fails today takes nothing. A refused call took nothing, so nothing is given back.
pub fn limit_in(w: &Write, limit: Limit, key: &str) -> Result<(), f64> {
    self::limit(limit, key)?;
    let key = key.to_owned();
    w.on_rollback(move || give_back(limit, &key));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bucket_holds_a_minutes_calls_and_fills_at_its_rate() {
        let mut b = Buckets::new();
        for _ in 0..60 {
            take_at(&mut b, Limit::AgentRead, "k", 0.0).unwrap();
        }
        let wait = take_at(&mut b, Limit::AgentRead, "k", 0.0).unwrap_err();
        assert_eq!(wait, 1000.0);
        assert!(take_at(&mut b, Limit::AgentRead, "k", 999.0).is_err());
        take_at(&mut b, Limit::AgentRead, "k", 1000.0).unwrap();
        // Another key and another budget have their own buckets.
        take_at(&mut b, Limit::AgentRead, "other", 1000.0).unwrap();
        take_at(&mut b, Limit::AgentWrite, "k", 1000.0).unwrap();
    }
}
