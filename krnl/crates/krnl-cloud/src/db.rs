use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::billing::seat;
use crate::billing::trial::{self, TrialOffer};
use crate::policy::{LAUNCH_REGION, SOLO_SEATS, TEAM_MINIMUM_SEATS};

const APPLICATION_ID: i32 = 0x4b434c44; // KCLD
const EMAIL_OUTBOX_MIGRATION: usize = 9;
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001-control.sql"),
    include_str!("../migrations/002-workos-session.sql"),
    include_str!("../migrations/003-workspace-invites.sql"),
    include_str!("../migrations/004-workspace-attempt-quota.sql"),
    include_str!("../migrations/005-resources.sql"),
    include_str!("../migrations/006-billing.sql"),
    include_str!("../migrations/007-billing-review.sql"),
    include_str!("../migrations/008-provisioning.sql"),
    include_str!("../migrations/009-email-outbox.sql"),
    include_str!("../migrations/010-workos-organisation.sql"),
    include_str!("../migrations/011-lifecycle.sql"),
    include_str!("../migrations/012-removal-started.sql"),
    include_str!("../migrations/013-export-delete.sql"),
    include_str!("../migrations/014-device-grants.sql"),
    include_str!("../migrations/015-ops-alerts.sql"),
    include_str!("../migrations/016-open-attempts.sql"),
    include_str!("../migrations/017-people.sql"),
    include_str!("../migrations/018-checkout-acceptance.sql"),
    include_str!("../migrations/019-guest-projects.sql"),
    include_str!("../migrations/020-account-deletion.sql"),
    include_str!("../migrations/021-bring-in.sql"),
    include_str!("../migrations/022-bring-in-recovery.sql"),
    include_str!("../migrations/023-bring-in-audit.sql"),
    include_str!("../migrations/024-comp-grants.sql"),
    include_str!("../migrations/025-provision-retry-audit.sql"),
    include_str!("../migrations/026-image-upgrade.sql"),
    include_str!("../migrations/027-guest-levels.sql"),
    include_str!("../migrations/028-open-trials.sql"),
    include_str!("../migrations/029-trial-sleep.sql"),
    include_str!("../migrations/030-spaces.sql"),
    include_str!("../migrations/031-stay-signed-in.sql"),
    include_str!("../migrations/032-workspace-restore.sql"),
];
pub(crate) const RESERVATION_SECS: i64 = 60 * 60;
pub(crate) const WORKSPACE_PAGE_SIZE: usize = 20;
pub(crate) const OWNER_ATTEMPTS: i64 = 10;
pub(crate) const GLOBAL_ATTEMPTS: i64 = 60;
/// Attempts without an invite, across every owner, under open sign-up. They count apart from invited ones.
pub(crate) const GLOBAL_OPEN_ATTEMPTS: i64 = 60;
pub(crate) const ATTEMPT_WINDOW_SECS: i64 = 60;
const MAX_HOLDS: i64 = 3;
/// Unpaid reservations held without an invite, across every owner, under open sign-up. Each lasts an hour,
/// so this stops one person with many accounts from sitting on slugs.
pub(crate) const MAX_OPEN_HOLDS: i64 = 200;
const RESERVED: &[&str] =
    &["admin", "api", "app", "billing", "dashboard", "docs", "help", "mail", "next", "os", "status", "support", "www"];

pub(crate) fn normalise_slug(requested: &str) -> Option<String> {
    if !requested.is_ascii() {
        return None;
    }
    let slug = requested.trim().to_ascii_lowercase();
    ((3..=40).contains(&slug.len())
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.starts_with("xn--")
        && slug.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && !RESERVED.contains(&slug.as_str()))
    .then_some(slug)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Plan {
    Solo,
    Team,
}

impl Plan {
    pub(crate) fn accepts(self, seats: u32) -> bool {
        match self {
            Self::Solo => seats == SOLO_SEATS,
            Self::Team => seats >= TEAM_MINIMUM_SEATS,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Solo => "solo",
            Self::Team => "team",
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Workspace {
    pub id: String,
    pub display_name: String,
    pub slug: Option<String>,
    pub plan: String,
    pub seats: u32,
    pub region: String,
    pub status: String,
    pub reservation_expires_at: Option<i64>,
    #[serde(skip)]
    pub owned: bool,
    #[serde(skip)]
    pub checkout_available: bool,
    #[serde(skip)]
    pub billing_portal_available: bool,
    #[serde(skip)]
    pub retention_deadline: Option<i64>,
    #[serde(skip)]
    pub comp: Option<crate::billing::CompTerm>,
    /// When the trial with no card ends, while it runs.
    #[serde(skip)]
    pub trial_ends_at: Option<i64>,
    /// The trial with no card, or the time after a Team seat, ran out and no plan has been chosen since.
    #[serde(skip)]
    pub trial_ended: bool,
    /// It came with a Team seat.
    #[serde(skip)]
    pub seat: bool,
    /// That seat has ended, and this is how long it stays open.
    #[serde(skip)]
    pub seat_ends_at: Option<i64>,
}

// An expired attempt keeps its ID and audit history. Only a live reservation or an assigned
// slug is shown, and only the assigned slug will be routable. 9223372036854775807 is a term with no end.
const WORKSPACE_VIEW: &str = "
    SELECT w.id, w.display_name, coalesce(w.slug, r.slug), w.plan, w.seats, w.region,
           CASE
               WHEN w.access_state = 'pending_checkout' AND w.slug IS NULL AND r.slug IS NULL
                   THEN 'reservation_expired'
               WHEN w.access_state = 'deleted' AND w.observed_state = 'deleting' THEN 'deleting'
               WHEN w.access_state = 'suspended' AND p.lifecycle_review IS NOT NULL THEN 'needs_attention'
               WHEN w.access_state = 'active' AND w.billing_access_until <= ?1 THEN 'suspended'
               WHEN w.access_state = 'active' AND p.provision_review IS NOT NULL THEN 'needs_attention'
               WHEN w.access_state = 'active' AND p.provision_step = 'complete'
                   AND p.provision_generation = w.generation THEN 'ready'
               WHEN w.access_state = 'active' AND EXISTS
                   (SELECT 1 FROM jobs j WHERE j.workspace_id = w.id AND j.generation = w.generation
                    AND j.action = 'provision') THEN 'provisioning'
               ELSE w.access_state END,
           r.expires_at,
           (r.workspace_id IS NOT NULL AND w.access_state = 'pending_checkout'
             OR w.access_state = 'suspended' AND (w.billing_state = 'comp_ended' OR EXISTS
                 (SELECT 1 FROM subscriptions s WHERE s.workspace_id = w.id AND s.current = 1
                   AND s.state IN ('cancelled', 'expired', 'failed')))
             OR w.access_state IN ('active', 'suspended') AND (w.billing_state IN ('open_trial', 'open_trial_ended', 'seat_ended')
                     OR w.billing_state = 'seat' AND w.billing_access_until < 9223372036854775807) AND p.provision_review IS NULL AND p.lifecycle_review IS NULL),
           w.access_state NOT IN ('deleting', 'deleted')
             AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.workspace_id = w.id AND s.current = 1), w.owner_id = ?2,
           CASE WHEN w.owner_id = ?2 AND w.access_state = 'suspended' THEN w.retention_deadline END,
           CASE WHEN w.owner_id = ?2 AND w.billing_state = 'comp' AND w.access_state = 'active'
                     AND w.billing_access_until > ?1 THEN w.billing_access_until END,
           CASE WHEN w.owner_id = ?2 AND w.billing_state = 'open_trial' AND w.access_state = 'active'
                     AND w.billing_access_until > ?1 THEN w.billing_access_until END,
           w.owner_id = ?2 AND (w.billing_state IN ('open_trial_ended', 'seat_ended') AND w.access_state = 'suspended'
             OR w.billing_state IN ('open_trial', 'seat') AND w.access_state = 'active' AND w.billing_access_until <= ?1),
           w.owner_id = ?2 AND w.billing_state IN ('seat', 'seat_ended'),
           CASE WHEN w.owner_id = ?2 AND w.billing_state = 'seat' AND w.access_state = 'active'
                     AND w.billing_access_until > ?1 AND w.billing_access_until < 9223372036854775807 THEN w.billing_access_until END
      FROM workspaces w
      LEFT JOIN resources p ON p.workspace_id = w.id
      LEFT JOIN slug_reservations r ON r.workspace_id = w.id AND (r.expires_at > ?1 OR EXISTS
           (SELECT 1 FROM checkout_attempts a WHERE a.workspace_id = w.id AND a.state IN ('open', 'bound')))
     WHERE (w.owner_id = ?2 OR (w.access_state='active' AND w.billing_access_until > ?1
            AND EXISTS(SELECT 1 FROM cloud_people c WHERE c.workspace=w.id AND c.account=?2
                       AND c.state='active' AND (c.deletion_at IS NULL OR c.deletion_at>?1) AND c.confirmed_until > ?1)))";

fn workspace_row(row: &Row<'_>) -> krnl_store::rusqlite::Result<Workspace> {
    Ok(Workspace {
        id: row.get(0)?,
        display_name: row.get(1)?,
        slug: row.get(2)?,
        plan: row.get(3)?,
        seats: row.get(4)?,
        region: row.get(5)?,
        status: row.get(6)?,
        reservation_expires_at: row.get(7)?,
        owned: row.get(10)?,
        checkout_available: row.get::<_, bool>(10)? && row.get(8)?,
        billing_portal_available: row.get::<_, bool>(10)? && row.get(9)?,
        retention_deadline: row.get(11)?,
        comp: row.get::<_, Option<i64>>(12)?.map(crate::billing::CompTerm),
        trial_ends_at: row.get(13)?,
        trial_ended: row.get(14)?,
        seat: row.get(15)?,
        seat_ends_at: row.get(16)?,
    })
}

#[derive(Clone)]
pub(crate) struct ControlDb {
    connection: Arc<Mutex<Connection>>,
    pub(crate) export_cipher: Arc<aes_gcm::Aes256Gcm>,
}

impl ControlDb {
    pub(crate) fn open(path: &Path, key: &[u8; 32]) -> Result<Self> {
        ensure!(
            path != Path::new(":memory:") && !path.to_string_lossy().starts_with("file:"),
            "the control database needs a filesystem path"
        );
        let mut conn = krnl_store::open_encrypted_connection(path, key)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let application_id: i32 = tx.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: usize = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if application_id == 0 && version == 0 {
            let entries: i64 = tx.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))?;
            ensure!(entries == 0, "the control database path names another database");
            tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        } else {
            ensure!(application_id == APPLICATION_ID, "the control database path names another database");
        }
        ensure!(version <= MIGRATIONS.len(), "the control database needs a newer build");
        // Gateway-only builds used version 3 for the resources table.
        let gateway_only = version == 3
            && tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'resources')",
                [],
                |row| row.get::<_, bool>(0),
            )?;
        if gateway_only {
            tx.execute_batch(MIGRATIONS[2])?;
        }
        for (index, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            if index + 1 == EMAIL_OUTBOX_MIGRATION {
                crate::email::migrate(&tx, sql)?;
            } else if !(gateway_only && index == 4) {
                tx.execute_batch(sql)?;
            }
            tx.pragma_update(None, "user_version", index + 1)?;
        }
        tx.commit()?;
        Ok(Self::from_connection(conn, key))
    }

    pub(crate) fn from_connection(conn: Connection, key: &[u8; 32]) -> Self {
        use aes_gcm::KeyInit as _;
        let export_key = zeroize::Zeroizing::new(crate::keyed_hash(key, b"krnl-cloud export unlock/v1"));
        Self {
            connection: Arc::new(Mutex::new(conn)),
            export_cipher: Arc::new(aes_gcm::Aes256Gcm::new((&*export_key).into())),
        }
    }

    pub(crate) fn with_connection<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut conn = self.connection.lock().map_err(|_| anyhow::anyhow!("control database lock failed"))?;
        f(&mut conn)
    }

    pub(crate) async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.with_connection(f)).await.context("control database task failed")?
    }
}

#[derive(Default)]
pub(crate) struct AuthFlow {
    pub account_check: Option<String>,
    pub joining: bool,
    pub verifier: String,
    pub invite_digest: Option<[u8; 32]>,
    /// A sign-in for the desktop app (device.rs): where the browser returns, as JSON.
    pub device: Option<String>,
    /// The query of an AI's connection request that waits for this sign-in (ais/consent.rs).
    pub connect: Option<String>,
    /// The workspace page that waits for this sign-in (gateway/handoff.rs).
    pub open: Option<String>,
}

pub(crate) fn start_flow(
    conn: &mut Connection,
    digest: [u8; 32],
    state: String,
    flow: AuthFlow,
    now: i64,
) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM auth_flows WHERE expires_at <= ?1", [now])?;
    tx.execute(
        "INSERT INTO auth_flows (digest, state, pkce_verifier, expires_at, invite_digest, device_request,joining,account_check,connect,open)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6,?7,?8,?9,?10)",
        params![
            digest,
            state,
            flow.verifier,
            now + crate::FLOW_SECS as i64,
            flow.invite_digest,
            flow.device,
            flow.joining, flow.account_check, flow.connect, flow.open
        ],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn consume_flow(conn: &mut Connection, digest: [u8; 32], state: &str) -> Result<Option<AuthFlow>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let flow = tx
        .query_row(
            "DELETE FROM auth_flows WHERE digest = ?1 AND state = ?2 AND expires_at > ?3
             RETURNING pkce_verifier, invite_digest, device_request,joining,account_check,connect,open",
            params![digest, state, crate::now()],
            |row| {
                Ok(AuthFlow {
                    joining: row.get(3)?,
                    account_check: row.get(4)?,
                    verifier: row.get(0)?,
                    invite_digest: row.get(1)?,
                    device: row.get(2)?,
                    connect: row.get(5)?,
                    open: row.get(6)?,
                })
            },
        )
        .optional()?;
    tx.commit()?;
    Ok(flow)
}

pub(crate) struct NewSession {
    pub digest: [u8; 32],
    pub invite_digest: Option<[u8; 32]>,
    pub verified_email: Option<String>,
    pub sid: String,
    pub access_until: i64,
    pub refresh_ciphertext: Vec<u8>,
    pub authenticated_at: Option<i64>,
    pub expires_at: i64,
}

pub(crate) fn start_session(
    conn: &mut Connection,
    subject: &str,
    new: NewSession,
    prior: Option<[u8; 32]>,
    now: i64,
) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let account = ensure_account(&tx, subject, new.verified_email.as_deref(), now)?;
    tx.execute("DELETE FROM dashboard_sessions WHERE expires_at <= ?1", [now])?;
    if let Some(prior) = prior {
        // The same person signing in again keeps the workspaces open in this browser.
        tx.execute(
            "UPDATE cloud_browsers SET session = ?1 WHERE session = ?2 AND account = ?3",
            params![new.digest, prior, account],
        )?;
        end_session(&tx, prior, now)?;
    }
    tx.execute(
        "INSERT INTO dashboard_sessions
             (digest, account_id, workos_sid, access_until, refresh_ciphertext, authenticated_at, expires_at,
              invite_digest, verified_email)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            new.digest,
            account,
            new.sid,
            new.access_until,
            new.refresh_ciphertext,
            new.authenticated_at,
            new.expires_at,
            new.invite_digest,
            new.verified_email
        ],
    )?;
    audit(&tx, &account, None, "session.started", now)?;
    tx.commit()?;
    Ok(())
}

/// The account for WorkOS user `subject`, made the first time, with the address WorkOS verified for it.
pub(crate) fn ensure_account(
    conn: &Connection,
    subject: &str,
    verified_email: Option<&str>,
    now: i64,
) -> Result<String> {
    let registered = conn.execute(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(workos_subject) DO NOTHING",
        params![Uuid::new_v4().to_string(), subject, now],
    )?;
    let account: String =
        conn.query_row("SELECT id FROM accounts WHERE workos_subject = ?1", [subject], |row| row.get(0))?;
    conn.execute("UPDATE accounts SET verified_email = ?2 WHERE id = ?1", params![account, verified_email])?;
    if registered != 0 {
        audit(conn, &account, None, "account.registered", now)?;
    }
    Ok(account)
}

pub(crate) fn session_owner(conn: &Connection, digest: [u8; 32], now: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT account_id FROM dashboard_sessions WHERE digest = ?1 AND expires_at > ?2 AND access_until > ?2",
            params![digest, now],
            |row| row.get(0),
        )
        .optional()?)
}

pub(crate) fn session_email(conn: &Connection, digest: [u8; 32]) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT verified_email FROM dashboard_sessions WHERE digest = ?1", [digest], |row| row.get(0))?)
}

pub(crate) struct Session {
    pub account: String,
    pub subject: String,
    pub sid: String,
    pub access_until: i64,
    pub refresh_ciphertext: Vec<u8>,
}

pub(crate) fn session(conn: &Connection, digest: [u8; 32], now: i64) -> Result<Option<Session>> {
    Ok(conn
        .query_row(
            "SELECT s.account_id, a.workos_subject, s.workos_sid, s.access_until, s.refresh_ciphertext
               FROM dashboard_sessions s JOIN accounts a ON a.id = s.account_id
              WHERE s.digest = ?1 AND s.expires_at > ?2",
            params![digest, now],
            |row| {
                Ok(Session {
                    account: row.get(0)?,
                    subject: row.get(1)?,
                    sid: row.get(2)?,
                    access_until: row.get(3)?,
                    refresh_ciphertext: row.get(4)?,
                })
            },
        )
        .optional()?)
}

pub(crate) struct RefreshedSession {
    pub access_until: i64,
    pub ciphertext: Vec<u8>,
    pub verified_email: Option<String>,
}

pub(crate) fn keep_refresh(
    conn: &mut Connection,
    digest: [u8; 32],
    refresh: RefreshedSession,
) -> Result<Option<String>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = crate::now();
    let owner = if refresh.access_until <= now {
        end_session(&tx, digest, now)?;
        None
    } else {
        tx.query_row(
            "UPDATE dashboard_sessions SET access_until = ?2, refresh_ciphertext = ?3, verified_email = ?4,
                    expires_at = ?6
              WHERE digest = ?1 AND expires_at > ?5
              RETURNING account_id",
            params![
                digest,
                refresh.access_until,
                refresh.ciphertext,
                refresh.verified_email,
                now,
                now + crate::SESSION_SECS
            ],
            |row| row.get(0),
        )
        .optional()?
    };
    if let Some(account) = &owner {
        // A fresh sign-in establishes the address when the migration could not verify it.
        tx.execute(
            "UPDATE accounts SET verified_email = ?2 WHERE id = ?1 AND verified_email IS NOT NULL",
            params![account, refresh.verified_email],
        )?;
    }
    tx.commit()?;
    Ok(owner)
}

/// The sign-in ends, and with it every workspace session made from it.
fn end_session(conn: &Connection, digest: [u8; 32], now: i64) -> Result<Option<String>> {
    conn.execute("DELETE FROM cloud_browsers WHERE session = ?1", [digest])?;
    let session: Option<(String, String)> = conn
        .query_row(
            "DELETE FROM dashboard_sessions WHERE digest = ?1 RETURNING account_id, workos_sid",
            [digest],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((account, sid)) = session {
        audit(conn, &account, None, "session.ended", now)?;
        return Ok(Some(sid));
    }
    Ok(None)
}

pub(crate) fn logout(conn: &mut Connection, digest: [u8; 32], now: i64) -> Result<Option<String>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let sid = end_session(&tx, digest, now)?;
    tx.commit()?;
    Ok(sid)
}

pub(crate) struct NewWorkspace {
    pub display_name: String,
    pub slug: String,
    pub plan: Plan,
    pub seats: u32,
}

pub(crate) enum Reservation {
    Created(Box<Workspace>),
    /// The trial asked for cannot start. The offer says why.
    TrialRefused(TrialOffer),
    /// No Team seat, or it has brought its Personal space already.
    SeatRefused,
    Taken,
    SignedOut,
    InviteRequired,
    HoldLimit,
    /// Too many open sign-up reservations are waiting for checkout right now.
    Busy,
}

#[derive(Clone, Copy)]
pub(crate) enum InviteSource {
    Session,
    Provided([u8; 32]),
    /// An explicit invitation on a browser form can be reused when correcting the form.
    Form([u8; 32]),
    Unusable,
}

/// Who may reserve a workspace: only holders of an invite, or anyone signed in with a verified email.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Admission {
    #[default]
    Invite,
    Open,
}

/// Whether this session may reserve a workspace now, and with which invite. `Some(None)` is open
/// sign-up: no invite, a verified email.
fn admitted(
    conn: &Connection,
    digest: [u8; 32],
    invite: InviteSource,
    admission: Admission,
    now: i64,
) -> Result<Option<Option<String>>> {
    if let Some(id) = usable_invite(conn, digest, invite, now)? {
        return Ok(Some(Some(id)));
    }
    // A malformed invite is refused outright; a used or expired one falls back to open sign-up.
    if admission == Admission::Invite || matches!(invite, InviteSource::Unusable) {
        return Ok(None);
    }
    let verified: bool = conn
        .query_row(
            "SELECT verified_email IS NOT NULL FROM dashboard_sessions
             WHERE digest = ?1 AND expires_at > ?2 AND access_until > ?2",
            params![digest, now],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false);
    Ok(verified.then_some(None))
}

/// Whether the dashboard should offer this session the reservation form.
pub(crate) fn may_reserve(conn: &Connection, digest: [u8; 32], admission: Admission, now: i64) -> Result<bool> {
    Ok(admitted(conn, digest, InviteSource::Session, admission, now)?.is_some())
}

pub(crate) enum WorkspaceAttempt {
    Allowed,
    InviteRequired,
    Limited,
    SignedOut,
}

pub(crate) fn record_workspace_attempt(
    conn: &mut Connection,
    digest: [u8; 32],
    invite: InviteSource,
    admission: Admission,
    clock: impl FnOnce() -> i64,
) -> Result<WorkspaceAttempt> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = clock();
    let Some(owner) = session_owner(&tx, digest, now)? else {
        return Ok(WorkspaceAttempt::SignedOut);
    };
    tx.execute("DELETE FROM workspace_attempts WHERE attempted_at <= ?1", [now - ATTEMPT_WINDOW_SECS])?;
    let owner_count: i64 =
        tx.query_row("SELECT count(*) FROM workspace_attempts WHERE owner_id = ?1", [&owner], |row| row.get(0))?;
    if owner_count >= OWNER_ATTEMPTS {
        return Ok(WorkspaceAttempt::Limited);
    }
    // Attempts with an invite and attempts without one have separate global caps, so traffic under open
    // sign-up, which anyone with a verified email can make, never holds back an invited owner.
    // A refused attempt counts towards neither, so accounts that cannot reserve never hold back those that can.
    let admitted = admitted(&tx, digest, invite, admission, now)?;
    let invited = matches!(admitted, Some(Some(_)));
    let without_invite = matches!(admitted, Some(None));
    let counted = if invited {
        Some((GLOBAL_ATTEMPTS, "SELECT count(*) FROM workspace_attempts WHERE invited = 1"))
    } else if without_invite {
        Some((GLOBAL_OPEN_ATTEMPTS, "SELECT count(*) FROM workspace_attempts WHERE without_invite = 1"))
    } else {
        None
    };
    if let Some((cap, count)) = counted {
        let global: i64 = tx.query_row(count, [], |row| row.get(0))?;
        if global >= cap {
            return Ok(WorkspaceAttempt::Limited);
        }
    }
    tx.execute(
        "INSERT INTO workspace_attempts (owner_id, attempted_at, invited, without_invite) VALUES (?1, ?2, ?3, ?4)",
        params![owner, now, invited, without_invite],
    )?;
    // Only bind a verified match. The retry checks eligibility again without echoing the invitation.
    if let (true, InviteSource::Form(invite_digest)) = (invited, invite) {
        tx.execute(
            "UPDATE dashboard_sessions SET invite_digest = ?1 WHERE digest = ?2",
            params![invite_digest, digest],
        )?;
    }
    tx.commit()?;
    Ok(if admitted.is_some() { WorkspaceAttempt::Allowed } else { WorkspaceAttempt::InviteRequired })
}

pub(crate) fn usable_invite(
    conn: &Connection,
    session_digest: [u8; 32],
    invite: InviteSource,
    now: i64,
) -> Result<Option<String>> {
    let invite_digest = match invite {
        InviteSource::Session => None,
        InviteSource::Provided(digest) | InviteSource::Form(digest) => Some(digest),
        InviteSource::Unusable => return Ok(None),
    };
    let matched: Option<(String, String, String)> = conn
        .query_row(
            "SELECT i.id, i.email, s.verified_email FROM dashboard_sessions s
             JOIN workspace_invites i ON i.digest = coalesce(?2, s.invite_digest)
             WHERE s.digest = ?1 AND s.expires_at > ?3 AND s.access_until > ?3 AND s.verified_email IS NOT NULL
                 AND i.expires_at > ?3 AND i.revoked_at IS NULL AND i.used_at IS NULL",
            params![session_digest, invite_digest, now],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    Ok(matched.and_then(|(id, email, verified_email)| {
        (email.is_ascii() && email.eq_ignore_ascii_case(&verified_email)).then_some(id)
    }))
}

/// Hold an address for checkout or, with `start`, open the workspace on a trial with no card. The claim, the
/// count of trials and the workspace are settled in this one transaction.
pub(crate) fn reserve_workspace(
    conn: &mut Connection,
    digest: [u8; 32],
    invite: InviteSource,
    admission: Admission,
    request: NewWorkspace,
    start: Option<trial::Start>,
    clock: impl FnOnce() -> i64,
) -> Result<Reservation> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = clock();
    let Some(owner) = session_owner(&tx, digest, now)? else {
        return Ok(Reservation::SignedOut);
    };
    let seat = start.filter(|start| start.seat);
    // Look for what this click already started before the invite, which that start has used up.
    if start.is_some() {
        let started = if seat.is_some() { seat::started } else { trial::started };
        if let Some(id) = started(&tx, &owner, &request.slug)? {
            let workspace = workspace_status(&tx, &owner, &id, now)?.context("a started workspace is missing")?;
            return Ok(Reservation::Created(Box::new(workspace)));
        }
    }
    let invite = if let Some(start) = &seat {
        if request.plan != Plan::Solo || !seat::offer(&tx, start.trials.seats, &owner, now)? {
            return Ok(Reservation::SeatRefused);
        }
        // Their team let them in.
        None
    } else {
        let Some(invite) = admitted(&tx, digest, invite, admission, now)? else {
            return Ok(Reservation::InviteRequired);
        };
        invite
    };
    let trial = match start.filter(|start| !start.seat) {
        Some(start) => {
            // Both ways in require a verified address.
            let email = session_email(&tx, digest)?.context("an admitted session has no verified address")?;
            match trial::offer(&tx, &start.trials, &owner, Some(&email), now)? {
                TrialOffer::Open => Some((start, email)),
                refused => return Ok(Reservation::TrialRefused(refused)),
            }
        }
        None => None,
    };
    tx.execute(
        "DELETE FROM slug_reservations WHERE expires_at <= ?1 AND NOT EXISTS
             (SELECT 1 FROM checkout_attempts a WHERE a.workspace_id = slug_reservations.workspace_id AND a.state IN ('open', 'bound'))",
        [now],
    )?;
    let holds: i64 = tx.query_row(
        "SELECT count(*) FROM workspaces w JOIN slug_reservations r ON r.workspace_id = w.id
          WHERE w.owner_id = ?1 AND w.slug IS NULL",
        [&owner],
        |row| row.get(0),
    )?;
    if holds >= MAX_HOLDS {
        return Ok(Reservation::HoldLimit);
    }
    if invite.is_none() && seat.is_none() {
        let open: i64 = tx.query_row(
            "SELECT count(*) FROM slug_reservations r JOIN workspaces w ON w.id = r.workspace_id
              WHERE r.invite_id IS NULL AND w.slug IS NULL",
            [],
            |row| row.get(0),
        )?;
        if open >= MAX_OPEN_HOLDS {
            return Ok(Reservation::Busy);
        }
    }
    let taken: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM workspaces WHERE slug = ?1)
             OR EXISTS (SELECT 1 FROM slug_reservations WHERE slug = ?1)
             OR EXISTS (SELECT 1 FROM deletion_journal WHERE slug = ?1)",
        [&request.slug],
        |row| row.get(0),
    )?;
    if taken {
        return Ok(Reservation::Taken);
    }
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO workspaces
             (id, owner_id, display_name, plan, seats, region, billing_state, access_state, observed_state, generation, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'unbilled', 'pending_checkout', 'unprovisioned', 1, ?7)",
        params![id, owner, request.display_name, request.plan.name(), request.seats, LAUNCH_REGION, now],
    )?;
    tx.execute(
        "INSERT INTO slug_reservations (slug, workspace_id, expires_at, invite_id) VALUES (?1, ?2, ?3, ?4)",
        params![request.slug, id, now + RESERVATION_SECS, invite],
    )?;
    if let Some(invite) = &invite {
        tx.execute("UPDATE workspace_invites SET used_at = ?1 WHERE id = ?2", params![now, invite])?;
    }
    audit(&tx, &owner, Some(&id), "workspace.reserved", now)?;
    if let Some((start, email)) = &trial {
        trial::begin(&tx, start, &owner, email, &id, now)?;
    }
    if let Some(start) = &seat {
        seat::begin(&tx, start, &owner, &id, now)?;
    }
    let workspace = workspace_status(&tx, &owner, &id, now)?.context("reservation has no workspace")?;
    tx.commit()?;
    Ok(Reservation::Created(Box::new(workspace)))
}

pub(crate) fn workspace_status(conn: &Connection, owner: &str, id: &str, now: i64) -> Result<Option<Workspace>> {
    Ok(conn
        .query_row(
            &format!("{WORKSPACE_VIEW} AND w.owner_id = ?2 AND w.id = ?3"),
            params![now, owner, id],
            workspace_row,
        )
        .optional()?)
}

pub(crate) fn workspaces(conn: &Connection, owner: &str, before: Option<Uuid>, now: i64) -> Result<Vec<Workspace>> {
    let before = before.map(|id| id.to_string());
    let cursor = if before.is_some() {
        "AND (w.created_at, w.id) < (SELECT created_at, id FROM workspaces WHERE id = ?3 AND (owner_id = ?2 OR EXISTS
        (SELECT 1 FROM cloud_people WHERE workspace=?3 AND account=?2 AND state='active' AND (deletion_at IS NULL OR deletion_at>?1) AND confirmed_until>?1)))"
    } else {
        ""
    };
    // A reservation that was cancelled or ran out leaves the list. Its owner can still look up the ID.
    let mut stmt = conn.prepare(&format!(
        "{WORKSPACE_VIEW} AND w.access_state <> 'reservation_expired'
           AND (w.access_state <> 'pending_checkout' OR w.slug IS NOT NULL OR r.slug IS NOT NULL) {cursor}
         ORDER BY w.created_at DESC, w.id DESC LIMIT ?4"
    ))?;
    let rows = stmt.query_map(params![now, owner, before, WORKSPACE_PAGE_SIZE + 1], workspace_row)?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

pub(crate) fn audit(conn: &Connection, actor: &str, workspace: Option<&str>, event: &str, now: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO audit (occurred_at, actor_id, workspace_id, event, outcome)
         VALUES (?1, ?2, ?3, ?4, 'succeeded')",
        params![now, actor, workspace, event],
    )?;
    Ok(())
}

#[test]
fn migration_names_match_their_positions() -> Result<()> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut files =
        std::fs::read_dir(path)?.map(|entry| entry.map(|file| file.path())).collect::<std::io::Result<Vec<_>>>()?;
    files.retain(|file| file.extension().is_some_and(|extension| extension == "sql"));
    files.sort();
    assert_eq!(files.len(), MIGRATIONS.len());
    for (i, file) in files.iter().enumerate() {
        let name = file.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with(&format!("{:03}-", i + 1)), "{name}");
        assert_eq!(std::fs::read_to_string(file)?, MIGRATIONS[i], "{name}");
    }
    Ok(())
}

#[test]
fn comp_migration_preserves_a_live_paid_checkout() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("control.db");
    let conn = krnl_store::open_encrypted_connection(&path, &[4; 32])?;
    conn.pragma_update(None, "application_id", APPLICATION_ID)?;
    for sql in &MIGRATIONS[..23] {
        conn.execute_batch(sql)?;
    }
    conn.pragma_update(None, "user_version", 23)?;
    conn.execute_batch(
        "INSERT INTO billing_installation VALUES (1,'live');
         INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner','subject',1);
         INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state,
               access_state, observed_state, generation, created_at)
         VALUES ('ws','owner','Studio','solo',1,'sin','paid','active','ready',1,1);
         INSERT INTO checkout_attempts (id,workspace_id,owner_id,environment,generation,product_id,
               quantity,amount,trial_days,created_at,state)
         VALUES ('attempt','ws','owner','live',1,'solo',1,1900,14,1,'bound');
         INSERT INTO checkout_acceptances VALUES ('attempt',1,1,1);
         INSERT INTO subscriptions (environment,subscription_id,attempt_id,workspace_id,customer_id,current,state)
         VALUES ('live','sub','attempt','ws','customer',1,'active');",
    )?;
    drop(conn);
    ControlDb::open(&path, &[4; 32])?.with_connection(|conn| {
        assert!(conn.query_row(
            "SELECT b.environment='live' AND w.billing_state='paid' AND a.amount=1900 AND c.accepted_at=1
             FROM billing_installation b JOIN subscriptions s USING(environment)
             JOIN workspaces w ON s.workspace_id=w.id JOIN checkout_attempts a ON a.id=s.attempt_id
             JOIN checkout_acceptances c ON a.id=c.attempt_id",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        assert!(conn.execute("UPDATE checkout_attempts SET amount=0", []).is_err());
        assert_eq!(conn.query_row("SELECT count(*) FROM comp_grants", [], |r| r.get::<_, i64>(0))?, 0);
        Ok(())
    })
}

#[test]
fn retry_audit_migration_preserves_an_unresolved_app_on_version_24() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("control.db");
    let conn = krnl_store::open_encrypted_connection(&path, &[4; 32])?;
    conn.pragma_update(None, "application_id", APPLICATION_ID)?;
    for sql in &MIGRATIONS[..24] {
        conn.execute_batch(sql)?;
    }
    conn.pragma_update(None, "user_version", 24)?;
    conn.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner','subject',1);
         INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state,
               access_state, observed_state, generation, created_at)
         VALUES ('ws','owner','Studio','solo',1,'sin','paid','active','unprovisioned',1,1);
         INSERT INTO resources (workspace_id, provision_step, provision_generation, provision_review)
         VALUES ('ws', 'app', 1, 'Fly created an unexpected app');
         INSERT INTO resource_create_attempts (workspace_id, kind) VALUES ('ws', 'fly_app_id');",
    )?;
    drop(conn);
    ControlDb::open(&path, &[4; 32])?.with_connection(|conn| {
        assert!(conn.query_row(
            "SELECT provision_review = 'Fly created an unexpected app' AND rejection IS NULL
                    AND NOT EXISTS (SELECT 1 FROM provision_retry_audit)
             FROM resources JOIN resource_create_attempts USING (workspace_id) WHERE kind='fly_app_id'",
            [],
            |row| row.get::<_, bool>(0),
        )?);
        Ok(())
    })
}

#[test]
fn guests_from_before_levels_keep_their_place_and_ask_for_no_level() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("control.db");
    let conn = krnl_store::open_encrypted_connection(&path, &[4; 32])?;
    conn.pragma_update(None, "application_id", APPLICATION_ID)?;
    for sql in &MIGRATIONS[..26] {
        conn.execute_batch(sql)?;
    }
    conn.pragma_update(None, "user_version", 26)?;
    conn.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner','subject',1),('gus','guest',1);
         INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state,
               access_state, observed_state, generation, created_at)
         VALUES ('ws','owner','Studio','team',2,'sin','paid','active','ready',1,1);
         INSERT INTO cloud_people (id,workspace,email,role,member,account,digest,expires,state,membership,revision,
               confirmed_until,projects)
         VALUES ('in','ws','gus@example.test','guest','m1','gus',NULL,9,'active','om_1',7,99,'[]'),
                ('open','ws','new@example.test','guest',NULL,NULL,zeroblob(32),9,'pending',NULL,0,0,'[\"p1\"]');",
    )?;
    drop(conn);
    ControlDb::open(&path, &[4; 32])?.with_connection(|conn| {
        let kept: i64 = conn.query_row(
            "SELECT count(*) FROM cloud_people WHERE levels='{}' AND invited_by IS NULL AND
               ((state='active' AND member='m1' AND account='gus' AND membership='om_1' AND revision=7 AND confirmed_until=99)
                OR (state='pending' AND projects='[\"p1\"]'))",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(kept, 2);
        Ok(())
    })
}

#[test]
fn open_trial_migration_keeps_a_running_card_trial_and_a_comp() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("control.db");
    let conn = krnl_store::open_encrypted_connection(&path, &[4; 32])?;
    conn.pragma_update(None, "application_id", APPLICATION_ID)?;
    for sql in &MIGRATIONS[..27] {
        conn.execute_batch(sql)?;
    }
    conn.pragma_update(None, "user_version", 27)?;
    conn.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner','subject',1);
         INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state,
               access_state, observed_state, generation, created_at, billing_access_until)
         VALUES ('card','owner','Card','solo',1,'sin','trialing','active','ready',1,1,900),
                ('comp','owner','Comp','solo',1,'sin','comp','active','ready',1,1,900);
         INSERT INTO checkout_attempts (id,workspace_id,owner_id,environment,generation,product_id,
               quantity,amount,trial_days,created_at,state,verified_email)
         VALUES ('attempt','card','owner','live',1,'solo',1,1900,14,1,'bound','owner@example.test');
         INSERT INTO checkout_acceptances VALUES ('attempt',1,1,1);
         INSERT INTO owner_trials (owner_id, attempt_id, consumed) VALUES ('owner','attempt',1);
         INSERT INTO subscriptions (environment,subscription_id,attempt_id,workspace_id,customer_id,current,state)
         VALUES ('live','sub','attempt','card','customer',1,'active');",
    )?;
    drop(conn);
    ControlDb::open(&path, &[4; 32])?.with_connection(|conn| {
        assert!(conn.query_row(
            "SELECT a.trial_days = 14 AND a.open_trial_days = 0 AND t.consumed AND w.billing_state = 'trialing'
                    AND w.billing_access_until = 900 AND NOT EXISTS (SELECT 1 FROM open_trials)
             FROM checkout_attempts a JOIN owner_trials t ON t.attempt_id = a.id JOIN workspaces w ON w.id = a.workspace_id",
            [],
            |row| row.get::<_, bool>(0),
        )?);
        assert_eq!(trial::counts(conn, 2)?, trial::Counts { open: 0, started_today: 0 });
        // Neither kind of trial can be both.
        assert!(conn.execute("UPDATE checkout_attempts SET open_trial_days = 3", []).is_err());
        // The worker still finds a comp that is due by its index.
        let plan: String = conn.query_row(
            "EXPLAIN QUERY PLAN SELECT id FROM workspaces
              WHERE billing_state IN ('comp', 'open_trial', 'seat') AND access_state = 'active'
                AND billing_access_until <= 900 ORDER BY billing_access_until LIMIT 1",
            [],
            |row| row.get(3),
        )?;
        assert!(plan.contains("unbilled_term_due"), "{plan}");
        Ok(())
    })
}
