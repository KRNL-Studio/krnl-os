use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

use super::*;
use crate::provisioning::upgrade::{execute, Request};

const NOW: i64 = 2_000_000_000;
fn digest(c: char) -> String {
    format!("sha256:{}", c.to_string().repeat(64))
}

#[derive(Default)]
pub(super) struct State {
    fenced: AtomicBool,
    backups: AtomicUsize,
    fail_backup: AtomicBool,
    /// How many more times it is too busy to lift the fence.
    busy: AtomicUsize,
    /// How many more times its own backup keeps it from being fenced.
    backing_up: AtomicUsize,
    stale: bool,
    /// How many seconds the core's clock is ahead.
    ahead: i64,
    /// Its core makes the whole copy before the fence. None: it is from before that.
    prepares: Option<std::result::Result<bool, u16>>,
    prepared: AtomicUsize,
    finished: AtomicUsize,
    /// How often it was fenced.
    fences: AtomicUsize,
    /// The next fence goes up, and the answer never comes.
    pause_fence: AtomicBool,
    bad_target: bool,
    bad_rollback: AtomicBool,
    pause: AtomicBool,
    updated: tokio::sync::Notify,
}

impl State {
    pub(super) async fn health(&self, cloud: &ProvisioningCloud) -> Result<core::Health> {
        let new = cloud.machine_image().ends_with(&digest('b'));
        if new && self.pause.swap(false, SeqCst) {
            self.updated.notify_one();
            std::future::pending::<()>().await;
        }
        if (new && self.bad_target) || (!new && self.bad_rollback.load(SeqCst) && self.backups.load(SeqCst) > 0) {
            return Err(Error::Uncertain);
        }
        Ok(core::Health {
            read_only: self.fenced.load(SeqCst),
            commit: Some(if new { "2" } else { "1" }.repeat(40)),
            now: None,
        })
    }

    pub(super) fn fence(&self, on: bool) -> Result<()> {
        if !on && self.busy.fetch_update(SeqCst, SeqCst, |left| left.checked_sub(1)).is_ok() {
            return Err(Error::Uncertain);
        }
        if on && self.backing_up.fetch_update(SeqCst, SeqCst, |left| left.checked_sub(1)).is_ok() {
            return Err(Error::Http(409));
        }
        self.fenced.store(on, SeqCst);
        self.fences.fetch_add(usize::from(on), SeqCst);
        Ok(())
    }

    pub(super) async fn cut_off_after_fence(&self) -> Result<()> {
        if self.pause_fence.swap(false, SeqCst) {
            self.updated.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(())
    }

    pub(super) fn prepare(&self) -> Result<bool> {
        assert!(!self.fenced.load(SeqCst), "people still write while the whole copy is made");
        self.prepared.fetch_add(1, SeqCst);
        self.prepares.unwrap_or(Ok(false)).map_err(Error::Http)
    }

    pub(super) fn finish(&self) -> Result<Option<VerifiedBackup>> {
        assert!(self.fenced.load(SeqCst));
        self.finished.fetch_add(1, SeqCst);
        let created_at = if self.stale { NOW - 901 } else { NOW + self.ahead };
        Ok(self.prepares.map(|_| VerifiedBackup { reference: "last-changes".into(), created_at }))
    }

    pub(super) fn backup(&self) -> Result<VerifiedBackup> {
        assert!(self.fenced.load(SeqCst));
        self.backups.fetch_add(1, SeqCst);
        if self.fail_backup.load(SeqCst) {
            return Err(Error::Uncertain);
        }
        Ok(VerifiedBackup { reference: "upgrade-backup".into(), created_at: if self.stale { NOW - 901 } else { NOW } })
    }
}

async fn ready(state: State) -> (Fixture, Arc<State>, Request) {
    let mut f = Fixture::at(Escrow::default(), false, NOW);
    f.run_to(Step::Complete).await;
    let state = Arc::new(state);
    f.worker.core = Box::new(CoreDouble {
        upgrade: Some(state.clone()),
        fail_backup: false,
        cloud: f.cloud.clone(),
        escrow: f.escrow.clone(),
        workspace: WORKSPACE,
        workos_org: None,
        export_router: None,
    });
    f.cloud.configure_image_digest(digest('b'));
    let request = Request {
        workspace: WORKSPACE,
        to: digest('b'),
        commit: Some("2".repeat(40)),
        dry_run: false,
        allow_downgrade: true,
    };
    (f, state, request)
}

async fn run(f: &Fixture, request: &Request) -> anyhow::Result<serde_json::Value> {
    execute(&f.db, &f.worker, request, &digest('b'), || NOW).await
}

impl State {
    /// How often the core made a whole copy before the fence, was asked for the last changes behind it, and made a
    /// whole copy behind it.
    fn copies(&self) -> (usize, usize, usize) {
        (self.prepared.load(SeqCst), self.finished.load(SeqCst), self.backups.load(SeqCst))
    }
}

/// To the release this control plane was built with.
async fn ready_for_its_release(prepares: Option<std::result::Result<bool, u16>>) -> (Fixture, Arc<State>, Request) {
    let (f, state, mut request) = ready(State { prepares, ..Default::default() }).await;
    request.allow_downgrade = false;
    request.commit = None;
    (f, state, request)
}

const RECORDED: &str = "SELECT u.backup_ref FROM image_upgrade_audit u JOIN resources r USING (workspace_id)
    WHERE u.backup_at = r.last_verified_backup_at AND u.backup_ref = r.last_verified_backup";

#[tokio::test]
async fn an_upgrade_makes_its_whole_copy_while_people_still_write() {
    let (f, state, request) = ready_for_its_release(Some(Ok(true))).await;
    let done = run(&f, &request).await.unwrap();
    assert_eq!((&done["outcome"], &done["backup"]), (&"upgraded".into(), &"last-changes".into()));
    assert_eq!(state.copies(), (1, 1, 0));
    assert_eq!(f.text(RECORDED), Some("last-changes".into()));
    assert_eq!(
        f.text("SELECT outcome FROM image_upgrade_audit WHERE finished_at IS NOT NULL"),
        Some("upgraded".into())
    );
    assert!(!state.fenced.load(SeqCst));
}

#[tokio::test]
async fn a_core_whose_clock_is_a_little_ahead_is_upgraded() {
    for (ahead, upgraded) in [(5, true), (6, false)] {
        let (f, state, mut request) = ready(State { prepares: Some(Ok(true)), ahead, ..Default::default() }).await;
        request.allow_downgrade = false;
        request.commit = None;
        assert_eq!(run(&f, &request).await.is_ok(), upgraded, "{ahead} s ahead");
        assert!(!state.fenced.load(SeqCst));
    }
}

#[tokio::test]
async fn an_upgrade_takes_the_whole_copy_behind_the_fence_when_it_has_to() {
    // From a core that is older than the question, or that says it cannot.
    for prepares in [None, Some(Ok(false))] {
        let (f, state, request) = ready_for_its_release(prepares).await;
        assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
        assert_eq!(state.copies(), (1, 0, 1), "{prepares:?}");
        assert_eq!(f.text(RECORDED), Some("upgrade-backup".into()));
    }
    // To a core that may not know such a receipt: it would delete the changes, and could not restore them.
    let (f, state, request) = ready(State { prepares: Some(Ok(true)), ..Default::default() }).await;
    assert!(request.allow_downgrade);
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
    assert_eq!(state.copies(), (0, 0, 1));
}

#[tokio::test]
async fn a_copy_that_fails_before_the_fence_holds_nobody_up() {
    let (f, state, request) = ready_for_its_release(Some(Err(503))).await;
    let original = f.cloud.machine_config();
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("The Machine was unchanged"));
    assert_eq!(state.copies(), (1, 0, 0));
    assert_eq!(f.cloud.machine_config(), original);
    assert_eq!(state.fences.load(SeqCst), 0, "the workspace never stopped taking writes");
}

#[tokio::test]
async fn an_upgrade_cut_off_behind_the_fence_asks_the_core_whether_its_copy_still_counts() {
    // The core is older than the question, or not.
    for (prepares, copies) in [(Some(Ok(true)), (1, 1, 0)), (None, (1, 1, 1))] {
        let (f, state, request) = ready_for_its_release(prepares).await;
        state.pause_fence.store(true, SeqCst);
        tokio::select! {
            _ = state.updated.notified() => (),
            result = run(&f, &request) => panic!("did not stop at the fence: {result:?}"),
        }
        assert!(state.fenced.load(SeqCst));
        assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
        assert_eq!(state.copies(), copies);
    }
}

#[tokio::test]
async fn upgrade_preserves_provisioned_settings_and_keys_and_records_a_verified_copy() {
    let (f, state, mut request) = ready(State::default()).await;
    let mut config = f.cloud.machine_config();
    let stages = f.cloud.key_stages();
    request.dry_run = true;
    assert_eq!(run(&f, &request).await.unwrap()["action"], "upgrade");
    assert!(f.text("SELECT from_digest FROM image_upgrade_audit").is_none());
    request.dry_run = false;
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
    config["image"] = json!(format!("registry.fly.io/krnl-cloud-core@{}", request.to));
    assert_eq!(config, f.cloud.machine_config());
    assert_eq!(stages, f.cloud.key_stages());
    assert_eq!(f.text("SELECT installed_image_digest FROM resources"), Some(request.to.clone()));
    assert_eq!(
        f.text(
            "SELECT backup_ref FROM image_upgrade_audit WHERE command='ops-upgrade'
        AND outcome='upgraded' AND started_at=finished_at AND install_at=backup_at AND rollback_at IS NULL"
        ),
        Some("upgrade-backup".into())
    );
    assert_eq!(run(&f, &request).await.unwrap()["action"], "already on target");
    assert_eq!(state.backups.load(SeqCst), 1);
    assert!(!state.fenced.load(SeqCst));
    request.to = digest('a');
    request.commit = None;
    request.allow_downgrade = false;
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("--allow-downgrade"));
    request.allow_downgrade = true;
    // A trial with no card has access too.
    f.sql(|conn| Ok(conn.execute("UPDATE workspaces SET billing_state='open_trial'", [])?));
    assert_eq!(run(&f, &request).await.unwrap()["commit"], "1".repeat(40));
    f.assert_once();
}

#[tokio::test]
async fn refuses_conflicts_holds_reviews_and_lost_access_before_fencing() {
    let (f, state, request) = ready(State::default()).await;
    for sql in [
        "UPDATE resources SET provision_step='open'",
        "UPDATE resources SET provision_review='check'",
        "UPDATE resources SET lifecycle_review='check'",
        "UPDATE resources SET lifecycle_step='stop'",
        "UPDATE workspaces SET access_state='suspended'",
        "UPDATE workspaces SET access_state='deleting'",
        "UPDATE workspaces SET billing_access_until=0",
        "UPDATE workspaces SET billing_state='comp_ended'",
        "UPDATE workspaces SET billing_state='open_trial_ended'",
        "INSERT INTO bring_ins(workspace_id,buyer) SELECT id,'buyer' FROM workspaces",
        "INSERT INTO jobs(environment,action,reference,workspace_id,generation,run_after,lease_until)
         SELECT 'test','provision',id,id,generation,0,2000000001 FROM workspaces",
    ] {
        f.sql(|conn| Ok(conn.execute_batch(&format!("SAVEPOINT refusal; {sql}"))?));
        assert!(run(&f, &request).await.is_err(), "{sql}");
        f.sql(|conn| Ok(conn.execute_batch("ROLLBACK TO refusal; RELEASE refusal")?));
    }
    state.fence(true).unwrap();
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("moving"));
    assert!(state.fenced.load(SeqCst));
    assert_eq!(state.backups.load(SeqCst), 0);
}

#[tokio::test]
async fn refused_or_stale_backup_never_stops_or_updates_the_machine() {
    for stale in [true, false] {
        let (f, state, request) = ready(State { stale, fail_backup: (!stale).into(), ..Default::default() }).await;
        let original = f.cloud.machine_config();
        assert!(run(&f, &request).await.unwrap_err().to_string().contains("fresh backup"));
        assert_eq!(f.cloud.machine_config(), original);
        assert_eq!(f.cloud.machine_state(), "started");
        assert!(!state.fenced.load(SeqCst));
        assert_eq!(f.text("SELECT outcome FROM image_upgrade_audit"), Some("backup_failed".into()));
    }
}

#[tokio::test(start_paused = true)]
async fn a_core_still_copying_keeps_its_address_and_opens_when_it_is_done() {
    let (f, state, request) = ready(State { fail_backup: true.into(), busy: 30.into(), ..Default::default() }).await;
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("fresh backup"));
    assert!(f.route().is_some());
    assert!(!state.fenced.load(SeqCst));
    assert_eq!(f.sql(|conn| crate::ops::review::list(conn)), json!([]));
}

#[tokio::test(start_paused = true)]
async fn an_upgrade_left_in_review_opens_again_when_repeated() {
    let (f, state, mut request) =
        ready(State { fail_backup: true.into(), busy: usize::MAX.into(), ..Default::default() }).await;
    let route = f.route();
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("Repeat this command"));
    assert!(f.route().is_none());

    // It says what a repeat would do, and that changes nothing.
    request.dry_run = true;
    assert_eq!(run(&f, &request).await.unwrap()["action"], "resume");
    assert!(f.route().is_none());
    request.dry_run = false;

    // Still busy: still closed, and still one record of it.
    assert!(run(&f, &request).await.is_err());
    assert!(f.route().is_none() && state.fenced.load(SeqCst));

    state.busy.store(0, SeqCst);
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("The Machine was unchanged"));
    assert_eq!(f.route(), route);
    assert!(!state.fenced.load(SeqCst));
    assert_eq!(f.sql(|conn| crate::ops::review::list(conn)), json!([]));
    assert_eq!(f.text("SELECT outcome FROM image_upgrade_audit"), Some("backup_failed".into()));

    // The next one starts afresh.
    state.fail_backup.store(false, SeqCst);
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
}

#[tokio::test(start_paused = true)]
async fn an_upgrade_waits_for_the_workspaces_own_backup() {
    let (f, state, request) = ready(State { backing_up: 20.into(), ..Default::default() }).await;
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
    assert!(f.route().is_some() && !state.fenced.load(SeqCst));

    // One that never ends stops the upgrade, and the workspace stays open.
    let (f, state, request) = ready(State { backing_up: usize::MAX.into(), ..Default::default() }).await;
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("The Machine was unchanged"));
    assert!(f.route().is_some() && !state.fenced.load(SeqCst));
}

#[tokio::test]
async fn a_repeat_leaves_a_review_alone_when_access_has_ended() {
    let (f, state, request) = ready(State::default()).await;
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
    f.sql(|conn| {
        conn.execute("UPDATE image_upgrade_audit SET outcome='review'", [])?;
        conn.execute("UPDATE resources SET provision_review='check', upstream_addr=NULL", [])?;
        Ok(conn.execute("UPDATE workspaces SET billing_access_until=0", [])?)
    });
    state.fence(true).unwrap();
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("access changed"));
    assert!(f.route().is_none() && state.fenced.load(SeqCst));
    assert_eq!(f.text("SELECT provision_review FROM resources"), Some("check".into()));
}

#[tokio::test(start_paused = true)]
async fn health_timeout_or_wrong_commit_rolls_back_and_a_failed_rollback_closes_ingress() {
    for (bad_target, bad_rollback) in [(true, false), (false, false), (true, true)] {
        let (f, state, mut request) =
            ready(State { bad_target, bad_rollback: bad_rollback.into(), ..Default::default() }).await;
        if !bad_target {
            request.commit = Some("3".repeat(40));
        }
        let err = run(&f, &request).await.unwrap_err().to_string();
        assert!(f.cloud.machine_image().ends_with(&digest('a')));
        assert_eq!(f.text("SELECT installed_image_digest FROM resources"), Some(digest('a')));
        assert_eq!(state.fenced.load(SeqCst), bad_rollback);
        let reviews = f.sql(|conn| crate::ops::review::list(conn));
        if bad_rollback {
            assert!(err.contains("ops-review"), "{err}");
            assert!(f.route().is_none());
            assert_eq!(reviews[0]["workspace_id"], WORKSPACE.to_string());
            // Once the previous image answers, the same command opens the workspace again.
            state.bad_rollback.store(false, SeqCst);
            let err = run(&f, &request).await.unwrap_err().to_string();
            assert!(err.contains("healthy again"), "{err}");
            assert!(f.route().is_some() && !state.fenced.load(SeqCst));
            assert_eq!(f.sql(|conn| crate::ops::review::list(conn)), json!([]));
        } else {
            assert!(err.contains("healthy again"), "{err}");
            assert_eq!(reviews, json!([]));
            assert_eq!(
                f.text("SELECT outcome FROM image_upgrade_audit WHERE rollback_at IS NOT NULL"),
                Some("rolled_back".into())
            );
        }
    }
}

#[tokio::test]
async fn interrupted_install_reserves_the_workspace_across_worker_ticks_and_resumes() {
    let (f, state, request) = ready(State::default()).await;
    state.pause.store(true, SeqCst);
    tokio::select! {
        _=state.updated.notified()=>(),
        result=run(&f,&request)=>panic!("did not pause at health check: {result:?}"),
    }
    assert!(f.cloud.machine_image().ends_with(&request.to));
    assert_eq!(f.text("SELECT installed_image_digest FROM resources"), Some(digest('a')));
    let id = WORKSPACE.to_string();
    f.sql(|conn| queue::enqueue(conn, "test", "provision", &id, Some((&id, 1)), NOW));
    assert!(!f.tick().await);
    assert_eq!(run(&f, &request).await.unwrap()["outcome"], "upgraded");
    assert_eq!(state.backups.load(SeqCst), 1);
    assert!(f.tick().await);
    assert!(f.text("SELECT provision_review FROM resources").is_none());
    assert_eq!(f.text("SELECT installed_image_digest FROM resources"), Some(request.to));
}

#[tokio::test]
async fn revoked_access_during_restart_leaves_the_fence_for_suspension() {
    let (f, state, request) = ready(State::default()).await;
    state.pause.store(true, SeqCst);
    tokio::select! {
        _=state.updated.notified()=>(),
        result=run(&f,&request)=>panic!("did not pause at health check: {result:?}"),
    }
    let id = WORKSPACE.to_string();
    f.sql(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE workspaces SET access_state='suspended'", [])?;
        let generation = crate::lifecycle::revoke_ingress(&tx, &id, 1)?;
        queue::enqueue(&tx, "test", "suspend", &id, Some((&id, generation)), NOW)?;
        Ok(tx.commit()?)
    });
    assert!(!f.tick().await);
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("access changed"));
    assert!(state.fenced.load(SeqCst));
    assert_eq!(f.text("SELECT installed_image_digest FROM resources"), Some(request.to));
    assert!(f.tick().await);
    assert_eq!(f.text("SELECT lifecycle_step FROM resources"), Some("backup".into()));
    assert!(f.text("SELECT lifecycle_review FROM resources").is_none());
}
