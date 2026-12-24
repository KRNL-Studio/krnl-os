use std::path::PathBuf;
use std::sync::Mutex;

use krnl_api::hosted::provisioning as private;
use serde_json::json;
use tracing::instrument::WithSubscriber;

use super::*;
use crate::billing::Billing;
use crate::providers::tests::{Escrow, ProvisioningCloud, WORKSPACE};
use crate::providers::Resource;

mod restores;
mod team;
mod upgrades;
pub(crate) use team::WorkosDouble;

const HOST: &str = "hello.krnlcloud.test";
const OWNER: &str = "owner_account";
const BACKUP: &str = "verified-first-backup";
const BACKUP_CREATED_AT: i64 = 12;
const RESOURCES: [Resource; 6] =
    [Resource::App, Resource::Flycast, Resource::Volume, Resource::Bucket, Resource::BucketToken, Resource::Machine];

struct CoreDouble {
    upgrade: Option<Arc<upgrades::State>>,
    fail_backup: bool,
    cloud: ProvisioningCloud,
    escrow: Arc<Escrow>,
    workspace: Uuid,
    workos_org: Option<&'static str>,
    export_router: Option<axum::Router>,
}

impl CoreDouble {
    async fn post(&self, path: &str, token: &str, input: impl serde::Serialize) -> Result<Vec<u8>> {
        use axum::{
            body::{to_bytes, Body},
            http::Request,
        };
        use tower::ServiceExt;
        let request = Request::post(path)
            .header("host", private::HOST)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&input).unwrap()))
            .unwrap();
        let reply = self.export_router.clone().unwrap().oneshot(request).await.unwrap();
        if !reply.status().is_success() {
            return Err(Error::Http(reply.status().as_u16()));
        }
        Ok(to_bytes(reply.into_body(), 4096).await.unwrap().to_vec())
    }
}

#[async_trait::async_trait]
impl Core for CoreDouble {
    async fn export(
        &self,
        _: &Target<'_>,
        admin_token: &str,
        input: krnl_api::hosted::provisioning::PortableRequest,
    ) -> Result<krnl_api::backup::PortableReceipt> {
        let bytes = self.post(private::EXPORT_PATH, admin_token, input).await?;
        Ok(serde_json::from_slice(&bytes).unwrap())
    }

    async fn answers(&self, _: &Target<'_>) -> Result<bool> {
        Ok(self.cloud.has_resource(Resource::Machine) && self.cloud.machine_state() == "started")
    }

    async fn health(&self, target: &Target<'_>) -> Result<core::Health> {
        assert_eq!(target.host, HOST);
        assert_eq!(target.address.to_string(), "[fdaa:0:1::3]:80");
        if let Some(paused) = self.cloud.guest(|g| g.pause_health.take()) {
            paused.send(()).unwrap();
            std::future::pending::<()>().await;
        }
        if let Some(state) = &self.upgrade {
            return state.health(&self.cloud).await;
        }
        if self.cloud.machine_state() == "suspended" {
            return Err(Error::Uncertain);
        }
        Ok(core::Health {
            read_only: self.cloud.machine_env().get(krnl_api::hosted::provisioning::SEED_ENV).is_some(),
            commit: None,
            now: self.cloud.guest(|guest| guest.now()),
        })
    }

    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid> {
        self.ready(target).await?;
        let env = self.cloud.machine_env();
        if let Some(org) = self.workos_org {
            assert_eq!(env["KRNL_WORKOS_ORG_ID"], org);
            assert_eq!(env["KRNL_WORKOS_ADMIN_ROLES"], "admin");
            assert!(env.get("KRNL_WORKOS_SUBJECT").is_none());
        } else {
            assert_eq!(env["KRNL_WORKOS_SUBJECT"], "user_owner");
        }
        assert!(env.get("KRNL_INIT").is_none());
        let original = KeyEscrow::load(&*self.escrow, WORKSPACE).await?.unwrap();
        assert!(original.admin_token() == admin_token);
        Ok(self.workspace)
    }

    async fn confirm_attachment(&self, address: SocketAddrV6, token: &str, check: core::FileCheck<'_>) -> Result<()> {
        assert_eq!(address.to_string(), "[fdaa:0:1::3]:80");
        self.post(private::IDENTITY_PATH, token, check).await.map(drop)
    }

    async fn set_fence(&self, _: Target<'_>, token: &str, read_only: bool) -> Result<()> {
        if let Some(state) = &self.upgrade {
            state.fence(read_only)?;
            return state.cut_off_after_fence().await;
        }
        if self.export_router.is_none() {
            self.cloud.guest(|guest| guest.fenced = read_only);
            return Ok(());
        }
        self.post(private::FENCE_PATH, token, json!({"readOnly":read_only})).await.map(drop)
    }

    async fn verify_backup(&self, _: &Target<'_>, token: &str) -> Result<VerifiedBackup> {
        if let Some(state) = &self.upgrade {
            return state.backup();
        }
        if self.export_router.is_none() {
            assert!(self.cloud.guest(|guest| guest.fenced), "the final backup needs the fence");
            return Ok(VerifiedBackup { reference: "final-backup".into(), created_at: BACKUP_CREATED_AT + 1 });
        }
        core::verified_backup(&self.post(private::FINAL_BACKUP_PATH, token, ()).await?)
    }

    async fn prepare_update(&self, _: &Target<'_>, _: &str) -> Result<bool> {
        self.upgrade.as_ref().expect("only an upgrade prepares one").prepare()
    }

    async fn verify_update(&self, _: &Target<'_>, _: &str) -> Result<Option<VerifiedBackup>> {
        self.upgrade.as_ref().expect("only an upgrade asks for one").finish()
    }

    async fn prepare_sleep(&self, target: &Target<'_>, token: &str) -> Result<Option<private::Rest>> {
        self.workspace_id(target, token).await?;
        if self.export_router.is_some() {
            return match self.post(private::SLEEP_PATH, token, ()).await {
                Ok(body) => Ok(Some(serde_json::from_slice(&body).unwrap())),
                Err(Error::Http(409)) => Ok(None),
                Err(error) => Err(error),
            };
        }
        self.cloud.guest(|guest| {
            guest.asked += 1;
            if guest.fail_backup {
                return Err(Error::Http(503));
            }
            if std::mem::take(&mut guest.late_copy) {
                return Err(Error::Uncertain);
            }
            Ok((!guest.busy).then(|| private::Rest {
                reference: format!("sleep-backup-{}", guest.asked),
                created_at: BACKUP_CREATED_AT + guest.asked as i64,
                wake_at: guest.wake_at,
                waiting: None,
            }))
        })
    }

    async fn vitals(&self, target: &Target<'_>, token: &str) -> Result<Option<private::Vitals>> {
        self.workspace_id(target, token).await?;
        assert_eq!(self.cloud.machine_state(), "started", "a machine that sleeps is left alone");
        Ok(self.cloud.guest(|guest| guest.vitals.clone()))
    }

    async fn bootstrap_and_backup(
        &self,
        target: &Target<'_>,
        admin_token: &str,
        input: WorkspaceBootstrap,
    ) -> Result<VerifiedBackup> {
        self.workspace_id(target, admin_token).await?;
        assert_eq!(input.workspace_id, self.workspace);
        assert_eq!(input.name, "Hello");
        assert_eq!(input.owner_subject, "user_owner");
        assert_eq!(input.organisation.as_deref(), self.workos_org);
        if input.seed.is_some() {
            return core::verified_backup(&self.post(private::BOOTSTRAP_PATH, admin_token, input).await?);
        }
        if self.fail_backup {
            return Err(Error::OperatorReview("first backup verification failed"));
        }
        Ok(VerifiedBackup { reference: BACKUP.into(), created_at: BACKUP_CREATED_AT })
    }
}

pub(crate) struct Fixture {
    _dir: tempfile::TempDir,
    path: PathBuf,
    pub(crate) db: ControlDb,
    pub(crate) gateway: Arc<crate::gateway::Gateway>,
    billing: Arc<Billing>,
    pub(crate) escrow: Arc<Escrow>,
    pub(crate) cloud: ProvisioningCloud,
    pub(crate) worker: Worker,
    pub(crate) now: i64,
    fail_backup: bool,
}

impl Fixture {
    pub(crate) fn new(escrow: Escrow, fail_backup: bool) -> Self {
        Self::at(escrow, fail_backup, crate::now())
    }

    pub(crate) fn at(escrow: Escrow, fail_backup: bool, at: i64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("control.db");
        let db = ControlDb::open(&path, &[7; 32]).unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, workos_subject, created_at) VALUES (?1, 'user_owner', ?2)",
                params![OWNER, at],
            )?;
            let id = WORKSPACE.to_string();
            conn.execute(
                "INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                         billing_state, access_state, observed_state, generation, created_at,
                                         billing_access_until)
                 VALUES (?1, 'hello', ?2, 'Hello', 'solo', 1, 'sin', 'trialing', 'active', 'unprovisioned', 1, ?3, ?4)",
                params![id, OWNER, at, at + 86_400],
            )?;
            queue::enqueue(conn, "test", "provision", &id, Some((&id, 1)), at)?;
            Ok(())
        })
        .unwrap();
        let billing = Billing::read(
            &|key| {
                Some(
                    match key {
                        "KRNL_CLOUD_DODO_MODE" => "test",
                        "KRNL_CLOUD_DODO_TEST_BASE_URL" => "http://127.0.0.1:1",
                        "KRNL_CLOUD_DODO_TEST_API_KEY" => "test-dodo-fake",
                        "KRNL_CLOUD_DODO_TEST_WEBHOOK_SECRET" => "whsec_YWJj",
                        "KRNL_CLOUD_DODO_TEST_SOLO_PRODUCT_ID" => "pdt_solo",
                        "KRNL_CLOUD_DODO_TEST_TEAM_PRODUCT_ID" => "pdt_team",
                        _ => return None,
                    }
                    .into(),
                )
            },
            &"https://app.krnlcloud.test/auth/callback".parse().unwrap(),
        )
        .unwrap()
        .unwrap();
        let cloud = ProvisioningCloud::new();
        let escrow = Arc::new(escrow);
        let worker = Self::worker(&cloud, &escrow, fail_backup, None);
        let gateway = Arc::new(crate::gateway::Gateway::new(
            crate::gateway::Config::new(
                "krnlcloud.test".into(),
                &"https://app.krnlcloud.test/auth/callback".parse().unwrap(),
                None,
            )
            .unwrap(),
        ));
        Self { _dir: dir, path, db, gateway, billing, escrow, cloud, worker, now: at, fail_backup }
    }

    pub(crate) fn worker(
        cloud: &ProvisioningCloud,
        escrow: &Arc<Escrow>,
        fail_backup: bool,
        export_router: Option<axum::Router>,
    ) -> Worker {
        let provider = cloud.clone();
        Worker {
            connect: Box::new(move |journal| provider.connect(journal)),
            workos: workos::Client::loopback("127.0.0.1:1".parse().unwrap()),
            keys: escrow.clone(),
            storage_keys: escrow.clone(),
            core: Box::new(CoreDouble {
                upgrade: None,
                fail_backup,
                cloud: cloud.clone(),
                escrow: escrow.clone(),
                workspace: WORKSPACE,
                workos_org: None,
                export_router,
            }),
            power: Arc::new(sleep::Power::new(crate::now)),
            binding: Binding {
                base_domain: "krnlcloud.test".into(),
                origin: "https://app.krnlcloud.test".into(),
                issuer: "https://api.workos.test/issuer".into(),
                jwks: "https://api.workos.test/sso/jwks/client".into(),
                audience: Some("test-client".into()),
            },
            boot_wait: Duration::ZERO,
        }
    }

    pub(crate) fn sql<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> T {
        self.db.with_connection(f).unwrap()
    }

    pub(crate) fn text(&self, sql: &str) -> Option<String> {
        self.sql(|conn| Ok(conn.query_row(sql, [], |row| row.get(0)).optional()?.flatten()))
    }

    pub(crate) fn route(&self) -> Option<String> {
        self.sql(|conn| crate::gateway::test_route(conn, "hello"))
    }

    pub(super) fn step(&self) -> Option<Step> {
        self.text("SELECT provision_step FROM resources").and_then(|s| Step::read(&s))
    }

    fn status(&self) -> serde_json::Value {
        let data = self.sql(|conn| crate::db::workspace_status(conn, OWNER, &WORKSPACE.to_string(), self.now)).unwrap();
        serde_json::to_value(data).unwrap()
    }

    pub(crate) async fn tick(&self) -> bool {
        self.try_tick().await.unwrap()
    }

    pub(crate) async fn try_tick(&self) -> anyhow::Result<bool> {
        let at = self.now;
        queue::tick(&self.db, &self.billing, Some(&self.worker), &self.gateway, move || at).await
    }

    pub(super) async fn run_to(&self, step: Step) {
        for _ in Step::CHECKPOINTS {
            if self.step() == Some(step) {
                return;
            }
            assert!(self.route().is_none());
            assert!(self.tick().await);
        }
        panic!("job did not reach {step:?}");
    }

    fn assert_once(&self) {
        for resource in RESOURCES {
            assert_eq!(self.cloud.creates(resource), 1, "{resource:?}");
        }
    }
}

#[tokio::test]
async fn queued_provisioning_blocks_a_legacy_upstream_but_manual_routes_still_work() {
    let f = Fixture::new(Escrow::default(), false);
    f.sql(|conn| {
        conn.execute(
            "INSERT INTO resources (workspace_id, upstream_addr) VALUES (?1, '[fdaa:0:1::3]:80')",
            [WORKSPACE.to_string()],
        )?;
        Ok(())
    });
    assert!(f.route().is_none());
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert_eq!(f.status()["status"], "needs_attention");

    let f = Fixture::new(Escrow::default(), false);
    f.sql(|conn| {
        conn.execute("DELETE FROM jobs", [])?;
        conn.execute(
            "INSERT INTO resources (workspace_id, upstream_addr) VALUES (?1, '[fdaa:0:1::3]:80')",
            [WORKSPACE.to_string()],
        )?;
        Ok(())
    });
    assert_eq!(f.route().as_deref(), Some("[fdaa:0:1::3]:80"));
}

#[tokio::test]
async fn provisions_through_the_shared_queue_and_opens_only_after_verified_backup() {
    let f = Fixture::new(Escrow::default(), false);
    assert_eq!(f.status()["status"], "provisioning");
    f.run_to(Step::Open).await;
    assert_eq!(f.text("SELECT last_verified_backup FROM resources").as_deref(), Some(BACKUP));
    assert_eq!(
        f.sql(|conn| Ok(
            conn.query_row("SELECT last_verified_backup_at FROM resources", [], |row| row.get::<_, i64>(0))?
        )),
        BACKUP_CREATED_AT
    );
    assert!(f.route().is_none());
    assert!(f.tick().await);
    assert_eq!(f.route().as_deref(), Some("[fdaa:0:1::3]:80"));
    assert_eq!(
        f.status(),
        json!({
            "id": WORKSPACE.to_string(), "display_name": "Hello", "slug": "hello", "plan": "solo", "seats": 1, "region": "sin",
            "status": "ready", "reservation_expires_at": null,
        })
    );
    let machine = f.cloud.machine_env();
    assert!(machine.get("KRNL_INIT").is_none());
    assert_eq!(machine["KRNL_CLOUD_WORKSPACE_ID"], WORKSPACE.to_string());
    assert_eq!(machine["KRNL_WORKOS_AUDIENCE"], "test-client");
    assert_eq!(f.cloud.key_stages(), 2);
    assert!(!f.tick().await);
    f.assert_once();
}

#[tokio::test]
async fn recovers_after_each_step_side_effect_before_the_checkpoint() {
    let mut f = Fixture::new(Escrow::default(), false);
    for (step, _) in
        Step::CHECKPOINTS.into_iter().skip(Step::App as usize).take_while(|(step, _)| *step != Step::Complete)
    {
        let at = f.now;
        let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
        let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
        let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
            panic!("expected runnable step");
        };
        assert_eq!(state.step, step);
        f.worker.advance(&lease, &state).await.unwrap();
        // Process exit before the step checkpoint. Provider IDs already proved by a create are durable.
        drop(lease);
        f.db = ControlDb::open(&f.path, &[7; 32]).unwrap();
        f.worker = Fixture::worker(&f.cloud, &f.escrow, f.fail_backup, None);
        assert!(f.route().is_none());
        assert!(!f.tick().await);
        f.now += 91;
        assert!(f.tick().await);
        assert_eq!(f.step(), Some(step.next()));
    }
    assert_eq!(f.route().as_deref(), Some("[fdaa:0:1::3]:80"));
    assert!(!f.tick().await);
    f.assert_once();
}

#[tokio::test]
async fn adopts_a_recorded_app_after_losing_the_inventory_response() {
    let mut f = Fixture::new(Escrow::default(), false);
    f.cloud.lose_app_confirmation();
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::App));
    assert_eq!(f.text("SELECT fly_app_id FROM resources").as_deref(), Some("app-id"));
    f.now += 15;
    f.run_to(Step::Complete).await;
    f.assert_once();
}

#[tokio::test]
async fn expired_worker_cannot_write_a_create_result_with_an_old_lease() {
    let f = Fixture::new(Escrow::default(), false);
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(f.now));
    let old = f.sql(|conn| queue::claim(conn, "test", f.now, true)).unwrap();
    let time = clock.clone();
    let previous = Lease::new(f.db.clone(), &old, move || time.load(std::sync::atomic::Ordering::Relaxed)).unwrap();
    f.sql(|conn| prepare(conn, &previous, "krnlcloud.test"));
    assert!(previous.claim(WORKSPACE, Resource::App).await.unwrap());

    let at = f.now + 91;
    clock.store(at, std::sync::atomic::Ordering::Relaxed);
    let new = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    assert!(matches!(previous.record(WORKSPACE, Resource::App, "late-id").await, Err(Error::Journal)));
    let current = Lease::new(f.db.clone(), &new, move || at).unwrap();
    assert_eq!(current.read(WORKSPACE, Resource::App).await.unwrap(), Some(crate::providers::Creation::Pending));
    assert!(f.route().is_none());
}

#[tokio::test]
async fn no_create_proof_or_multiple_candidates_require_review() {
    for multiple in [false, true] {
        let mut f = Fixture::new(Escrow::default(), false);
        if multiple {
            f.cloud.lose_app_confirmation();
            assert!(f.tick().await);
            f.cloud.duplicate_app();
            f.now += 15;
        } else {
            f.cloud.lose_create_response();
        }
        assert!(f.tick().await);
        let reason = if multiple {
            "multiple or unexpected provider resources"
        } else {
            "provider resource exists but its creation is unproved"
        };
        assert_eq!(f.text("SELECT provision_review FROM resources").as_deref(), Some(reason));
        assert_eq!(f.status()["status"], "needs_attention");
        assert!(!f.status().to_string().contains(reason));
        assert!(!f.tick().await);
        assert!(f.route().is_none());
        assert_eq!(f.cloud.creates(Resource::App), 1);
    }
}

#[tokio::test]
async fn escrow_failure_stages_no_secrets_and_missing_backup_keeps_ingress_closed() {
    let f = Fixture::new(Escrow::unavailable(), false);
    f.run_to(Step::Escrow).await;
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::Escrow));
    assert_eq!(f.cloud.key_stages(), 0);
    assert!(f.route().is_none());

    let f = Fixture::new(Escrow::default(), true);
    f.run_to(Step::VerifyBackup).await;
    assert!(f.tick().await);
    assert!(f.route().is_none());
    assert!(f.text("SELECT last_verified_backup FROM resources").is_none());
    assert_eq!(f.status()["status"], "needs_attention");
    assert!(!f.tick().await);
}

#[tokio::test]
async fn a_different_persisted_workspace_id_blocks_backup_or_ingress() {
    for step in [Step::VerifyIdentity, Step::VerifyBackup, Step::Open] {
        let mut f = Fixture::new(Escrow::default(), false);
        f.run_to(step).await;
        f.worker.core = Box::new(CoreDouble {
            upgrade: None,
            fail_backup: false,
            cloud: f.cloud.clone(),
            escrow: f.escrow.clone(),
            workspace: Uuid::nil(),
            workos_org: None,
            export_router: None,
        });
        assert!(f.tick().await);
        assert_eq!(
            f.text("SELECT provision_review FROM resources").as_deref(),
            Some("core reported a different workspace ID")
        );
        assert_eq!(
            f.text("SELECT last_verified_backup FROM resources").as_deref(),
            (step == Step::Open).then_some(BACKUP)
        );
        assert!(f.route().is_none());
    }
}

#[tokio::test]
async fn the_backup_step_rechecks_the_flycast_assignment_before_using_the_admin_token() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::VerifyBackup).await;
    f.cloud.replace_flycast();
    assert!(f.tick().await);
    assert_eq!(f.text("SELECT provision_review FROM resources").as_deref(), Some("unexpected ID for Fly resource"));
    assert!(f.text("SELECT last_verified_backup FROM resources").is_none());
    assert!(f.route().is_none());
}

#[tokio::test]
async fn refuses_to_initialise_a_replacement_volume() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Machine).await;
    f.cloud.replace_volume();
    assert!(f.tick().await);
    assert_eq!(f.cloud.creates(Resource::Machine), 0);
    assert_eq!(f.cloud.creates(Resource::Volume), 1);
    assert_eq!(f.status()["status"], "needs_attention");
    assert!(f.route().is_none());
}

#[tokio::test]
async fn replays_machine_creation_and_all_later_steps_with_the_attempts_pinned_digest() {
    let mut f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Machine).await;
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
        panic!("expected the machine step");
    };
    f.worker.advance(&lease, &state).await.unwrap();
    let pinned = format!("sha256:{}", "a".repeat(64));
    assert_eq!(f.text("SELECT installed_image_digest FROM resources").as_deref(), Some(pinned.as_str()));
    assert_eq!(f.step(), Some(Step::Machine));

    f.cloud.configure_image_digest(format!("sha256:{}", "b".repeat(64)));
    f.now += 91;
    f.run_to(Step::Complete).await;
    assert!(f.cloud.machine_image().ends_with(&pinned));
    assert!(f.route().is_some());
    f.assert_once();
}

#[tokio::test]
async fn suspension_cleans_up_the_first_boot_before_pausing_even_if_the_start_reply_was_lost() {
    for lost_reply in [false, true] {
        let mut f = Fixture::new(Escrow::default(), false);
        if lost_reply {
            f.run_to(Step::StartInitial).await;
            let at = f.now;
            let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
            let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
            let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
                panic!("expected the start step");
            };
            f.worker.advance(&lease, &state).await.unwrap();
            f.now += 91;
        } else {
            f.run_to(Step::InitialHealth).await;
        }
        assert_eq!(f.cloud.machine_state(), "started");
        assert_eq!(f.cloud.machine_env()["KRNL_INIT"], "1");
        assert_eq!(f.cloud.machine_env()["KRNL_CLOUD_WORKSPACE_ID"], WORKSPACE.to_string());
        f.sql(|conn| {
            conn.execute("UPDATE workspaces SET access_state = 'suspended'", [])?;
            Ok(())
        });

        f.run_to(Step::StartRegular).await;
        assert!(f.tick().await);
        assert!(!f.tick().await);
        assert_eq!(f.step(), Some(Step::StartRegular));
        assert_eq!(f.cloud.machine_state(), "stopped");
        assert!(f.cloud.machine_env().get("KRNL_INIT").is_none());
        assert!(f.route().is_none());

        f.sql(|conn| {
            conn.execute("UPDATE workspaces SET access_state = 'active'", [])?;
            Ok(())
        });
        f.now += 60;
        f.run_to(Step::Complete).await;
        assert!(f.cloud.machine_env().get("KRNL_INIT").is_none());
        assert_eq!(f.cloud.machine_state(), "started");
        f.assert_once();
    }
}

#[tokio::test]
async fn a_prepared_restart_checks_entitlement_again_before_starting() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::StartRegular).await;
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
        panic!("expected the restart step");
    };
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET access_state = 'suspended'", [])?;
        Ok(())
    });
    assert!(matches!(f.worker.advance(&lease, &state).await, Err(Error::Uncertain)));
    assert_eq!(f.cloud.machine_state(), "stopped");
}

#[tokio::test]
async fn completed_workspace_requires_a_billing_deadline_to_route() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Complete).await;
    assert!(f.route().is_some());
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = NULL", [])?;
        Ok(())
    });
    assert!(f.route().is_none());
}

#[tokio::test]
async fn billing_suspension_preserves_a_token_issued_during_provisioning() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::BucketToken).await;
    let (issued, reply) = f.cloud.pause_token_reply();
    let tick = f.tick();
    tokio::pin!(tick);
    tokio::select! {
        issued = issued => issued.unwrap(),
        result = &mut tick => panic!("provisioning finished before the token reply: {result:?}"),
    }
    assert_eq!(f.text("SELECT r2_token_id FROM resources"), None);
    f.sql(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE workspaces SET access_state = 'suspended', billing_access_until = ?1", [f.now])?;
        assert_eq!(crate::lifecycle::revoke_ingress(&tx, &WORKSPACE.to_string(), 1)?, 2);
        tx.commit()?;
        Ok(())
    });
    reply.send(()).unwrap();
    assert!(tick.await);

    let keys = CredentialEscrow::load(&*f.escrow, WORKSPACE).await.unwrap().expect("issued token must be escrowed");
    assert!(f.cloud.matches_storage_credentials(&keys));
    assert_eq!(f.text("SELECT r2_token_id FROM resources").as_deref(), Some(keys.access_key_id()));
    assert_eq!(f.step(), Some(Step::BucketToken));
    assert_eq!(
        f.text("SELECT CAST(generation AS TEXT) FROM jobs WHERE action = 'provision' AND lease_token IS NULL")
            .as_deref(),
        Some("2")
    );
    assert_eq!(f.text("SELECT upstream_addr FROM resources"), None);
    assert!(f.route().is_none());

    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET access_state = 'active', billing_access_until = ?1", [f.now + 86_400])?;
        Ok(())
    });
    f.run_to(Step::Complete).await;
    assert!(f.route().is_some());
    f.assert_once();
}

#[tokio::test]
async fn billing_suspension_keeps_a_provisioning_job_with_an_in_flight_checkpoint() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Open).await;
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let work = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test"));
    let Work::Run(state) = &work else { panic!("expected open step") };
    let evidence = f.worker.advance(&lease, state).await;
    f.sql(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE workspaces SET access_state = 'suspended'", [])?;
        crate::lifecycle::revoke_ingress(&tx, &WORKSPACE.to_string(), lease.generation)?;
        finish(&tx, &lease, &job, work, evidence, at)?;
        tx.commit()?;
        Ok(())
    });
    assert!(f.route().is_none());
    assert_eq!(f.step(), Some(Step::Open));
    assert_eq!(f.text("SELECT CAST(generation AS TEXT) FROM jobs WHERE action = 'provision'").as_deref(), Some("2"));
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET access_state = 'active'", [])?;
        Ok(())
    });
    assert!(f.tick().await);
    assert!(f.route().is_some());
    f.assert_once();
}

#[tokio::test]
async fn rechecks_entitlement_before_opening_and_does_not_reinitialise_on_resumption() {
    let mut f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Open).await;
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let work = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test"));
    let Work::Run(state) = &work else { panic!("expected open step") };
    let evidence = f.worker.advance(&lease, state).await;
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = ?1", [at])?;
        finish(conn, &lease, &job, work, evidence, at)
    });
    assert!(f.route().is_none());
    assert_eq!(f.status()["status"], "suspended");
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET billing_access_until = ?1", [at + 1000])?;
        Ok(())
    });
    f.now += 60;
    assert!(f.tick().await);
    assert!(f.route().is_some());
    f.assert_once();
}

#[tokio::test]
async fn worker_does_not_log_escrowed_values() {
    struct Capture(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let f = Fixture::new(Escrow::default(), false);
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let capture = buffer.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || Capture(capture.clone()))
        .finish();
    // A test without a subscriber can reach the staging log first. Register both
    // dispatchers so tracing checks the current thread before discarding that event.
    let _other_threads = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    f.run_to(Step::Complete).with_subscriber(subscriber).await;
    let log = String::from_utf8(buffer.lock().unwrap().clone()).unwrap();
    let keys = KeyEscrow::load(&*f.escrow, WORKSPACE).await.unwrap().unwrap();
    let storage = CredentialEscrow::load(&*f.escrow, WORKSPACE).await.unwrap().unwrap();
    let db_key = zeroize::Zeroizing::new(hex::encode(keys.db_key()));
    assert!(log.contains("Staging escrowed workspace secrets"));
    for value in [db_key.as_str(), keys.admin_token(), storage.secret_access_key()] {
        assert!(!log.contains(value));
    }
}

fn expire_for_removal(f: &Fixture) {
    f.sql(|conn| {
        conn.execute(
            "UPDATE workspaces SET access_state = 'suspended', billing_access_until = ?1, retention_deadline = ?1",
            [f.now],
        )?;
        assert_eq!(
            crate::lifecycle::removal::sweep(conn, "test", f.now)?.as_deref(),
            Some(WORKSPACE.to_string().as_str())
        );
        Ok(())
    });
}

async fn finish_removal(f: &Fixture) {
    for _ in 0..20 {
        if !f.tick().await {
            break;
        }
    }
}

#[tokio::test]
async fn deletion_before_fly_app_creation_confirms_no_children_and_completes() {
    let f = Fixture::new(Escrow::default(), false);
    assert_eq!(f.cloud.creates(Resource::App), 0);
    expire_for_removal(&f);
    finish_removal(&f).await;
    assert!(f.text("SELECT CAST(machine_deleted_at AS TEXT) FROM deletion_journal").is_some());
    assert!(f.text("SELECT CAST(volume_deleted_at AS TEXT) FROM deletion_journal").is_some());
    assert!(f.text("SELECT CAST(completed_at AS TEXT) FROM deletion_journal").is_some());
    assert_eq!(f.cloud.creates(Resource::App), 0);
}

#[tokio::test]
async fn deletion_between_bucket_creation_and_token_issuance_removes_the_empty_bucket() {
    let f = Fixture::new(Escrow::default(), false);
    for _ in 0..15 {
        if f.step() == Some(Step::BucketToken) {
            break;
        }
        assert!(f.tick().await);
    }
    assert_eq!(f.step(), Some(Step::BucketToken));
    assert_eq!(f.cloud.creates(Resource::Bucket), 1);
    assert_eq!(f.cloud.creates(Resource::BucketToken), 0);
    expire_for_removal(&f);
    finish_removal(&f).await;
    assert!(f.text("SELECT CAST(completed_at AS TEXT) FROM deletion_journal").is_some());
    assert!(f.cloud.deletions().contains(&Resource::Bucket));
    assert_eq!(f.cloud.creates(Resource::BucketToken), 0);
}

#[tokio::test]
async fn expiry_cannot_assume_a_machine_was_never_created_after_a_lost_reply() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::Machine).await;
    f.sql(|conn| {
        conn.execute(
            "UPDATE workspaces SET access_state = 'suspended', billing_access_until = ?1, retention_deadline = ?1",
            [f.now],
        )?;
        conn.execute(
            "INSERT INTO resource_create_attempts (workspace_id, kind) VALUES (?1, 'fly_machine_id')",
            [WORKSPACE.to_string()],
        )?;
        assert!(crate::lifecycle::removal::sweep(conn, "test", f.now)?.is_none());
        conn.execute("DELETE FROM resource_create_attempts WHERE kind = 'fly_machine_id'", [])?;
        conn.execute("UPDATE resources SET fly_machine_id = 'recorded'", [])?;
        assert!(crate::lifecycle::removal::sweep(conn, "test", f.now)?.is_none());
        Ok(())
    });
}

#[tokio::test]
async fn telemetry_backup_timestamp_before_verify_backup_still_allows_open() {
    let f = Fixture::new(Escrow::default(), false);
    f.run_to(Step::VerifyBackup).await;
    let newer = 9_999_999_999_i64;
    let ws = WORKSPACE.to_string();
    f.sql(|conn| {
        conn.execute("UPDATE resources SET last_verified_backup_at = ?1 WHERE workspace_id = ?2", params![newer, &ws])?;
        Ok(())
    });
    f.run_to(Step::Complete).await;
    assert!(f.route().is_some());
    let (reference, at): (Option<String>, Option<i64>) =
        f.db.with_connection(|conn| {
            Ok(conn.query_row(
                "SELECT last_verified_backup, last_verified_backup_at FROM resources WHERE workspace_id = ?1",
                [&ws],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert!(reference.is_some());
    assert_eq!(at, Some(newer));
}

#[tokio::test]
async fn operator_retry_recovers_the_pending_app_without_a_second_create() {
    let f = Fixture::at(Escrow::default(), false, 20_000);
    f.billing.pin_environment(&f.db).unwrap();
    f.cloud.lose_create_response();
    assert!(f.tick().await);
    // The old binary rejected the internal ID before recording it. Reproduce that review.
    f.sql(|conn| {
        conn.execute("UPDATE resources SET provision_review = 'Fly created an unexpected app'", [])?;
        Ok(())
    });
    assert_eq!(f.step(), Some(Step::App));
    assert_eq!(
        f.text("SELECT kind FROM resource_create_attempts WHERE rejection IS NULL").as_deref(),
        Some("fly_app_id")
    );
    assert_eq!(f.text("SELECT fly_app_id FROM resources"), None);
    assert!(f.cloud.has_resource(Resource::App));
    for kind in [Resource::Flycast, Resource::Volume, Resource::Machine] {
        assert!(!f.cloud.has_resource(kind));
    }
    assert!(!f.tick().await);

    let operator = ControlDb::open(&f.path, &[7; 32]).unwrap();
    operator
        .with_connection(|conn| {
            crate::ops::review::retry(conn, WORKSPACE, f.now)?;
            assert!(crate::ops::review::retry(conn, WORKSPACE, f.now).is_err());
            Ok(())
        })
        .unwrap();
    assert_eq!(f.text("SELECT reason FROM provision_retry_audit").as_deref(), Some("Fly created an unexpected app"));
    assert_eq!(f.text("SELECT provision_review FROM resources"), None);
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::Flycast));
    assert_eq!(f.text("SELECT fly_app_id FROM resources").as_deref(), Some("app-id"));
    assert_eq!(f.text("SELECT kind FROM resource_create_attempts"), None);
    assert!(f.route().is_none());
    f.run_to(Step::Complete).await;
    f.assert_once();
}

#[tokio::test]
async fn retry_does_not_adopt_an_unproved_or_ambiguous_app() {
    for duplicate in [false, true] {
        let f = Fixture::at(Escrow::default(), false, 20_000);
        f.billing.pin_environment(&f.db).unwrap();
        f.cloud.lose_create_response();
        assert!(f.tick().await);
        if duplicate {
            f.cloud.duplicate_app();
            f.sql(|conn| {
                conn.execute("UPDATE resources SET provision_review = 'Fly created an unexpected app'", [])?;
                Ok(())
            });
        }
        f.sql(|conn| crate::ops::review::retry(conn, WORKSPACE, f.now));
        assert!(f.tick().await);
        assert!(f.text("SELECT provision_review FROM resources").is_some());
        assert!(f.text("SELECT fly_app_id FROM resources").is_none());
        assert_eq!(f.cloud.creates(Resource::App), 1);
        assert_eq!(f.cloud.creates(Resource::Flycast), 0);
    }
}

#[tokio::test]
async fn replacement_settles_before_start_and_a_racing_412_retries() {
    let mut f = Fixture::at(Escrow::default(), false, 20_000);
    f.run_to(Step::StartRegular).await;
    f.cloud.refuse_next_start();
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::StartRegular));
    assert!(f.text("SELECT provision_review FROM resources").is_none());
    f.now += 15;
    f.run_to(Step::Complete).await;
    f.assert_once();
}

#[tokio::test]
async fn a_process_that_exits_during_either_boot_leaves_a_review_and_no_route() {
    for step in [Step::InitialHealth, Step::VerifyIdentity] {
        let mut f = Fixture::at(Escrow::default(), false, 20_000);
        f.run_to(step).await;
        f.cloud.exit_machine();
        for _ in 0..5 {
            assert!(f.tick().await);
            assert_eq!(f.step(), Some(step));
            f.now = f.sql(|conn| {
                Ok(conn.query_row("SELECT run_after FROM jobs WHERE action='provision'", [], |r| r.get(0))?)
            });
        }
        assert!(f.tick().await);
        assert!(!f.tick().await);
        assert_eq!(
            f.text("SELECT provision_review FROM resources").as_deref(),
            Some("workspace did not become healthy after six boot checks")
        );
        assert!(f.route().is_none());
        f.assert_once();
    }
}

/// A core that answers like one still opening its database, then like one that is up.
struct Starting(std::sync::atomic::AtomicUsize, fn() -> Error);

#[async_trait::async_trait]
impl Core for Starting {
    async fn health(&self, _: &Target<'_>) -> Result<core::Health> {
        use std::sync::atomic::Ordering::Relaxed;
        match self.0.fetch_update(Relaxed, Relaxed, |left| left.checked_sub(1)) {
            Ok(_) => Err(self.1()),
            Err(_) => Ok(core::Health { read_only: true, commit: None, now: None }),
        }
    }
    async fn export(&self, _: &Target<'_>, _: &str, _: PortableRequest) -> Result<PortableReceipt> {
        unreachable!()
    }
    async fn workspace_id(&self, _: &Target<'_>, _: &str) -> Result<Uuid> {
        unreachable!()
    }
    async fn confirm_attachment(&self, _: SocketAddrV6, _: &str, _: core::FileCheck<'_>) -> Result<()> {
        unreachable!()
    }
    async fn set_fence(&self, _: Target<'_>, _: &str, _: bool) -> Result<()> {
        unreachable!()
    }
    async fn verify_backup(&self, _: &Target<'_>, _: &str) -> Result<VerifiedBackup> {
        unreachable!()
    }
    async fn bootstrap_and_backup(&self, _: &Target<'_>, _: &str, _: WorkspaceBootstrap) -> Result<VerifiedBackup> {
        unreachable!()
    }
}

#[tokio::test(start_paused = true)]
async fn one_boot_check_waits_for_a_starting_core_and_gives_up_in_time() {
    let booted = |failures: usize, error: fn() -> Error| async move {
        let mut worker = Fixture::worker(&ProvisioningCloud::new(), &Arc::new(Escrow::default()), false, None);
        worker.core = Box::new(Starting(failures.into(), error));
        worker.boot_wait = BOOT_WAIT;
        let started = tokio::time::Instant::now();
        let target = Target { address: "[fdaa:0:1::3]:80".parse().unwrap(), host: HOST };
        (worker.booted(&target).await, started.elapsed())
    };
    for starting in [|| Error::Uncertain, || Error::Http(503)] {
        let (up, took) = booted(12, starting).await;
        assert!(up.unwrap());
        assert_eq!(took, BOOT_POLL * 12);
    }
    let (down, took) = booted(usize::MAX, || Error::Uncertain).await;
    assert!(matches!(down, Err(Error::Uncertain)));
    assert_eq!(took, BOOT_WAIT);
    // A refusal is an answer, not a core that is still starting.
    let (refused, took) = booted(1, || Error::OperatorReview("refused")).await;
    assert!(matches!(refused, Err(Error::OperatorReview(_))));
    assert_eq!(took, Duration::ZERO);
}
