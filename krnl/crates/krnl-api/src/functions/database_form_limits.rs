//! The rate limits of the public form pages (TS: hub/convex/databaseFormLimits.ts, publicLimits.ts), of
//! dev mode's calls (devmode.ts:51), of MCP's OAuth sign-in (mcpOAuth.ts:30) and of Google Sheets imports
//! (agentLimits.ts:18).
//!
//! As today's limiter (`@convex-dev/rate-limiter`, one shard) does, each bucket is a private row, written in
//! the same transaction as the call that takes from it. The profile's encrypted SQLite file holds the
//! balances and timestamps across restarts; a rollback restores both without a cache or refund hook.
//! One table holds every limiter's buckets by name, as the limiter component's `rateLimits` table does.
//!
//! Checks and refused takes write nothing. Expired buckets refill on use and orphan buckets stay, as in
//! the source's calls: they never call the limiter's explicit reset or clear operations. These rows
//! have no domain table id, change log or sync scope.

use krnl_core::{AppError, AppResult};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Read, Write};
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

/// TS: publicLimits.ts:13 limiter, each per address.
pub(crate) const FORM_PAGE: Limit =
    Limit { name: "formPage", kind: Kind::TokenBucket, rate: 60.0, period: MINUTE, capacity: 60.0 };
pub(crate) const DEVMODE_FRAME: Limit =
    Limit { name: "devmodeFrame", kind: Kind::TokenBucket, rate: 60.0, period: MINUTE, capacity: 60.0 };

/// TS: devmode.ts:51 limiter, each per member.
pub(crate) const DEVMODE_FILE: Limit =
    Limit { name: "devmodeFile", kind: Kind::TokenBucket, rate: 30.0, period: MINUTE, capacity: 30.0 };
pub(crate) const DEVMODE_CONNECT: Limit =
    Limit { name: "devmodeConnect", kind: Kind::TokenBucket, rate: 10.0, period: MINUTE, capacity: 10.0 };
pub(crate) const DEVMODE_PASS: Limit =
    Limit { name: "devmodePass", kind: Kind::TokenBucket, rate: 30.0, period: MINUTE, capacity: 30.0 };

/// TS: agentLimits.ts:18. Shared by every way into a Sheets import, keyed by member.
pub(crate) const SHEET_FETCH: Limit =
    Limit { name: "sheetFetch", kind: Kind::TokenBucket, rate: 20.0, period: MINUTE, capacity: 20.0 };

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

/// TS: mcpOAuth.ts:30 limiter. Registration and unvalidated exchanges are charged to the caller's address,
/// the `All` buckets are a ceiling over every caller together (keyed ""), and a validated exchange is also
/// charged to its grant.
pub(crate) const MCP_REGISTER: Limit =
    Limit { name: "mcpRegister", kind: Kind::TokenBucket, rate: 60.0, period: HOUR, capacity: 20.0 };
pub(crate) const MCP_REGISTER_ALL: Limit =
    Limit { name: "mcpRegisterAll", kind: Kind::TokenBucket, rate: 300.0, period: MINUTE, capacity: 300.0 };
pub(crate) const MCP_EXCHANGE: Limit =
    Limit { name: "mcpExchange", kind: Kind::TokenBucket, rate: 120.0, period: MINUTE, capacity: 120.0 };
pub(crate) const MCP_EXCHANGE_ALL: Limit =
    Limit { name: "mcpExchangeAll", kind: Kind::TokenBucket, rate: 1200.0, period: MINUTE, capacity: 1200.0 };
pub(crate) const MCP_GRANT_EXCHANGE: Limit =
    Limit { name: "mcpGrantExchange", kind: Kind::TokenBucket, rate: 120.0, period: MINUTE, capacity: 120.0 };

/// A bucket as the limiter keeps it: what it holds and its time (a token bucket's last take, a fixed window's
/// start).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Held {
    pub value: f64,
    pub ts: f64,
}

/// What taking `count` would leave, and in how many milliseconds it would fit when it does not: TS
/// @convex-dev/rate-limiter shared.js `calculateRateLimit`. A fixed window with no `start` begins at a random
/// point in the last period, as the limiter's does.
fn calculate(held: Option<Held>, l: &Limit, now: f64, count: f64) -> (Held, Option<f64>) {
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
            let value = (state.value + (now - state.ts) * rate).min(l.capacity) - count;
            (Held { value, ts: now }, (value < 0.0).then(|| -value / rate))
        }
        Kind::FixedWindow => {
            let windows = ((now - state.ts) / l.period).floor();
            let value = (state.value + l.rate * windows).min(l.capacity) - count;
            let ts = state.ts + windows * l.period;
            (Held { value, ts }, (value < 0.0).then(|| ts + l.period * (-value / l.rate).ceil() - now))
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

/// `limiter.limit(ctx, name, { key, count })`: takes `count` tokens if there are that many, or says in how
/// many milliseconds they would be there (its `retryAfter`). The store serialises writes; the debit commits or
/// rolls back with `w`.
pub(crate) fn limit(w: &Write, l: &Limit, key: &str, count: f64, now: f64) -> AppResult<Result<(), f64>> {
    validate(l, count)?;
    let (next, retry_after) = calculate(held(w, l, key)?, l, now, count);
    if let Some(retry_after) = retry_after {
        return Ok(Err(retry_after));
    }
    w.conn()
        .execute(
            "insert into databaseFormLimits (name, key, value, ts) values (?1, ?2, ?3, ?4)
             on conflict (name, key) do update set value = excluded.value, ts = excluded.ts",
            params![l.name, key, next.value, next.ts],
        )
        .map_err(anyhow::Error::from)?;
    Ok(Ok(()))
}

/// `formLimiter.check(ctx, name, { key, count })`: whether `count` tokens could be taken, taking none.
pub(crate) fn check(r: &Read, l: &Limit, key: &str, count: f64, now: f64) -> AppResult<bool> {
    validate(l, count)?;
    Ok(calculate(held(r, l, key)?, l, now, count).0.value >= 0.0)
}

/// Whether the form can take one more response today. Of the FORM_DAILY_MAX tokens in the window, a response
/// uses one, so "fewer than `limit` taken" is the same as "at least FORM_DAILY_MAX - limit + 1 left".
/// TS: databaseFormLimits.ts:20 roomToday
pub(crate) fn room_today(r: &Read, form_id: &str, limit: f64, now: f64) -> AppResult<bool> {
    check(r, &FORM_DAILY, form_id, FORM_DAILY_MAX - limit + 1.0, now)
}

/// A bucket as stored, without refilling it. The primary key bounds every lookup to one row.
pub(crate) fn held(r: &Read, l: &Limit, key: &str) -> anyhow::Result<Option<Held>> {
    Ok(r.conn()
        .query_row(
            "select value, ts from databaseFormLimits where name = ?1 and key = ?2",
            params![l.name, key],
            |row| Ok(Held { value: row.get(0)?, ts: row.get(1)? }),
        )
        .optional()?)
}

#[cfg(test)]
pub(crate) fn rate_of(l: &Limit) -> f64 {
    l.rate
}

#[cfg(test)]
mod tests;
