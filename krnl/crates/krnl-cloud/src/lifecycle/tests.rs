use std::sync::{Arc, Mutex};

use krnl_api::hosted::provisioning::WorkspaceBootstrap;
use uuid::Uuid;

use super::*;
use crate::gateway;
use crate::providers::tests::{Escrow, WORKSPACE};
use crate::providers::{self, Resource};
use crate::provisioning::core::{Core, FileCheck, Target};
use crate::provisioning::tests::{Fixture, WorkosDouble};

const FINAL_BACKUP: &str = "verified-final-backup";

#[derive(Default)]
struct CoreState {
    calls: Vec<&'static str>,
    fenced: bool,
    /// How many asks for the final backup end before the copy does.
    copying: usize,
}

struct RetainedCore {
    db: ControlDb,
    state: Arc<Mutex<CoreState>>,
    fail_backup: bool,
    identity: Uuid,
}

#[async_trait::async_trait]
impl Core for RetainedCore {
    async fn export(
        &self,
        _: &Target<'_>,
        _: &str,
        _: krnl_api::hosted::provisioning::PortableRequest,
    ) -> crate::providers::Result<krnl_api::backup::PortableReceipt> {
        Err(crate::providers::Error::Uncertain)
    }

    async fn health(&self, _: &Target<'_>) -> providers::Result<crate::provisioning::core::Health> {
        self.state.lock().unwrap().calls.push("ready");
        Ok(crate::provisioning::core::Health { read_only: false, commit: None, now: None })
    }

    async fn workspace_id(&self, _: &Target<'_>, _: &str) -> providers::Result<Uuid> {
        self.state.lock().unwrap().calls.push("identity");
        Ok(self.identity)
    }

    async fn confirm_attachment(&self, _: std::net::SocketAddrV6, _: &str, _: FileCheck<'_>) -> providers::Result<()> {
        unreachable!()
    }

    async fn set_fence(&self, target: Target<'_>, _: &str, read_only: bool) -> providers::Result<()> {
        assert_eq!(target.address.to_string(), "[fdaa:0:1::3]:80");
        self.db
            .with_connection(|conn| {
                assert!(gateway::test_route(conn, "hello")?.is_none());
                Ok(())
            })
            .unwrap();
        let mut state = self.state.lock().unwrap();
        state.fenced = read_only;
        state.calls.push(if read_only { "fence" } else { "unfence" });
        Ok(())
    }

    async fn verify_backup(&self, _: &Target<'_>, _: &str) -> providers::Result<VerifiedBackup> {
        let copying = {
            let mut state = self.state.lock().unwrap();
            assert!(state.fenced);
            state.calls.push("backup");
            let copying = state.copying > 0;
            state.copying = state.copying.saturating_sub(1);
            copying
        };
        if copying {
            std::future::pending::<()>().await;
        }
        if self.fail_backup {
            return Err(Error::Http(503));
        }
        Ok(VerifiedBackup { reference: FINAL_BACKUP.into(), created_at: 50 })
    }

    async fn bootstrap_and_backup(
        &self,
        _: &Target<'_>,
        _: &str,
        _: WorkspaceBootstrap,
    ) -> providers::Result<VerifiedBackup> {
        panic!("lifecycle cannot bootstrap a machine")
    }
}

async fn setup(fail_backup: bool) -> (Fixture, Arc<Mutex<CoreState>>) {
    let mut f = Fixture::new(Escrow::default(), false);
    let state = open_and_queue_suspension(&mut f, fail_backup).await;
    (f, state)
}

async fn open_and_queue_suspension(f: &mut Fixture, fail_backup: bool) -> Arc<Mutex<CoreState>> {
    while f.tick().await {}
    assert!(f.route().is_some());
    let state = Arc::new(Mutex::new(CoreState::default()));
    f.worker.core = Box::new(RetainedCore { db: f.db.clone(), state: state.clone(), fail_backup, identity: WORKSPACE });
    enqueue(f, "suspend", 1);
    state
}

fn enqueue(f: &Fixture, action: &str, generation: i64) {
    let id = WORKSPACE.to_string();
    f.sql(|conn| queue::enqueue(conn, "test", action, &id, Some((&id, generation)), f.now));
}

fn recover(f: &Fixture) {
    f.sql(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        request_resume(&tx, "test", &WORKSPACE.to_string(), 2, f.now)?;
        tx.commit()?;
        Ok(())
    });
}

fn deadline(f: &Fixture) -> Option<i64> {
    f.sql(|conn| Ok(conn.query_row("SELECT retention_deadline FROM workspaces", [], |row| row.get(0))?))
}

async fn lose_resume_reply(f: &mut Fixture, core: &Mutex<CoreState>) -> i64 {
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = ?1", [f.now])?;
        Ok(())
    });
    while f.tick().await {}
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert!(core.lock().unwrap().fenced);
    assert_eq!(f.text("SELECT last_verified_backup FROM resources").as_deref(), Some(FINAL_BACKUP));
    let old_deadline = deadline(f).unwrap();

    f.now += 60;
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = ?1", [f.now + 86_400])?;
        conn.execute_batch(
            "CREATE TEMP TRIGGER lose_reply BEFORE UPDATE OF access_state ON workspaces
             WHEN NEW.access_state = 'active' BEGIN SELECT RAISE(ABORT, 'lost resume reply'); END;",
        )?;
        Ok(())
    });
    recover(f);
    assert!(f.tick().await);
    assert!(f.try_tick().await.unwrap_err().to_string().contains("lost resume reply"));
    f.sql(|conn| {
        conn.execute_batch("DROP TRIGGER lose_reply")?;
        Ok(())
    });
    assert_eq!(f.cloud.machine_state(), "started");
    assert!(!core.lock().unwrap().fenced);
    assert!(f.route().is_none());
    assert_eq!(f.text("SELECT lifecycle_step FROM resources").as_deref(), Some("open"));
    old_deadline
}

async fn reclaim_resume(f: &mut Fixture) {
    let expiry =
        f.sql(|conn| Ok(conn.query_row("SELECT lease_until FROM jobs WHERE action = 'resume'", [], |r| r.get(0))?));
    assert!(expiry > f.now);
    f.now = expiry;
    assert!(f.tick().await);
}

#[tokio::test]
async fn team_review_after_a_lost_resume_reply_fences_backs_up_and_stops_again() {
    let mut f = Fixture::new(Escrow::default(), false);
    let workos = WorkosDouble::start(&mut f).await;
    let core = open_and_queue_suspension(&mut f, false).await;
    let old_deadline = lose_resume_reply(&mut f, &core).await;
    workos.remove_owner();
    reclaim_resume(&mut f).await;

    assert_eq!(f.text("SELECT lifecycle_review FROM resources").as_deref(), Some("WorkOS owner membership is missing"));
    assert_eq!(deadline(&f), None);
    assert!(f.tick().await);
    assert!(core.lock().unwrap().fenced);
    assert!(f.tick().await);
    assert_eq!(core.lock().unwrap().calls.iter().filter(|&&call| call == "backup").count(), 2);
    assert_eq!(deadline(&f), None);
    assert!(f.tick().await);
    assert_eq!(deadline(&f), Some(f.now + RETENTION));
    recover(&f);
    assert!(!f.tick().await);

    f.now = old_deadline + 1;
    assert!(f.sql(|conn| removal::sweep(conn, "test", f.now)).is_none());
    assert_eq!(f.text("SELECT action FROM jobs WHERE action IN ('purge', 'delete')"), None);
    assert_eq!(f.text("SELECT workspace_id FROM deletion_journal"), None);
    assert_eq!(f.text("SELECT lifecycle_review FROM resources").as_deref(), Some("WorkOS owner membership is missing"));
    assert!(core.lock().unwrap().fenced);
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert!(f.route().is_none());
}

#[tokio::test]
async fn solo_reclaims_a_lost_resume_reply_without_the_old_deadline() {
    let (mut f, core) = setup(false).await;
    lose_resume_reply(&mut f, &core).await;
    assert_eq!(deadline(&f), None);
    assert_eq!(f.text("SELECT last_verified_backup FROM resources"), None);
    reclaim_resume(&mut f).await;
    assert_eq!(deadline(&f), None);
    assert_eq!(f.text("SELECT lifecycle_step FROM resources"), None);
    assert_eq!(f.text("SELECT lifecycle_review FROM resources"), None);
    assert!(f.route().is_some());
    assert!(!core.lock().unwrap().fenced);
    assert_eq!(f.cloud.machine_state(), "started");
    assert!(!f.tick().await);
}

#[tokio::test]
async fn sweep_rejects_a_stop_that_predates_a_resume_even_with_the_old_deadline() {
    let (mut f, core) = setup(false).await;
    let old_deadline = lose_resume_reply(&mut f, &core).await;
    f.now = old_deadline + 1;
    f.sql(|conn| {
        // Restore the stale deadline and receipt to exercise the sweep on its own.
        conn.execute("UPDATE workspaces SET retention_deadline = ?1", [old_deadline])?;
        conn.execute("UPDATE resources SET last_verified_backup = ?1", [FINAL_BACKUP])?;
        conn.execute("DELETE FROM jobs WHERE action = 'resume'", [])?;
        assert!(removal::sweep(conn, "test", f.now)?.is_none());
        Ok(())
    });
    assert_eq!(f.text("SELECT action FROM jobs WHERE action = 'purge'"), None);
    assert_eq!(f.text("SELECT workspace_id FROM deletion_journal"), None);
}

#[tokio::test]
async fn sweep_requires_the_current_generation_and_a_final_backup_receipt() {
    let (f, _) = setup(false).await;
    while f.tick().await {}
    let at = deadline(&f).unwrap();
    f.sql(|conn| {
        conn.execute("UPDATE resources SET provision_generation = 1", [])?;
        assert!(removal::sweep(conn, "test", at)?.is_none());
        conn.execute("UPDATE resources SET provision_generation = 2, last_verified_backup = NULL", [])?;
        assert!(removal::sweep(conn, "test", at)?.is_none());
        conn.execute("UPDATE resources SET last_verified_backup = ?1", [FINAL_BACKUP])?;
        assert_eq!(removal::sweep(conn, "test", at)?, Some(WORKSPACE.to_string()));
        Ok(())
    });
}

#[tokio::test]
async fn checkpoints_backup_before_stop_and_cancels_unclaimed_removal_before_reopening() {
    let (f, core) = setup(false).await;
    let original_machine = f.text("SELECT fly_machine_id FROM resources");
    let original_volume = f.text("SELECT fly_volume_id FROM resources");
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert_eq!(f.text("SELECT CAST(generation AS TEXT) FROM workspaces").as_deref(), Some("2"));
    assert_eq!(core.lock().unwrap().calls, ["identity", "fence"]);
    assert_eq!(f.cloud.machine_state(), "started");

    assert!(f.tick().await);
    assert_eq!(f.text("SELECT last_verified_backup FROM resources").as_deref(), Some(FINAL_BACKUP));
    assert_eq!(f.cloud.machine_state(), "started");
    assert_eq!(f.text("SELECT kind FROM email_outbox WHERE kind = 'suspended'"), None);

    // Recovery can arrive before the suspension job has finished. The original stop
    // checkpoint still has to finish before the resume job can take the same lease.
    enqueue(&f, "purge", 2);
    enqueue(&f, "delete", 2);
    recover(&f);
    assert_eq!(f.text("SELECT action FROM jobs WHERE action IN ('purge', 'delete')"), None);
    assert!(f.tick().await);
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert_eq!(deadline(&f), Some(f.now + RETENTION));
    assert_eq!(f.text("SELECT state FROM email_outbox WHERE kind = 'suspended'").as_deref(), Some("pending"));

    // A removal queued after billing recovery still has to pass the worker's check.
    enqueue(&f, "delete", 2);
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert_eq!(deadline(&f), None);
    assert_eq!(f.cloud.machine_state(), "started");
    assert!(core.lock().unwrap().fenced);
    assert_eq!(f.text("SELECT action FROM jobs WHERE action IN ('purge', 'delete')"), None);

    assert!(f.tick().await);
    assert!(!f.tick().await);
    assert_eq!(core.lock().unwrap().calls, ["identity", "fence", "identity", "backup", "ready", "identity", "unfence"]);
    assert_eq!(f.route().as_deref(), Some("[fdaa:0:1::3]:80"));
    assert_eq!(f.text("SELECT retention_deadline FROM workspaces"), None);
    assert_eq!(f.text("SELECT state FROM email_outbox WHERE kind = 'suspended'").as_deref(), Some("superseded"));
    assert_eq!(f.text("SELECT fly_machine_id FROM resources"), original_machine);
    assert_eq!(f.text("SELECT fly_volume_id FROM resources"), original_volume);
    assert_eq!(f.cloud.creates(Resource::Machine), 1);
    assert_eq!(f.cloud.creates(Resource::Volume), 1);
}

#[tokio::test]
async fn failed_final_backup_leaves_ingress_closed_and_the_original_volume_running_for_review() {
    let (f, core) = setup(true).await;
    let original_volume = f.text("SELECT fly_volume_id FROM resources");
    let first_backup = f.text("SELECT last_verified_backup FROM resources");
    assert!(f.tick().await);
    assert!(f.tick().await);
    assert!(!f.tick().await);
    assert!(f.route().is_none());
    assert!(core.lock().unwrap().fenced);
    assert_eq!(f.cloud.machine_state(), "started");
    assert_eq!(f.text("SELECT fly_volume_id FROM resources"), original_volume);
    assert_eq!(f.text("SELECT last_verified_backup FROM resources"), first_backup);
    assert_eq!(f.text("SELECT retention_deadline FROM workspaces"), None);
    assert_eq!(f.text("SELECT kind FROM email_outbox WHERE kind = 'suspended'"), None);
    assert_eq!(f.text("SELECT lifecycle_review FROM resources").as_deref(), Some("final backup could not be verified"));
    enqueue(&f, "suspend", 2);
    assert!(f.tick().await);
    assert_eq!(core.lock().unwrap().calls, ["identity", "fence", "identity", "backup"]);
    enqueue(&f, "resume", 2);
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert!(core.lock().unwrap().fenced);
}

#[tokio::test(start_paused = true)]
async fn a_final_backup_that_takes_minutes_is_asked_for_again_until_it_is_there() {
    let (mut f, core) = setup(false).await;
    assert!(f.tick().await);
    core.lock().unwrap().copying = 3;
    for _ in 0..3 {
        let asked = tokio::time::Instant::now();
        assert!(f.tick().await);
        // Other jobs wait for this one, so it lets go long before a job has to.
        assert_eq!(asked.elapsed(), BACKUP_WAIT);
        assert_eq!(f.text("SELECT lifecycle_step FROM resources").as_deref(), Some("backup"));
        assert_eq!(f.text("SELECT lifecycle_review FROM resources"), None);
        assert_eq!(f.cloud.machine_state(), "started");
        assert!(f.route().is_none() && !f.tick().await);
        f.now += BACKUP_AGAIN;
    }
    while f.tick().await {}
    assert_eq!(core.lock().unwrap().calls.iter().filter(|call| **call == "backup").count(), 4);
    assert_eq!(f.text("SELECT last_verified_backup FROM resources").as_deref(), Some(FINAL_BACKUP));
    assert_eq!(f.text("SELECT lifecycle_step FROM resources").as_deref(), Some("suspended"));
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert_eq!(deadline(&f), Some(f.now + RETENTION));
}

#[tokio::test(start_paused = true)]
async fn a_final_backup_that_never_ends_is_left_for_an_operator() {
    let (mut f, core) = setup(false).await;
    assert!(f.tick().await);
    core.lock().unwrap().copying = usize::MAX;
    for _ in 0..BACKUP_TRIES {
        assert_eq!(f.text("SELECT lifecycle_review FROM resources"), None);
        assert!(f.tick().await);
        f.now += BACKUP_AGAIN;
    }
    assert!(!f.tick().await);
    assert_eq!(f.text("SELECT lifecycle_review FROM resources").as_deref(), Some(FAILED_BACKUP));
    assert!(core.lock().unwrap().fenced && f.route().is_none());
    assert_eq!(f.cloud.machine_state(), "started");
    assert_eq!(deadline(&f), None);
}

#[tokio::test]
async fn recovery_preserves_started_removal_and_flags_it_before_queueing_resume() {
    for claimed_by in ["attempts = 1", "deletion_started = 1", "lease_token = 'purge-lease', lease_until = 1"] {
        let (f, core) = setup(false).await;
        while f.tick().await {}
        enqueue(&f, "purge", 2);
        enqueue(&f, "delete", 2);
        f.sql(|conn| {
            conn.execute(&format!("UPDATE jobs SET {claimed_by} WHERE action = 'purge'"), [])?;
            Ok(())
        });
        recover(&f);
        assert_eq!(f.text("SELECT action FROM jobs WHERE action = 'purge'").as_deref(), Some("purge"));
        assert_eq!(f.text("SELECT action FROM jobs WHERE action IN ('delete', 'resume')"), None);
        assert_eq!(
            f.text("SELECT lifecycle_review FROM resources").as_deref(),
            Some("workspace removal was already claimed")
        );
        assert!(!f.tick().await);
        assert_eq!(f.cloud.machine_state(), "stopped");
        assert!(core.lock().unwrap().fenced);
        assert!(f.route().is_none());
    }
}

#[tokio::test]
async fn late_entitlement_never_reopens_an_expired_workspace() {
    let (mut f, core) = setup(false).await;
    while f.tick().await {}
    f.now += RETENTION;
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = ?1", [f.now + 1])?;
        Ok(())
    });
    enqueue(&f, "resume", 2);
    assert!(f.tick().await);
    assert!(!f.tick().await);
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert!(core.lock().unwrap().fenced);
    assert!(f.route().is_none());
}
