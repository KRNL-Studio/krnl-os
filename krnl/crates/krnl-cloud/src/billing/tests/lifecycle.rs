use axum::http::Request as HttpRequest;
use krnl_api::hosted::provisioning;
use krnl_api::storage_s3::{S3Config, MULTIPART_THRESHOLD, PART_BYTES};
use krnl_store::Store;
use sha2::{Digest, Sha256};

use super::*;
use crate::providers::secrets::{KeyEscrow, WorkspaceSecrets};
use crate::providers::tests::{Escrow, ProvisioningCloud, WORKSPACE};
use crate::providers::{r2::CredentialEscrow, Resource};
use crate::provisioning::sleep::tests::Clock;
use crate::provisioning::tests::Fixture as ProvisioningFixture;

mod sleep;

const OWNER: &str = "owner_alice";
const ATTACHMENT: &[u8] = b"workspace attachment";
const ATTACHMENT_KEY: &str = "workspace-attachment";

#[derive(Default)]
pub(crate) struct Objects {
    pub(crate) objects: HashMap<String, Vec<u8>>,
    multipart: Option<String>,
    pause_download: Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>,
}

pub(crate) async fn s3(State(storage): State<Arc<Mutex<Objects>>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    assert!(parts.headers[header::AUTHORIZATION].to_str().unwrap().starts_with("AWS4-HMAC-SHA256 "));
    let key = parts.uri.path().trim_start_matches('/').split_once('/').map_or("", |(_, key)| key).to_owned();
    let query: HashMap<_, _> = url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()).collect();
    let body = to_bytes(body, 16 * 1024 * 1024).await.unwrap();
    if parts.method == Method::GET && key.contains("/exports/") && parts.headers.contains_key(header::RANGE) {
        let pause = storage.lock().unwrap().pause_download.take();
        if let Some((started, release)) = pause {
            started.send(()).unwrap();
            let _ = release.await;
        }
    }
    let mut storage = storage.lock().unwrap();
    let prefix = query.get("prefix").map_or("", |p| p.as_ref());
    match parts.method {
        Method::PUT => {
            storage.objects.insert(key, body.to_vec());
            StatusCode::OK.into_response()
        }
        Method::DELETE if query.contains_key("uploadId") => {
            assert_eq!(storage.multipart.take().as_deref(), Some(key.as_str()));
            StatusCode::NO_CONTENT.into_response()
        }
        Method::DELETE => {
            storage.objects.remove(&key);
            StatusCode::NO_CONTENT.into_response()
        }
        Method::GET if query.contains_key("uploads") => {
            let upload =
                storage.multipart.as_ref().filter(|key| key.starts_with(prefix)).map_or_else(String::new, |key| {
                    format!("<Upload><Key>{key}</Key><UploadId>test-upload</UploadId></Upload>")
                });
            format!(r#"<?xml version="1.0"?><ListMultipartUploadsResult>{upload}</ListMultipartUploadsResult>"#)
                .into_response()
        }
        Method::GET if query.contains_key("list-type") => {
            let entries = storage
                .objects
                .iter()
                .filter(|(key, _)| key.starts_with(prefix))
                .map(|(key, value)| format!("<Contents><Key>{key}</Key><Size>{}</Size></Contents>", value.len()))
                .collect::<String>();
            format!("<ListBucketResult>{entries}</ListBucketResult>").into_response()
        }
        Method::HEAD => storage.objects.get(&key).map_or_else(
            || StatusCode::NOT_FOUND.into_response(),
            |value| ([(header::CONTENT_LENGTH, value.len().to_string())], "").into_response(),
        ),
        Method::GET => {
            let Some(value) = storage.objects.get(&key) else { return StatusCode::NOT_FOUND.into_response() };
            let Some(range) = parts.headers.get(header::RANGE) else {
                return value.clone().into_response();
            };
            let range = range.to_str().unwrap().strip_prefix("bytes=").unwrap();
            let (start, end) = range.split_once('-').unwrap();
            let (start, end) = (start.parse::<usize>().unwrap(), end.parse::<usize>().unwrap());
            (
                StatusCode::PARTIAL_CONTENT,
                [
                    (header::CONTENT_RANGE, format!("bytes {start}-{end}/{}", value.len())),
                    (header::CONTENT_LENGTH, (end - start + 1).to_string()),
                ],
                value[start..=end].to_vec(),
            )
                .into_response()
        }
        _ => panic!("unexpected S3 request"),
    }
}

struct Workspace {
    _dir: tempfile::TempDir,
    _s3: Server,
    core: Arc<krnl_api::App>,
    objects: Arc<Mutex<Objects>>,
    cloud: ProvisioningCloud,
    escrow: Arc<Escrow>,
    dashboard: Fixture,
    /// What time the sleep worker has (provisioning/sleep.rs).
    clock: Clock,
    owner: (String, String),
    id: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Opened {
    Card,
    Comp,
    Trial,
}

impl Workspace {
    async fn new() -> Self {
        Self::setup(Opened::Card).await
    }

    async fn setup(opened: Opened) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let id = WORKSPACE.to_string();
        let objects = Arc::new(Mutex::new(Objects::default()));
        let storage = Server::start(Router::new().fallback(s3).with_state(objects.clone())).await;
        let endpoint: Url = format!("http://{}/", storage.address).parse().unwrap();
        let cloud = ProvisioningCloud::new();
        cloud.use_storage(endpoint.clone());
        let escrow = Arc::new(Escrow::default());
        let keys = escrow
            .load_or_store(
                WORKSPACE,
                WorkspaceSecrets::from_escrow(
                    zeroize::Zeroizing::new([27; 32]),
                    zeroize::Zeroizing::new("ab".repeat(32)),
                ),
            )
            .await
            .unwrap();
        let store = Store::open(&dir.path().join("live.db"), keys.db_key()).unwrap();
        provisioning::bind_workspace(&store, Some(WORKSPACE), true).unwrap();
        store.write(|w| {
            let c = w.conn();
            c.execute("INSERT INTO docs (id, created, doc) VALUES ('test-doc', 1, '{\"title\":\"portable title\"}')", [])?;
            c.execute("INSERT INTO _storage (id, created, doc) VALUES ('test-file', 1, ?1)",
                [json!({"key": ATTACHMENT_KEY, "size": ATTACHMENT.len(), "store": "postgres"}).to_string()])?;
            c.execute("INSERT INTO fileChunks VALUES (?1, 0, ?2)", params![ATTACHMENT_KEY, ATTACHMENT])?;
            c.execute_batch(
                "CREATE TABLE browserSessions (id_hash TEXT PRIMARY KEY, caller TEXT NOT NULL, seen INTEGER NOT NULL,
                    ends INTEGER, refresh TEXT, sid TEXT, access_until INTEGER) WITHOUT ROWID;
                 INSERT INTO browserSessions (id_hash, caller, seen) VALUES ('synthetic browser token', '{}', 0);
                 CREATE TABLE browserSessionKey (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
                 INSERT INTO browserSessionKey VALUES (1, 'synthetic browser key');
                 INSERT INTO apiKeys (id, created, doc) VALUES ('test-device', 1, '{\"tokenHash\":\"synthetic-device\"}');
                 INSERT INTO mcpGrants (id, created, doc) VALUES ('test-grant', 1, '{}');
                 INSERT INTO productCredentials (integration, ownerId, productId, origin, credential, tokenId, legacy)
                    VALUES ('fixture', 'test-workspace', 'workspace', 'https://example.test', 'synthetic credential', NULL, 1);",
            )?;
            Ok(())
        }).unwrap();
        let mut core = krnl_api::App::new(
            store,
            krnl_api::Identity { token_identifier: "local|fixture".into(), name: String::new(), email: String::new() },
            None,
        );
        core.install_remote_auth(
            krnl_api::remote_auth::RemoteAuth::tokens(
                r#"[{"id":"fixture","token":"synthetic-fixture-workspace-user-token","admin":false}]"#,
                Some(keys.admin_token()),
            )
            .unwrap(),
        );
        core.set_provisioned_workspace(Some(WORKSPACE));
        core.allow_shared_export_scratch_for_test();
        core.install_maintenance(*keys.db_key()).unwrap();
        core.install_blob_store(S3Config {
            endpoint,
            bucket: format!("krnl-ws-{}", WORKSPACE.simple()),
            prefix: format!("workspaces/{WORKSPACE}"),
            access_key_id: "fixture".into(),
            secret_access_key: "synthetic fixture key".into(),
            region: "auto".into(),
            multipart_threshold: MULTIPART_THRESHOLD,
            part_bytes: PART_BYTES,
            legacy_bucket: None,
        });
        if opened != Opened::Card {
            core.install_backups(krnl_api::backup::BackupConfig::new(Duration::from_secs(3600), 4).unwrap()).unwrap();
        }
        let core = Arc::new(core);
        let mut worker = ProvisioningFixture::worker(&cloud, &escrow, false, Some(krnl_api::router(core.clone())));
        let clock = Clock::at(now());
        clock.wind(&mut worker, &cloud);
        let dashboard = Fixture::with_worker(Some(Arc::new(worker))).await;
        let owner = dashboard.owner(OWNER);
        dashboard
            .conn(|c| c.execute("UPDATE accounts SET workos_subject = 'user_owner' WHERE id = ?1", [OWNER]).unwrap());
        dashboard.reserve_with_id(OWNER, "solo", 1, &id, "hello");
        dashboard.conn(|c| c.execute("UPDATE workspaces SET display_name = 'Hello'", []).unwrap());
        let at = if opened == Opened::Comp {
            let grant = dashboard.grant(OWNER, 1, Some(dashboard.since + 90 * DAY));
            assert_eq!(dashboard.start_comp(&owner, &id, &grant, "1").await, StatusCode::SEE_OTHER);
            dashboard.count("SELECT accepted_at FROM comp_grants")
        } else if opened == Opened::Trial {
            dashboard.begin_trial(OWNER, &id, dashboard.since);
            dashboard.since
        } else {
            assert_eq!(dashboard.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
            dashboard.activate(0, "sub_first", "cus_alice", dashboard.since);
            dashboard.fake.lock().unwrap().payments.get_mut("pay_initial_0").unwrap()["invoice_id"] =
                json!("inv_initial");
            assert_eq!(
                dashboard
                    .event(
                        "msg_active",
                        "subscription.active",
                        dashboard.since,
                        json!({"subscription_id": "sub_first"})
                    )
                    .await,
                StatusCode::NO_CONTENT
            );
            dashboard.last_delivery()
        };
        let workspace = Self { _dir: dir, _s3: storage, core, objects, cloud, escrow, dashboard, clock, owner, id };
        workspace.drain(at).await;
        assert_eq!(workspace.dashboard.count("SELECT count(*) FROM resources WHERE provision_step = 'complete'"), 1);
        workspace
    }

    async fn tick(&self, at: i64) -> bool {
        let state = &self.dashboard.state;
        queue::tick(
            &state.db,
            state.billing.as_deref().unwrap(),
            state.provisioning.as_deref(),
            &state.gateway,
            move || at,
        )
        .await
        .unwrap()
    }

    async fn drain(&self, at: i64) {
        for _ in 0..40 {
            if !self.tick(at).await {
                return;
            }
        }
        panic!("lifecycle jobs did not drain");
    }

    async fn request(
        &self,
        owner: &(String, String),
        method: Method,
        action: &str,
        body: Value,
        host: &str,
    ) -> Response {
        self.dashboard
            .app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method(method)
                    .uri(format!("/workspaces/{}/{action}", self.id))
                    .header(header::HOST, host)
                    .header(header::COOKIE, &owner.0)
                    .header(header::ORIGIN, ORIGIN)
                    .header("x-csrf-token", &owner.1)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap()
    }
}

async fn json_body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 16 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn owner_downloads_and_imports_an_encrypted_export_then_it_expires() {
    let f = Workspace::new().await;
    let other = f.dashboard.owner("owner_other");
    for (owner, host, expected) in [
        (&f.owner, "hello.krnlcloud.test", StatusCode::NOT_FOUND),
        (&other, HOST, StatusCode::NOT_FOUND),
        (&(f.owner.0.clone(), "bad-csrf".into()), HOST, StatusCode::FORBIDDEN),
    ] {
        assert_eq!(f.request(owner, Method::POST, "export", Value::Null, host).await.status(), expected);
    }
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let export = json_body(response).await["export_id"].as_str().unwrap().to_owned();
    let path = format!("exports/{export}");
    let download = format!("{path}/download");
    assert_eq!(json_body(f.request(&f.owner, Method::GET, &path, Value::Null, HOST).await).await["status"], "pending");
    let state = &f.dashboard.state;
    let at = now();
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || at).await.unwrap());
    let response = f.request(&f.owner, Method::GET, &path, Value::Null, HOST).await;
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let ready = json_body(response).await;
    assert_eq!(ready["status"], "ready");
    assert_eq!(ready["download_url"], format!("/workspaces/{}/{download}", f.id));
    assert_eq!(f.dashboard.count("SELECT count(*) FROM email_outbox WHERE kind = 'export_ready'"), 1);
    assert_eq!(f.dashboard.count("SELECT length(encrypted_unlock_key) FROM workspace_exports"), 60);
    for column in ["provision_review", "lifecycle_review"] {
        f.dashboard
            .conn(|conn| conn.execute(&format!("UPDATE resources SET {column}='ownership review'"), []).unwrap());
        assert_eq!(f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await.status(), StatusCode::CONFLICT);
        for action in [&path, &download] {
            assert_eq!(
                f.request(&f.owner, Method::GET, action, Value::Null, HOST).await.status(),
                StatusCode::NOT_FOUND
            );
        }
        f.dashboard.conn(|conn| conn.execute(&format!("UPDATE resources SET {column}=NULL"), []).unwrap());
    }
    for action in [&path, &download] {
        assert_eq!(f.request(&other, Method::GET, action, Value::Null, HOST).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            f.request(&f.owner, Method::GET, action, Value::Null, "hello.krnlcloud.test").await.status(),
            StatusCode::NOT_FOUND
        );
    }
    let response = f.request(&f.owner, Method::GET, &download, Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::OK);
    let archive = to_bytes(response.into_body(), 16 * 1024 * 1024).await.unwrap();
    assert_eq!(ready["bytes"], archive.len());
    assert_eq!(ready["sha256"], hex::encode(Sha256::digest(&archive)));
    assert!(!archive.windows(8).any(|bytes| bytes == b"KRNLSNAP"));
    let path_on_disk = f._dir.path().join("export.krnl");
    let restored = f._dir.path().join("restored.db");
    std::fs::write(&path_on_disk, archive).unwrap();
    let key: [u8; 32] = hex::decode(ready["unlock_key_hex"].as_str().unwrap()).unwrap().try_into().unwrap();
    assert!(krnl_api::snapshot::import(&path_on_disk, &restored, &[1; 32], Default::default()).is_err());
    krnl_api::snapshot::import(
        &path_on_disk,
        &restored,
        &[1; 32],
        krnl_api::snapshot::ImportOptions { snapshot_key: Some(&key), ..Default::default() },
    )
    .unwrap();
    let store = Store::open(&restored, &[1; 32]).unwrap();
    store
        .read(|r| {
            let c = r.conn();
            assert_eq!(
                c.query_row("SELECT doc ->> '$.title' FROM docs", [], |r| r.get::<_, String>(0))?,
                "portable title"
            );
            assert_eq!(
                c.query_row("SELECT bytes FROM fileChunks WHERE id = ?1", [ATTACHMENT_KEY], |r| r
                    .get::<_, Vec<u8>>(0))?,
                ATTACHMENT
            );
            for table in ["apiKeys", "mcpGrants", "productCredentials", "databaseFormPublications", "deviceSignIns"] {
                assert_eq!(c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_, i64>(0))?, 0);
            }
            assert_eq!(
                c.query_row("SELECT count(*) FROM sqlite_schema WHERE name LIKE 'browserSession%'", [], |r| r
                    .get::<_, i64>(0))?,
                0
            );
            provisioning::bind_workspace(&store, None, false)?;
            Ok(())
        })
        .unwrap();
    // HTTP expiry is enforced before the worker's cleanup runs.
    f.dashboard.conn(|c| c.execute("UPDATE workspace_exports SET expires_at = ?1", [at]).unwrap());
    for action in [&path, &download] {
        assert_eq!(f.request(&f.owner, Method::GET, action, Value::Null, HOST).await.status(), StatusCode::GONE);
    }
    let expiry = ready["expires_at"].as_i64().unwrap();
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || expiry)
        .await
        .unwrap());
    assert!(f.objects.lock().unwrap().objects.is_empty());
    assert_eq!(
        f.dashboard
            .count("SELECT count(*) FROM workspace_exports WHERE state = 'expired' AND encrypted_unlock_key IS NULL"),
        1
    );
}

#[tokio::test]
async fn confirmed_deletion_revokes_access_and_resumes_from_the_durable_journal() {
    use http_body_util::BodyExt as _;
    let f = Workspace::new().await;
    let deletion = json!({"confirm_slug": "hello"});
    let response = f.request(&f.owner, Method::POST, "delete", deletion.clone(), HOST).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(json_body(response).await["error"], "reauth_required");
    let csrf_error = (f.owner.0.clone(), "bad-csrf".into());
    assert_eq!(
        f.request(&csrf_error, Method::POST, "delete", deletion.clone(), HOST).await.status(),
        StatusCode::FORBIDDEN
    );
    let at = now();
    f.dashboard.conn(|c| c.execute("UPDATE dashboard_sessions SET authenticated_at = ?1", [at - 301]).unwrap());
    assert_eq!(
        f.request(&f.owner, Method::POST, "delete", deletion.clone(), HOST).await.status(),
        StatusCode::FORBIDDEN
    );
    f.dashboard.conn(|c| c.execute("UPDATE dashboard_sessions SET authenticated_at = ?1", [at]).unwrap());
    assert_eq!(
        f.request(&f.owner, Method::POST, "delete", json!({"confirm_slug": "Hello"}), HOST).await.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        f.request(&f.owner, Method::POST, "delete", deletion.clone(), "hello.krnlcloud.test").await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    f.objects.lock().unwrap().objects.extend([
        (format!("workspaces/{}/backups/old.krnl", f.id), vec![1]),
        (format!("workspaces/{}/exports/old.krnl", f.id), vec![2]),
        ("outside-normal-prefix".into(), vec![3]),
    ]);
    f.objects.lock().unwrap().multipart = Some(format!("workspaces/{}/uploading", f.id));
    f.cloud.lose_volume_delete_response();
    let stream_core = Server::start(
        Router::new().route("/probe-upload", axum::routing::post(|req| echo_upload(req, Arc::new(Notify::new())))),
    )
    .await;
    let gateway = Server::start(f.dashboard.app.clone()).await;
    f.dashboard
        .conn(|c| c.execute("UPDATE resources SET upstream_addr = ?1", [stream_core.address.to_string()]).unwrap());
    let (mut stream, _upload) = open_stream(&gateway, "hello.krnlcloud.test").await;
    let response = f.request(&f.owner, Method::POST, "delete", deletion.clone(), HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let frame = timeout(Duration::from_secs(2), stream.frame()).await.expect("deletion left the stream open");
    assert!(frame.is_none_or(|frame| frame.is_err()));
    let started = json_body(response).await;
    assert_eq!(started["status"], "deleting");
    assert_eq!(f.dashboard.workspace(&f.id).1, "deleting");
    assert_eq!(f.dashboard.count("SELECT deletion_started FROM jobs WHERE action = 'delete'"), 1);
    assert_eq!(f.dashboard.count("SELECT generation FROM workspaces"), 2);
    assert!(f.dashboard.conn(|c| crate::gateway::test_route(c, "hello").unwrap()).is_none());
    let requested = started["recovery_deadline"].as_i64().unwrap();
    f.drain(requested).await;
    assert_eq!(f.dashboard.fake.lock().unwrap().subscriptions["sub_first"]["status"], "cancelled");
    assert_eq!(f.cloud.deletions(), [Resource::Machine, Resource::Volume]);
    let reopened = crate::db::ControlDb::open(&f.dashboard.dir.path().join("billing.db"), &[0x12; 32]).unwrap();
    reopened
        .with_connection(|c| {
            let journal: (Option<i64>, Option<i64>, Option<i64>) = c.query_row(
                "SELECT billing_cancelled_at, machine_deleted_at, volume_deleted_at FROM deletion_journal",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(journal, (Some(requested), Some(requested), None));
            Ok(())
        })
        .unwrap();
    f.drain(requested + 15).await;
    assert_eq!(
        f.cloud.deletions(),
        [
            Resource::Machine,
            Resource::Volume,
            Resource::Flycast,
            Resource::App,
            Resource::Bucket,
            Resource::BucketToken
        ]
    );
    assert!(f.objects.lock().unwrap().objects.is_empty());
    assert!(f.objects.lock().unwrap().multipart.is_none());
    assert!(KeyEscrow::load(&*f.escrow, WORKSPACE).await.unwrap().is_none());
    assert!(CredentialEscrow::load(&*f.escrow, WORKSPACE).await.unwrap().is_none());
    assert_eq!(
        f.dashboard.count(
            "SELECT count(*) FROM deletion_journal WHERE reason = 'owner_requested' AND requested_by = 'owner_alice'
         AND volume_deleted_at IS NOT NULL AND app_deleted_at IS NOT NULL AND r2_objects_deleted_at IS NOT NULL
         AND r2_bucket_deleted_at IS NOT NULL AND r2_token_deleted_at IS NOT NULL AND escrow_deleted_at IS NOT NULL
         AND tombstone_recorded_at = completed_at AND physical_expiry_at > completed_at"
        ),
        1
    );
    assert_eq!(f.dashboard.count("SELECT count(*) FROM billing_payments WHERE invoice_id = 'inv_initial'"), 1);
    assert_eq!(f.dashboard.count("SELECT count(*) FROM resources"), 0);
    assert_eq!(f.dashboard.workspace(&f.id).1, "deleted");
    assert_eq!(f.dashboard.workspace(&f.id).2, "deleted");
    assert_eq!(f.request(&f.owner, Method::POST, "delete", deletion, HOST).await.status(), StatusCode::OK);

    f.dashboard.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("active");
    f.dashboard.renewal("sub_first", "pay_late", requested + 15, "succeeded");
    assert_eq!(
        f.dashboard.event("msg_late", "payment.succeeded", requested + 15, json!({"payment_id":"pay_late"})).await,
        StatusCode::NO_CONTENT
    );
    f.drain(requested + 15).await;
    let state = &f.dashboard.state;
    state
        .db
        .with_connection(|c| {
            let tx = c.transaction()?;
            crate::lifecycle::request_resume(&tx, "test", &f.id, 3, requested + 15)?;
            tx.commit()?;
            assert!(c.execute("UPDATE workspaces SET access_state = 'active'", []).is_err());
            let cookie = f.owner.0.split_once('=').unwrap().1;
            let digest = crate::keyed_hash(&state.session_key, cookie.as_bytes());
            let invite = [5u8; 32];
            c.execute(
                "INSERT INTO workspace_invites VALUES ('invite', ?1, 'owner_alice@example.test', ?2, ?3, NULL, NULL)",
                params![invite, requested, requested + 3600],
            )?;
            let reserve = crate::db::reserve_workspace(
                c,
                digest,
                crate::db::InviteSource::Provided(invite),
                crate::db::Admission::Invite,
                crate::db::NewWorkspace {
                    display_name: "Reused".into(),
                    slug: "hello".into(),
                    plan: crate::db::Plan::Solo,
                    seats: 1,
                },
                None,
                || requested,
            )?;
            assert!(matches!(reserve, crate::db::Reservation::Taken));
            Ok(())
        })
        .unwrap();
    assert_eq!(f.dashboard.count("SELECT count(*) FROM jobs WHERE action = 'resume'"), 0);
    assert_eq!(f.dashboard.workspace(&f.id).1, "deleted");
}

#[tokio::test]
async fn retention_expiry_sweeps_at_the_deadline_and_defers_paid_recovery() {
    let f = Workspace::new().await;
    let deadline = f.dashboard.since + 120;
    let db = &f.dashboard.state.db;
    db.with_connection(|c| {
        c.execute(
            "UPDATE workspaces SET access_state = 'suspended', retention_deadline = ?1, billing_access_until = ?2",
            params![deadline, deadline - 1],
        )?;
        c.execute(
            "UPDATE resources SET lifecycle_step = 'suspended', last_verified_backup = 'final', last_verified_backup_at = ?1",
            [deadline - 1],
        )?;
        assert!(crate::lifecycle::removal::sweep(c, "test", deadline - 1)?.is_none());
        c.execute("UPDATE workspaces SET billing_access_until = ?1", [deadline + 1])?;
        assert!(crate::lifecycle::removal::sweep(c, "test", deadline)?.is_none());
        c.execute("UPDATE workspaces SET billing_access_until = ?1, retention_billing_verified_at = ?1", [deadline])?;
        // Isolate the payment event from checkout and subscription polling in the fixture.
        c.execute("UPDATE jobs SET run_after = ?1", [deadline + 1])?;
        queue::enqueue(c, "test", "webhook", "payment-recovery", None, deadline)?;
        assert!(crate::lifecycle::removal::sweep(c, "test", deadline)?.is_none());
        c.execute("DELETE FROM jobs WHERE reference = 'payment-recovery'", [])?;
        assert_eq!(crate::lifecycle::removal::sweep(c, "test", deadline)?.as_deref(), Some(f.id.as_str()));
        assert!(crate::lifecycle::removal::sweep(c, "test", deadline)?.is_none());
        Ok(())
    })
    .unwrap();
    assert_eq!(f.dashboard.count("SELECT count(*) FROM jobs WHERE action = 'purge' AND deletion_started = 1"), 1);
    f.drain(deadline).await;
    assert_eq!(f.dashboard.count(
        "SELECT count(*) FROM deletion_journal WHERE requested_by IS NULL AND reason = 'retention_expired' AND completed_at IS NOT NULL"
    ), 1);
}

#[tokio::test]
async fn retained_export_uses_the_final_backup_even_if_the_core_is_unreachable() {
    let f = Workspace::new().await;
    let core = f.core.clone();
    let backup = tokio::task::spawn_blocking(move || {
        let config = krnl_api::backup::BackupConfig::new(Duration::from_secs(3600), 4).unwrap();
        krnl_api::backup::backup_once(&core, &config)
    })
    .await
    .unwrap()
    .unwrap();
    let at = now();
    f.dashboard.conn(|c| {
        c.execute("UPDATE workspaces SET access_state = 'suspended', retention_deadline = ?1", [at + DAY]).unwrap();
        c.execute(
            "UPDATE resources SET lifecycle_step = 'suspended', last_verified_backup = ?1, upstream_addr = NULL",
            [&backup.object],
        )
        .unwrap();
    });
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let id = json_body(response).await["export_id"].as_str().unwrap().to_owned();
    let state = &f.dashboard.state;
    let tick = now();
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || tick).await.unwrap());
    let response = f.request(&f.owner, Method::GET, &format!("exports/{id}"), Value::Null, HOST).await;
    assert_eq!(json_body(response).await["status"], "ready");
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");

    f.dashboard.conn(|c| c.execute("UPDATE resources SET lifecycle_review = 'ownership review'", []).unwrap());
    assert_eq!(f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await.status(), StatusCode::CONFLICT);
    for path in [format!("exports/{id}"), format!("exports/{id}/download")] {
        assert_eq!(f.request(&f.owner, Method::GET, &path, Value::Null, HOST).await.status(), StatusCode::NOT_FOUND);
    }
}

async fn confirm_delete(f: &Fixture, id: &str, owner: &(String, String), slug: &str) -> Response {
    f.conn(|c| c.execute("UPDATE dashboard_sessions SET authenticated_at = ?1", [now()]).unwrap());
    f.app
        .clone()
        .oneshot(
            Request::post(format!("/workspaces/{id}/delete"))
                .header(header::HOST, HOST)
                .header(header::ORIGIN, ORIGIN)
                .header(header::COOKIE, &owner.0)
                .header("x-csrf-token", &owner.1)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"confirm_slug": slug}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn confirmed_deletion_revokes_an_open_stream_with_provisioning_disabled() {
    use http_body_util::BodyExt as _;

    let f = Fixture::new().await;
    assert!(f.state.provisioning.is_none());
    let owner = f.owner(OWNER);
    let id = WORKSPACE.to_string();
    f.reserve_with_id(OWNER, "solo", 1, &id, "hello");
    let core = Server::start(
        Router::new().route("/probe-upload", axum::routing::post(|req| echo_upload(req, Arc::new(Notify::new())))),
    )
    .await;
    f.conn(|c| {
        c.execute(
            "UPDATE workspaces SET slug = 'hello', access_state = 'active', observed_state = 'ready',
             billing_access_until = ?1",
            [f.since + DAY],
        )
        .unwrap();
        c.execute(
            "INSERT INTO resources (workspace_id, provision_step, provision_generation, upstream_addr)
             VALUES (?1, 'complete', 1, ?2)",
            params![id, core.address.to_string()],
        )
        .unwrap();
    });
    let gateway = Server::start(f.app.clone()).await;
    let (mut stream, _upload) = open_stream(&gateway, "hello.krnlcloud.test").await;
    assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
    let frame = timeout(Duration::from_secs(2), stream.frame()).await.expect("deletion left the stream open");
    assert!(frame.is_none_or(|frame| frame.is_err()));
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal"), 1);
    assert_eq!(f.count("SELECT generation FROM workspaces"), 2);
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action = 'delete' AND environment = 'test'"), 1);
}

#[tokio::test]
async fn a_renewal_lookup_timeout_cannot_trigger_purge_and_recovery_reopens_the_workspace() {
    let f = Workspace::new().await;
    let deadline = f.dashboard.since + 120;
    f.dashboard.conn(|c| {
        c.execute(
            "UPDATE workspaces SET access_state = 'suspended', retention_deadline = ?1, billing_access_until = ?2",
            params![deadline, deadline - 1],
        )
        .unwrap();
        c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
        c.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'subscription'", [deadline + DAY]).unwrap();
    });
    let end = f.dashboard.renewal("sub_first", "pay_retention", deadline - 1, "succeeded");
    assert_eq!(
        f.dashboard
            .event(
                "msg_retention",
                "payment.succeeded",
                deadline - 1,
                json!({"subscription_id": "sub_first", "payment_id": "pay_retention"})
            )
            .await,
        StatusCode::NO_CONTENT
    );
    f.dashboard.fake.lock().unwrap().lookup_timeout = true;
    assert!(f.tick(deadline).await);
    assert_eq!(f.dashboard.count("SELECT attempts FROM jobs WHERE action = 'webhook'"), 1);
    f.drain(deadline).await;
    f.drain(deadline + 14).await;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");

    f.dashboard.fake.lock().unwrap().lookup_timeout = false;
    f.drain(deadline + 15).await;
    assert_eq!(f.dashboard.workspace(&f.id).1, "active");
    assert_eq!(f.dashboard.workspace(&f.id).3, Some(end));
    assert_eq!(f.dashboard.count("SELECT count(*) FROM billing_payments WHERE payment_id = 'pay_retention'"), 1);
}

#[tokio::test]
async fn deleting_a_workspace_waits_for_checkout_payment_and_cancels_its_late_subscription() {
    let provision = ProvisioningFixture::new(Escrow::default(), false);
    let worker = ProvisioningFixture::worker(&provision.cloud, &provision.escrow, false, None);
    let f = Fixture::with_worker(Some(Arc::new(worker))).await;
    let owner = f.owner(OWNER);
    let id = WORKSPACE.to_string();
    f.reserve_with_id(OWNER, "solo", 1, &id, "hello");
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    f.activate(0, "sub_late", "cus_alice", f.since);
    let late = {
        let mut fake = f.fake.lock().unwrap();
        fake.sessions.get_mut("cks_1").unwrap()["payment_id"] = json!("pay_initial_0");
        fake.sessions.get_mut("cks_1").unwrap()["payment_status"] = json!("processing");
        fake.payments.get_mut("pay_initial_0").unwrap()["subscription_id"] = Value::Null;
        fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("processing");
        fake.subscriptions.remove("sub_late").unwrap()
    };
    f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
    assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
    let after_expiry = now() + super::super::CHECKOUT_TTL + 1;
    let state = &f.state;
    let tick = |at| {
        queue::tick(
            &state.db,
            state.billing.as_deref().unwrap(),
            state.provisioning.as_deref(),
            &state.gateway,
            move || at,
        )
    };
    for _ in 0..4 {
        if !tick(after_expiry).await.unwrap() {
            break;
        }
    }
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'open'"), 1);

    {
        let mut fake = f.fake.lock().unwrap();
        fake.subscriptions.insert("sub_late".into(), late);
        fake.payments.get_mut("pay_initial_0").unwrap()["subscription_id"] = json!("sub_late");
        fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("succeeded");
        fake.sessions.get_mut("cks_1").unwrap()["payment_status"] = json!("succeeded");
    }
    for _ in 0..20 {
        if !tick(after_expiry + 15).await.unwrap() {
            break;
        }
        assert_ne!(f.workspace(&id).1, "active");
    }
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_late"]["status"], "cancelled");
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'open'"), 0);
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
}

#[tokio::test]
async fn deletion_aborts_a_download_waiting_for_r2_headers() {
    let f = Arc::new(Workspace::new().await);
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    let export = json_body(response).await["export_id"].as_str().unwrap().to_owned();
    let state = &f.dashboard.state;
    let at = now();
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || at).await.unwrap());

    let (started, reached) = oneshot::channel();
    let (_release, wait) = oneshot::channel();
    f.objects.lock().unwrap().pause_download = Some((started, wait));
    let dashboard = f.clone();
    let download = tokio::spawn(async move {
        dashboard.request(&dashboard.owner, Method::GET, &format!("exports/{export}/download"), Value::Null, HOST).await
    });
    timeout(Duration::from_secs(2), reached).await.unwrap().unwrap();
    assert_eq!(confirm_delete(&f.dashboard, &f.id, &f.owner, "hello").await.status(), StatusCode::ACCEPTED);
    let response = timeout(Duration::from_secs(2), download).await.unwrap().unwrap();
    assert_eq!(response.status(), StatusCode::GONE);
}

#[tokio::test]
async fn repeat_exports_coalesce_and_another_workspace_is_served_before_a_retry() {
    let f = Workspace::new().await;
    let request = || f.request(&f.owner, Method::POST, "export", Value::Null, HOST);
    let (first, second) = tokio::join!(request(), request());
    let first = json_body(first).await;
    assert_eq!(json_body(second).await["export_id"], first["export_id"]);
    assert_eq!(f.dashboard.count("SELECT count(*) FROM jobs WHERE action = 'export'"), 1);

    let other = f.dashboard.reserve(OWNER, "solo", 1);
    let at = now();
    f.dashboard
        .state
        .db
        .with_connection(|c| {
            let job = queue::claim_lane(c, "test", at, true, true)?.unwrap();
            assert_eq!(job.workspace.as_deref(), Some(f.id.as_str()));
            queue::retry(c, &job, at)?;
            c.execute(
                "INSERT INTO workspace_exports (id, workspace_id, owner_id, state, created_at, expires_at)
             VALUES ('export-other', ?1, ?2, 'pending', ?3, ?4)",
                params![other, OWNER, at + 16, at + DAY],
            )?;
            queue::enqueue(c, "test", "export", "export-other", Some((&other, 1)), at + 16)?;
            let next = queue::claim_lane(c, "test", at + 16, true, true)?.unwrap();
            assert_eq!(next.workspace.as_deref(), Some(other.as_str()));
            c.execute("UPDATE workspace_exports SET state = 'ready' WHERE workspace_id = ?1", [&f.id])?;
            queue::enqueue(c, "test", "export", "old-cleanup", Some((&f.id, 1)), at + DAY)?;
            Ok(())
        })
        .unwrap();
    assert_eq!(request().await.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        f.dashboard.count(&format!("SELECT count(*) FROM jobs WHERE action = 'export' AND workspace_id = '{}'", f.id)),
        2
    );
}

#[tokio::test]
async fn retention_waits_for_the_exact_processing_renewal_at_the_deadline() {
    let f = Workspace::new().await;
    let deadline = f.dashboard.workspace(&f.id).3.unwrap() + 31 * DAY;
    f.dashboard.conn(|c| {
        c.execute(
            "UPDATE workspaces SET access_state = 'suspended', retention_deadline = ?1, billing_access_until = ?2",
            params![deadline, deadline - 1],
        )
        .unwrap();
        c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
        c.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'subscription'", [deadline + DAY]).unwrap();
    });
    f.dashboard.renewal("sub_first", "pay_processing", deadline, "processing");
    f.dashboard.fake.lock().unwrap().unlisted_payments.push("pay_processing".into());
    assert_eq!(
        f.dashboard
            .event("msg_processing", "payment.succeeded", deadline, json!({"payment_id": "pay_processing"}))
            .await,
        StatusCode::NO_CONTENT
    );
    let at = deadline.max(f.dashboard.last_delivery());
    f.drain(at).await;
    assert_eq!(f.dashboard.count("SELECT attempts FROM jobs WHERE action = 'webhook'"), 1);
    f.drain(at + 14).await;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");

    let end = f.dashboard.renewal("sub_first", "pay_processing", deadline, "succeeded");
    f.drain(at + 15).await;
    assert_eq!(f.dashboard.workspace(&f.id).1, "active");
    assert_eq!(f.dashboard.workspace(&f.id).3, Some(end));
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
}

#[tokio::test]
async fn retention_removes_suspended_workspaces_when_failed_renewals_settle() {
    for status in ["on_hold", "paused"] {
        let f = Workspace::new().await;
        let due = f.dashboard.workspace(&f.id).3.unwrap();
        let deadline = due + 30 * DAY;
        f.dashboard.conn(|c| {
            c.execute(
                "UPDATE workspaces SET access_state = 'suspended', suspended_at = ?1, retention_deadline = ?2",
                params![due, deadline],
            )
            .unwrap();
            c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
            c.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'subscription'", [deadline + DAY]).unwrap();
        });
        f.dashboard.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!(status);
        f.dashboard.renewal("sub_first", "pay_settling", due, "processing");
        f.drain(deadline).await;
        let deadline_poll = f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'subscription'");
        assert_eq!(deadline_poll, deadline);
        f.drain(deadline_poll).await;
        assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");
        assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
        assert_eq!(f.dashboard.count("SELECT count(retention_billing_verified_at) FROM workspaces"), 0);
        assert_eq!(
            f.dashboard.count("SELECT attempts FROM jobs WHERE action = 'subscription'"),
            1,
            "{status}: workspace {:?}, next poll {}",
            f.dashboard.workspace(&f.id),
            f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'subscription'")
        );

        f.dashboard.renewal("sub_first", "pay_settling", due, "failed");
        let retry = f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'subscription'");
        assert!(retry > deadline);
        f.drain(retry).await;
        assert_eq!(f.dashboard.count("SELECT count(retention_billing_verified_at) FROM workspaces"), 0);
        assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);

        let quiet_end = deadline + 2 * 60 * 60;
        f.drain(quiet_end).await;
        assert_eq!(f.dashboard.count("SELECT retention_billing_verified_at FROM workspaces"), quiet_end);
        assert_eq!(
            f.dashboard.count(
                "SELECT count(*) FROM deletion_journal WHERE reason = 'retention_expired' AND completed_at IS NOT NULL"
            ),
            1
        );
    }
}

#[tokio::test]
async fn retention_scopes_processing_payment_webhooks_to_the_verified_workspace() {
    let f = Workspace::new().await;
    let due = f.dashboard.workspace(&f.id).3.unwrap();
    let deadline = due + 30 * DAY;
    let other = f.dashboard.reserve(OWNER, "solo", 1);
    f.dashboard.conn(|c| {
        c.execute(
            "UPDATE workspaces SET access_state = 'suspended', suspended_at = ?1,
                billing_access_until = ?1, retention_deadline = ?2, retention_billing_verified_at = ?2",
            params![due, deadline],
        )
        .unwrap();
        c.execute("UPDATE workspaces SET slug = 'other' WHERE id = ?1", [&other]).unwrap();
        c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
        c.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'subscription'", [deadline + DAY]).unwrap();
    });
    f.dashboard.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("on_hold");
    f.dashboard.renewal("sub_first", "pay_only", due, "processing");
    assert_eq!(
        f.dashboard.event("msg_payment_only", "payment.succeeded", deadline, json!({"payment_id": "pay_only"})).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(f.dashboard.count("SELECT count(*) FROM jobs WHERE action = 'webhook' AND workspace_id IS NULL"), 1);

    f.drain(deadline).await;
    f.dashboard.conn(|c| {
        let (workspace, retry): (String, i64) = c
            .query_row("SELECT workspace_id, run_after FROM jobs WHERE reference = 'msg_payment_only'", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(workspace, f.id);
        assert!(retry > deadline);
        let purged: String = c.query_row(
            "SELECT workspace_id FROM deletion_journal WHERE reason = 'retention_expired' AND completed_at IS NOT NULL",
            [],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(purged, other);
    });
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");
    assert_eq!(f.dashboard.workspace(&other).1, "deleted");
}

fn lost_checkout_scan_end(f: &Fixture) -> i64 {
    f.conn(|c| {
        let id = c
            .query_row("SELECT id FROM checkout_attempts WHERE state = 'open'", [], |row| row.get::<_, String>(0))
            .unwrap();
        super::super::checkout::attempt(c, "test", &id).unwrap().unwrap().payment_scan_end()
    })
}

#[tokio::test]
async fn retention_recovers_an_expired_renewal_checkout_with_a_lost_reply() {
    let f = Workspace::new().await;
    let due = f.dashboard.since - 30 * DAY;
    f.dashboard.conn(|c| {
        c.execute(
            "UPDATE workspaces SET access_state = 'suspended', billing_access_until = ?1,
                suspended_at = ?1, retention_deadline = ?2",
            params![due, f.dashboard.since],
        )
        .unwrap();
        c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
        c.execute("UPDATE subscriptions SET state = 'cancelled'", []).unwrap();
    });
    {
        let mut fake = f.dashboard.fake.lock().unwrap();
        fake.subscriptions.get_mut("sub_first").unwrap()["status"] = json!("cancelled");
        fake.lose_checkout_response = true;
    }
    assert_eq!(f.dashboard.checkout(&f.owner, &f.id, "1", "0").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(f.dashboard.count(
        "SELECT count(*) FROM checkout_attempts WHERE state = 'open' AND session_id IS NULL AND expected_customer IS NOT NULL"
    ), 1);
    let end = lost_checkout_scan_end(&f.dashboard);
    f.drain(end - 1).await;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    let retry = f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'checkout'");
    f.drain(retry).await;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM checkout_attempts WHERE state = 'closed'"), 1);
    assert_eq!(
        f.dashboard.count(
            "SELECT count(*) FROM deletion_journal WHERE reason = 'retention_expired' AND completed_at IS NOT NULL"
        ),
        1
    );
}

async fn new_removal_fixture(provision: &ProvisioningFixture) -> (Fixture, (String, String), String) {
    let worker = ProvisioningFixture::worker(&provision.cloud, &provision.escrow, false, None);
    let f = Fixture::with_worker(Some(Arc::new(worker))).await;
    let owner = f.owner(OWNER);
    let id = WORKSPACE.to_string();
    f.reserve_with_id(OWNER, "solo", 1, &id, "hello");
    (f, owner, id)
}

async fn drain_removal(f: &Fixture, at: i64) {
    let state = &f.state;
    for _ in 0..40 {
        if !queue::tick(
            &state.db,
            state.billing.as_deref().unwrap(),
            state.provisioning.as_deref(),
            &state.gateway,
            move || at,
        )
        .await
        .unwrap()
        {
            return;
        }
    }
    panic!("removal jobs did not drain");
}

#[tokio::test]
async fn deletion_reconciles_a_lost_fly_app_receipt_after_the_provisioning_lease() {
    use crate::providers::tests::Journal;

    for created in [false, true] {
        let provision = ProvisioningFixture::new(Escrow::default(), false);
        let (f, owner, id) = new_removal_fixture(&provision).await;
        if created {
            let (fly, _) = provision.cloud.connect(Arc::new(Journal::default()));
            fly.ensure_app(WORKSPACE).await.unwrap();
        }
        let lease_until = now() + 90;
        f.conn(|c| {
            c.execute("INSERT INTO resources (workspace_id, provision_generation)
                       SELECT id, generation FROM workspaces", []).unwrap();
            c.execute("INSERT INTO resource_create_attempts (workspace_id, kind) VALUES (?1, 'fly_app_id')", [&id]).unwrap();
            c.execute("INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after, lease_token, lease_until)
                       SELECT 'test', 'provision', id, id, generation, 0, 'in-flight', ?1 FROM workspaces", [lease_until]).unwrap();
        });
        f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
        assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
        drain_removal(&f, lease_until - 1).await;
        assert_eq!(f.count("SELECT count(*) FROM resource_create_attempts WHERE kind = 'fly_app_id'"), 1);
        assert_eq!(provision.cloud.has_resource(Resource::App), created);

        drain_removal(&f, lease_until).await;
        assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
        assert!(!provision.cloud.has_resource(Resource::App));
        assert_eq!(provision.cloud.deletions().contains(&Resource::App), created);
    }
}

#[tokio::test]
async fn deletion_revokes_pending_and_unescrowed_r2_tokens_before_removing_the_bucket() {
    use crate::providers::tests::Journal;
    use crate::providers::{Creation, CreationJournal, Error};

    for pending in [true, false] {
        let provision = ProvisioningFixture::new(Escrow::default(), false);
        let (f, owner, id) = new_removal_fixture(&provision).await;
        provision.escrow.fail_r2_store.store(true, std::sync::atomic::Ordering::Relaxed);
        let journal = Arc::new(Journal::default());
        let (_, r2) = provision.cloud.connect(journal.clone());
        assert!(matches!(r2.allocate(WORKSPACE, &*provision.escrow).await, Err(Error::Escrow)));
        let Some(Creation::Recorded(bucket)) = journal.read(WORKSPACE, Resource::Bucket).await.unwrap() else {
            panic!("missing bucket receipt");
        };
        let Some(Creation::Recorded(token)) = journal.read(WORKSPACE, Resource::BucketToken).await.unwrap() else {
            panic!("missing token receipt");
        };
        f.conn(|c| {
            c.execute(
                "INSERT INTO resources (workspace_id, provision_generation, r2_bucket_id, r2_token_id)
                       SELECT id, generation, ?1, ?2 FROM workspaces",
                params![bucket, (!pending).then_some(token)],
            )
            .unwrap();
            if pending {
                c.execute(
                    "INSERT INTO resource_create_attempts (workspace_id, kind) VALUES (?1, 'r2_token_id')",
                    [&id],
                )
                .unwrap();
            }
        });
        f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
        assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
        drain_removal(&f, now()).await;

        assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
        assert!(!provision.cloud.has_resource(Resource::BucketToken));
        assert!(!provision.cloud.has_resource(Resource::Bucket));
        assert_eq!(provision.cloud.deletions(), [Resource::BucketToken, Resource::Bucket]);
    }
}

#[tokio::test]
async fn deletion_closes_a_lost_checkout_after_expiry_and_cancels_a_late_subscription() {
    let provision = ProvisioningFixture::new(Escrow::default(), false);
    let (f, owner, id) = new_removal_fixture(&provision).await;
    f.fake.lock().unwrap().lose_checkout_response = true;
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE session_id IS NULL AND state = 'open'"), 1);
    f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
    assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
    let expiry = lost_checkout_scan_end(&f);
    drain_removal(&f, expiry - 1).await;
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);

    let settled = expiry + 15;
    drain_removal(&f, settled).await;
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'closed'"), 1);
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);

    f.activate(0, "sub_after_removal", "cus_alice", settled);
    assert_eq!(
        f.event("msg_after_removal", "subscription.active", settled, json!({"subscription_id": "sub_after_removal"}))
            .await,
        StatusCode::NO_CONTENT
    );
    drain_removal(&f, settled.max(f.last_delivery())).await;
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_after_removal"]["status"], "cancelled");
    assert_eq!(f.workspace(&id).1, "deleted");
}

#[tokio::test]
async fn deletion_finds_a_processing_payment_when_the_checkout_reply_was_lost() {
    let provision = ProvisioningFixture::new(Escrow::default(), false);
    let (f, owner, id) = new_removal_fixture(&provision).await;
    f.fake.lock().unwrap().lose_checkout_response = true;
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    f.activate(0, "sub_late", "cus_alice", f.since);
    let late = {
        let mut fake = f.fake.lock().unwrap();
        fake.payments.get_mut("pay_initial_0").unwrap()["subscription_id"] = Value::Null;
        fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("processing");
        fake.subscriptions.remove("sub_late").unwrap()
    };
    f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
    assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
    let expiry = lost_checkout_scan_end(&f);
    drain_removal(&f, expiry).await;
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'open'"), 1);

    {
        let mut fake = f.fake.lock().unwrap();
        fake.subscriptions.insert("sub_late".into(), late);
        fake.payments.get_mut("pay_initial_0").unwrap()["subscription_id"] = json!("sub_late");
        fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("succeeded");
    }
    drain_removal(&f, expiry + 15).await;
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_late"]["status"], "cancelled");
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
    assert_eq!(f.workspace(&id).1, "deleted");
}

#[tokio::test]
async fn deletion_scans_past_two_thousand_unrelated_payments_after_a_lost_first_checkout() {
    for matching_payment in [false, true] {
        let provision = ProvisioningFixture::new(Escrow::default(), false);
        let (f, owner, id) = new_removal_fixture(&provision).await;
        f.fake.lock().unwrap().lose_checkout_response = true;
        assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(f.count(
            "SELECT count(*) FROM checkout_attempts WHERE state = 'open' AND session_id IS NULL AND expected_customer IS NULL"
        ), 1);
        if matching_payment {
            f.activate(0, "sub_late", "cus_alice", f.since);
        }
        {
            let mut fake = f.fake.lock().unwrap();
            fake.subscriptions.remove("sub_late");
            if let Some(payment) = fake.payments.get_mut("pay_initial_0") {
                payment["subscription_id"] = Value::Null;
                payment["status"] = json!("processing");
            }
            // All results share a timestamp. The matching ID sorts after the unrelated IDs.
            for i in 0..2000 {
                let id = format!("pay_dense_{i:04}");
                fake.payments.insert(
                    id.clone(),
                    json!({
                        "payment_id": id, "customer": {"customer_id": "cus_other"}, "status": "succeeded",
                        "created_at": stamp(f.since)
                    }),
                );
            }
        }
        f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
        assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
        let expiry = lost_checkout_scan_end(&f);
        let state = &f.state;
        assert!(queue::tick(
            &state.db,
            state.billing.as_deref().unwrap(),
            state.provisioning.as_deref(),
            &state.gateway,
            move || expiry
        )
        .await
        .unwrap());
        assert_eq!(f.count("SELECT payment_scan_page FROM checkout_attempts"), 4);
        assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);

        drain_removal(&f, expiry).await;
        if matching_payment {
            assert_eq!(f.count("SELECT payment_scan_page FROM checkout_attempts"), 20);
            assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);
            f.fake.lock().unwrap().payments.get_mut("pay_initial_0").unwrap()["status"] = json!("failed");
            drain_removal(&f, expiry + 15).await;
        }
        assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
        assert_eq!(f.workspace(&id).1, "deleted");
    }
}

#[tokio::test]
async fn retention_waits_for_omitted_processing_renewal_when_webhook_is_delayed() {
    for status in ["on_hold", "paused"] {
        let f = Workspace::new().await;
        let due = f.dashboard.workspace(&f.id).3.unwrap();
        let deadline = due + 30 * DAY;
        f.dashboard.conn(|c| {
            c.execute(
                "UPDATE workspaces SET access_state = 'suspended', suspended_at = ?1, retention_deadline = ?2",
                params![due, deadline],
            )
            .unwrap();
            c.execute("UPDATE resources SET lifecycle_step = 'suspended', upstream_addr = NULL", []).unwrap();
            c.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'subscription'", [deadline + DAY]).unwrap();
        });
        {
            let mut fake = f.dashboard.fake.lock().unwrap();
            fake.subscriptions.get_mut("sub_first").unwrap()["status"] = json!(status);
            fake.unlisted_payments.push("pay_delayed".into());
        }
        // An earlier failed renewal at `due` must not allow purge while a later retry is omitted.
        f.dashboard.renewal("sub_first", "pay_failed_at_due", due, "failed");
        f.dashboard.renewal("sub_first", "pay_delayed", deadline, "processing");
        f.drain(deadline).await;
        let deadline_poll = f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'subscription'");
        assert_eq!(deadline_poll, deadline);
        f.drain(deadline_poll).await;
        assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
        assert_eq!(f.dashboard.count("SELECT count(retention_billing_verified_at) FROM workspaces"), 0);
        assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");

        let retry = f.dashboard.count("SELECT run_after FROM jobs WHERE action = 'subscription'");
        assert!(retry > deadline && retry < deadline + 2 * 60 * 60);
        f.drain(retry).await;
        assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
        assert_eq!(f.dashboard.count("SELECT count(retention_billing_verified_at) FROM workspaces"), 0);

        let end = f.dashboard.renewal("sub_first", "pay_delayed", deadline, "succeeded");
        f.dashboard.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("active");
        assert_eq!(
            f.dashboard
                .event("msg_delayed", "payment.succeeded", retry + 30, json!({"payment_id": "pay_delayed"}))
                .await,
            StatusCode::NO_CONTENT
        );
        f.drain((retry + 30).max(f.dashboard.last_delivery())).await;
        assert_eq!(f.dashboard.workspace(&f.id).1, "active");
        assert_eq!(f.dashboard.workspace(&f.id).3, Some(end));
        assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    }
}

#[tokio::test]
async fn deletion_cancels_subscription_saved_during_recovery_scan() {
    let provision = ProvisioningFixture::new(Escrow::default(), false);
    let (f, owner, id) = new_removal_fixture(&provision).await;
    f.fake.lock().unwrap().lose_checkout_response = true;
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    f.activate(0, "sub_000_early", "cus_alice", f.since);
    {
        let mut fake = f.fake.lock().unwrap();
        // Omit the payment so deletion can only learn about `sub_000_early` from `subscription_scan_match`.
        fake.payments.remove("pay_initial_0");
        for i in 0..500 {
            let sub_id = format!("sub_dense_{i:04}");
            fake.subscriptions.insert(
                sub_id.clone(),
                json!({
                    "subscription_id": sub_id,
                    "product_id": "pdt_solo",
                    "customer": {"customer_id": "cus_other"},
                    "status": "active",
                    "currency": "USD",
                    "recurring_pre_tax_amount": 900,
                    "quantity": 1,
                    "trial_period_days": 0,
                    "created_at": stamp(f.since),
                    "next_billing_date": stamp(f.since + 30 * DAY),
                    "cancel_at_next_billing_date": false,
                    "metadata": {}
                }),
            );
        }
    }
    let state = &f.state;
    let first_tick = f.count("SELECT run_after FROM jobs WHERE action = 'checkout'");
    assert!(queue::tick(
        &state.db,
        state.billing.as_deref().unwrap(),
        state.provisioning.as_deref(),
        &state.gateway,
        move || first_tick
    )
    .await
    .unwrap());
    assert_eq!(f.count("SELECT subscription_scan_page FROM checkout_attempts"), 4);
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE subscription_scan_match = 'sub_000_early'"), 1);

    f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
    assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
    let expiry = lost_checkout_scan_end(&f);
    drain_removal(&f, expiry).await;
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_000_early"]["status"], "cancelled");
    assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
    assert_eq!(f.workspace(&id).1, "deleted");
}

#[tokio::test]
async fn lost_checkout_scans_past_two_thousand_subscriptions_and_payments() {
    for owner_delete in [false, true] {
        let provision = ProvisioningFixture::new(Escrow::default(), false);
        let (f, owner, id) = new_removal_fixture(&provision).await;
        f.fake.lock().unwrap().lose_checkout_response = true;
        assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
        f.activate(0, "sub_late", "cus_alice", f.since);
        {
            let mut fake = f.fake.lock().unwrap();
            fake.subscriptions.remove("sub_late");
            let payment = fake.payments.get_mut("pay_initial_0").unwrap();
            payment["subscription_id"] = Value::Null;
            payment["status"] = json!("processing");
            for i in 0..2000 {
                let sub_id = format!("sub_dense_{i:04}");
                fake.subscriptions.insert(
                    sub_id.clone(),
                    json!({
                        "subscription_id": sub_id,
                        "product_id": "pdt_solo",
                        "customer": {"customer_id": "cus_other"},
                        "status": "active",
                        "currency": "USD",
                        "recurring_pre_tax_amount": 900,
                        "quantity": 1,
                        "trial_period_days": 0,
                        "created_at": stamp(f.since),
                        "next_billing_date": stamp(f.since + 30 * DAY),
                        "cancel_at_next_billing_date": false,
                        "metadata": {}
                    }),
                );
                let pay_id = format!("pay_dense_{i:04}");
                fake.payments.insert(
                    pay_id.clone(),
                    json!({
                        "payment_id": pay_id,
                        "customer": {"customer_id": "cus_other"},
                        "status": "succeeded",
                        "created_at": stamp(f.since)
                    }),
                );
            }
        }
        let expiry = lost_checkout_scan_end(&f);
        if owner_delete {
            f.conn(|c| c.execute("UPDATE workspaces SET slug = 'hello', access_state = 'active'", []).unwrap());
            assert_eq!(confirm_delete(&f, &id, &owner, "hello").await.status(), StatusCode::ACCEPTED);
        }
        drain_removal(&f, expiry).await;
        assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE subscription_scan_page IS NULL"), 1);
        assert_eq!(f.count("SELECT payment_scan_page FROM checkout_attempts"), 20);
        assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'open'"), 1);
        if owner_delete {
            assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE billing_cancelled_at IS NOT NULL"), 0);
        }

        f.fake.lock().unwrap().payments.get_mut("pay_initial_0").unwrap()["status"] = json!("failed");
        drain_removal(&f, expiry + 15).await;
        assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'closed'"), 1);
        if owner_delete {
            assert_eq!(f.count("SELECT count(*) FROM deletion_journal WHERE completed_at IS NOT NULL"), 1);
            assert_eq!(f.workspace(&id).1, "deleted");
        }
    }
}

#[tokio::test]
async fn comp_provisions_then_fences_backs_up_stops_and_purges_on_the_retention_deadline() {
    let f = Workspace::setup(Opened::Comp).await;
    let end = f.dashboard.since + 90 * DAY;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM resources WHERE last_verified_backup IS NOT NULL"), 1);
    f.drain(end - 1).await;
    assert_eq!(f.dashboard.workspace(&f.id).1, "active");
    assert!(f.tick(end).await);
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");
    assert_eq!(f.dashboard.workspace(&f.id).4, None);
    assert_eq!(f.dashboard.count("SELECT count(*) FROM jobs WHERE action = 'suspend'"), 1);
    assert!(f.dashboard.conn(|c| crate::gateway::test_route(c, "hello").unwrap()).is_none());
    let stopped = end + 60;
    f.drain(stopped).await;
    let deadline = stopped + 30 * DAY;
    assert_eq!(f.dashboard.workspace(&f.id).4, Some(deadline));
    assert_eq!(
        f.dashboard.count(
            "SELECT count(*) FROM resources WHERE lifecycle_step = 'suspended' AND last_verified_backup IS NOT NULL"
        ),
        1
    );
    f.drain(deadline - 1).await;
    assert_eq!(f.dashboard.count("SELECT count(*) FROM deletion_journal"), 0);
    f.drain(deadline).await;
    assert_eq!(
        f.dashboard.count(
            "SELECT count(*) FROM deletion_journal WHERE reason = 'retention_expired' AND completed_at IS NOT NULL"
        ),
        1
    );
    assert_eq!(f.dashboard.fake.lock().unwrap().requests, 0);
}

#[tokio::test]
async fn comp_owner_can_export_and_delete_without_provider_calls() {
    let f = Workspace::setup(Opened::Comp).await;
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let id = json_body(response).await["export_id"].as_str().unwrap().to_owned();
    let state = &f.dashboard.state;
    let at = f.dashboard.count("SELECT created_at FROM workspace_exports");
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || at).await.unwrap());
    let response = f.request(&f.owner, Method::GET, &format!("exports/{id}"), Value::Null, HOST).await;
    assert_eq!(json_body(response).await["status"], "ready");
    f.dashboard.conn(|c| c.execute("UPDATE dashboard_sessions SET authenticated_at = ?1", [at]).unwrap());
    let response = confirm_delete(&f.dashboard, &f.id, &f.owner, "hello").await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    f.drain(json_body(response).await["recovery_deadline"].as_i64().unwrap()).await;
    assert_eq!(f.dashboard.workspace(&f.id).1, "deleted");
    assert_eq!(f.dashboard.fake.lock().unwrap().requests, 0);
}

#[tokio::test]
async fn paid_checkout_reopens_the_same_provisioned_workspace_after_a_comp() {
    let f = Workspace::setup(Opened::Comp).await;
    let d = &f.dashboard;
    let at = d.count("SELECT accepted_at FROM comp_grants");
    d.state
        .db
        .with_connection(|c| {
            let grant: String = c.query_row("SELECT id FROM comp_grants", [], |r| r.get(0))?;
            crate::billing::comp::revoke(c, &grant, at)
        })
        .unwrap();
    f.drain(at).await;
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert_eq!(d.fake.lock().unwrap().requests, 0);
    assert_eq!(d.checkout(&f.owner, &f.id, "1", "14").await, StatusCode::OK);
    let created = d.count("SELECT created_at FROM checkout_attempts");
    d.activate(0, "sub_after", "cus_after", created);
    f.drain(created + 30).await;
    assert_eq!(d.workspace(&f.id).1, "active");
    assert_eq!(d.workspace(&f.id).4, None);
    assert_eq!(f.cloud.machine_state(), "started");
    assert_eq!(f.cloud.creates(Resource::Machine), 1);
    assert!(d.conn(|c| crate::gateway::test_route(c, "hello").unwrap()).is_some());
}

#[tokio::test]
async fn an_open_trial_ends_with_a_final_backup_and_its_data_goes_after_thirty_days() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    let end = d.since + 14 * DAY;
    f.drain(end - 1).await;
    assert_eq!(d.workspace(&f.id).1, "active");
    assert_eq!(f.cloud.machine_state(), "started");
    let backup = || {
        d.conn(|c| c.query_row("SELECT last_verified_backup FROM resources", [], |r| r.get::<_, String>(0)).unwrap())
    };
    let before = backup();
    // Access closes at the end. The backup and the stop follow.
    assert!(f.tick(end).await);
    assert_eq!(d.workspace(&f.id).0, "open_trial_ended");
    assert_eq!(d.workspace(&f.id).1, "suspended");
    assert!(d.conn(|c| crate::gateway::test_route(c, "hello").unwrap()).is_none());
    assert!(d.page(&f.owner, "/").await.contains("We are closing it now and then keep your data for 30 days."));
    let stopped = end + 60;
    f.drain(stopped).await;
    assert_ne!(backup(), before);
    assert_eq!(f.cloud.machine_state(), "stopped");
    let deadline = stopped + 30 * DAY;
    assert_eq!(d.workspace(&f.id).4, Some(deadline));
    assert_eq!(d.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended'"), 1);
    f.drain(deadline - 1).await;
    assert_eq!(d.count("SELECT count(*) FROM deletion_journal"), 0);
    f.drain(deadline).await;
    assert_eq!(d.workspace(&f.id).1, "deleted");
    assert_eq!(d.count("SELECT count(*) FROM open_trials"), 1, "the trial stays claimed");
    assert_eq!(d.fake.lock().unwrap().requests, 0);
}

#[tokio::test]
async fn paying_after_an_open_trial_opens_the_same_workspace_with_everyone_in_it() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    d.owner("gus");
    d.conn(|c| {
        c.execute(
            "INSERT INTO cloud_people (id, workspace, email, role, member, account, digest, expires, state, membership,
                                       revision, confirmed_until, projects)
             VALUES ('guest', ?1, 'gus@example.test', 'guest', 'm1', 'gus', NULL, 1, 'active', 'om_1', 7, 99, '[]')",
            [&f.id],
        )
        .unwrap()
    });
    let kept = || {
        let person = d.conn(|c| {
            c.query_row("SELECT email || role || member || state || projects FROM cloud_people", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        });
        let place = d.conn(|c| {
            c.query_row(
                "SELECT slug || fly_app_id || fly_volume_id || fly_machine_id FROM workspaces JOIN resources ON workspace_id = id",
                [],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
        });
        (person, place)
    };
    let before = kept();
    // The trial is over by the time the owner, who is signed in now, chooses a plan.
    let end = d.since;
    d.conn(|c| c.execute("UPDATE workspaces SET billing_access_until = ?1", [end]).unwrap());
    f.drain(end).await;
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert!(d.review(&f.owner, &f.id).await.contains("If you complete checkout today"));
    assert_eq!(d.checkout(&f.owner, &f.id, "1", "0").await, StatusCode::OK);
    let created = d.count("SELECT created_at FROM checkout_attempts");
    let paid_through = d.activate(0, "sub_after", "cus_after", created);
    f.drain(created + 30).await;
    let (billing, access, _, until, retention) = d.workspace(&f.id);
    assert_eq!((billing.as_str(), access.as_str(), until, retention), ("paid", "active", Some(paid_through), None));
    assert_eq!(f.cloud.machine_state(), "started");
    assert_eq!((f.cloud.creates(Resource::Machine), f.cloud.creates(Resource::Volume)), (1, 1));
    assert!(d.conn(|c| crate::gateway::test_route(c, "hello").unwrap()).is_some());
    assert_eq!(kept(), before);
    f.drain(created + 40 * DAY).await;
    assert_eq!(d.count("SELECT count(*) FROM deletion_journal"), 0);
}

#[tokio::test]
async fn replace_running_restores_the_final_fenced_copy_from_the_workspace_bucket() {
    use crate::provisioning::restore::{execute, Request};
    use krnl_api::backup::{self, BackupConfig, RestoreOptions};
    use krnl_store::DbLock;

    let f = Workspace::setup(Opened::Trial).await;
    let core = f.core.clone();
    let first = tokio::task::spawn_blocking(move || {
        let config = BackupConfig::new(Duration::from_secs(3600), 4).unwrap();
        let first = backup::backup_once(&core, &config).unwrap();
        core.store
            .write(|w| {
                w.conn().execute("INSERT INTO docs (id,created,doc) VALUES ('after-hourly',2,'{}')", [])?;
                Ok(())
            })
            .unwrap();
        first
    })
    .await
    .unwrap();
    let state = &f.dashboard.state;
    let worker = state.provisioning.as_deref().unwrap();
    let request = Request { workspace: WORKSPACE, backup: None, replace_running: true, dry_run: false };
    // Lose the receipts for the fence and the final copy. Neither permits a stop.
    for column in ["fenced_at", "final_backup_at", "restored_at"] {
        f.dashboard.conn(|c| {
            c.execute_batch(&format!(
                "CREATE TRIGGER interrupt BEFORE UPDATE OF {column}
            ON workspace_restore_audit BEGIN SELECT RAISE(ABORT,'lost reply'); END;"
            ))
            .unwrap()
        });
        let result = execute(&state.db, worker, &request, now).await.unwrap_err();
        assert!(result.to_string().contains("ops-review"), "{result}");
        assert!(f.core.read_only());
        if column != "restored_at" {
            assert!(f.cloud.deletions().is_empty());
        }
        f.dashboard.conn(|c| c.execute_batch("DROP TRIGGER interrupt").unwrap());
    }
    let env = f.cloud.machine_env();
    assert_eq!(env["KRNL_RESTORE"], "1");
    let selected = env["KRNL_BACKUP_KEY"].as_str().unwrap().to_owned();
    assert_ne!(selected, first.object);
    let client = worker.storage(WORKSPACE).await.unwrap();
    let keys = WorkspaceSecrets::load_escrowed(WORKSPACE, &*f.escrow).await.unwrap();
    let path = f._dir.path().join("replacement.db");
    let options = RestoreOptions { backup: Some(selected.clone()), ..Default::default() };
    let restored = tokio::task::spawn_blocking(move || {
        let (info, store) = backup::restore_locked(
            &client,
            DbLock::take(&path).unwrap(),
            &path,
            keys.db_key(),
            &options,
            true,
            Some(WORKSPACE),
        )
        .unwrap();
        store
            .read(|r| {
                let count: i64 =
                    r.conn().query_row("SELECT count(*) FROM docs WHERE id='after-hourly'", [], |row| row.get(0))?;
                assert_eq!(count, 1);
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = Store::open(&path, keys.db_key()).unwrap();
        provisioning::bind_workspace(&store, Some(WORKSPACE), false).unwrap();
        info
    })
    .await
    .unwrap();
    let outcome = execute(&state.db, worker, &request, now).await.unwrap();
    assert_eq!(outcome["backup"], restored.object);
    assert_eq!(outcome["bytes"], restored.bytes);
    assert!(f.cloud.machine_env().get("KRNL_RESTORE").is_none());
    assert_eq!(f.cloud.volumes().len(), 2);
    let replay = execute(&state.db, worker, &request, now).await.unwrap();
    assert_eq!(replay["outcome"], "already restored");
    assert_eq!(replay["restore_id"], outcome["restore_id"]);
    assert_eq!(f.cloud.volumes().len(), 2);
}
