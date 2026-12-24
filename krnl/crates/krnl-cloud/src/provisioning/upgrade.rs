//! One reserved workspace, one verified backup and one reversible Machine change.
//! The command holds a local process lock. The unfinished audit row excludes
//! worker jobs even if the command dies. Never hold SQLite across network I/O.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use super::{binding, journal::UpgradeJournal, MachineBinding, Worker};
use crate::db::ControlDb;
use crate::providers::fly::{self, ProvisioningFly};
use crate::providers::secrets::WorkspaceSecrets;

pub(super) const BOOT: Duration = Duration::from_secs(120);
/// How long after a backup began its receipt still counts. A backup of a large workspace takes minutes.
pub(super) const FRESH: i64 = 900;
/// How far ahead of ours a core's clock may be. The last part of a final backup takes less than a second.
const AHEAD: i64 = 5;
/// How long to keep asking for the fence to come down. A core that is still copying answers late.
const RELEASE: Duration = Duration::from_secs(180);
/// How long to wait for the workspace's own backup to end before it is fenced.
const HOURLY_BACKUP: Duration = Duration::from_secs(300);
/// The commit this control plane was built from.
const BUILD: Option<&str> =
    if cfg!(test) { Some("2222222222222222222222222222222222222222") } else { option_env!("KRNL_BUILD_COMMIT") };
const DOWNGRADE: &str =
    "An older core can refuse a migrated database. Check the migrations and repeat with --allow-downgrade";

pub(crate) struct Request {
    pub workspace: Uuid,
    pub to: String,
    pub commit: Option<String>,
    pub dry_run: bool,
    pub allow_downgrade: bool,
}

/// Whether the receipt of a backup that began at `at` counts now.
fn counts(at: i64, now: i64) -> bool {
    (now - FRESH..=now + AHEAD).contains(&at)
}

pub(crate) fn valid_commit(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn eligible(conn: &Connection, id: &str, now: i64) -> Result<(String, i64)> {
    eligible_for(conn, id, now, None)
}

/// A restore closes its own route and may resume its own review. All other checks still apply.
pub(super) fn eligible_for(conn: &Connection, id: &str, now: i64, restore: Option<i64>) -> Result<(String, i64)> {
    let (reason, digest, generation): (Option<String>, Option<String>, i64) = conn
        .query_row(
            "SELECT CASE
            WHEN w.access_state <> 'active' THEN 'Workspace access is not active'
            WHEN w.billing_access_until IS NULL OR w.billing_access_until <= ?2
              OR w.billing_state NOT IN ('paid','trialing','comp','open_trial','seat','past_due','active','cancelled')
              THEN 'Workspace has no active billing entitlement'
            WHEN r.provision_review IS NOT a.review OR r.lifecycle_review IS NOT NULL
              OR EXISTS (SELECT 1 FROM billing_review b JOIN checkout_attempts c
                         ON c.id=b.attempt_id AND c.environment=b.environment WHERE c.workspace_id=w.id)
              THEN 'Workspace needs operator review'
            WHEN EXISTS (SELECT 1 FROM bring_ins WHERE workspace_id=w.id AND (NOT released OR operator_held OR adopted))
              THEN 'Workspace import is in progress'
            WHEN w.observed_state <> 'ready' OR r.provision_step IS NOT 'complete'
              OR r.provision_generation IS NOT w.generation OR r.flycast_ip IS NULL
              OR r.upstream_addr IS NOT (CASE WHEN a.id IS NULL THEN '[' || r.flycast_ip || ']:80' END)
              OR a.id IS NOT ?3
              OR r.lifecycle_step IS NOT NULL OR w.retention_deadline IS NOT NULL
              THEN 'Workspace is not ready'
            WHEN r.sleep_step IS NOT NULL
              THEN 'Workspace is asleep. Wake it and repeat the command in a minute'
            WHEN EXISTS (SELECT 1 FROM deletion_journal WHERE workspace_id=w.id)
              OR EXISTS (SELECT 1 FROM jobs WHERE workspace_id=w.id AND
                (action IN ('suspend','resume','delete','purge') OR
                 (action IN ('provision','export') AND lease_until > ?2)))
              THEN 'Workspace has a conflicting worker job'
         END, r.installed_image_digest, w.generation
         FROM workspaces w LEFT JOIN resources r ON r.workspace_id=w.id
         LEFT JOIN workspace_restore_audit a ON a.workspace_id=w.id AND a.finished_at IS NULL
         WHERE w.id=?1",
            params![id, now, restore],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .context("Workspace not found")?;
    if let Some(reason) = reason {
        bail!("{reason}");
    }
    Ok((digest.filter(|s| fly::valid_digest(s)).context("Invalid installed image digest")?, generation))
}

struct Attempt {
    id: i64,
    generation: i64,
    from: String,
    from_commit: String,
    to_commit: String,
    allow_downgrade: bool,
    backup_at: Option<i64>,
    rollback: bool,
    outcome: Option<String>,
    /// An earlier run ended in a review, which closed the workspace's address.
    review: bool,
}

/// The upgrade to carry on with: an unfinished one, or the newest if it ended in a review that still stands.
fn pending(conn: &Connection, request: &Request) -> Result<Option<Attempt>> {
    let row = conn
        .query_row(
            "SELECT u.id, u.generation, u.from_digest, u.from_commit, u.to_digest, u.to_commit, u.backup_at,
                u.rollback_at IS NOT NULL,
                CASE WHEN u.outcome IS NOT 'review' THEN u.outcome
                     WHEN u.release_at IS NULL THEN NULL
                     WHEN r.installed_image_digest = u.to_digest THEN 'upgraded'
                     WHEN u.backup_at IS NULL THEN 'backup_failed'
                     ELSE 'rolled_back' END,
                r.provision_review IS NOT NULL, u.allow_downgrade
         FROM image_upgrade_audit u JOIN resources r ON r.workspace_id = u.workspace_id
         WHERE u.workspace_id=?1 AND (u.finished_at IS NULL OR (
             u.outcome = 'review' AND r.provision_review IS NOT NULL AND r.upstream_addr IS NULL
             AND u.id = (SELECT max(id) FROM image_upgrade_audit WHERE workspace_id=?1)))",
            [request.workspace.to_string()],
            |r| {
                let attempt = Attempt {
                    id: r.get(0)?,
                    generation: r.get(1)?,
                    from: r.get(2)?,
                    from_commit: r.get(3)?,
                    to_commit: r.get(5)?,
                    backup_at: r.get(6)?,
                    rollback: r.get(7)?,
                    outcome: r.get(8)?,
                    review: r.get(9)?,
                    allow_downgrade: r.get(10)?,
                };
                Ok((r.get::<_, String>(4)?, attempt))
            },
        )
        .optional()?;
    let Some((to, attempt)) = row else { return Ok(None) };
    ensure!(
        to == request.to && request.commit.as_ref().is_none_or(|c| c == &attempt.to_commit),
        "An upgrade is unfinished. Repeat it with its original target and commit"
    );
    Ok(Some(attempt))
}

fn target(conn: &Connection, request: &Request, configured: &str) -> Result<String> {
    let previous: Option<String> = conn
        .query_row(
            "SELECT from_commit FROM image_upgrade_audit WHERE workspace_id=?1 AND from_digest=?2
         AND outcome='upgraded' ORDER BY id DESC LIMIT 1",
            params![request.workspace.to_string(), request.to],
            |r| r.get(0),
        )
        .optional()?;
    let build = BUILD.filter(|s| valid_commit(s));
    let commit = request
        .commit
        .clone()
        .or_else(|| previous.clone())
        .or_else(|| (configured == request.to).then_some(build).flatten().map(str::to_owned));
    if previous.is_some() || configured != request.to || commit.as_deref() != build {
        ensure!(request.allow_downgrade, DOWNGRADE);
    }
    commit.context("Supply --commit with the full SHA from the core publish workflow")
}

pub(crate) fn plan(conn: &Connection, request: &Request, configured: &str, now: i64) -> Result<Value> {
    let id = request.workspace.to_string();
    if let Some(attempt) = pending(conn, request)? {
        return Ok(
            json!({"workspace_id":id, "action":"resume", "from":attempt.from, "to":request.to,"commit":attempt.to_commit}),
        );
    }
    let (from, _) = eligible(conn, &id, now)?;
    if from == request.to {
        return Ok(json!({"workspace_id":id, "action":"already on target", "digest":from}));
    }
    let commit = target(conn, request, configured)?;
    Ok(json!({"workspace_id":id,"action":"upgrade","from":from,"to":request.to,"commit":commit}))
}

struct Upgrade<'a> {
    db: &'a ControlDb,
    worker: &'a Worker,
    request: &'a Request,
    machine: MachineBinding,
    fly: Box<dyn ProvisioningFly>,
    clock: fn() -> i64,
}

pub(crate) async fn execute(
    db: &ControlDb,
    worker: &Worker,
    request: &Request,
    configured: &str,
    clock: fn() -> i64,
) -> Result<Value> {
    let id = request.workspace;
    let existing = db.with_connection(|c| pending(c, request))?;
    if request.dry_run {
        return db.with_connection(|c| plan(c, request, configured, clock()));
    }
    if existing.is_none() {
        // The control plane's own worker starts it, as only that knows who else is using the machine.
        db.with_connection(|c| {
            Ok(c.execute(
                "UPDATE resources SET wake_at=?2 WHERE workspace_id=?1 AND sleep_step='asleep'",
                params![id.to_string(), clock()],
            )?)
        })?;
        let (from, _) = db.with_connection(|c| eligible(c, &id.to_string(), clock()))?;
        if from == request.to {
            return Ok(json!({"workspace_id":id.to_string(), "action":"already on target", "digest":from}));
        }
        db.with_connection(|c| target(c, request, configured))?;
    }
    let machine = db.with_connection(|c| binding(c, &id.to_string(), &worker.binding.base_domain))?;
    let (fly, _) = (worker.connect)(Arc::new(UpgradeJournal(db.clone(), id)));
    let mut run = Upgrade { db, worker, request, machine, fly, clock };
    let keys = WorkspaceSecrets::load_escrowed(id, &*worker.keys).await?;
    let attempt = match existing {
        Some(attempt) => attempt,
        None => run.begin(configured, keys.admin_token()).await?,
    };
    run.resume(attempt, keys.admin_token()).await
}

pub(super) async fn fence(worker: &Worker, target: super::Target<'_>, token: &str) -> Result<()> {
    // The hourly backup of a large workspace takes minutes, and it cannot be fenced until that ends.
    // Asking a core again is also what repairs one that went read-only without its lock.
    timeout(HOURLY_BACKUP, async {
        loop {
            match worker.core.set_fence(target, token, true).await {
                Err(super::Error::Http(409 | 500)) => sleep(Duration::from_secs(5)).await,
                other => return other,
            }
        }
    })
    .await
    .context("The workspace did not finish its own backup")?
    .map_err(Into::into)
}

pub(super) async fn checked_health(
    worker: &Worker,
    fly: &dyn ProvisioningFly,
    id: Uuid,
    machine: &MachineBinding,
    settings: super::MachineSettings<'_>,
    token: &str,
) -> Result<super::core::Health> {
    let ip = fly.verify_running_machine(id, settings).await?;
    let target = machine.verified_target(ip)?;
    let health = worker.core.health(&target).await?;
    worker.verify_identity(id, &target, token).await?;
    Ok(health)
}

pub(super) fn transaction<T>(
    db: &ControlDb,
    workspace: Uuid,
    clock: fn() -> i64,
    f: impl FnOnce(&Connection, &str, i64) -> Result<T>,
) -> Result<T> {
    db.with_connection(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = f(&tx, &workspace.to_string(), clock())?;
        tx.commit()?;
        Ok(value)
    })
}

impl Upgrade<'_> {
    fn transaction<T>(&self, f: impl FnOnce(&Connection, &str, i64) -> Result<T>) -> Result<T> {
        transaction(self.db, self.request.workspace, self.clock, f)
    }

    async fn health(&mut self, digest: &str, token: &str) -> Result<super::core::Health> {
        let id = self.request.workspace;
        self.fly.use_image_digest(digest)?;
        checked_health(self.worker, &*self.fly, id, &self.machine, self.worker.machine_settings(&self.machine)?, token)
            .await
    }

    async fn begin(&mut self, configured: &str, token: &str) -> Result<Attempt> {
        let from = super::recorded_image(&self.machine)?.to_owned();
        let health = self
            .health(&from, token)
            .await
            .map_err(|_| anyhow::anyhow!("Current workspace is not healthy or its Machine settings differ"))?;
        self.worker.confirm_team_owner(self.request.workspace, &self.machine).await?;
        ensure!(!health.read_only, "Workspace is fenced or moving");
        let original = health.commit.filter(|s| valid_commit(s)).context("Current core did not report its commit")?;
        self.transaction(|conn, id, now| {
            let (installed, generation) = eligible(conn, id, now)?;
            ensure!(installed == from, "Workspace image changed during checks");
            let commit = target(conn, self.request, configured)?;
            conn.execute(
                "INSERT INTO image_upgrade_audit
                (workspace_id,generation,from_digest,to_digest,from_commit,to_commit,allow_downgrade,started_at)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![id, generation, from, self.request.to, original, commit, self.request.allow_downgrade, now],
            )?;
            pending(conn, self.request)?.context("Missing image upgrade")
        })
    }

    async fn backup(&mut self, attempt: &Attempt, token: &str) -> Result<()> {
        let health = self.health(&attempt.from, token).await?;
        ensure!(health.commit.as_ref() == Some(&attempt.from_commit));
        let target = self.machine.target()?;
        let core = &self.worker.core;
        // A whole copy takes minutes, so it is made while people still write, and only what they wrote meanwhile has to
        // follow behind the fence. A core that this control plane does not know may be too old to keep those changes
        // or to restore them, so going to one takes a whole copy behind the fence. A run that is repeated finds the
        // fence up already, and the core then says whether its copy still counts.
        let on_top = !attempt.allow_downgrade && (health.read_only || core.prepare_update(&target, token).await?);
        fence(self.worker, target, token).await?;
        let receipt = if on_top { core.verify_update(&target, token).await? } else { None };
        let receipt = match receipt {
            Some(receipt) => receipt,
            None => core.verify_backup(&target, token).await?,
        };
        self.transaction(|conn, id, now| {
            ensure!(counts(receipt.created_at, now), "Stale backup receipt");
            ensure!(eligible(conn, id, now)? == (attempt.from.clone(), attempt.generation));
            conn.execute(
                "UPDATE image_upgrade_audit SET backup_ref=?2, backup_at=?3, install_at=?4 WHERE id=?1",
                params![attempt.id, receipt.reference, receipt.created_at, now],
            )?;
            conn.execute(
                "UPDATE resources SET last_verified_backup=?2, last_verified_backup_at=?3
                WHERE workspace_id=?1 AND coalesce(last_verified_backup_at,0)<=?3",
                params![id, receipt.reference, receipt.created_at],
            )?;
            Ok(())
        })
    }

    async fn boot(&mut self, from: &str, to: &str, commit: &str, token: &str, change: bool) -> Result<()> {
        let id = self.request.workspace;
        self.fly.use_image_digest(to)?;
        timeout(BOOT, async {
            if change {
                loop {
                    match self.fly.install_image(id, self.worker.machine_settings(&self.machine)?, from).await {
                        Ok(()) => break,
                        Err(super::Error::Uncertain | super::Error::Http(412)) => sleep(Duration::from_secs(2)).await,
                        Err(e) => return Err(e.into()),
                    }
                }
            }
            loop {
                if let Ok(health) = self.health(to, token).await {
                    if health.read_only && health.commit.as_deref() == Some(commit) {
                        return Ok(());
                    }
                }
                sleep(Duration::from_secs(2)).await;
            }
        })
        .await
        .context("Core did not become ready")?
    }

    async fn resume(&mut self, attempt: Attempt, token: &str) -> Result<Value> {
        let to = self.request.to.clone();
        let from = &attempt.from;
        if attempt.review {
            // Unfinished again: the worker leaves the workspace alone until this run ends.
            self.transaction(|conn, _, _| {
                conn.execute(
                    "UPDATE image_upgrade_audit SET outcome=?2, finished_at=NULL WHERE id=?1",
                    params![attempt.id, attempt.outcome],
                )?;
                Ok(())
            })?;
        }
        let active = self.transaction(|conn, id, now| {
            Ok(eligible(conn, id, now).is_ok_and(|(_, generation)| generation == attempt.generation))
        })?;
        let outcome = if let Some(outcome) = attempt.outcome.as_deref() {
            outcome
        } else if attempt.backup_at.is_none() && (!active || self.backup(&attempt, token).await.is_err()) {
            "backup_failed"
        } else {
            // After a long interruption only accept an already healthy target.
            // Never initiate a change on the strength of an expired receipt.
            let now = (self.clock)();
            let fresh = attempt.backup_at.is_none_or(|at| counts(at, now));
            if !attempt.rollback && self.boot(from, &to, &attempt.to_commit, token, active && fresh).await.is_ok() {
                "upgraded"
            } else {
                self.transaction(|conn, _, now| {
                    conn.execute(
                        "UPDATE image_upgrade_audit SET rollback_at=coalesce(rollback_at,?2) WHERE id=?1",
                        params![attempt.id, now],
                    )?;
                    Ok(())
                })?;
                if self.boot(&to, from, &attempt.from_commit, token, true).await.is_err() {
                    return self.review(attempt.id, "Image upgrade failed and the previous core did not recover");
                }
                "rolled_back"
            }
        };
        let (digest, commit) =
            if outcome == "upgraded" { (&to, &attempt.to_commit) } else { (from, &attempt.from_commit) };
        self.transaction(|conn, id, now| {
            let changed = conn.execute(
                "UPDATE resources SET installed_image_digest=?2
                 WHERE workspace_id=?1 AND installed_image_digest IN (?2,?3)",
                params![id, digest, from],
            )?;
            ensure!(changed == 1, "Workspace image record changed during upgrade");
            conn.execute(
                "UPDATE image_upgrade_audit SET release_at=coalesce(release_at,?2), outcome=?3 WHERE id=?1",
                params![attempt.id, now, outcome],
            )?;
            Ok(())
        })?;
        let released = timeout(RELEASE, async {
            loop {
                match self.release(&attempt, digest, commit, token).await {
                    Ok(released) => return released,
                    Err(_) => sleep(Duration::from_secs(2)).await,
                }
            }
        })
        .await;
        let Ok(released) = released else {
            return self
                .review(attempt.id, "Could not confirm the workspace write fence was lifted after image upgrade");
        };
        // The way back, for whoever runs this: the workspace as it was right before.
        let backup: Option<String> = self.transaction(|conn, _, now| {
            Ok(conn.query_row(
                "UPDATE image_upgrade_audit SET finished_at=?2,
                outcome=CASE WHEN ?3 THEN outcome ELSE 'access_changed' END WHERE id=?1 RETURNING backup_ref",
                params![attempt.id, now, released],
                |row| row.get(0),
            )?)
        })?;
        ensure!(released, "Workspace access changed. Left the write fence for the lifecycle worker");
        match outcome {
            "backup_failed" => bail!("Could not verify a fresh backup. The Machine was unchanged"),
            "rolled_back" => bail!("Image upgrade failed. The previous image is healthy again"),
            _ => Ok(json!({"workspace_id":self.request.workspace.to_string(), "outcome":outcome, "digest":digest,
                "commit":commit, "backup":backup})),
        }
    }

    async fn release(&mut self, attempt: &Attempt, digest: &str, commit: &str, token: &str) -> Result<bool> {
        let health = self.health(digest, token).await?;
        ensure!(health.commit.as_deref() == Some(commit));
        if health.read_only {
            self.worker.confirm_team_owner(self.request.workspace, &self.machine).await?;
        }
        // Billing and owner deletion can withdraw access during any provider call.
        let active = self.transaction(|conn, id, now| {
            let revoked: bool = conn.query_row(
                "SELECT generation<>?2 OR access_state<>'active' OR coalesce(billing_access_until,0)<=?3
                 FROM workspaces WHERE id=?1",
                params![id, attempt.generation, now],
                |row| row.get(0),
            )?;
            if !revoked {
                if attempt.review {
                    // A review closed the address. The core has just answered for itself, so open it again.
                    conn.execute(
                        "UPDATE resources SET provision_review=NULL, upstream_addr='[' || flycast_ip || ']:80'
                         WHERE workspace_id=?1",
                        [id],
                    )?;
                }
                eligible(conn, id, now)?;
            }
            Ok(!revoked)
        })?;
        if active && health.read_only {
            self.worker.core.set_fence(self.machine.target()?, token, false).await?;
        }
        Ok(active)
    }

    fn review(&self, attempt: i64, reason: &'static str) -> Result<Value> {
        self.transaction(|conn, id, now| {
            conn.execute(
                "UPDATE resources SET provision_review=?2, upstream_addr=NULL WHERE workspace_id=?1",
                params![id, reason],
            )?;
            conn.execute(
                "UPDATE image_upgrade_audit SET outcome='review', finished_at=?2 WHERE id=?1",
                params![attempt, now],
            )?;
            Ok(())
        })?;
        bail!("{reason}. Its address is closed. Repeat this command to try again, or check ops-review list")
    }
}
