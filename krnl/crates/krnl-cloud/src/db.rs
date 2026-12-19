use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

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
    include_str!("../migrations/017-bring-in.sql"),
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
const RESERVED: &[&str] = &[
    "admin",
    "api",
    "app",
    "billing",
    "dashboard",
    "docs",
    "help",
    "krnl",
    "mail",
    "next",
    "os",
    "status",
    "support",
    "www",
];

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

#[derive(Clone, Copy, Deserialize)]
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
    pub checkout_available: bool,
    #[serde(skip)]
    pub billing_portal_available: bool,
}

// An expired attempt keeps its ID and audit history. Only a live reservation or an assigned
// slug is shown, and only the assigned slug will be routable.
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
             OR w.access_state = 'suspended' AND EXISTS
                 (SELECT 1 FROM subscriptions s WHERE s.workspace_id = w.id AND s.current = 1
                   AND s.state IN ('cancelled', 'expired', 'failed'))),
           w.access_state NOT IN ('deleting', 'deleted')
             AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.workspace_id = w.id AND s.current = 1)
      FROM workspaces w
      LEFT JOIN resources p ON p.workspace_id = w.id
      LEFT JOIN slug_reservations r ON r.workspace_id = w.id AND (r.expires_at > ?1 OR EXISTS
           (SELECT 1 FROM checkout_attempts a WHERE a.workspace_id = w.id AND a.state IN ('open', 'bound')))
     WHERE w.owner_id = ?2";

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
        checkout_available: row.get(8)?,
        billing_portal_available: row.get(9)?,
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
        use aes_gcm::KeyInit as _;
        let export_key = zeroize::Zeroizing::new(crate::keyed_hash(key, b"krnl-cloud export unlock/v1"));
        Ok(Self {
            connection: Arc::new(Mutex::new(conn)),
            export_cipher: Arc::new(aes_gcm::Aes256Gcm::new((&*export_key).into())),
        })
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

pub(crate) struct AuthFlow {
    pub verifier: String,
    pub invite_digest: Option<[u8; 32]>,
    /// A sign-in for the desktop app (device.rs): where the browser returns, as JSON.
    pub device: Option<String>,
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
        "INSERT INTO auth_flows (digest, state, pkce_verifier, expires_at, invite_digest, device_request)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![digest, state, flow.verifier, now + crate::FLOW_SECS as i64, flow.invite_digest, flow.device],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn consume_flow(conn: &mut Connection, digest: [u8; 32], state: &str) -> Result<Option<AuthFlow>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let flow = tx
        .query_row(
            "DELETE FROM auth_flows WHERE digest = ?1 AND state = ?2 AND expires_at > ?3
             RETURNING pkce_verifier, invite_digest, device_request",
            params![digest, state, crate::now()],
            |row| Ok(AuthFlow { verifier: row.get(0)?, invite_digest: row.get(1)?, device: row.get(2)? }),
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
            "UPDATE dashboard_sessions SET access_until = ?2, refresh_ciphertext = ?3, verified_email = ?4
              WHERE digest = ?1 AND expires_at > ?5
              RETURNING account_id",
            params![digest, refresh.access_until, refresh.ciphertext, refresh.verified_email, now],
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

fn end_session(conn: &Connection, digest: [u8; 32], now: i64) -> Result<Option<String>> {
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
    Created(Workspace),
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

/// Whether the owner has started a checkout with the free trial, so a new checkout offers none.
pub(crate) fn trial_claimed(conn: &Connection, owner: &str) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS (SELECT 1 FROM owner_trials WHERE owner_id = ?1)", [owner], |row| row.get(0))?)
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
        InviteSource::Provided(digest) => Some(digest),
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
    Ok(matched
        .and_then(|(id, email, verified_email)| (email.to_lowercase() == verified_email.to_lowercase()).then_some(id)))
}

pub(crate) fn reserve_workspace(
    conn: &mut Connection,
    digest: [u8; 32],
    invite: InviteSource,
    admission: Admission,
    request: NewWorkspace,
) -> Result<Reservation> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = crate::now();
    let Some(owner) = session_owner(&tx, digest, now)? else {
        return Ok(Reservation::SignedOut);
    };
    let Some(invite) = admitted(&tx, digest, invite, admission, now)? else {
        return Ok(Reservation::InviteRequired);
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
    if invite.is_none() {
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
    let workspace = workspace_status(&tx, &owner, &id, now)?.context("reservation has no workspace")?;
    tx.commit()?;
    Ok(Reservation::Created(workspace))
}

pub(crate) fn workspace_status(conn: &Connection, owner: &str, id: &str, now: i64) -> Result<Option<Workspace>> {
    Ok(conn.query_row(&format!("{WORKSPACE_VIEW} AND w.id = ?3"), params![now, owner, id], workspace_row).optional()?)
}

pub(crate) fn workspaces(conn: &Connection, owner: &str, before: Option<Uuid>, now: i64) -> Result<Vec<Workspace>> {
    let before = before.map(|id| id.to_string());
    let cursor = if before.is_some() {
        "AND (w.created_at, w.id) < (SELECT created_at, id FROM workspaces WHERE owner_id = ?2 AND id = ?3)"
    } else {
        ""
    };
    let mut stmt =
        conn.prepare(&format!("{WORKSPACE_VIEW} {cursor} ORDER BY w.created_at DESC, w.id DESC LIMIT ?4"))?;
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
