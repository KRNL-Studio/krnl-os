//! The trial with no card. It is ours alone: the payment provider first hears of the workspace when its
//! owner chooses a plan. It ends and closes the way an operator grant does (comp.rs).
use anyhow::{Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Serialize;

use super::{comp, reconcile, DAY};
use crate::email::{self, Notice, TRIAL_NOTICE_SECS};
use crate::{db, invites, policy};

/// What we carry at no charge: how a new owner gets a trial, how many trials with no card there can be, and
/// whether a Team seat brings a Personal space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Trials {
    /// `KRNL_CLOUD_TRIAL=open`: a trial starts from the form and asks for no card. Otherwise it starts at
    /// checkout. Running trials of either kind follow their own stored state, never this switch.
    pub open: bool,
    pub max_open: i64,
    pub max_per_day: i64,
    /// `KRNL_CLOUD_TRIAL_SLEEP=on`: the machine of a trial with no card sleeps while nobody uses it.
    pub sleep: bool,
    /// `KRNL_CLOUD_SOLO_SLEEP=on`: so does the machine of a paid Solo workspace.
    pub solo_sleep: bool,
    /// `KRNL_CLOUD_SEAT_SPACE=on`: a paid Team seat comes with a Personal space (seat.rs). Whoever has one keeps
    /// it when this is turned off.
    pub seats: bool,
}

impl Default for Trials {
    fn default() -> Self {
        Self {
            open: false,
            max_open: policy::TRIALS_OPEN_AT_ONCE.into(),
            max_per_day: policy::TRIALS_PER_DAY.into(),
            sleep: false,
            solo_sleep: false,
            seats: false,
        }
    }
}

impl Trials {
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let limit = |name: &str, default: i64| match get(name) {
            None => Ok(default),
            Some(value) => {
                value.parse::<u32>().map(i64::from).with_context(|| format!("{name} must be a whole number"))
            }
        };
        let switch = |name: &str| match get(name).as_deref() {
            None | Some("off") => Ok(false),
            Some("on") => Ok(true),
            Some(_) => anyhow::bail!("{name} must be on or off"),
        };
        let default = Self::default();
        Ok(Self {
            open: match get("KRNL_CLOUD_TRIAL").as_deref() {
                None | Some("card") => false,
                Some("open") => true,
                Some(_) => anyhow::bail!("KRNL_CLOUD_TRIAL must be card or open"),
            },
            max_open: limit("KRNL_CLOUD_TRIAL_MAX_OPEN", default.max_open)?,
            max_per_day: limit("KRNL_CLOUD_TRIAL_MAX_PER_DAY", default.max_per_day)?,
            sleep: switch("KRNL_CLOUD_TRIAL_SLEEP")?,
            solo_sleep: switch("KRNL_CLOUD_SOLO_SLEEP")?,
            seats: switch("KRNL_CLOUD_SEAT_SPACE")?,
        })
    }
}

/// What a new workspace of this owner can start with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TrialOffer {
    /// A card trial, taken at checkout.
    Card,
    /// A trial with no card, taken from the form.
    Open,
    /// Every place is taken. The time is when the next one opens, if one is due to.
    Full(Option<i64>),
    /// This owner or this mailbox has had a trial.
    Used,
    /// An operator gave this address a free workspace. A trial would start at once, use up the address and the
    /// owner's one trial, and leave no time to bring an existing workspace in, so none is offered beside it.
    Granted(db::Plan, u32),
    /// The same as `Used`, while trials start at checkout. The form never mentioned one, so it has nothing to say.
    None,
}

pub(crate) fn offer(
    conn: &Connection,
    trials: &Trials,
    owner: &str,
    email: Option<&str>,
    now: i64,
) -> Result<TrialOffer> {
    if trials.open {
        if let Some((plan, seats)) = email.map(|email| comp::waiting(conn, email, now)).transpose()?.flatten() {
            return Ok(TrialOffer::Granted(plan, seats));
        }
    }
    let mailbox = email.and_then(invites::mailbox);
    let claimed: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM owner_trials WHERE owner_id = ?1)
             OR EXISTS (SELECT 1 FROM open_trials WHERE owner_id = ?1 OR mailbox = ?2)",
        params![owner, mailbox],
        |row| row.get(0),
    )?;
    if claimed {
        return Ok(if trials.open { TrialOffer::Used } else { TrialOffer::None });
    }
    // Dodo Payments checks the address of a card trial itself.
    if !trials.open {
        return Ok(TrialOffer::Card);
    }
    if had_card_trial(conn, mailbox.as_deref())? {
        return Ok(TrialOffer::Used);
    }
    capacity(conn, trials, now)
}

fn had_card_trial(conn: &Connection, mailbox: Option<&str>) -> Result<bool> {
    let mut stmt = conn.prepare(
        "SELECT a.verified_email FROM owner_trials t JOIN checkout_attempts a ON a.id = t.attempt_id
          WHERE a.verified_email IS NOT NULL",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if invites::mailbox(&row.get::<_, String>(0)?).as_deref() == mailbox {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Trials open now, and trials started since midnight UTC.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Counts {
    pub open: i64,
    pub started_today: i64,
}

pub(crate) fn counts(conn: &Connection, now: i64) -> Result<Counts> {
    Ok(conn.query_row(
        "SELECT (SELECT count(*) FROM workspaces
                  WHERE billing_state = 'open_trial' AND access_state = 'active' AND billing_access_until > ?1),
                (SELECT count(*) FROM open_trials WHERE started_at >= ?2)",
        params![now, midnight(now)],
        |row| Ok(Counts { open: row.get(0)?, started_today: row.get(1)? }),
    )?)
}

fn midnight(now: i64) -> i64 {
    now - now.rem_euclid(DAY)
}

fn capacity(conn: &Connection, trials: &Trials, now: i64) -> Result<TrialOffer> {
    let Counts { open, started_today } = counts(conn, now)?;
    let mut opens = None;
    if started_today >= trials.max_per_day {
        if trials.max_per_day == 0 {
            return Ok(TrialOffer::Full(None));
        }
        opens = Some(midnight(now) + DAY);
    }
    if open >= trials.max_open {
        // Enough running trials must end to bring the number under the limit, which may have been lowered.
        let ends: Option<i64> = conn
            .query_row(
                "SELECT billing_access_until FROM workspaces
                  WHERE billing_state = 'open_trial' AND access_state = 'active' AND billing_access_until > ?1
                  ORDER BY billing_access_until LIMIT 1 OFFSET ?2",
                params![now, open - trials.max_open],
                |row| row.get(0),
            )
            .optional()?;
        if ends.is_none() {
            return Ok(TrialOffer::Full(None));
        }
        opens = opens.max(ends);
    }
    Ok(opens.map_or(TrialOffer::Open, |at| TrialOffer::Full(Some(at))))
}

/// A press of a button that opens a workspace with no payment, with the policies the page showed.
#[derive(Clone, Copy)]
pub(crate) struct Start {
    /// The Personal space of a Team seat, and not a trial.
    pub seat: bool,
    pub trials: Trials,
    pub environment: &'static str,
    pub versions: (u32, u32),
}

/// The workspace this owner's trial already started at this address, so a second click finds the first.
pub(crate) fn started(conn: &Connection, owner: &str, slug: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT w.id FROM open_trials t JOIN workspaces w ON w.id = t.workspace_id
              WHERE t.owner_id = ?1 AND w.slug = ?2 AND w.access_state NOT IN ('deleting', 'deleted')",
            params![owner, slug],
            |row| row.get(0),
        )
        .optional()?)
}

/// Turn the reservation made in this transaction into a running trial. The caller has checked the offer.
pub(crate) fn begin(
    tx: &Transaction<'_>,
    start: &Start,
    owner: &str,
    email: &str,
    workspace: &str,
    now: i64,
) -> Result<()> {
    let ends_at = now + i64::from(policy::TRIAL_DAYS) * DAY;
    tx.execute(
        "INSERT INTO open_trials (owner_id, mailbox, workspace_id, started_at, terms_version, privacy_version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            owner,
            invites::mailbox(email).context("a trial needs a verified address")?,
            workspace,
            now,
            start.versions.0,
            start.versions.1
        ],
    )?;
    let generation = comp::open(tx, workspace, "open_trial", ends_at)?;
    email::enqueue(tx, workspace, workspace, Notice::OpenTrialEnding { ends_at }, ends_at - TRIAL_NOTICE_SECS)?;
    reconcile::provision(tx, start.environment, workspace, generation, now)?;
    db::audit(tx, owner, Some(workspace), "billing.trial_started", now)
}

/// Whole days until a trial ends, rounded up, so that a first charge set by them never comes early.
pub(super) fn days_left(ends_at: i64, now: i64) -> u32 {
    let days = (ends_at - now + DAY - 1).div_euclid(DAY);
    u32::try_from(days).unwrap_or(0)
}
