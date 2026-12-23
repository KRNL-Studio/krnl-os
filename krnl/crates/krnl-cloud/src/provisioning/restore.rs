//! Replace a lost disk in the recorded app. Keep the route closed across both
//! boots and checkpoint provider receipts in the same transaction as their IDs.
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use krnl_api::backup::{self, BackupInfo};
use krnl_store::rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use super::{binding, journal::UpgradeJournal, upgrade, MachineBinding, Worker};
use crate::db::ControlDb;
use crate::providers::fly::{MachineSettings, MachineState, ProvisioningFly, Restore, Submission};
use crate::providers::secrets::WorkspaceSecrets;

pub(crate) struct Request {
    pub workspace: Uuid,
    pub backup: Option<String>,
    pub replace_running: bool,
    pub dry_run: bool,
}

struct Backup {
    object: String,
    at: i64,
    bytes: u64,
}

impl Backup {
    fn report(&self, workspace: Uuid) -> Result<Value> {
        Ok(json!({"workspace_id":workspace, "backup":self.object,
            "created_at":jiff::Timestamp::from_second(self.at)?.to_string(), "bytes":self.bytes}))
    }
}

async fn select(worker: &Worker, id: Uuid, object: Option<String>) -> Result<Backup> {
    let client = worker.storage(id).await?;
    let BackupInfo { object, created_at, bytes, .. } =
        tokio::task::spawn_blocking(move || backup::verified_info(&client, object.as_deref()))
            .await?
            .map_err(|_| anyhow::anyhow!("Could not confirm a matching verified backup in this workspace's bucket"))?;
    Ok(Backup { object, at: created_at, bytes })
}

struct Attempt {
    id: i64,
    generation: i64,
    image: String,
    copy: Backup,
    name: String,
    final_copy: bool,
    detached: bool,
    volume: bool,
    machine: bool,
    restored: bool,
    updated: bool,
}

fn pending(conn: &Connection, request: &Request) -> Result<Option<Attempt>> {
    let row = conn
        .query_row(
            "SELECT id, generation, image_digest, backup_ref, backup_at, backup_bytes, new_volume_name,
         final_backup_at IS NOT NULL, detached_at IS NOT NULL, volume_at IS NOT NULL,
         machine_at IS NOT NULL, restored_at IS NOT NULL, updated_at IS NOT NULL,
         requested_backup IS ?2 AND replace_running=?3
         FROM workspace_restore_audit WHERE workspace_id=?1 AND finished_at IS NULL",
            params![request.workspace.to_string(), request.backup, request.replace_running],
            |r| {
                Ok((
                    Attempt {
                        id: r.get(0)?,
                        generation: r.get(1)?,
                        image: r.get(2)?,
                        copy: Backup { object: r.get(3)?, at: r.get(4)?, bytes: r.get(5)? },
                        name: r.get(6)?,
                        final_copy: r.get(7)?,
                        detached: r.get(8)?,
                        volume: r.get(9)?,
                        machine: r.get(10)?,
                        restored: r.get(11)?,
                        updated: r.get(12)?,
                    },
                    r.get::<_, bool>(13)?,
                ))
            },
        )
        .optional()?;
    let Some((attempt, matches)) = row else { return Ok(None) };
    ensure!(matches, "Repeat the unfinished restore with its original options");
    Ok(Some(attempt))
}

struct Run<'a> {
    db: &'a ControlDb,
    worker: &'a Worker,
    request: &'a Request,
    clock: fn() -> i64,
    machine: MachineBinding,
    fly: Box<dyn ProvisioningFly>,
    reason: &'static str,
}

fn eligible(conn: &Connection, id: &str, now: i64, attempt: Option<&Attempt>) -> Result<(String, i64)> {
    let busy: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM image_upgrade_audit WHERE workspace_id=?1 AND finished_at IS NULL)",
        [id],
        |r| r.get(0),
    )?;
    ensure!(!busy, "An image upgrade is unfinished");
    let (image, generation) = upgrade::eligible_for(conn, id, now, attempt.map(|a| a.id))?;
    if let Some(a) = attempt {
        ensure!(a.generation == generation && a.image == image, "Workspace changed during restore");
    }
    Ok((image, generation))
}

pub(crate) async fn execute(db: &ControlDb, worker: &Worker, request: &Request, clock: fn() -> i64) -> Result<Value> {
    let workspace = request.workspace;
    let id = workspace.to_string();
    let existing = db.with_connection(|c| pending(c, request))?;
    if request.dry_run || existing.is_none() {
        db.with_connection(|c| eligible(c, &id, clock(), existing.as_ref()))?;
    }
    if request.dry_run {
        let object = existing.as_ref().map(|a| a.copy.object.clone()).or_else(|| request.backup.clone());
        let copy = select(worker, workspace, object).await?;
        let mut plan = copy.report(workspace)?;
        plan["action"] = json!(if existing.is_some() { "resume" } else { "restore" });
        plan["take_final_backup"] = json!(request.replace_running && existing.is_none_or(|a| !a.final_copy));
        let machine = db.with_connection(|c| binding(c, &id, &worker.binding.base_domain))?;
        plan["core_answers"] = json!(worker.core.answers(&machine.target()?).await?);
        return Ok(plan);
    }
    let machine = db.with_connection(|c| binding(c, &id, &worker.binding.base_domain))?;
    let (fly, _) = (worker.connect)(Arc::new(UpgradeJournal(db.clone(), workspace)));
    let mut run =
        Run { db, worker, request, clock, machine, fly, reason: "Could not confirm workspace access or keys" };
    let attempt = match existing {
        None => {
            let copy = select(worker, workspace, request.backup.clone()).await?;
            // If the last reply was lost after reopening, the flag must not
            // replace the healthy replacement a second time.
            if request.replace_running {
                let completed = db.with_connection(|conn| {
                    Ok(conn.query_row(
                    "SELECT a.id FROM workspace_restore_audit a JOIN resources r ON r.workspace_id=a.workspace_id
                     WHERE a.workspace_id=?1 AND a.finished_at IS NOT NULL AND a.replace_running
                       AND a.new_machine_id=r.fly_machine_id AND a.new_volume_id=r.fly_volume_id AND a.backup_ref=?2",
                    params![id,copy.object], |r| r.get::<_,i64>(0)).optional()?)
                })?;
                if let Some(restore) = completed {
                    let mut result = copy.report(workspace)?;
                    result["outcome"] = json!("already restored");
                    result["restore_id"] = json!(restore);
                    return Ok(result);
                }
            }
            run.begin(copy).await?
        }
        Some(attempt) => attempt,
    };
    let result = run.resume(&attempt).await;
    if result.is_err() {
        run.transaction(|conn, id, _| {
            conn.execute(
                "UPDATE workspace_restore_audit SET review=?2 WHERE id=?1 AND finished_at IS NULL",
                params![attempt.id, run.reason],
            )?;
            conn.execute(
                "UPDATE resources SET upstream_addr=NULL, provision_review=?2
                WHERE workspace_id=?1 AND provision_generation=?3 AND upstream_addr IS NULL AND provision_review IS NULL",
                params![id, run.reason, attempt.generation],
            )?;
            Ok(())
        })?;
        bail!("{}. The route is closed. Check ops-review list and repeat this command", run.reason);
    }
    result
}

impl Run<'_> {
    fn transaction<T>(&self, f: impl FnOnce(&Connection, &str, i64) -> Result<T>) -> Result<T> {
        upgrade::transaction(self.db, self.request.workspace, self.clock, f)
    }

    fn checkpoint(&self, a: &Attempt, f: impl FnOnce(&Connection, &str, i64) -> Result<()>) -> Result<()> {
        self.transaction(|conn, id, now| {
            eligible(conn, id, now, Some(a))?;
            f(conn, id, now)
        })
    }

    /// A delayed listing after a timeout must never lead to a second create.
    /// The column is fixed by the two call sites below.
    fn submission(&self, a: &Attempt, column: &'static str, event: Submission) -> super::Result<()> {
        self.checkpoint(a, |conn, _, now| {
            let (when, expected) = match event {
                Submission::Send => (Some(now), false),
                Submission::Rejected => (None, true),
                Submission::Found => {
                    let submitted: bool = conn.query_row(
                        &format!("SELECT {column} IS NOT NULL FROM workspace_restore_audit WHERE id=?1"),
                        [a.id],
                        |row| row.get(0),
                    )?;
                    ensure!(submitted);
                    return Ok(());
                }
            };
            let changed = conn.execute(
                &format!("UPDATE workspace_restore_audit SET {column}=?2 WHERE id=?1 AND ({column} IS NOT NULL)=?3"),
                params![a.id, when, expected],
            )?;
            ensure!(changed == 1);
            Ok(())
        })
        .map_err(|_| super::Error::Journal)
    }

    async fn begin(&mut self, copy: Backup) -> Result<Attempt> {
        let workspace = self.request.workspace;
        let image = super::recorded_image(&self.machine)?;
        self.fly.use_image_digest(image)?;
        let keys = WorkspaceSecrets::load_escrowed(workspace, &*self.worker.keys).await?;
        if self.request.replace_running {
            let health = upgrade::checked_health(
                self.worker,
                &*self.fly,
                workspace,
                &self.machine,
                self.worker.machine_settings(&self.machine)?,
                keys.admin_token(),
            )
            .await?;
            ensure!(!health.read_only, "Workspace is already fenced or moving");
        } else {
            ensure!(
                !self.worker.core.answers(&self.machine.target()?).await?,
                "The core still answers. Use --replace-running to fence it and take a final backup"
            );
        }
        self.worker.confirm_team_owner(workspace, &self.machine).await?;
        self.transaction(|conn, id, now| {
            let (installed, generation) = eligible(conn, id, now, None)?;
            ensure!(installed == image, "Workspace image changed during checks");
            let name = format!("data_{}", &Uuid::new_v4().simple().to_string()[..24]);
            conn.execute(
                "INSERT INTO workspace_restore_audit
                (workspace_id,generation,image_digest,requested_backup,replace_running,backup_ref,backup_at,
                 backup_bytes,old_machine_id,old_volume_id,new_volume_name,started_at)
                SELECT workspace_id,?2,?3,?4,?5,?6,?7,?8,fly_machine_id,fly_volume_id,?9,?10
                FROM resources WHERE workspace_id=?1",
                params![
                    id,
                    generation,
                    image,
                    self.request.backup,
                    self.request.replace_running,
                    copy.object,
                    copy.at,
                    copy.bytes,
                    name,
                    now
                ],
            )?;
            conn.execute("UPDATE resources SET upstream_addr=NULL WHERE workspace_id=?1", [id])?;
            pending(conn, self.request)?.context("Missing restore reservation")
        })
    }

    async fn resume(&mut self, a: &Attempt) -> Result<Value> {
        self.checkpoint(a, |conn, id, _| {
            conn.execute("UPDATE workspace_restore_audit SET review=NULL WHERE id=?1", [a.id])?;
            conn.execute("UPDATE resources SET provision_review=NULL WHERE workspace_id=?1", [id])?;
            Ok(())
        })?;
        let workspace = self.request.workspace;
        let keys = WorkspaceSecrets::load_escrowed(workspace, &*self.worker.keys).await?;
        let token = keys.admin_token();
        self.fly.use_image_digest(&a.image)?;
        let regular = self.worker.machine_settings(&self.machine)?;
        let last = if self.request.replace_running && !a.final_copy {
            self.reason = "Could not fence the running core";
            upgrade::checked_health(self.worker, &*self.fly, workspace, &self.machine, regular, token).await?;
            let target = self.machine.target()?;
            upgrade::fence(self.worker, target, token).await?;
            self.checkpoint(a, |conn, _, now| {
                conn.execute(
                    "UPDATE workspace_restore_audit SET fenced_at=coalesce(fenced_at,?2) WHERE id=?1",
                    params![a.id, now],
                )?;
                Ok(())
            })?;
            self.reason = "Could not verify the final backup";
            let receipt = self.worker.core.verify_backup(&target, token).await?;
            let last = select(self.worker, workspace, Some(receipt.reference)).await?;
            self.checkpoint(a, |conn, _, now| {
                ensure!(last.at == receipt.created_at && (now - upgrade::FRESH..=now).contains(&last.at));
                conn.execute(
                    "UPDATE workspace_restore_audit SET backup_ref=?2, backup_at=?3, backup_bytes=?4,
                    final_backup_at=?5 WHERE id=?1",
                    params![a.id, last.object, last.at, last.bytes, now],
                )?;
                Ok(())
            })?;
            Some(last)
        } else {
            None
        };
        let copy = last.as_ref().unwrap_or(&a.copy);
        let mut result = copy.report(workspace)?;
        if !a.detached {
            self.reason = "Could not confirm the selected backup before stopping the machine";
            let checked = select(self.worker, workspace, Some(copy.object.clone())).await?;
            ensure!(checked.at == copy.at && checked.bytes == copy.bytes);
            eprintln!("Restoring {} from {} ({} bytes)", copy.object, result["created_at"], copy.bytes);
            if !self.request.replace_running {
                self.reason = "The old core answered before it could be stopped";
                ensure!(!self.worker.core.answers(&self.machine.target()?).await?);
            }
            self.reason = "Could not stop and remove the old machine";
            self.checkpoint(a, |_, _, _| Ok(()))?;
            self.fly.retire_machine(workspace, regular).await?;
            self.checkpoint(a, |conn, _, now| {
                conn.execute("UPDATE workspace_restore_audit SET detached_at=?2 WHERE id=?1", params![a.id, now])?;
                Ok(())
            })?;
        }
        if !a.volume {
            self.reason = "Could not confirm the new volume or the old disk is still attached";
            let disk = self
                .fly
                .replacement_volume(workspace, &a.name, &|event| self.submission(a, "volume_requested_at", event))
                .await?;
            self.checkpoint(a, |conn, id, now| {
                conn.execute(
                    "UPDATE workspace_restore_audit SET new_volume_id=?2,volume_at=?3 WHERE id=?1",
                    params![a.id, disk.id, now],
                )?;
                conn.execute(
                    "UPDATE resources SET fly_volume_id=?2,fly_machine_id=NULL WHERE workspace_id=?1",
                    params![id, disk.id],
                )?;
                Ok(())
            })?;
        }
        // The newest copy comes back with everything sent after it. A copy the operator chose comes back as it was.
        let changes = self.request.backup.is_none();
        let settings = |initialise| MachineSettings {
            initialise,
            restore: Some(Restore::Backup(&copy.object, changes)),
            ..regular
        };
        if !a.machine {
            self.reason = "Could not confirm the replacement machine and its mount";
            let machine = self
                .fly
                .replacement_machine(workspace, settings(true), &|event| {
                    self.submission(a, "machine_requested_at", event)
                })
                .await?;
            self.checkpoint(a, |conn, id, now| {
                conn.execute(
                    "UPDATE workspace_restore_audit SET new_machine_id=?2,machine_at=?3 WHERE id=?1",
                    params![a.id, machine.id, now],
                )?;
                conn.execute("UPDATE resources SET fly_machine_id=?2 WHERE workspace_id=?1", params![id, machine.id])?;
                Ok(())
            })?;
        }
        if !a.restored {
            self.reason = "The restored core did not confirm health and workspace identity";
            self.boot(settings(true), token).await?;
            self.checkpoint(a, |conn, _, now| {
                conn.execute("UPDATE workspace_restore_audit SET restored_at=?2 WHERE id=?1", params![a.id, now])?;
                Ok(())
            })?;
        }
        if !a.updated {
            self.reason = "Could not remove the restore settings";
            self.fly.stop_machine(workspace).await?;
            self.fly.wait_for_machine(workspace, MachineState::Stopped).await?;
            self.fly.update_machine(workspace, settings(false)).await?;
            self.fly.wait_for_machine(workspace, MachineState::Stopped).await?;
            self.checkpoint(a, |conn, _, now| {
                conn.execute("UPDATE workspace_restore_audit SET updated_at=?2 WHERE id=?1", params![a.id, now])?;
                Ok(())
            })?;
        }
        self.reason = "The core did not confirm a healthy normal start";
        self.boot(regular, token).await?;
        self.reason = "Workspace access or ownership changed before reopening";
        self.worker.confirm_team_owner(workspace, &self.machine).await?;
        self.checkpoint(a, |conn, id, now| {
            conn.execute(
                "UPDATE resources SET upstream_addr='[' || flycast_ip || ']:80',
                last_verified_backup=?2,last_verified_backup_at=?3,wake_at=NULL,woken_at=?4 WHERE workspace_id=?1",
                params![id, copy.object, copy.at, now],
            )?;
            conn.execute("UPDATE workspace_restore_audit SET finished_at=?2 WHERE id=?1", params![a.id, now])?;
            Ok(())
        })?;
        result["outcome"] = json!("restored");
        result["restore_id"] = json!(a.id);
        Ok(result)
    }

    async fn boot(&self, settings: MachineSettings<'_>, token: &str) -> Result<()> {
        let id = self.request.workspace;
        self.fly.start_machine(id, settings).await?;
        self.fly.wait_for_machine(id, MachineState::Started).await?;
        timeout(upgrade::BOOT, async {
            loop {
                if let Ok(health) =
                    upgrade::checked_health(self.worker, &*self.fly, id, &self.machine, settings, token).await
                {
                    ensure!(!health.read_only, "Restored workspace is read-only");
                    return Ok(());
                }
                sleep(Duration::from_secs(2)).await;
            }
        })
        .await?
    }
}
