use super::*;
use crate::billing::tests::lifecycle::{s3, Objects};
use crate::provisioning::restore::{execute, Request};
use crate::tests::gateway_tests::Server;
use serde_json::Value;

const NOW: i64 = 2_000_000_000;

fn object(day: u8) -> String {
    format!("workspaces/{WORKSPACE}/backups/202612{day:02}T120000000Z-0123456789abcdef.krnl-db.zenc")
}

async fn ready() -> (Fixture, Server, Arc<Mutex<Objects>>, Request) {
    let f = Fixture::at(Escrow::default(), false, NOW);
    let objects = Arc::new(Mutex::new(Objects::default()));
    let server = Server::start(axum::Router::new().fallback(s3).with_state(objects.clone())).await;
    f.cloud.use_storage(format!("http://{}/", server.address).parse().unwrap());
    f.run_to(Step::Complete).await;
    f.cloud.commands();
    f.cloud.configure_image_digest(format!("sha256:{}", "b".repeat(64)));
    for day in [1, 2] {
        let name = object(day);
        let marker = json!({"object":name,"format":2,"bytes":42,"databaseBytes":4096,
            "sha256":"a".repeat(64),"createdAt":NOW-3600,"userVersion":1});
        let mut files = objects.lock().unwrap();
        files.objects.insert(format!("{name}.ok"), serde_json::to_vec(&marker).unwrap());
        files.objects.insert(name, vec![0; 42]);
    }
    let request = Request { workspace: WORKSPACE, backup: None, replace_running: false, dry_run: false };
    (f, server, objects, request)
}

async fn run(f: &Fixture, request: &Request) -> anyhow::Result<Value> {
    execute(&f.db, &f.worker, request, || NOW).await
}

fn assert_restored(f: &Fixture, object: &str) {
    assert!(f.route().is_some());
    assert_eq!(f.cloud.creates(Resource::Machine), 2);
    assert_eq!(f.cloud.creates(Resource::Volume), 2);
    assert_eq!(f.cloud.machine_state(), "started");
    let machine = f.cloud.machine_config();
    assert_eq!(machine["mounts"][0]["volume"], "vol_124");
    assert_eq!(machine["env"]["KRNL_WORKOS_SUBJECT"], "user_owner");
    for setting in ["KRNL_RESTORE", "KRNL_BACKUP_KEY", "KRNL_BACKUP_CHANGES", "KRNL_INIT", private::SEED_ENV] {
        assert!(machine["env"].get(setting).is_none());
    }
    assert!(f.cloud.machine_image().ends_with(&"a".repeat(64)));
    assert_eq!(
        f.text(
            "SELECT last_verified_backup FROM resources WHERE fly_machine_id='machine-1' AND fly_volume_id='vol_124'"
        )
        .as_deref(),
        Some(object)
    );
    assert_eq!(
        f.text(
            "SELECT backup_ref FROM workspace_restore_audit WHERE finished_at IS NOT NULL
        AND old_volume_id='vol_123' AND new_volume_id='vol_124' AND old_machine_id='machine-id'
        AND new_machine_id='machine-1' AND review IS NULL"
        )
        .as_deref(),
        Some(object)
    );
}

#[tokio::test]
async fn lost_disk_and_machine_return_on_the_installed_image_without_touching_another_workspace() {
    let (f, _server, _objects, mut request) = ready().await;
    let stages = f.cloud.key_stages();
    f.cloud.lose_disk_and_machine();
    let dry_run = Request { workspace: WORKSPACE, backup: None, replace_running: false, dry_run: true };
    assert_eq!(run(&f, &dry_run).await.unwrap()["core_answers"], false);
    let other = Uuid::new_v4().to_string();
    f.sql(|c| {
        c.execute(
            "INSERT INTO workspaces(id,slug,owner_id,display_name,plan,seats,region,billing_state,
            access_state,observed_state,generation,created_at,billing_access_until)
            SELECT ?1,'other',owner_id,display_name,plan,seats,region,billing_state,access_state,
            observed_state,generation,created_at,billing_access_until FROM workspaces",
            [&other],
        )?;
        c.execute(
            "INSERT INTO resources(workspace_id,fly_machine_id,fly_volume_id,upstream_addr)
            VALUES(?1,'other-machine','other-volume','[fdaa::8]:80')",
            [&other],
        )?;
        Ok(())
    });
    request.backup = Some(object(1).replace(&WORKSPACE.to_string(), &other));
    assert!(run(&f, &request).await.is_err());
    request.backup = Some(object(1));
    let outcome = run(&f, &request).await.unwrap();
    assert_eq!(outcome["backup"], object(1));
    assert_restored(&f, &object(1));
    assert_eq!(f.cloud.volumes()[0]["size_gb"], 10, "nothing says how large the lost disk was");
    assert_eq!(stages, f.cloud.key_stages());
    assert!(f.cloud.deletions().is_empty());
    assert_eq!(
        f.text(
            "SELECT upstream_addr FROM resources WHERE fly_volume_id='other-volume' AND fly_machine_id='other-machine'"
        ),
        Some("[fdaa::8]:80".into())
    );
}

#[tokio::test]
async fn dry_run_running_core_missing_or_unverified_backup_and_conflicts_change_nothing() {
    let (f, _server, objects, mut request) = ready().await;
    let original = f.cloud.machine_config();
    let route = f.route();
    request.dry_run = true;
    let plan = run(&f, &request).await.unwrap();
    assert_eq!(plan["backup"], object(2));
    assert_eq!(plan["bytes"], 42);
    assert_eq!(plan["core_answers"], true);
    assert_eq!(plan["created_at"], jiff::Timestamp::from_second(NOW - 3600).unwrap().to_string());
    request.dry_run = false;
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("--replace-running"));
    for sql in [
        "UPDATE resources SET provision_review='paused'",
        "UPDATE resources SET lifecycle_step='suspended'",
        "UPDATE workspaces SET access_state='suspended'",
        "UPDATE resources SET sleep_step='asleep'",
        "INSERT INTO bring_ins(workspace_id,buyer) SELECT id,'buyer' FROM workspaces",
    ] {
        f.sql(|c| Ok(c.execute_batch(&format!("SAVEPOINT refusal; {sql}"))?));
        assert!(!run(&f, &request).await.unwrap_err().to_string().contains("--replace-running"));
        f.sql(|c| Ok(c.execute_batch("ROLLBACK TO refusal; RELEASE refusal")?));
    }
    request.replace_running = true;
    objects.lock().unwrap().objects.remove(&format!("{}.ok", object(1)));
    objects.lock().unwrap().objects.remove(&object(2));
    assert!(run(&f, &request).await.unwrap_err().to_string().contains("verified backup"));
    assert_eq!(f.cloud.machine_config(), original);
    assert_eq!(f.route(), route);
    assert!(f.cloud.commands().is_empty() && f.cloud.deletions().is_empty());
    assert!(f.text("SELECT backup_ref FROM workspace_restore_audit").is_none());
    assert!(!f.cloud.guest(|g| g.fenced));
}

#[tokio::test]
async fn lost_checkpoints_resume_with_the_pinned_copy_and_a_single_new_disk() {
    for column in ["detached_at", "volume_at", "machine_at", "restored_at", "updated_at", "finished_at"] {
        let (f, _server, _objects, mut request) = ready().await;
        f.cloud.exit_machine();
        f.sql(|c| {
            Ok(c.execute_batch(&format!(
                "CREATE TRIGGER interrupt BEFORE UPDATE OF {column} ON workspace_restore_audit
            BEGIN SELECT RAISE(ABORT,'lost checkpoint'); END;"
            ))?)
        });
        assert!(run(&f, &request).await.unwrap_err().to_string().contains("ops-review"), "{column}");
        assert!(f.route().is_none());
        assert!(f.text("SELECT provision_review FROM resources").is_some());
        request.backup = Some(object(1));
        assert!(run(&f, &request).await.is_err());
        request.backup = None;
        request.dry_run = true;
        assert_eq!(run(&f, &request).await.unwrap()["action"], "resume");
        assert!(f.route().is_none());
        f.sql(|c| Ok(c.execute_batch("DROP TRIGGER interrupt")?));
        request.dry_run = false;
        run(&f, &request).await.unwrap();
        assert_restored(&f, &object(2));
        assert_eq!(f.cloud.deletions(), [Resource::Machine]);
    }
}

#[tokio::test]
async fn both_lost_create_replies_reconcile_and_removal_deletes_both_volumes() {
    let (f, _server, _objects, request) = ready().await;
    f.cloud.grow_disk(5);
    f.cloud.exit_machine();
    for resource in [Resource::Volume, Resource::Machine] {
        f.cloud.lose_reply(resource);
        assert!(run(&f, &request).await.is_err());
        assert!(f.route().is_none());
        assert_eq!(f.cloud.creates(resource), 2);
    }
    run(&f, &request).await.unwrap();
    assert_restored(&f, &object(2));
    let disks = f.cloud.volumes();
    assert_eq!(disks.len(), 2);
    assert_eq!(disks[1]["size_gb"], 5, "the new disk holds what the old one had grown to hold");
    assert_ne!(disks[0]["name"], disks[1]["name"]);
    assert!(disks[0]["attached_machine_id"].is_null());
    assert_eq!(disks[1]["attached_machine_id"], "machine-1");
    let (mut fly, _) = (f.worker.connect)(Arc::new(journal::UpgradeJournal(f.db.clone(), WORKSPACE)));
    assert_eq!(fly.ensure_volume(WORKSPACE).await.unwrap().id, "vol_124");
    let machine = f.sql(|c| binding(c, &WORKSPACE.to_string(), &f.worker.binding.base_domain));
    fly.use_image_digest(recorded_image(&machine).unwrap()).unwrap();
    let settings = f.worker.machine_settings(&machine).unwrap();
    fly.suspend_machine(WORKSPACE, settings).await.unwrap();
    fly.start_machine(WORKSPACE, settings).await.unwrap();
    fly.verify_running_machine(WORKSPACE, settings).await.unwrap();
    f.sql(|c| Ok(c.execute("UPDATE resources SET lifecycle_step='suspended', upstream_addr=NULL", [])?));
    expire_for_removal(&f);
    finish_removal(&f).await;
    assert!(f.cloud.volumes().is_empty());
    assert_eq!(f.cloud.deletions().iter().filter(|r| **r == Resource::Volume).count(), 2);
    assert!(!f.cloud.has_resource(Resource::App));
}

/// What was sent after the newest copy goes on top of it. A copy the operator chose comes back as it was.
#[tokio::test]
async fn only_the_newest_copy_comes_back_with_what_was_sent_after_it() {
    for (chosen, changes) in [(None, Some("1")), (Some(object(2)), None)] {
        let (f, _server, _objects, mut request) = ready().await;
        request.backup = chosen;
        f.cloud.exit_machine();
        let (signal, paused) = tokio::sync::oneshot::channel();
        f.cloud.guest(|g| g.pause_health = Some(signal));
        tokio::select! {
            paused = paused => paused.unwrap(),
            result = run(&f, &request) => panic!("did not reach boot: {result:?}"),
        }
        let env = f.cloud.machine_env();
        assert_eq!(env["KRNL_BACKUP_KEY"], object(2));
        assert_eq!(env["KRNL_RESTORE"], "1");
        assert_eq!(env.get("KRNL_BACKUP_CHANGES").and_then(Value::as_str), changes);
        run(&f, &request).await.unwrap();
        assert_restored(&f, &object(2));
    }
}

/// The state from right before an update is named by the last changes in it, and the core gets that name.
#[tokio::test]
async fn the_receipt_of_an_update_brings_that_state_back() {
    let (f, _server, objects, mut request) = ready().await;
    let changes = object(1).replace("/backups/", "/changes/").replace(".krnl-db.zenc", "/000002.krnl-pages.zenc");
    let receipt = json!({"object":changes,"bytes":7,"sha256":"b".repeat(64),"number":2,"createdAt":NOW-600});
    {
        let mut files = objects.lock().unwrap();
        files.objects.insert(changes.clone(), vec![0; 7]);
        files.objects.insert(format!("{changes}.ok"), serde_json::to_vec(&receipt).unwrap());
    }
    f.cloud.exit_machine();
    request.backup = Some(changes.replace("000002", "000001"));
    assert!(run(&f, &request).await.is_err(), "nothing says that those were the last");
    request.backup = Some(changes.clone());
    let (signal, paused) = tokio::sync::oneshot::channel();
    f.cloud.guest(|g| g.pause_health = Some(signal));
    tokio::select! {
        paused = paused => paused.unwrap(),
        result = run(&f, &request) => panic!("did not reach boot: {result:?}"),
    }
    assert_eq!(f.cloud.machine_env()["KRNL_BACKUP_KEY"], changes);
    let outcome = run(&f, &request).await.unwrap();
    assert_eq!(outcome["created_at"], jiff::Timestamp::from_second(NOW - 600).unwrap().to_string());
    assert_restored(&f, &changes);
}

#[tokio::test]
async fn a_cut_off_boot_holds_the_jobs_and_respects_access_changes() {
    let (f, _server, _objects, request) = ready().await;
    f.cloud.exit_machine();
    let (signal, paused) = tokio::sync::oneshot::channel();
    f.cloud.guest(|g| g.pause_health = Some(signal));
    tokio::select! {
        paused=paused=>paused.unwrap(),
        result=run(&f,&request)=>panic!("did not reach boot: {result:?}"),
    }
    let id = WORKSPACE.to_string();
    f.sql(|c| queue::enqueue(c, "test", "provision", &id, Some((&id, 1)), NOW));
    assert!(!f.tick().await);
    assert!(f.route().is_none());
    assert!(f.text("SELECT provision_review FROM resources").is_none());
    assert_eq!(f.cloud.machine_env()["KRNL_BACKUP_KEY"], object(2));
    f.sql(|c| Ok(c.execute("UPDATE workspaces SET billing_access_until=0", [])?));
    assert!(run(&f, &request).await.is_err());
    assert!(f.route().is_none());
    assert!(f.text("SELECT provision_review FROM resources").is_some());
    f.sql(|c| Ok(c.execute("UPDATE workspaces SET billing_access_until=?1", [NOW + 86400])?));
    run(&f, &request).await.unwrap();
    assert_restored(&f, &object(2));
    assert!(f.tick().await);
}

#[tokio::test]
async fn an_empty_listing_after_an_uncertain_create_keeps_the_route_closed() {
    for resource in [Resource::Volume, Resource::Machine] {
        let (f, _server, _objects, request) = ready().await;
        f.cloud.exit_machine();
        f.cloud.interrupt_create(resource);
        for _ in 0..2 {
            assert!(run(&f, &request).await.is_err());
            assert!(f.route().is_none());
            assert_eq!(f.cloud.creates(resource), 2);
        }
    }
}
