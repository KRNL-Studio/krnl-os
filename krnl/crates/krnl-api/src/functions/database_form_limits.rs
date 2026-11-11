//! A public form's rate limits. TS: hub/convex/databaseFormLimits.ts.
//!
//! Today's limiter (`@convex-dev/rate-limiter`, one shard) keeps each bucket as a row of its own table, written
//! in the same transaction as the call that takes from it. This store has no such table, so the buckets are
//! held in memory, by database, as keys.rs and rooms.rs hold theirs: they start full again when the app starts.
//! A take is given back if its write does not commit (`Write::on_rollback`), as a rolled-back row would be, and
//! a refused take writes nothing, as the limiter writes a bucket only when it allows.
//!
//! The buckets must be stored before the public route (`/api/forms/`) is mounted: held only in memory, a
//! restart gives every form its day's allowance again.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use krnl_core::{AppError, AppResult};
use krnl_store::Write;
use rand::Rng;

const MINUTE: f64 = 60_000.0;
const HOUR: f64 = 60.0 * MINUTE;
const DAY: f64 = 24.0 * HOUR;

/// TS: shared/databaseFormHtml.ts:25
pub(crate) const FORM_DAILY_MAX: f64 = 10_000.0;
/// TS: shared/databaseFormHtml.ts:23
pub(crate) const FORM_DAILY_DEFAULT: f64 = 500.0;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    TokenBucket,
    FixedWindow,
}

/// One named limit: `rate` tokens each `period`, at most `capacity` (the rate when left out).
pub(crate) struct Limit {
    name: &'static str,
    kind: Kind,
    rate: f64,
    period: f64,
    capacity: f64,
}

/// TS: databaseFormLimits.ts:7 formLimiter
pub(crate) const FORM_IP: Limit =
    Limit { name: "formIP", kind: Kind::TokenBucket, rate: 10.0, period: MINUTE, capacity: 10.0 };
pub(crate) const FORM_TOTAL: Limit =
    Limit { name: "formTotal", kind: Kind::TokenBucket, rate: 100.0, period: MINUTE, capacity: 100.0 };
// Saved responses only, counted per form. The window counts down from FORM_DAILY_MAX whatever the owner
// allows, so a new number applies at once (see `room_today`).
pub(crate) const FORM_DAILY: Limit =
    Limit { name: "formDaily", kind: Kind::FixedWindow, rate: FORM_DAILY_MAX, period: DAY, capacity: FORM_DAILY_MAX };
// Hits on the bot trap, counted per form and apart from the two budgets above, so bots never spend what real
// people share. It is a count, not a gate: a bot is always told it worked.
pub(crate) const FORM_TRAPPED: Limit =
    Limit { name: "formTrapped", kind: Kind::FixedWindow, rate: 1_000_000.0, period: DAY, capacity: 1_000_000.0 };

/// A bucket as the limiter keeps it: what it holds and its time (a token bucket's last take, a fixed window's
/// start).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Held {
    pub value: f64,
    pub ts: f64,
}

type Buckets = BTreeMap<(PathBuf, &'static str, String), Held>;

static BUCKETS: Mutex<Buckets> = Mutex::new(BTreeMap::new());

/// What taking `count` would leave: TS @convex-dev/rate-limiter shared.js `calculateRateLimit`. A fixed window
/// with no `start` begins at a random point in the last period, as the limiter's does.
fn calculate(held: Option<Held>, l: &Limit, now: f64, count: f64) -> Held {
    let state = held.unwrap_or_else(|| Held {
        value: l.capacity,
        ts: match l.kind {
            Kind::FixedWindow => now - (rand::thread_rng().gen::<f64>() * l.period).floor(),
            Kind::TokenBucket => now,
        },
    });
    match l.kind {
        Kind::TokenBucket => {
            let rate = l.rate / l.period;
            Held { value: (state.value + (now - state.ts) * rate).min(l.capacity) - count, ts: now }
        }
        Kind::FixedWindow => {
            let windows = ((now - state.ts) / l.period).floor();
            Held { value: (state.value + l.rate * windows).min(l.capacity) - count, ts: state.ts + windows * l.period }
        }
    }
}

/// The limiter's `validateRequest`: a count no bucket could ever hold.
fn validate(l: &Limit, count: f64) -> AppResult<()> {
    if count > l.capacity {
        return Err(AppError::Internal(anyhow::anyhow!("Rate limit {} count {count} exceeds {}.", l.name, l.capacity)));
    }
    Ok(())
}

fn buckets() -> std::sync::MutexGuard<'static, Buckets> {
    BUCKETS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `formLimiter.limit(ctx, name, { key, count })`: takes `count` tokens if there are that many, and says
/// whether it did, in the buckets of the database at `db`. The take is given back if `w` does not commit.
pub(crate) fn limit(w: &Write, db: &Path, l: &'static Limit, key: &str, count: f64, now: f64) -> AppResult<bool> {
    validate(l, count)?;
    let at = (db.to_owned(), l.name, key.to_owned());
    let mut held = buckets();
    let next = calculate(held.get(&at).copied(), l, now, count);
    if next.value < 0.0 {
        return Ok(false);
    }
    held.insert(at.clone(), next);
    drop(held);
    // The count back, not the bucket as it was: the buckets are the process's, so another write may have
    // taken from it meanwhile, and that stays taken.
    w.on_rollback(move || {
        if let Some(h) = buckets().get_mut(&at) {
            h.value = (h.value + count).min(l.capacity);
        }
    });
    Ok(true)
}

/// `formLimiter.check(ctx, name, { key, count })`: whether `count` tokens could be taken, taking none.
pub(crate) fn check(db: &Path, l: &Limit, key: &str, count: f64, now: f64) -> AppResult<bool> {
    validate(l, count)?;
    let held = buckets().get(&(db.to_owned(), l.name, key.to_owned())).copied();
    Ok(calculate(held, l, now, count).value >= 0.0)
}

/// Whether the form can take one more response today. Of the FORM_DAILY_MAX tokens in the window, a response
/// uses one, so "fewer than `limit` taken" is the same as "at least FORM_DAILY_MAX - limit + 1 left".
/// TS: databaseFormLimits.ts:20 roomToday
pub(crate) fn room_today(db: &Path, form_id: &str, limit: f64, now: f64) -> AppResult<bool> {
    check(db, &FORM_DAILY, form_id, FORM_DAILY_MAX - limit + 1.0, now)
}

/// A bucket as it stands, for tests: TS `formLimiter.getValue` reads the stored row.
#[cfg(test)]
pub(crate) fn held(db: &Path, l: &Limit, key: &str) -> Option<Held> {
    buckets().get(&(db.to_owned(), l.name, key.to_owned())).copied()
}

#[cfg(test)]
pub(crate) fn rate_of(l: &Limit) -> f64 {
    l.rate
}
