use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::fly::{self, Fly, MachineSettings, MachineState};
use super::http::Transport;
use super::r2::{self, CredentialEscrow, Credentials, R2};
use super::secrets::{KeyEscrow, WorkspaceSecrets};
use super::*;

const WORKSPACE: Uuid = Uuid::from_u128(0xfaff_f240_931b_49d1_9760_ca9b_c765_cf54);
const ACCOUNT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PERMISSION: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TOKEN_ID: &str = "cccccccccccccccccccccccccccccccc";
const BUCKET_ID: &str = "dddddddddddddddddddddddddddddddd";
const ADDRESS: &str = "fdaa:0:1::3";

#[derive(Default)]
struct Journal(Mutex<HashMap<(Uuid, Resource), Creation>>);

#[async_trait]
impl CreationJournal for Journal {
    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>> {
        Ok(self.0.lock().unwrap().get(&(workspace, resource)).cloned())
    }

    async fn claim(&self, workspace: Uuid, resource: Resource) -> Result<bool> {
        let mut entries = self.0.lock().unwrap();
        if let std::collections::hash_map::Entry::Vacant(entry) = entries.entry((workspace, resource)) {
            entry.insert(Creation::Pending);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    async fn record(&self, workspace: Uuid, resource: Resource, id: &str) -> Result<()> {
        let mut entries = self.0.lock().unwrap();
        match entries.get(&(workspace, resource)) {
            Some(Creation::Pending) => {
                entries.insert((workspace, resource), Creation::Recorded(id.into()));
                Ok(())
            }
            Some(Creation::Recorded(recorded)) if recorded == id => Ok(()),
            _ => Err(Error::Journal),
        }
    }
}

#[derive(Default)]
struct Escrow {
    fail: bool,
    workspace: Mutex<HashMap<Uuid, WorkspaceSecrets>>,
    r2: Mutex<HashMap<Uuid, Credentials>>,
}

#[async_trait]
impl KeyEscrow for Escrow {
    async fn load_or_store(&self, workspace: Uuid, proposed: WorkspaceSecrets) -> Result<WorkspaceSecrets> {
        if self.fail {
            return Err(Error::Escrow);
        }
        let mut secrets = self.workspace.lock().unwrap();
        let keys = secrets.entry(workspace).or_insert(proposed);
        Ok(WorkspaceSecrets::from_escrow(Zeroizing::new(*keys.db_key()), Zeroizing::new(keys.admin_token().into())))
    }
}

#[async_trait]
impl CredentialEscrow for Escrow {
    async fn store(&self, workspace: Uuid, keys: &Credentials) -> Result<()> {
        if self.fail {
            return Err(Error::Escrow);
        }
        let mut credentials = self.r2.lock().unwrap();
        let original = credentials.entry(workspace).or_insert_with(|| copy_keys(keys));
        if original.access_key_id() == keys.access_key_id() && original.secret_access_key() == keys.secret_access_key()
        {
            Ok(())
        } else {
            Err(Error::Escrow)
        }
    }

    async fn load(&self, workspace: Uuid) -> Result<Option<Credentials>> {
        if self.fail {
            return Err(Error::Escrow);
        }
        Ok(self.r2.lock().unwrap().get(&workspace).map(copy_keys))
    }
}

fn copy_keys(keys: &Credentials) -> Credentials {
    Credentials::from_escrow(keys.access_key_id().into(), Zeroizing::new(keys.secret_access_key().into()))
}

#[derive(Clone, Copy, PartialEq)]
enum Fault {
    BeforeWrite,
    LostResponse,
}

#[derive(Default)]
struct Cloud {
    resources: HashMap<Resource, Vec<Value>>,
    creates: HashMap<Resource, usize>,
    faults: HashMap<Resource, Fault>,
    staged: Vec<Value>,
    public_bucket: bool,
    raw_r2_token: String,
}

impl Cloud {
    fn rows(&self, resource: Resource) -> Vec<Value> {
        self.resources.get(&resource).cloned().unwrap_or_default()
    }

    fn add(&mut self, resource: Resource, row: Value, answer: Value) -> Result<Value> {
        let fault = self.faults.remove(&resource);
        *self.creates.entry(resource).or_default() += 1;
        if fault != Some(Fault::BeforeWrite) {
            self.resources.entry(resource).or_default().push(row);
        }
        if fault.is_some() {
            Err(Error::Uncertain)
        } else {
            Ok(answer)
        }
    }

    fn fly(&mut self, method: Method, path: &[&str], url: &Url, body: Value) -> Result<Value> {
        let name = resource_name(WORKSPACE);
        let response = match (method, path) {
            (Method::GET, ["apps"]) => {
                assert!(url.query_pairs().any(|(key, value)| key == "org_slug" && value == "krnl-paid"));
                json!({"apps": self.rows(Resource::App)})
            }
            (Method::POST, ["apps"]) => {
                assert_eq!(body["name"], name);
                assert_eq!(body["org_slug"], "krnl-paid");
                assert_eq!(body["network"], name);
                assert_eq!(body["idempotency_key"], name);
                return self.add(
                    Resource::App,
                    json!({"id": "app-id", "name": name, "network": name}),
                    json!({"id": "app-id"}),
                );
            }
            (Method::GET, ["apps", app, "ip_assignments"]) if *app == name => {
                json!({"ips": self.rows(Resource::Flycast)})
            }
            (Method::POST, ["apps", app, "ip_assignments"]) if *app == name => {
                assert_eq!(body, json!({"type": "private_v6", "org_slug": "krnl-paid", "network": "gateway"}));
                let ip = json!({"ip": ADDRESS, "network": {"name": "gateway", "org_slug": "krnl-paid"}});
                return self.add(Resource::Flycast, ip.clone(), ip);
            }
            (Method::GET, ["apps", app, "volumes"]) if *app == name => json!(self.rows(Resource::Volume)),
            (Method::POST, ["apps", app, "volumes"]) if *app == name => {
                assert_eq!(body["region"], "sin");
                assert_eq!(body["size_gb"], 3);
                assert_eq!(body["encrypted"], true);
                let mut volume = body;
                volume["id"] = json!("vol_123");
                volume["state"] = json!("created");
                return self.add(Resource::Volume, volume.clone(), volume);
            }
            (Method::GET, ["apps", app, "machines"]) if *app == name => json!(self.rows(Resource::Machine)),
            (Method::POST, ["apps", app, "machines"]) if *app == name => {
                assert_eq!(body["region"], "sin");
                assert_eq!(body["skip_launch"], true);
                assert_eq!(body["name"], name);
                assert_eq!(body["config"]["guest"], json!({"cpu_kind": "shared", "cpus": 1, "memory_mb": 512}));
                assert_eq!(body["config"]["mounts"], json!([{"volume": "vol_123", "path": "/data"}]));
                assert_eq!(body["config"]["metadata"]["krnl_workspace_id"], WORKSPACE.to_string());
                assert_eq!(
                    body["config"]["services"][0]["ports"],
                    json!([{"port": 80, "handlers": ["http"], "force_https": false}])
                );
                let mut machine = body;
                machine["id"] = json!("machine-id");
                machine["state"] = json!("created");
                let result = self.add(Resource::Machine, machine.clone(), machine);
                if !self.rows(Resource::Machine).is_empty() {
                    self.resources.get_mut(&Resource::Volume).unwrap()[0]["attached_machine_id"] = json!("machine-id");
                }
                return result;
            }
            (Method::POST, ["apps", app, "machines", "machine-id"]) if *app == name => {
                let machine = &mut self.resources.get_mut(&Resource::Machine).unwrap()[0];
                assert_eq!(body["config"]["mounts"], machine["config"]["mounts"]);
                machine["config"] = body["config"].clone();
                machine.clone()
            }
            (Method::POST, ["apps", app, "machines", "machine-id", action @ ("start" | "stop")]) if *app == name => {
                let state = if *action == "start" { "started" } else { "stopped" };
                self.resources.get_mut(&Resource::Machine).unwrap()[0]["state"] = json!(state);
                Value::Null
            }
            (Method::GET, ["apps", app, "machines", "machine-id", "wait"]) if *app == name => {
                let expected = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
                let actual =
                    self.rows(Resource::Machine).pop().map(|m| m["state"].clone()).unwrap_or(json!("destroyed"));
                if actual != expected.as_ref() {
                    return Err(Error::Uncertain);
                }
                Value::Null
            }
            (Method::POST, ["apps", app, "secrets"]) if *app == name => {
                self.staged.push(body);
                json!({"version": self.staged.len()})
            }
            (Method::DELETE, ["apps", app, "machines", "machine-id"]) if *app == name => {
                if self.rows(Resource::Machine)[0]["state"] != "stopped" {
                    return Err(Error::Http(409));
                }
                self.resources.remove(&Resource::Machine);
                self.resources.get_mut(&Resource::Volume).unwrap()[0]["attached_machine_id"] = Value::Null;
                Value::Null
            }
            (Method::DELETE, ["apps", app, "volumes", "vol_123"]) if *app == name => {
                self.resources.remove(&Resource::Volume);
                Value::Null
            }
            (Method::DELETE, ["apps", app, "ip_assignments", ADDRESS]) if *app == name => {
                self.resources.remove(&Resource::Flycast);
                Value::Null
            }
            (Method::DELETE, ["apps", app]) if *app == name => {
                self.resources.remove(&Resource::App);
                Value::Null
            }
            _ => panic!("unexpected Fly API route"),
        };
        Ok(response)
    }

    fn r2(&mut self, method: Method, path: &[&str], body: Value) -> Result<Value> {
        let name = resource_name(WORKSPACE);
        let response = match (method, path) {
            (Method::GET, ["r2", "buckets"]) => json!({"buckets": self.rows(Resource::Bucket)}),
            (Method::POST, ["r2", "buckets"]) => {
                assert_eq!(body, json!({"name": name}));
                let bucket = json!({"name": name, "jurisdiction": "default", "creation_date": "2026-11-28T12:01:02Z"});
                return self.add(Resource::Bucket, bucket.clone(), envelope(bucket));
            }
            (Method::GET, ["r2", "buckets", bucket, "domains", "managed"]) if *bucket == name => {
                json!({"bucketId": BUCKET_ID, "enabled": self.public_bucket})
            }
            (Method::GET, ["r2", "buckets", bucket, "domains", "custom"]) if *bucket == name => json!({"domains": []}),
            (Method::GET, ["tokens", "permission_groups"]) => json!([{
                "name": "Workers R2 Storage Bucket Item Write", "id": PERMISSION, "is_selectable": true,
                "scopes": ["com.cloudflare.edge.r2.bucket"],
            }]),
            (Method::GET, ["tokens"]) => json!(self.rows(Resource::BucketToken)),
            (Method::GET, ["tokens", TOKEN_ID]) => self.rows(Resource::BucketToken).pop().unwrap(),
            (Method::POST, ["tokens"]) => {
                let scope = format!("com.cloudflare.edge.r2.bucket.{ACCOUNT}_default_{name}");
                assert_eq!(
                    body,
                    json!({
                        "name": name,
                        "policies": [{
                            "effect": "allow",
                            "permission_groups": [{"id": PERMISSION}],
                            "resources": {scope: "*"},
                        }],
                    })
                );
                let mut record = body;
                record["id"] = json!(TOKEN_ID);
                record["status"] = json!("active");
                let mut answer = record.clone();
                answer["value"] = json!(self.raw_r2_token);
                return self.add(Resource::BucketToken, record, envelope(answer));
            }
            (Method::DELETE, ["tokens", TOKEN_ID]) => {
                self.resources.remove(&Resource::BucketToken);
                json!({"id": TOKEN_ID})
            }
            (Method::DELETE, ["r2", "buckets", bucket]) if *bucket == name => {
                self.resources.remove(&Resource::Bucket);
                Value::Null
            }
            _ => panic!("unexpected R2 API route"),
        };
        Ok(envelope(response))
    }
}

fn envelope(result: Value) -> Value {
    json!({"success": true, "result": result})
}

#[derive(Default)]
struct TestTransport(Mutex<Cloud>);

#[async_trait]
impl Transport for TestTransport {
    async fn send(&self, method: Method, url: Url, body: Option<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>> {
        let body = body.map(|body| serde_json::from_slice(&Zeroizing::new(body)).unwrap()).unwrap_or_default();
        let path: Vec<_> = url.path_segments().unwrap().collect();
        let mut cloud = self.0.lock().unwrap();
        let response = match (url.host_str(), path.as_slice()) {
            (Some("api.machines.dev"), ["v1", tail @ ..]) => cloud.fly(method, tail, &url, body),
            (Some("api.cloudflare.com"), ["client", "v4", "accounts", ACCOUNT, tail @ ..]) => {
                cloud.r2(method, tail, body)
            }
            _ => panic!("unexpected provider base URL"),
        }?;
        Ok(Zeroizing::new(serde_json::to_vec(&response).unwrap()))
    }
}

struct Harness {
    journal: Arc<Journal>,
    api: Arc<TestTransport>,
    fly: fly::Client,
    r2: r2::Client,
    escrow: Escrow,
}

impl Harness {
    fn new() -> Self {
        let journal = Arc::new(Journal::default());
        let api = Arc::new(TestTransport::default());
        api.0.lock().unwrap().raw_r2_token = WorkspaceSecrets::generate().unwrap().admin_token().into();
        let fly = fly::Client::with_test_transport(journal.clone(), api.clone());
        let r2 = r2::Client::with_test_transport(journal.clone(), api.clone());
        Self { journal, api, fly, r2, escrow: Escrow::default() }
    }

    fn fault(&self, resource: Resource, fault: Fault) {
        self.api.0.lock().unwrap().faults.insert(resource, fault);
    }

    fn creates(&self, resource: Resource) -> usize {
        self.api.0.lock().unwrap().creates.get(&resource).copied().unwrap_or_default()
    }

    async fn fly_resources(&self) -> (String, String) {
        self.fly.ensure_app(WORKSPACE).await.unwrap();
        self.fly.ensure_flycast(WORKSPACE).await.unwrap();
        let volume = self.fly.ensure_volume(WORKSPACE).await.unwrap();
        let machine = self.fly.ensure_machine(WORKSPACE, settings()).await.unwrap();
        (volume.id, machine.id)
    }
}

fn settings() -> MachineSettings<'static> {
    MachineSettings { host: "workspace.krnlcloud.test", initialise: true }
}

fn review<T>(result: Result<T>) {
    assert!(matches!(result, Err(Error::OperatorReview(_))));
}

#[tokio::test]
async fn fly_creates_once_and_adopts_after_lost_responses() {
    let h = Harness::new();
    for kind in [Resource::App, Resource::Flycast, Resource::Volume, Resource::Machine] {
        h.fault(kind, Fault::LostResponse);
    }
    let first = h.fly_resources().await;
    assert_eq!(h.fly_resources().await, first);
    for kind in [Resource::App, Resource::Flycast, Resource::Volume, Resource::Machine] {
        assert_eq!(h.creates(kind), 1);
    }

    h.fly.start_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Started).await.unwrap();
    h.fly.stop_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Stopped).await.unwrap();
    let updated = h.fly.update_machine(WORKSPACE, MachineSettings { initialise: false, ..settings() }).await.unwrap();
    assert_eq!(updated.id, first.1);
    h.fly.delete_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Destroyed).await.unwrap();
    review(h.fly.ensure_machine(WORKSPACE, settings()).await);
    h.fly.delete_volume(WORKSPACE).await.unwrap();
    review(h.fly.ensure_volume(WORKSPACE).await);
    h.fly.delete_flycast(WORKSPACE).await.unwrap();
    h.fly.delete_app(WORKSPACE).await.unwrap();
    h.fly.delete_app(WORKSPACE).await.unwrap();
    assert_eq!(h.creates(Resource::Machine), 1);
    assert_eq!(h.creates(Resource::Volume), 1);
}

#[tokio::test]
async fn an_empty_list_after_timeout_never_allows_a_second_volume_or_machine() {
    let volume_case = Harness::new();
    volume_case.fly.ensure_app(WORKSPACE).await.unwrap();
    volume_case.fault(Resource::Volume, Fault::BeforeWrite);
    review(volume_case.fly.ensure_volume(WORKSPACE).await);
    let client = fly::Client::with_test_transport(volume_case.journal.clone(), volume_case.api.clone());
    review(client.ensure_volume(WORKSPACE).await);
    assert_eq!(volume_case.creates(Resource::Volume), 1);

    let machine_case = Harness::new();
    machine_case.fly.ensure_app(WORKSPACE).await.unwrap();
    machine_case.fly.ensure_volume(WORKSPACE).await.unwrap();
    machine_case.fault(Resource::Machine, Fault::BeforeWrite);
    review(machine_case.fly.ensure_machine(WORKSPACE, settings()).await);
    let client = fly::Client::with_test_transport(machine_case.journal.clone(), machine_case.api.clone());
    review(client.ensure_machine(WORKSPACE, settings()).await);
    assert_eq!(machine_case.creates(Resource::Machine), 1);
}

#[tokio::test]
async fn fly_requires_operator_review_for_duplicates_wrong_network_and_wrong_mount() {
    let h = Harness::new();
    h.fly_resources().await;
    {
        let mut cloud = h.api.0.lock().unwrap();
        let volumes = cloud.resources.get_mut(&Resource::Volume).unwrap();
        volumes.push(volumes[0].clone());
    }
    review(h.fly.ensure_volume(WORKSPACE).await);
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.resources.get_mut(&Resource::Volume).unwrap().pop();
        cloud.resources.get_mut(&Resource::Machine).unwrap()[0]["config"]["mounts"][0]["volume"] = json!("vol_wrong");
    }
    review(h.fly.ensure_machine(WORKSPACE, settings()).await);
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.resources.get_mut(&Resource::App).unwrap()[0]["network"] = json!("another-network");
    }
    review(h.fly.ensure_app(WORKSPACE).await);
    assert_eq!(h.creates(Resource::Machine), 1);
    assert_eq!(h.creates(Resource::Volume), 1);
    assert_eq!(h.creates(Resource::App), 1);
}

#[tokio::test]
async fn r2_allocates_one_private_bucket_and_one_scoped_token() {
    let h = Harness::new();
    h.fault(Resource::Bucket, Fault::LostResponse);
    let a = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    let b = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    let expected = {
        let cloud = h.api.0.lock().unwrap();
        Zeroizing::new(hex::encode(Sha256::digest(cloud.raw_r2_token.as_bytes())))
    };
    assert_eq!(a.bucket(), resource_name(WORKSPACE));
    assert_eq!(a.bucket(), b.bucket());
    assert_eq!(a.credentials().access_key_id(), TOKEN_ID);
    assert!(a.credentials().secret_access_key() == expected.as_str());
    assert!(a.credentials().secret_access_key() == b.credentials().secret_access_key());
    assert_eq!(h.creates(Resource::Bucket), 1);
    assert_eq!(h.creates(Resource::BucketToken), 1);
    review(h.r2.delete_bucket(WORKSPACE).await);
    h.r2.delete_token(WORKSPACE).await.unwrap();
    h.r2.delete_bucket(WORKSPACE).await.unwrap();
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn lost_r2_token_value_requires_review_without_another_token() {
    let h = Harness::new();
    h.fault(Resource::BucketToken, Fault::LostResponse);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert_eq!(h.r2.list_tokens(WORKSPACE).await.unwrap().len(), 1);
    h.r2.delete_token(WORKSPACE).await.unwrap();
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn r2_rechecks_bucket_privacy_and_the_token_policy_on_replay() {
    let h = Harness::new();
    h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    h.api.0.lock().unwrap().public_bucket = true;
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.public_bucket = false;
        cloud.resources.get_mut(&Resource::BucketToken).unwrap()[0]["policies"][0]["resources"] =
            json!({format!("com.cloudflare.api.account.{ACCOUNT}"): "*"});
    }
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn provisioning_keeps_secrets_out_of_logs_and_waits_for_escrow() {
    let h = Harness::new();
    let output = Arc::new(Mutex::new(Vec::new()));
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
    let capture = output.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || Capture(capture.clone()))
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    let storage = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    let unavailable = Escrow { fail: true, ..Default::default() };
    assert!(matches!(h.fly.stage_secrets(WORKSPACE, &unavailable, Some(&storage)).await, Err(Error::Escrow)));
    assert!(h.api.0.lock().unwrap().staged.is_empty());
    for _ in 0..2 {
        h.fly.stage_secrets(WORKSPACE, &h.escrow, Some(&storage)).await.unwrap();
    }
    let cloud = h.api.0.lock().unwrap();
    let values = &cloud.staged[0]["values"];
    let db = values["KRNL_DB_KEY_HEX"].as_str().unwrap();
    let admin = values["KRNL_ADMIN_TOKEN"].as_str().unwrap();
    assert_eq!(db.len(), 64);
    assert_eq!(admin.len(), 64);
    assert!(db != admin);
    assert!(cloud.staged[0] == cloud.staged[1]);
    assert!(values["KRNL_S3_SECRET_ACCESS_KEY"] == storage.credentials().secret_access_key());
    let log = String::from_utf8(output.lock().unwrap().clone()).unwrap();
    assert!(log.contains("Staging escrowed workspace secrets"));
    for secret in [db, admin, storage.credentials().secret_access_key(), &cloud.raw_r2_token] {
        assert!(!log.contains(secret));
    }
}
