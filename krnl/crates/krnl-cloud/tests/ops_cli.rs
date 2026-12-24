use std::collections::BTreeMap;
use std::path::Path;
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const BUCKET: &str = "ops-fixture";
const DIRECTORY: &str = "/ops-fixture/site/control-db/";
#[derive(Default)]
struct Store {
    objects: Mutex<BTreeMap<String, Vec<u8>>>,
    modified: Mutex<BTreeMap<String, jiff::Timestamp>>,
    fail_delete: Mutex<Option<String>>,
    fail_head_sqlite: Mutex<Option<StatusCode>>,
}

fn cloud(dir: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_krnl-cloud"));
    cmd.env_clear()
        .env("TMPDIR", dir)
        .env("KRNL_CLOUD_DB_PATH", dir.join("live.sqlite"))
        .env("KRNL_CLOUD_DB_KEY_HEX", "02".repeat(32))
        .env("KRNL_CLOUD_COOKIE_KEY_HEX", "03".repeat(32))
        .env("KRNL_CLOUD_BASE_DOMAIN", "cloud.test")
        .env("KRNL_CLOUD_CALLBACK_URL", "https://app.cloud.test/auth/callback")
        .env("KRNL_CLOUD_LOGOUT_RETURN_URL", "https://app.cloud.test/")
        .env("KRNL_CLOUD_WORKOS_CLIENT_ID", "client_fixture")
        .env("KRNL_CLOUD_WORKOS_ISSUER", "https://login.example.test")
        .env("KRNL_WORKOS_API_KEY", "synthetic-api-key")
        .env("KRNL_CLOUD_LISTEN", "127.0.0.1:0");
    cmd
}

fn stdout(output: Output) -> String {
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

fn error(output: Output) -> String {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

#[test]
fn partial_operations_bucket_configuration_fails_before_opening_the_database() {
    let dir = tempfile::tempdir().unwrap();
    for (name, value) in [
        ("KRNL_CLOUD_OPS_S3_ENDPOINT", "https://ops.example.test"),
        ("KRNL_CLOUD_OPS_S3_PREFIX", "site"),
        ("KRNL_CLOUD_OPS_S3_SECRET_ACCESS_KEY", "synthetic-secret"),
        ("KRNL_CLOUD_OPS_BACKUP_INTERVAL_SECS", "1"),
    ] {
        let output = cloud(dir.path()).env(name, value).output().unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8(output.stderr).unwrap();
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(stderr.contains("KRNL_CLOUD_OPS_S3_"));
        assert!(!stderr.contains("synthetic-secret"));
        assert!(!stdout.contains("synthetic-secret"));
        assert!(!stdout.contains("KRNL Cloud listening"));
        assert!(!dir.path().join("live.sqlite").exists());
    }
    assert!(error(cloud(dir.path()).arg("ops-status").output().unwrap()).contains("opening"));
    assert!(!dir.path().join("live.sqlite").exists());
}

async fn fake_s3(State(store): State<Arc<Store>>, req: Request) -> Response {
    let path = req.uri().path().to_owned();
    assert!(req.headers()[header::AUTHORIZATION].to_str().unwrap().starts_with("AWS4-HMAC-SHA256"));
    if req.method() == Method::GET && path == format!("/{BUCKET}") {
        let query = req.uri().query().unwrap();
        assert!(query.contains("list-type=2"));
        assert!(query.contains("prefix=site%2Fcontrol-db%2F"));
        let objects = store.objects.lock().unwrap();
        let modified = store.modified.lock().unwrap();
        let entries = objects
            .iter()
            .map(|(path, bytes)| {
                let key = path.strip_prefix(&format!("/{BUCKET}/")).unwrap();
                let modified = modified.get(path).copied().unwrap_or(jiff::Timestamp::UNIX_EPOCH);
                format!(
                    "<Contents><Key>{key}</Key><Size>{}</Size><LastModified>{modified}</LastModified></Contents>",
                    bytes.len()
                )
            })
            .collect::<String>();
        return format!("<ListBucketResult>{entries}<IsTruncated>false</IsTruncated></ListBucketResult>")
            .into_response();
    }

    assert!(path.starts_with(DIRECTORY));
    if req.method() == Method::PUT {
        let digest = req.headers()["x-amz-content-sha256"].clone();
        let bytes = to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap();
        assert_eq!(digest, hex::encode(Sha256::digest(&bytes)));
        store.objects.lock().unwrap().insert(path.clone(), bytes.to_vec());
        store.modified.lock().unwrap().insert(path, jiff::Timestamp::now());
        return StatusCode::OK.into_response();
    }

    let mut objects = store.objects.lock().unwrap();
    if req.method() == Method::DELETE {
        if store.fail_delete.lock().unwrap().as_ref() == Some(&path) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        objects.remove(&path);
        return StatusCode::NO_CONTENT.into_response();
    }
    let Some(bytes) = objects.get(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if req.method() == Method::HEAD {
        if path.ends_with(".sqlite") {
            if let Some(status) = *store.fail_head_sqlite.lock().unwrap() {
                return status.into_response();
            }
        }
        return ([(header::CONTENT_LENGTH, bytes.len().to_string())], Body::empty()).into_response();
    }
    let range = req.headers()[header::RANGE].to_str().unwrap().strip_prefix("bytes=").unwrap();
    let (start, end) = range.split_once('-').unwrap();
    let start: usize = start.parse().unwrap();
    let end: usize = end.parse().unwrap();
    (
        StatusCode::PARTIAL_CONTENT,
        [(header::CONTENT_RANGE, format!("bytes {start}-{end}/{}", bytes.len()))],
        bytes[start..=end].to_vec(),
    )
        .into_response()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn commands_verify_encrypted_backup_bytes_and_restore_in_isolation() {
    let dir = tempfile::tempdir().unwrap();
    stdout(
        cloud(dir.path())
            .env("KRNL_CLOUD_INIT", "1")
            .args(["invite", "create", "fixture@example.test"])
            .output()
            .unwrap(),
    );
    let source = dir.path().join("live.sqlite");
    let conn = krnl_store::open_encrypted_connection(&source, &[2; 32]).unwrap();
    conn.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
         INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                  billing_state, access_state, observed_state, generation, created_at)
         VALUES ('workspace', 'sample', 'owner', 'Test workspace', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, 1);
         INSERT INTO checkout_attempts (id, workspace_id, owner_id, environment, generation,
                                        product_id, quantity, amount, trial_days, created_at, state)
         VALUES ('attempt', 'workspace', 'owner', 'test', 1, 'solo', 1, 1900, 0, 1, 'closed');
         INSERT INTO subscriptions (environment, subscription_id, attempt_id, workspace_id, customer_id, current, state)
         VALUES ('test', 'subscription', 'attempt', 'workspace', 'customer', 1, 'active');
         INSERT INTO resources (workspace_id) VALUES ('workspace');
         INSERT INTO jobs (environment, action, reference, workspace_id, run_after)
         VALUES ('test', 'subscription', 'subscription', 'workspace', 1);",
    )
    .unwrap();
    assert!(source.with_extension("sqlite-wal").exists());

    let store = Arc::new(Store::default());
    let objects = &store.objects;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let state = store.clone();
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().fallback(fake_s3).with_state(state)).await.unwrap();
    });

    let run = |args: &[&str]| {
        cloud(dir.path())
            .env("KRNL_CLOUD_OPS_S3_ENDPOINT", format!("http://{address}"))
            .env("KRNL_CLOUD_OPS_S3_BUCKET", BUCKET)
            .env("KRNL_CLOUD_OPS_S3_ACCESS_KEY_ID", "synthetic-id")
            .env("KRNL_CLOUD_OPS_S3_SECRET_ACCESS_KEY", "synthetic-secret")
            .env("KRNL_CLOUD_OPS_S3_PREFIX", "site")
            .args(args)
            .output()
            .unwrap()
    };
    let json = |args: &[&str]| serde_json::from_str::<Value>(&stdout(run(args))).unwrap();
    let before = json(&["ops-status"]);
    assert!(before["fleet"]["control_db_last_backup_at"].is_null());
    let oldest = format!("{DIRECTORY}1-{}.sqlite", "a".repeat(64));
    // Seed 96 older objects so the next successful backup prunes the oldest pair.
    for timestamp in 1..=96 {
        let key = format!("{DIRECTORY}{timestamp}-{}.sqlite", "a".repeat(64));
        let mut objects = objects.lock().unwrap();
        objects.insert(format!("{key}.verified.json"), vec![]);
        objects.insert(key, vec![]);
    }
    let backup = json(&["ops-backup-control"]);
    let name = backup["object"].as_str().unwrap();
    let key = format!("{DIRECTORY}{name}");
    {
        let state = objects.lock().unwrap();
        assert!(!state.contains_key(&oldest));
        assert!(!state.contains_key(&format!("{oldest}.verified.json")));
        assert_eq!(state.len(), 192);
        let data = &state[&key];
        assert_ne!(&data[..16], b"SQLite format 3\0");
        assert_eq!(hex::encode(Sha256::digest(data)), backup["sha256"]);
        let marker: Value = serde_json::from_slice(&state[&format!("{key}.verified.json")]).unwrap();
        assert_eq!(marker, backup);
    }
    let status = json(&["ops-status"]);
    assert_eq!(status["fleet"]["control_db_last_backup_at"], backup["created_at"]);
    assert!(status["fleet"]["http"].is_null());
    assert_eq!(status["workspaces"][0]["slug"], "sample");

    conn.execute("DELETE FROM jobs", []).unwrap();
    let restored = json(&["ops-restore-drill"]);
    assert_eq!(restored["backup"], backup);
    assert_eq!(restored["integrity"], "ok");
    assert_eq!(
        restored["counts"],
        json!({"accounts": 1, "workspaces": 1, "subscriptions": 1, "resources": 1, "jobs": 1})
    );
    assert_eq!(json(&["ops-restore-drill", name]), restored);
    assert!(error(run(&["ops-restore-drill", "../live.sqlite"])).contains("invalid control database backup name"));
    assert_eq!(conn.query_row("SELECT count(*) FROM jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 0);

    objects.lock().unwrap().get_mut(&key).unwrap()[128] ^= 1;
    assert!(error(run(&["ops-restore-drill"])).contains("SHA-256 mismatch"));

    // Roll the backup clock back relative to all 96 verified markers.
    let later = backup["created_at"].as_i64().unwrap() + 86_400;
    let expired = format!("{DIRECTORY}{later}-{}.sqlite", "a".repeat(64));
    let expired_marker = format!("{expired}.verified.json");
    let old_orphan = format!("{DIRECTORY}19-{}.sqlite", "b".repeat(64));
    let in_flight = format!("{DIRECTORY}20-{}.sqlite", "b".repeat(64));
    store
        .modified
        .lock()
        .unwrap()
        .insert(in_flight.clone(), jiff::Timestamp::from_second(backup["created_at"].as_i64().unwrap()).unwrap());
    {
        let mut objects = objects.lock().unwrap();
        objects.clear();
        for timestamp in later..later + 96 {
            let key = format!("{DIRECTORY}{timestamp}-{}.sqlite", "a".repeat(64));
            objects.insert(format!("{key}.verified.json"), vec![]);
            objects.insert(key, vec![]);
        }
        objects.insert(old_orphan.clone(), vec![]);
        objects.insert(in_flight.clone(), vec![]);
    }
    *store.fail_delete.lock().unwrap() = Some(expired.clone());
    let rollback = json(&["ops-backup-control"]);
    let current = format!("{DIRECTORY}{}", rollback["object"].as_str().unwrap());
    {
        let objects = objects.lock().unwrap();
        assert!(objects.contains_key(&current));
        assert!(objects.contains_key(&format!("{current}.verified.json")));
        assert!(!objects.contains_key(&old_orphan));
        assert!(objects.contains_key(&in_flight));
        assert!(objects.contains_key(&expired));
        assert!(objects.contains_key(&expired_marker));
    }
    *store.fail_delete.lock().unwrap() = None;
    let first_rollback = current;
    let next = json(&["ops-backup-control"]);
    let current = format!("{DIRECTORY}{}", next["object"].as_str().unwrap());
    {
        let objects = objects.lock().unwrap();
        assert!(objects.contains_key(&first_rollback));
        assert!(objects.contains_key(&format!("{first_rollback}.verified.json")));
        assert!(objects.contains_key(&current));
        assert!(objects.contains_key(&format!("{current}.verified.json")));
        assert!(objects.contains_key(&in_flight));
        assert!(!objects.contains_key(&expired));
        assert!(!objects.contains_key(&expired_marker));
        assert_eq!(objects.len(), 193);
    }
    assert!(std::fs::read_dir(dir.path())
        .unwrap()
        .all(|entry| { !entry.unwrap().file_name().to_string_lossy().starts_with("krnl-cloud-ops-") }));

    // Transient 503 on post-marker HEAD fails the backup while preserving the marker.
    objects.lock().unwrap().clear();
    *store.fail_head_sqlite.lock().unwrap() = Some(StatusCode::SERVICE_UNAVAILABLE);
    assert!(error(run(&["ops-backup-control"])).contains("could not confirm"));
    assert_eq!(objects.lock().unwrap().keys().filter(|k| k.ends_with(".verified.json")).count(), 1);

    // Confirmed 404 on post-marker HEAD fails the backup and deletes the dangling marker.
    objects.lock().unwrap().clear();
    *store.fail_head_sqlite.lock().unwrap() = Some(StatusCode::NOT_FOUND);
    assert!(error(run(&["ops-backup-control"])).contains("disappeared"));
    assert_eq!(objects.lock().unwrap().keys().filter(|k| k.ends_with(".verified.json")).count(), 0);
    *store.fail_head_sqlite.lock().unwrap() = None;

    server.abort();
}

#[test]
fn comp_commands_share_the_open_encrypted_database_and_ops_reports_the_end() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| cloud(dir.path()).args(args).output().unwrap();
    assert!(error(run(&["comp", "list"])).contains("no control database"));
    stdout(cloud(dir.path()).env("KRNL_CLOUD_INIT", "1").args(["invite", "list"]).output().unwrap());
    let conn = krnl_store::open_encrypted_connection(&dir.path().join("live.sqlite"), &[2; 32]).unwrap();
    let grant = stdout(run(&["comp", "grant", "--email", "ALex@example.TEST", "--plan", "solo", "--days", "90"]));
    let grant = grant.trim();
    uuid::Uuid::parse_str(grant).unwrap();
    let team =
        stdout(run(&["comp", "grant", "--email", "team@example.test", "--plan", "team", "--seats", "5", "--forever"]));
    let list = stdout(run(&["comp", "list"]));
    assert!(list.contains(&format!("{grant}\talex@example.test\tsolo\t1\t")));
    assert!(list.contains(&format!("{}\tteam@example.test\tteam\t5\tforever", team.trim())));
    assert!(!list.contains(&"02".repeat(32)));
    let (start, end): (i64, i64) = conn
        .query_row("SELECT created_at, ends_at FROM comp_grants WHERE id=?1", [grant], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(end - start, 90 * 86400);
    conn.execute_batch(
        "INSERT INTO billing_installation VALUES (1, 'live');
         INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
         INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
             billing_state, access_state, observed_state, generation, created_at, billing_access_until)
         SELECT 'workspace','hello','owner','Hello',plan,seats,'sin','comp','active','ready',1,created_at,ends_at
          FROM comp_grants WHERE plan='solo';
         UPDATE comp_grants SET workspace_id='workspace', accepted_at=created_at, terms_version=1, privacy_version=1
          WHERE plan='solo';
         INSERT INTO resources (workspace_id,provision_step,provision_generation) VALUES ('workspace','complete',1);",
    )
    .unwrap();
    let output = run(&["ops-status"]);
    // Nothing is serving here, so it answers from the database and says what is missing.
    assert!(String::from_utf8_lossy(&output.stderr).contains("disk use and the alerts that need them are missing"));
    let status: Value = serde_json::from_str(&stdout(output)).unwrap();
    assert_eq!(status["live"], false);
    assert_eq!(status["fleet"]["comp"], 1);
    assert_eq!(status["workspaces"][0]["comp_ends_at"], end);
    assert!(!status.to_string().contains("alex@example.test"));
    stdout(run(&["comp", "revoke", grant]));
    stdout(run(&["comp", "revoke", grant]));
    stdout(run(&["comp", "revoke", team.trim()]));
    assert_eq!(stdout(run(&["comp", "list"])).matches("revoked").count(), 2);
    assert_eq!(
        conn.query_row("SELECT count(*) FROM jobs WHERE action='suspend' AND environment='live'", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let status: Value = serde_json::from_str(&stdout(run(&["ops-status"]))).unwrap();
    assert_eq!(status["fleet"]["comp"], 0);
    assert_eq!(status["fleet"]["suspended"], 1);
    assert_eq!(status["fleet"]["open_trials"], serde_json::json!({"open": 0, "started_today": 0}));
    // One is running. It and one that has closed started today. The times are far off, so midnight cannot matter.
    conn.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('second', 'second', 1);
         INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
             billing_state, access_state, observed_state, generation, created_at, billing_access_until)
         VALUES ('trial','trial','owner','Trial','solo',1,'sin','open_trial','active','ready',1,1,4102444800),
                ('over','over','second','Over','solo',1,'sin','open_trial_ended','suspended','ready',1,1,1);
         INSERT INTO open_trials VALUES ('owner','alex@example.test','trial',4102444800,1,1),
                                        ('second','sam@example.test','over',4102444800,1,1);",
    )
    .unwrap();
    let status: Value = serde_json::from_str(&stdout(run(&["ops-status"]))).unwrap();
    assert_eq!(status["fleet"]["open_trials"], serde_json::json!({"open": 1, "started_today": 2}));
    assert!(!status.to_string().contains("example.test"));
}

#[test]
fn review_commands_use_the_live_database_and_preserve_other_reviews_and_leases() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| cloud(dir.path()).args(args).output().unwrap();
    let id = "00000000-0000-0000-0000-000000000001";
    let other = "00000000-0000-0000-0000-000000000002";
    error(run(&["ops-review", "list"]));
    error(run(&["ops-review", "retry", id]));
    assert!(!dir.path().join("live.sqlite").exists());
    stdout(
        cloud(dir.path())
            .env("KRNL_CLOUD_INIT", "1")
            .args(["invite", "create", "fixture@example.test"])
            .output()
            .unwrap(),
    );
    let conn = krnl_store::open_encrypted_connection(&dir.path().join("live.sqlite"), &[2; 32]).unwrap();
    conn.execute_batch(
        "INSERT INTO billing_installation VALUES(1, 'live');
         INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);",
    )
    .unwrap();
    for workspace in [id, other] {
        conn.execute(
            "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state, access_state,
                                     observed_state, generation, created_at, billing_access_until)
             VALUES (?1, 'owner', 'Test', 'solo', 1, 'sin', 'paid', 'active', 'absent', 3, 1, 9223372036854775807)",
            [workspace],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (workspace_id, provision_step, provision_generation)
                      VALUES (?1, 'volume', 3)",
            [workspace],
        )
        .unwrap();
    }
    conn.execute("UPDATE resources SET provision_review='check volume' WHERE workspace_id=?1", [id]).unwrap();
    conn.execute("UPDATE resources SET lifecycle_review='check backup' WHERE workspace_id=?1", [other]).unwrap();
    let read = |args: &[&str]| serde_json::from_str::<Value>(&stdout(run(args))).unwrap();
    for rows in [read(&["ops-review", "list"]), read(&["ops-status"])["workspaces"].clone()] {
        assert_eq!(rows[0]["workspace_id"], id);
        assert_eq!(rows[0]["provision_review"], "check volume");
        assert_eq!(rows[1]["lifecycle_review"], "check backup");
    }
    error(run(&["ops-review", "retry", other]));
    error(run(&["ops-review", "retry", "invalid"]));
    conn.execute(
        "INSERT INTO jobs(environment, action, reference, workspace_id, generation, run_after, lease_until)
                  VALUES ('live','provision',?1,?1,3,9223372036854775807,9223372036854775807)",
        [id],
    )
    .unwrap();
    error(run(&["ops-review", "retry", id]));
    conn.execute("UPDATE jobs SET lease_until = NULL", []).unwrap();
    assert_eq!(read(&["ops-review", "retry", id])["provision_step"], "volume");
    error(run(&["ops-review", "retry", id]));
    assert_eq!(
        read(&["ops-review", "list"]),
        json!([{
            "workspace_id": other, "provision_step":"volume", "provision_review":null, "lifecycle_review":"check backup"
        }])
    );
    assert_eq!(
        conn.query_row(
            "SELECT count(*) FROM provision_retry_audit a JOIN jobs j ON j.id = a.job_id
         WHERE j.environment='live' AND j.generation = 3 AND j.workspace_id=?1 AND j.run_after = a.occurred_at
           AND a.reason='check volume' AND a.workspace_id=j.workspace_id AND j.lease_until IS NULL",
            [id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

#[test]
fn upgrade_inventory_and_dry_run_only_read_control_records() {
    let dir = tempfile::tempdir().unwrap();
    stdout(
        cloud(dir.path())
            .env("KRNL_CLOUD_INIT", "1")
            .args(["invite", "create", "fixture@example.test"])
            .output()
            .unwrap(),
    );
    let conn = krnl_store::open_encrypted_connection(&dir.path().join("live.sqlite"), &[2; 32]).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let digest = format!("sha256:{}", "a".repeat(64));
    conn.execute_batch(&format!(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
         INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
             billing_state, access_state, observed_state, generation, created_at, billing_access_until)
         VALUES ('{id}', 'sample', 'owner', 'Sample', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, 1, 9999999999);
         INSERT INTO resources (workspace_id, provision_generation, provision_step, upstream_addr, flycast_ip, installed_image_digest)
         VALUES ('{id}',1,'complete','[fdaa:0:1::3]:80','fdaa:0:1::3','{digest}');"
    )).unwrap();
    let run = |args: &[&str], target: &str| {
        cloud(dir.path())
            .env("KRNL_CLOUD_FLY_IMAGE_DIGEST", format!("registry.fly.io/krnl-cloud-core@{target}"))
            .arg("ops-upgrade")
            .args(args)
            .output()
            .unwrap()
    };
    let other = format!("sha256:{}", "b".repeat(64));
    for target in [&digest, &other] {
        let list: Value = serde_json::from_str(&stdout(run(&["--list"], target))).unwrap();
        assert_eq!(list[0]["workspace_id"], id);
        assert_eq!(list[0]["installed_image_digest"], digest);
        assert_eq!(list[0]["differs"], target != &digest);
    }
    let dry = stdout(run(&[&id, "--dry-run", "--commit", &"a".repeat(40), "--allow-downgrade"], &other));
    assert!(dry.contains(&other));
    let failure = error(run(&[&id, "--to", "do-not-echo"], &other));
    assert!(!failure.contains("do-not-echo"));
    assert_eq!(conn.query_row("SELECT count(*) FROM image_upgrade_audit", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}
