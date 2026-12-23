//! Operator grants and their local entitlement. Only the dashboard starts a workspace.
use std::io::Write;

use anyhow::{bail, ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use uuid::Uuid;

use super::{reconcile, DAY};
use crate::db::Plan;
use crate::email::{self, Notice};
use crate::{invites, DatabaseConfig};

const USAGE: &str = "Usage:
  krnl-cloud comp grant --email EMAIL --plan solo|team [--seats N] (--days N|--forever)
  krnl-cloud comp list
  krnl-cloud comp revoke ID";

// Provisioning and routing both require a non-null gate. Keep the public end date nullable.
pub(super) const FOREVER: i64 = i64::MAX;

pub(crate) struct CompTerm(pub i64);

impl CompTerm {
    pub fn description(&self) -> String {
        if self.0 == FOREVER {
            "Free with no end date.".into()
        } else {
            format!("Free until {}.", crate::ui::when(self.0))
        }
    }
}

pub(crate) struct Grant {
    pub id: String,
    pub term: CompTerm,
}

pub(crate) fn matching(conn: &Connection, digest: [u8; 32], workspace: &str, now: i64) -> Result<Option<Grant>> {
    Ok(conn
        .query_row(
            "SELECT g.id, g.ends_at FROM dashboard_sessions s
         JOIN accounts a ON a.id = s.account_id AND a.verified_email = s.verified_email
         JOIN workspaces w ON w.owner_id = a.id
         JOIN slug_reservations r ON r.workspace_id = w.id
         JOIN comp_grants g ON g.email = s.verified_email AND g.plan = w.plan AND g.seats = w.seats
         WHERE s.digest = ?1 AND s.expires_at > ?3 AND s.access_until > ?3
           AND w.id = ?2 AND w.access_state = 'pending_checkout' AND w.slug IS NULL AND r.expires_at > ?3
           AND g.workspace_id IS NULL AND g.revoked_at IS NULL AND (g.ends_at IS NULL OR g.ends_at > ?3)
           AND NOT EXISTS (SELECT 1 FROM checkout_attempts WHERE workspace_id = w.id AND state IN ('open','bound'))
         ORDER BY g.created_at, g.id LIMIT 1",
            params![digest, workspace, now],
            |row| Ok(Grant { id: row.get(0)?, term: CompTerm(row.get::<_, Option<i64>>(1)?.unwrap_or(FOREVER)) }),
        )
        .optional()?)
}

/// The oldest grant this verified address has not used. `matching` decides whether a reservation fits it.
pub(super) fn waiting(conn: &Connection, email: &str, now: i64) -> Result<Option<(Plan, u32)>> {
    Ok(conn
        .query_row(
            "SELECT plan, seats FROM comp_grants WHERE email = ?1 AND workspace_id IS NULL AND revoked_at IS NULL
               AND (ends_at IS NULL OR ends_at > ?2) ORDER BY created_at, id LIMIT 1",
            params![email, now],
            |row| Ok((if row.get::<_, String>(0)? == "team" { Plan::Team } else { Plan::Solo }, row.get(1)?)),
        )
        .optional()?)
}

pub(super) fn accept(
    tx: &Transaction<'_>,
    grant: &Grant,
    workspace: &str,
    versions: (u32, u32),
    now: i64,
) -> Result<()> {
    ensure!(
        tx.execute(
            "UPDATE comp_grants SET workspace_id = ?2, accepted_at = ?3, terms_version = ?4, privacy_version = ?5
         WHERE id = ?1 AND workspace_id IS NULL AND revoked_at IS NULL AND (ends_at IS NULL OR ends_at > ?3)",
            params![grant.id, workspace, now, versions.0, versions.1],
        )? == 1,
        "grant is no longer available"
    );
    open(tx, workspace, "comp", grant.term.0)?;
    let ends_at = grant.term.0;
    if ends_at != FOREVER {
        email::enqueue(tx, workspace, &grant.id, Notice::CompEnding { ends_at }, now.max(ends_at - 7 * DAY))?;
    }
    Ok(())
}

/// Open a reserved workspace that no provider pays for. `state` ends as `<state>_ended`.
pub(super) fn open(tx: &Transaction<'_>, workspace: &str, state: &str, until: i64) -> Result<i64> {
    Ok(tx.query_row(
        "UPDATE workspaces SET billing_state = ?2, access_state = 'active', billing_access_until = ?3,
             slug = (SELECT slug FROM slug_reservations WHERE workspace_id = ?1)
         WHERE id = ?1 RETURNING generation",
        params![workspace, state, until],
        |row| row.get(0),
    )?)
}

/// Close one workspace whose grant, open trial or time after a seat has run out.
pub(super) fn expire(conn: &mut Connection, env: &str, now: i64) -> Result<Option<reconcile::Revocation>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let due = tx
        .query_row(
            "SELECT id FROM workspaces WHERE billing_state IN ('comp', 'open_trial', 'seat') AND access_state = 'active'
         AND billing_access_until <= ?1 ORDER BY billing_access_until LIMIT 1",
            [now],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(id) = due else { return Ok(None) };
    let revocation = end(&tx, env, &id, now)?;
    tx.commit()?;
    Ok(Some(revocation))
}

fn end(tx: &Transaction<'_>, env: &str, id: &str, now: i64) -> Result<reconcile::Revocation> {
    let (generation, until) = tx.query_row(
        "UPDATE workspaces SET billing_state = billing_state || '_ended',
             billing_access_until = min(billing_access_until, ?2)
         WHERE id = ?1 AND billing_state IN ('comp', 'open_trial', 'seat') AND access_state = 'active'
         RETURNING generation, billing_access_until",
        params![id, now],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    reconcile::suspend_expired(tx, env, id, generation, until, now)
}

pub(super) fn revoke(conn: &mut Connection, id: &str, now: i64) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        tx.execute("UPDATE comp_grants SET revoked_at = coalesce(revoked_at, ?2) WHERE id = ?1", params![id, now])?
            == 1,
        "Unknown grant"
    );
    // A later paid subscription belongs to the owner and survives a repeat revoke.
    let active: Option<(String, String)> = tx
        .query_row(
            "SELECT w.id, b.environment FROM workspaces w CROSS JOIN billing_installation b
         WHERE w.id = (SELECT workspace_id FROM comp_grants WHERE id = ?1)
           AND w.billing_state = 'comp' AND w.access_state = 'active'",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((workspace, env)) = active {
        end(&tx, &env, &workspace, now)?;
    }
    tx.commit()?;
    Ok(())
}

struct NewGrant {
    email: String,
    plan: Plan,
    seats: u32,
    days: Option<u32>,
}

impl NewGrant {
    fn parse(mut args: &[&str]) -> Result<Self> {
        let (mut email, mut plan, mut seats, mut duration) = (None, None, None, None);
        while !args.is_empty() {
            match args {
                ["--forever", rest @ ..] if duration.is_none() => {
                    duration = Some(None);
                    args = rest;
                    continue;
                }
                ["--email", value, ..] if email.is_none() => {
                    email = Some(invites::normalise_email(value).context("Enter one valid email address")?)
                }
                ["--plan", "solo", ..] if plan.is_none() => plan = Some(Plan::Solo),
                ["--plan", "team", ..] if plan.is_none() => plan = Some(Plan::Team),
                ["--seats", value, ..] if seats.is_none() => seats = Some(value.parse::<u32>().context(USAGE)?),
                ["--days", value, ..] if duration.is_none() => {
                    let days = value.parse::<u32>().context(USAGE)?;
                    ensure!(days > 0, "Enter a positive number of days");
                    duration = Some(Some(days));
                }
                _ => bail!(USAGE),
            }
            args = &args[2..];
        }
        let plan = plan.context(USAGE)?;
        let seats = match (plan, seats) {
            (Plan::Solo, None) => crate::policy::SOLO_SEATS,
            (Plan::Team, Some(n)) if plan.accepts(n) => {
                let amount = i64::from(n) * i64::from(crate::policy::TEAM_MONTHLY_USD_CENTS_PER_SEAT);
                ensure!(amount <= i64::from(i32::MAX), "Too many seats for checkout");
                n
            }
            _ => bail!("Specify --seats only for Team, with at least two seats"),
        };
        Ok(Self { email: email.context("Enter one valid email address")?, plan, seats, days: duration.context(USAGE)? })
    }

    fn insert(self, conn: &Connection, now: i64) -> Result<String> {
        let ends_at = self.days.map(|days| now + i64::from(days) * DAY);
        if let Some(end) = ends_at {
            jiff::Timestamp::from_second(end).context("Grant end date is out of range")?;
        }
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO comp_grants (id, email, plan, seats, created_at, ends_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, self.email, self.plan.name(), self.seats, now, ends_at],
        )?;
        Ok(id)
    }
}

pub fn run_comp_command(args: &[String], mut output: impl Write) -> Result<()> {
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    if matches!(args.as_slice(), ["--help" | "-h"]) {
        writeln!(output, "{USAGE}")?;
        return Ok(());
    }
    let database = DatabaseConfig::read(|name| std::env::var(name).ok())?;
    database.check_existing(false)?;
    database.open()?.with_connection(|conn| {
        let now = crate::now();
        match args.as_slice() {
            ["grant", fields @ ..] => writeln!(output, "{}", NewGrant::parse(fields)?.insert(conn, now)?)?,
            ["revoke", id] => {
                let id = Uuid::parse_str(id).context("Invalid grant ID")?.to_string();
                revoke(conn, &id, now)?;
                writeln!(output, "Revoked {id}")?;
            }
            ["list"] => {
                let mut stmt = conn.prepare(
                    "SELECT id, email, plan, seats, ends_at, coalesce(workspace_id, '-'),
                       CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN ends_at <= ?1 THEN 'expired'
                            WHEN workspace_id IS NOT NULL THEN 'used' ELSE 'available' END
                     FROM comp_grants ORDER BY created_at, id",
                )?;
                let mut rows = stmt.query([now])?;
                writeln!(output, "ID\tEMAIL\tPLAN\tSEATS\tENDS\tWORKSPACE\tSTATUS")?;
                while let Some(row) = rows.next()? {
                    let end = row.get::<_, Option<i64>>(4)?.map(email::date).transpose()?.unwrap_or("forever".into());
                    writeln!(
                        output,
                        "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u32>(3)?,
                        end,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?
                    )?;
                }
            }
            _ => bail!(USAGE),
        }
        Ok(())
    })
}

#[test]
fn grant_requires_one_duration_and_an_exact_plan_and_seat_count() {
    let parse = |args: &str| NewGrant::parse(&args.split_whitespace().collect::<Vec<_>>());
    for args in [
        "--plan solo",
        "--plan solo --forever --days 1",
        "--plan solo --days 0",
        "--plan team --forever",
        "--plan team --seats 1 --days 1",
        "--plan team --seats 4294967295 --days 1",
        "--plan solo --seats 1 --forever",
        "--plan other --days 2",
        "--plan team --seats 2 --seats 4 --forever",
        "--plan solo --forever --email another@example.test",
    ] {
        assert!(parse(&format!("--email owner@example.test {args}")).is_err(), "{args}");
    }
    assert!(parse("--email invalid --plan solo --forever").is_err());
    assert!(parse("--forever --plan team --seats 2 --email owner@example.test").is_ok());
}
