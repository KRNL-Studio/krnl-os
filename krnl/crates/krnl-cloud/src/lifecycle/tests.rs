use std::sync::{Arc, Mutex};

use krnl_api::hosted::provisioning::WorkspaceBootstrap;
use uuid::Uuid;

use super::*;
use crate::gateway;
use crate::providers::tests::{Escrow, WORKSPACE};
use crate::providers::{self, Resource};
use crate::provisioning::core::{Core, Target};
use crate::provisioning::tests::Fixture;

const FINAL_BACKUP: &str = "verified-final-backup";

#[derive(Default)]
struct CoreState {
    calls: Vec<&'static str>,
    fenced: bool,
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

    async fn ready(&self, _: &Target<'_>) -> providers::Result<()> {
        self.state.lock().unwrap().calls.push("ready");
        Ok(())
    }

    async fn workspace_id(&self, _: &Target<'_>, _: &str) -> providers::Result<Uuid> {
        self.state.lock().unwrap().calls.push("identity");
        Ok(self.identity)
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
        let mut state = self.state.lock().unwrap();
        assert!(state.fenced);
        state.calls.push("backup");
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
    while f.tick().await {}
    assert!(f.route().is_some());
    let state = Arc::new(Mutex::new(CoreState::default()));
    f.worker.core = Box::new(RetainedCore { db: f.db.clone(), state: state.clone(), fail_backup, identity: WORKSPACE });
    enqueue(&f, "suspend", 1);
    (f, state)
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
    let deadline = f.text("SELECT CAST(retention_deadline AS TEXT) FROM workspaces").unwrap();
    assert_eq!(deadline.parse::<i64>().unwrap(), f.now + RETENTION);
    assert_eq!(f.text("SELECT state FROM email_outbox WHERE kind = 'suspended'").as_deref(), Some("pending"));

    // A removal queued after billing recovery still has to pass the worker's check.
    enqueue(&f, "delete", 2);
    assert!(f.tick().await);
    assert!(f.route().is_none());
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
    enqueue(&f, "resume", 2);
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert!(core.lock().unwrap().fenced);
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
