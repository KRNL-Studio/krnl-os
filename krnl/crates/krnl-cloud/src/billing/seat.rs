//! The Personal space that comes with a paid Team seat. Nobody is charged for it and it sleeps while nobody uses
//! it. When the seat ends its person is asked, and has a month to choose. After that it closes as a trial does.
use std::time::Duration;

use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::{comp, reconcile, trial, DAY};
use crate::db::{self, ControlDb};
use crate::email::{self, Notice};
use crate::{lifecycle, policy};

/// How often a change of seats is looked for. A month hangs on it, so a minute late is nothing.
const EVERY: Duration = Duration::from_secs(60);
pub(crate) const STAYS: i64 = comp::FOREVER;

/// Whether an account has a seat in a team that is paid for. A team on trial has not paid, and a guest has no
/// seat. ?1 is now.
fn seated(account: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM workspaces t WHERE t.plan = 'team' AND t.access_state = 'active'
            AND t.billing_access_until > ?1 AND t.billing_state NOT IN ('open_trial', 'trialing')
            AND t.id IN (SELECT id FROM workspaces WHERE owner_id = {account}
                   UNION ALL SELECT workspace FROM cloud_people WHERE account = {account} AND state = 'active'
                         AND role <> 'guest' AND (deletion_at IS NULL OR deletion_at > ?1)))"
    )
}

/// Whether this person can have one now. Whoever has a Personal space already does not need another.
pub(crate) fn offer(conn: &Connection, on: bool, owner: &str, now: i64) -> Result<bool> {
    let sql = format!(
        "SELECT {} AND NOT EXISTS (SELECT 1 FROM workspaces WHERE owner_id = ?2 AND plan = 'solo'
            AND access_state NOT IN ('deleting', 'deleted')
            AND (billing_access_until > ?1 OR billing_state IN ('seat_ended', 'open_trial_ended')))",
        seated("?2")
    );
    Ok(on && conn.query_row(&sql, params![now, owner], |row| row.get(0))?)
}

/// The space this person's press already opened at this address, so a second click finds the first.
pub(crate) fn started(conn: &Connection, owner: &str, slug: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT w.id FROM seat_spaces s JOIN workspaces w ON w.id = s.workspace
              WHERE w.owner_id = ?1 AND w.slug = ?2 AND w.access_state NOT IN ('deleting', 'deleted')",
            [owner, slug],
            |row| row.get(0),
        )
        .optional()?)
}

/// Open the reservation made in this transaction. The caller has checked the offer.
pub(crate) fn begin(tx: &Transaction<'_>, start: &trial::Start, owner: &str, workspace: &str, now: i64) -> Result<()> {
    tx.execute(
        "INSERT INTO seat_spaces (workspace, started_at, terms_version, privacy_version) VALUES (?1, ?2, ?3, ?4)",
        params![workspace, now, start.versions.0, start.versions.1],
    )?;
    let generation = comp::open(tx, workspace, "seat", STAYS)?;
    reconcile::provision(tx, start.environment, workspace, generation, now)?;
    db::audit(tx, owner, Some(workspace), "billing.seat_space_started", now)
}

/// Follow every seat that began or ended. A seat keeps a Personal space, also one that began as a trial, and
/// brings back one that is paused. Without the seat its person hears of it, and it stays open for a month.
pub(super) fn sweep(conn: &mut Connection, on: bool, env: &str, now: i64) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let seated = seated("w.owner_id");
    let changed: Vec<(String, i64, bool)> = tx
        .prepare(&format!(
            "SELECT w.id, w.generation, {seated} FROM workspaces w
              WHERE w.plan = 'solo' AND w.billing_state IN ('seat', 'seat_ended', 'open_trial', 'open_trial_ended')
                AND (w.access_state = 'active' OR w.access_state = 'suspended'
                     AND (w.retention_deadline IS NULL OR w.retention_deadline > ?1))
                AND CASE WHEN {seated}
                         THEN w.billing_state = 'seat_ended' OR w.billing_state = 'seat' AND w.billing_access_until < ?2
                           OR ?3 AND w.billing_state IN ('open_trial', 'open_trial_ended')
                         ELSE w.billing_state = 'seat' AND w.billing_access_until = ?2 END"
        ))?
        .query_map(params![now, STAYS, on], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<krnl_store::rusqlite::Result<_>>()?;
    for (id, generation, seated) in changed {
        let until = if seated { STAYS } else { now + i64::from(policy::SEAT_SPACE_STAYS_DAYS) * DAY };
        tx.execute(
            "UPDATE workspaces SET billing_state = 'seat', billing_access_until = ?2 WHERE id = ?1",
            params![id, until],
        )?;
        if seated && lifecycle::managed(&tx, &id)? {
            lifecycle::request_resume(&tx, env, &id, generation, now)?;
        } else if seated {
            // It was never set up, so there is nothing to start again.
            tx.execute(
                "UPDATE workspaces SET access_state = 'active', suspended_at = NULL, retention_deadline = NULL
                  WHERE id = ?1",
                [&id],
            )?;
        }
        email::supersede_stale_billing_notices(&tx, &id, None)?;
        if !seated {
            email::enqueue(&tx, &id, &format!("{id}:{until}"), Notice::SeatEnded { stays_until: until }, now)?;
        }
    }
    Ok(tx.commit()?)
}

/// Also with the setting off: whoever has one keeps it.
pub(crate) async fn run(db: ControlDb, on: bool, env: &'static str) {
    loop {
        if db.run(move |conn| sweep(conn, on, env, crate::now())).await.is_err() {
            tracing::error!("cloud seat worker database operation failed");
        }
        tokio::time::sleep(EVERY).await;
    }
}
