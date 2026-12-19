use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::fly::{self, Fly, MachineSettings, MachineState, ProvisioningFly, WorkosIdentity};
use super::http::{check_status, Transport};
use super::r2::{self, CredentialEscrow, Credentials, R2};
use super::secrets::{KeyEscrow, WorkspaceSecrets};
use super::*;

pub(crate) const WORKSPACE: Uuid = Uuid::from_u128(0xfaff_f240_931b_49d1_9760_ca9b_c765_cf54);
const ACCOUNT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PERMISSION: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TOKEN_ID: &str = "cccccccccccccccccccccccccccccccc";
const BUCKET_ID: &str = "dddddddddddddddddddddddddddddddd";
const FOREIGN_BUCKET_ID: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ADDRESS: &str = "fdaa:0:1::3";

struct TokenReplyPause {
    issued: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
}

#[derive(Default)]
pub(crate) struct Journal(Mutex<HashMap<(Uuid, Resource), Creation>>);

#[async_trait]
impl CreationJournal for Journal {
    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>> {
        Ok(self.0.lock().unwrap().get(&(workspace, resource)).cloned())
    }

    async fn claim(&self, workspace: Uuid, resource: Resource) -> Result<bool> {
        let mut entries = self.0.lock().unwrap();
        match entries.get(&(workspace, resource)) {
            None => {}
            Some(Creation::Rejected(status)) if *status != 409 => {}
            _ => return Ok(false),
        }
        entries.insert((workspace, resource), Creation::Pending);
        Ok(true)
    }

    async fn reject(&self, workspace: Uuid, resource: Resource, status: u16) -> Result<()> {
        let mut entries = self.0.lock().unwrap();
        let entry = entries.get_mut(&(workspace, resource)).filter(|state| **state == Creation::Pending);
        *entry.ok_or(Error::Journal)? = Creation::Rejected(status);
        Ok(())
    }

    async fn clear_pending(&self, workspace: Uuid, resource: Resource) -> Result<()> {
        let mut entries = self.0.lock().unwrap();
        if entries.get(&(workspace, resource)) != Some(&Creation::Pending) {
            return Err(Error::Journal);
        }
        entries.remove(&(workspace, resource));
        Ok(())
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
pub(crate) struct Escrow {
    fail: bool,
    lose_r2_ack: AtomicBool,
    pub(crate) fail_r2_store: AtomicBool,
    workspace: Mutex<HashMap<Uuid, WorkspaceSecrets>>,
    r2: Mutex<HashMap<Uuid, Credentials>>,
}

impl Escrow {
    pub(crate) fn unavailable() -> Self {
        Self { fail: true, ..Self::default() }
    }
}

#[async_trait]
impl KeyEscrow for Escrow {
    async fn remove(&self, workspace: Uuid) -> Result<bool> {
        if self.fail {
            return Err(Error::Escrow);
        }
        self.workspace.lock().unwrap().remove(&workspace);
        self.r2.lock().unwrap().remove(&workspace);
        Ok(false)
    }

    async fn load_or_store(&self, workspace: Uuid, proposed: WorkspaceSecrets) -> Result<WorkspaceSecrets> {
        if self.fail {
            return Err(Error::Escrow);
        }
        let mut secrets = self.workspace.lock().unwrap();
        let keys = secrets.entry(workspace).or_insert(proposed);
        Ok(WorkspaceSecrets::from_escrow(Zeroizing::new(*keys.db_key()), Zeroizing::new(keys.admin_token().into())))
    }

    async fn load(&self, workspace: Uuid) -> Result<Option<WorkspaceSecrets>> {
        if self.fail {
            return Err(Error::Escrow);
        }
        Ok(self.workspace.lock().unwrap().get(&workspace).map(|keys| {
            WorkspaceSecrets::from_escrow(Zeroizing::new(*keys.db_key()), Zeroizing::new(keys.admin_token().into()))
        }))
    }
}

#[async_trait]
impl CredentialEscrow for Escrow {
    async fn store(&self, workspace: Uuid, keys: &Credentials) -> Result<()> {
        if self.fail || self.fail_r2_store.load(Ordering::Relaxed) {
            return Err(Error::Escrow);
        }
        let mut credentials = self.r2.lock().unwrap();
        let original = credentials.entry(workspace).or_insert_with(|| copy_keys(keys));
        if original.access_key_id() == keys.access_key_id() && original.secret_access_key() == keys.secret_access_key()
        {
            if self.lose_r2_ack.swap(false, Ordering::Relaxed) {
                return Err(Error::Uncertain);
            }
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
    LostHttpResponse(u16),
    Rejected(u16),
    RejectedWithForeignBucket(u16),
    ReplacedBucket,
    LostConfirmation,
}

#[derive(Default)]
struct Cloud {
    resources: HashMap<Resource, Vec<Value>>,
    creates: HashMap<Resource, usize>,
    faults: HashMap<Resource, Fault>,
    staged: Vec<Value>,
    public_bucket: bool,
    foreign_bucket: bool,
    raw_r2_token: String,
    token_reply_pause: Option<TokenReplyPause>,
    bucket_lists: usize,
    token_pages: Vec<Value>,
    retain_deleted_token: bool,
    lose_app_listing: bool,
    machine_updates: usize,
    configured_image_digest: Option<String>,
    storage_endpoint: Option<Url>,
    lose_volume_delete: bool,
    deletes: Vec<Resource>,
}

fn add_mount_details(config: &mut Value, volume: &Value) {
    for field in ["name", "size_gb", "encrypted"] {
        config["mounts"][0][field] = volume[field].clone();
    }
}

impl Cloud {
    fn rows(&self, resource: Resource) -> Vec<Value> {
        self.resources.get(&resource).cloned().unwrap_or_default()
    }

    fn add(&mut self, resource: Resource, row: Value, answer: Value) -> Result<Value> {
        let fault = self.faults.remove(&resource);
        *self.creates.entry(resource).or_default() += 1;
        let mut row = row;
        match fault {
            Some(Fault::BeforeWrite) => return Err(Error::Uncertain),
            Some(Fault::Rejected(status)) => {
                check_status(reqwest::StatusCode::from_u16(status).unwrap())?;
            }
            Some(Fault::RejectedWithForeignBucket(_) | Fault::ReplacedBucket) => {
                row["creation_date"] = json!("2025-01-01T00:00:00Z");
                self.foreign_bucket = true;
            }
            _ => {}
        }
        self.resources.entry(resource).or_default().push(row);
        match fault {
            Some(Fault::LostConfirmation) => {
                self.lose_app_listing = true;
                Ok(answer)
            }
            Some(Fault::LostResponse) => Err(Error::Uncertain),
            Some(Fault::LostHttpResponse(status) | Fault::RejectedWithForeignBucket(status)) => {
                check_status(reqwest::StatusCode::from_u16(status).unwrap())?;
                Ok(answer)
            }
            _ => Ok(answer),
        }
    }

    fn fly(&mut self, method: Method, path: &[&str], url: &Url, body: Value) -> Result<Value> {
        let name = resource_name(WORKSPACE);
        let response = match (method, path) {
            (Method::GET, ["apps"]) => {
                if std::mem::take(&mut self.lose_app_listing) {
                    return Err(Error::Uncertain);
                }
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
                    json!({"id": "app-id", "name": name, "network": name, "organization": {"slug": "krnl-paid"}}),
                    json!({"id": name}),
                );
            }
            (Method::GET, ["apps", app]) if *app == name => self.rows(Resource::App).pop().ok_or(Error::Http(404))?,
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
                machine["version"] = json!("version-1");
                add_mount_details(&mut machine["config"], &self.resources[&Resource::Volume][0]);
                let result = self.add(Resource::Machine, machine.clone(), machine);
                if !self.rows(Resource::Machine).is_empty() {
                    self.resources.get_mut(&Resource::Volume).unwrap()[0]["attached_machine_id"] = json!("machine-id");
                }
                return result;
            }
            (Method::POST, ["apps", app, "machines", "machine-id"]) if *app == name => {
                let volume = self.resources[&Resource::Volume][0].clone();
                let machine = &mut self.resources.get_mut(&Resource::Machine).unwrap()[0];
                if body["current_version"] != machine["version"] {
                    return Err(Error::Http(409));
                }
                assert_eq!(body["skip_launch"], true);
                assert_eq!(body["config"]["mounts"], json!([{"volume": "vol_123", "path": "/data"}]));
                machine["config"] = body["config"].clone();
                add_mount_details(&mut machine["config"], &volume);
                self.machine_updates += 1;
                machine["version"] = json!(format!("version-{}", self.machine_updates + 1));
                machine["state"] = json!("stopped");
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
                if self.rows(Resource::Machine)[0]["state"] != "stopped"
                    && !url.query_pairs().any(|(key, value)| key == "force" && value == "true")
                {
                    return Err(Error::Http(409));
                }
                self.resources.remove(&Resource::Machine);
                self.deletes.push(Resource::Machine);
                self.resources.get_mut(&Resource::Volume).unwrap()[0]["attached_machine_id"] = Value::Null;
                Value::Null
            }
            (Method::DELETE, ["apps", app, "volumes", "vol_123"]) if *app == name => {
                self.resources.remove(&Resource::Volume);
                self.deletes.push(Resource::Volume);
                if std::mem::take(&mut self.lose_volume_delete) {
                    return Err(Error::Uncertain);
                }
                Value::Null
            }
            (Method::DELETE, ["apps", app, "ip_assignments", ADDRESS]) if *app == name => {
                self.resources.remove(&Resource::Flycast);
                self.deletes.push(Resource::Flycast);
                Value::Null
            }
            (Method::DELETE, ["apps", app]) if *app == name => {
                self.resources.remove(&Resource::App);
                self.deletes.push(Resource::App);
                Value::Null
            }
            _ => panic!("unexpected Fly API route"),
        };
        Ok(response)
    }

    fn r2(&mut self, method: Method, path: &[&str], url: &Url, body: Value) -> Result<Value> {
        let name = resource_name(WORKSPACE);
        let response = match (method, path) {
            (Method::GET, ["r2", "buckets"]) => {
                self.bucket_lists += 1;
                json!({"buckets": self.rows(Resource::Bucket)})
            }
            (Method::POST, ["r2", "buckets"]) => {
                assert_eq!(body, json!({"name": name}));
                let bucket = json!({"name": name, "jurisdiction": "default", "creation_date": "2026-11-28T12:01:02Z"});
                return self.add(Resource::Bucket, bucket.clone(), envelope(bucket));
            }
            (Method::GET, ["r2", "buckets", bucket]) if *bucket == name => {
                self.rows(Resource::Bucket).pop().ok_or(Error::Http(404))?
            }
            (Method::GET, ["r2", "buckets", bucket, "domains", "managed"]) if *bucket == name => {
                let id = if self.foreign_bucket { FOREIGN_BUCKET_ID } else { BUCKET_ID };
                json!({"bucketId": id, "enabled": self.public_bucket})
            }
            (Method::GET, ["r2", "buckets", bucket, "domains", "custom"]) if *bucket == name => json!({"domains": []}),
            (Method::GET, ["tokens", "permission_groups"]) => json!([{
                "name": "Workers R2 Storage Bucket Item Write", "id": PERMISSION, "is_selectable": true,
                "scopes": ["com.cloudflare.edge.r2.bucket"],
            }]),
            (Method::GET, ["tokens"]) if !self.token_pages.is_empty() => {
                let query: HashMap<_, _> = url.query_pairs().collect();
                assert_eq!(query["per_page"], "50");
                let page: usize = query["page"].parse().unwrap();
                return Ok(self.token_pages.get(page - 1).cloned().unwrap_or_else(|| envelope(json!([]))));
            }
            (Method::GET, ["tokens"]) => json!(self.rows(Resource::BucketToken)),
            (Method::GET, ["tokens", TOKEN_ID]) => self.rows(Resource::BucketToken).pop().ok_or(Error::Http(404))?,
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
                if self.rows(Resource::BucketToken).is_empty() {
                    return Err(Error::Http(404));
                }
                if !self.retain_deleted_token {
                    self.resources.remove(&Resource::BucketToken);
                    self.deletes.push(Resource::BucketToken);
                }
                json!({"id": TOKEN_ID})
            }
            (Method::DELETE, ["r2", "buckets", bucket]) if *bucket == name => {
                self.resources.remove(&Resource::Bucket);
                self.deletes.push(Resource::Bucket);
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
    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        idempotency_key: Option<&str>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        assert!(idempotency_key.is_none());
        let body = body.map(|body| serde_json::from_slice(&Zeroizing::new(body)).unwrap()).unwrap_or_default();
        let path: Vec<_> = url.path_segments().unwrap().collect();
        let (response, pause) = {
            let mut cloud = self.0.lock().unwrap();
            let mut pause = None;
            let response = match (url.host_str(), path.as_slice()) {
                (Some("api.machines.dev"), ["v1", tail @ ..]) => cloud.fly(method, tail, &url, body),
                (Some("api.cloudflare.com"), ["client", "v4", "accounts", ACCOUNT, tail @ ..]) => {
                    if method == Method::POST && tail == ["tokens"] {
                        pause = cloud.token_reply_pause.take();
                    }
                    cloud.r2(method, tail, &url, body)
                }
                _ => panic!("unexpected provider base URL"),
            }?;
            (response, pause)
        };
        if let Some(pause) = pause {
            pause.issued.send(()).unwrap();
            pause.release.await.unwrap();
        }
        Ok(Zeroizing::new(serde_json::to_vec(&response).unwrap()))
    }
}

#[derive(Clone)]
pub(crate) struct ProvisioningCloud(Arc<TestTransport>);

impl ProvisioningCloud {
    pub(crate) fn new() -> Self {
        let api = Arc::new(TestTransport::default());
        api.0.lock().unwrap().raw_r2_token = WorkspaceSecrets::generate().unwrap().admin_token().into();
        Self(api)
    }

    pub(crate) fn connect(&self, journal: Arc<dyn CreationJournal>) -> (Box<dyn ProvisioningFly>, Box<dyn R2>) {
        let mut fly = fly::Client::with_test_transport(journal.clone(), self.0.clone());
        if let Some(digest) = &self.0 .0.lock().unwrap().configured_image_digest {
            fly.use_image_digest(digest).unwrap();
        }
        let mut r2 = r2::Client::with_test_transport(journal, self.0.clone());
        r2.storage_endpoint = self.0 .0.lock().unwrap().storage_endpoint.clone();
        (Box::new(fly), Box::new(r2))
    }

    pub(crate) fn use_storage(&self, endpoint: Url) {
        self.0 .0.lock().unwrap().storage_endpoint = Some(endpoint);
    }

    pub(crate) fn lose_volume_delete_response(&self) {
        self.0 .0.lock().unwrap().lose_volume_delete = true;
    }

    pub(crate) fn has_resource(&self, resource: Resource) -> bool {
        !self.0 .0.lock().unwrap().rows(resource).is_empty()
    }

    pub(crate) fn deletions(&self) -> Vec<Resource> {
        self.0 .0.lock().unwrap().deletes.clone()
    }

    pub(crate) fn configure_image_digest(&self, digest: String) {
        self.0 .0.lock().unwrap().configured_image_digest = Some(digest);
    }

    pub(crate) fn pause_token_reply(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (issued, waiting) = oneshot::channel();
        let (resume, release) = oneshot::channel();
        self.0 .0.lock().unwrap().token_reply_pause = Some(TokenReplyPause { issued, release });
        (waiting, resume)
    }

    pub(crate) fn matches_storage_credentials(&self, keys: &Credentials) -> bool {
        let cloud = self.0 .0.lock().unwrap();
        let expected = Zeroizing::new(hex::encode(Sha256::digest(cloud.raw_r2_token.as_bytes())));
        keys.access_key_id() == TOKEN_ID && keys.secret_access_key() == expected.as_str()
    }

    pub(crate) fn lose_app_confirmation(&self) {
        self.0 .0.lock().unwrap().faults.insert(Resource::App, Fault::LostConfirmation);
    }

    pub(crate) fn lose_create_response(&self) {
        self.0 .0.lock().unwrap().faults.insert(Resource::App, Fault::LostResponse);
    }

    pub(crate) fn duplicate_app(&self) {
        let mut cloud = self.0 .0.lock().unwrap();
        let rows = cloud.resources.get_mut(&Resource::App).unwrap();
        let mut duplicate = rows[0].clone();
        duplicate["id"] = json!("foreign-app");
        rows.push(duplicate);
    }

    pub(crate) fn replace_volume(&self) {
        self.0 .0.lock().unwrap().resources.get_mut(&Resource::Volume).unwrap()[0]["id"] = json!("foreign-volume");
    }

    pub(crate) fn replace_flycast(&self) {
        self.0 .0.lock().unwrap().resources.get_mut(&Resource::Flycast).unwrap()[0]["ip"] = json!("fdaa:0:1::4");
    }

    pub(crate) fn creates(&self, resource: Resource) -> usize {
        self.0 .0.lock().unwrap().creates.get(&resource).copied().unwrap_or_default()
    }

    pub(crate) fn key_stages(&self) -> usize {
        self.0 .0.lock().unwrap().staged.len()
    }

    pub(crate) fn machine_env(&self) -> Value {
        self.0 .0.lock().unwrap().resources[&Resource::Machine][0]["config"]["env"].clone()
    }

    pub(crate) fn machine_state(&self) -> String {
        self.0 .0.lock().unwrap().resources[&Resource::Machine][0]["state"].as_str().unwrap().into()
    }

    pub(crate) fn machine_image(&self) -> String {
        self.0 .0.lock().unwrap().resources[&Resource::Machine][0]["config"]["image"].as_str().unwrap().into()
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
    MachineSettings {
        host: "workspace.krnlcloud.test",
        identity: WorkosIdentity::Solo("user_solo"),
        workos_issuer: "https://auth.krnlcloud.test",
        workos_jwks_url: "https://api.workos.test/sso/jwks/client",
        workos_audience: None,
        workos_allowed_origin: "https://cloud.krnlcloud.test",
        initialise: true,
        restore: None,
    }
}

fn review<T>(result: Result<T>) {
    assert!(matches!(result, Err(Error::OperatorReview(_))));
}

#[tokio::test]
async fn fly_creates_once_and_replays_recorded_resources() {
    let h = Harness::new();
    let first = h.fly_resources().await;
    assert_eq!(h.fly_resources().await, first);
    for kind in [Resource::App, Resource::Flycast, Resource::Volume, Resource::Machine] {
        assert_eq!(h.creates(kind), 1);
    }
    assert_eq!(h.journal.read(WORKSPACE, Resource::App).await.unwrap(), Some(Creation::Recorded("app-id".into())));

    h.fly.start_machine(WORKSPACE, settings()).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Started).await.unwrap();
    h.fly.stop_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Stopped).await.unwrap();
    let updated = h.fly.update_machine(WORKSPACE, MachineSettings { initialise: false, ..settings() }).await.unwrap();
    assert_eq!(updated.id, first.1);
    assert_eq!(h.api.0.lock().unwrap().resources[&Resource::Machine][0]["config"]["mounts"][0]["encrypted"], true);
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
async fn fly_rejects_a_delayed_update_after_a_replacement_worker_restarts() {
    struct DelayedUpdate {
        api: Arc<TestTransport>,
        received: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    #[async_trait]
    impl Transport for DelayedUpdate {
        async fn send(
            &self,
            method: Method,
            url: Url,
            body: Option<Vec<u8>>,
            idempotency_key: Option<&str>,
        ) -> Result<Zeroizing<Vec<u8>>> {
            if method == Method::POST && url.path().ends_with("/machines/machine-id") {
                self.received.notify_one();
                self.release.notified().await;
            }
            self.api.send(method, url, body, idempotency_key).await
        }
    }

    let h = Harness::new();
    h.fly_resources().await;
    h.fly.stop_machine(WORKSPACE).await.unwrap();
    let delayed = Arc::new(DelayedUpdate {
        api: h.api.clone(),
        received: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let stale = fly::Client::with_test_transport(h.journal.clone(), delayed.clone());
    let regular = || MachineSettings { initialise: false, ..settings() };
    let (result, ()) = tokio::join!(stale.update_machine(WORKSPACE, regular()), async {
        delayed.received.notified().await;
        h.fly.update_machine(WORKSPACE, regular()).await.unwrap();
        h.fly.start_machine(WORKSPACE, regular()).await.unwrap();
        delayed.release.notify_one();
    });
    assert!(matches!(result, Err(Error::Http(409))));

    let replay = h.fly.update_machine(WORKSPACE, regular()).await.unwrap();
    assert_eq!(replay.state, "started");
    assert_eq!(h.api.0.lock().unwrap().machine_updates, 1);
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
    assert!(h.r2.list_tokens(WORKSPACE).await.unwrap().is_empty());
    h.r2.delete_bucket(WORKSPACE).await.unwrap();
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn removal_refuses_an_unrecorded_token_with_a_foreign_scope() {
    let h = Harness::new();
    h.fault(Resource::BucketToken, Fault::LostResponse);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.resources.get_mut(&Resource::BucketToken).unwrap()[0]["policies"][0]["resources"] =
            json!({format!("com.cloudflare.api.account.{ACCOUNT}"): "*"});
    }
    review(h.r2.delete_token(WORKSPACE).await);
    assert_eq!(h.r2.list_tokens(WORKSPACE).await.unwrap().len(), 1);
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
    // Concurrent tests can register these callsites. Keep both dispatchers in the interest cache.
    let _other_threads = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    let storage = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    let unavailable = Escrow { fail: true, ..Default::default() };
    assert!(matches!(h.fly.stage_secrets(WORKSPACE, settings(), &unavailable, &storage).await, Err(Error::Escrow)));
    assert!(h.api.0.lock().unwrap().staged.is_empty());
    for _ in 0..2 {
        h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await.unwrap();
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

#[tokio::test]
async fn fly_stages_only_keys_loaded_from_escrow_for_its_workspace() {
    let h = Harness::new();
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    WorkspaceSecrets::escrow(Uuid::nil(), &h.escrow).await.unwrap();
    review(h.fly.stage_escrowed_secrets(WORKSPACE, settings(), &h.escrow, None).await);
    assert!(h.api.0.lock().unwrap().staged.is_empty());

    WorkspaceSecrets::escrow(WORKSPACE, &h.escrow).await.unwrap();
    h.fly.stage_escrowed_secrets(WORKSPACE, settings(), &h.escrow, None).await.unwrap();
    assert_eq!(h.api.0.lock().unwrap().staged.len(), 1);
}

#[tokio::test]
async fn fly_stages_no_secrets_if_an_unrecorded_machine_is_in_the_app() {
    let h = Harness::new();
    let app = h.fly.ensure_app(WORKSPACE).await.unwrap();
    let volume = h.fly.ensure_volume(WORKSPACE).await.unwrap();
    let storage = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    h.api.0.lock().unwrap().resources.insert(
        Resource::Machine,
        vec![json!({
            "id": "other-machine", "name": app.name, "region": "sin", "state": "stopped",
            "config": {
                "metadata": {"krnl_workspace_id": Uuid::nil().to_string()},
                "mounts": [{"volume": volume.id, "path": "/data"}],
            },
        })],
    );

    let staged = h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await;
    assert!(h.api.0.lock().unwrap().staged.is_empty());
    review(staged);
}

#[tokio::test]
async fn fly_rejects_drift_on_the_recorded_machine_before_start_or_acceptance() {
    let cases = [
        ("/image", json!(format!("registry.fly.io/krnl-serve@sha256:{}", "b".repeat(64)))),
        ("/guest/memory_mb", json!(1024)),
        ("/mounts/0/path", json!("/other")),
        ("/mounts/0/name", json!("foreign-volume")),
        ("/mounts/0/size_gb", json!(4)),
        ("/mounts/0/encrypted", json!(false)),
        ("/services/0/ports/0/start_port", json!(80)),
        ("/env/KRNL_ALLOWED_HOSTS", json!("foreign.example.com")),
        ("/env/KRNL_EXPORT_SCRATCH_DIR", json!("/data")),
        ("/env/KRNL_INIT", json!("0")),
        ("/containers", json!([{"image": "other-image"}])),
        ("/init", json!({"entrypoint": ["/other"]})),
        ("/init", json!({"cmd": ["/other"]})),
        ("/processes", json!([{"exec": ["/other"]}])),
    ];
    for (path, value) in cases {
        let h = Harness::new();
        h.fly_resources().await;
        {
            let mut cloud = h.api.0.lock().unwrap();
            let machine = &mut cloud.resources.get_mut(&Resource::Machine).unwrap()[0];
            machine["state"] = json!("stopped");
            let (parent, key) = path.rsplit_once('/').unwrap();
            machine["config"].pointer_mut(parent).unwrap()[key] = value;
        }
        let start = h.fly.start_machine(WORKSPACE, settings()).await;
        assert!(matches!(start, Err(Error::OperatorReview(_))), "stopped machine drift at {path}");
        {
            let mut cloud = h.api.0.lock().unwrap();
            let machine = &mut cloud.resources.get_mut(&Resource::Machine).unwrap()[0];
            assert_eq!(machine["state"], "stopped");
            machine["state"] = json!("started");
        }
        let start = h.fly.start_machine(WORKSPACE, settings()).await;
        assert!(matches!(start, Err(Error::OperatorReview(_))), "started machine drift at {path}");
        review(h.fly.ensure_machine(WORKSPACE, settings()).await);
    }
}

#[tokio::test]
async fn r2_rejected_create_never_claims_a_foreign_bucket() {
    for status in [409, 403] {
        let h = Harness::new();
        h.fault(Resource::Bucket, Fault::RejectedWithForeignBucket(status));
        assert!(h.r2.allocate(WORKSPACE, &h.escrow).await.is_err());
        review(h.r2.allocate(WORKSPACE, &h.escrow).await);
        assert_eq!(h.journal.read(WORKSPACE, Resource::Bucket).await.unwrap(), Some(Creation::Rejected(status)));
        assert_eq!(h.creates(Resource::Bucket), 1);
        assert_eq!(h.creates(Resource::BucketToken), 0);
    }
}

#[tokio::test]
async fn r2_requires_the_bucket_creation_timestamp_from_the_successful_reply() {
    let h = Harness::new();
    h.fault(Resource::Bucket, Fault::ReplacedBucket);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert_eq!(h.creates(Resource::BucketToken), 0);
}

async fn r2_ambiguous_create_checks_inventory_without_claiming_an_unproven_bucket(fault: Fault) {
    let h = Harness::new();
    h.fault(Resource::Bucket, fault);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert!(h.api.0.lock().unwrap().bucket_lists >= 2);
    review(h.r2.allocate(WORKSPACE, &h.escrow).await);
    assert!(recorded_id(h.journal.read(WORKSPACE, Resource::Bucket).await.unwrap().as_ref()).is_none());
    assert_eq!(h.creates(Resource::Bucket), 1);
    assert_eq!(h.creates(Resource::BucketToken), 0);
}

#[tokio::test]
async fn r2_reconciles_transport_failure() {
    r2_ambiguous_create_checks_inventory_without_claiming_an_unproven_bucket(Fault::LostResponse).await;
}

#[tokio::test]
async fn r2_reconciles_http_408() {
    r2_ambiguous_create_checks_inventory_without_claiming_an_unproven_bucket(Fault::LostHttpResponse(408)).await;
}

#[tokio::test]
async fn r2_reconciles_http_429() {
    r2_ambiguous_create_checks_inventory_without_claiming_an_unproven_bucket(Fault::LostHttpResponse(429)).await;
}

#[tokio::test]
async fn r2_reconciles_http_503() {
    r2_ambiguous_create_checks_inventory_without_claiming_an_unproven_bucket(Fault::LostHttpResponse(503)).await;
}

#[tokio::test]
async fn r2_retries_a_permission_rejection_after_an_empty_inventory() {
    let h = Harness::new();
    // Cloudflare AccessDenied is a pre-write rejection for insufficient permissions.
    h.fault(Resource::Bucket, Fault::Rejected(403));
    assert!(matches!(h.r2.ensure_bucket(WORKSPACE).await, Err(Error::Http(403))));
    h.r2.ensure_bucket(WORKSPACE).await.unwrap();
    assert_eq!(h.creates(Resource::Bucket), 2);
}

#[tokio::test]
async fn r2_finds_the_workspace_token_on_page_two_without_pagination_metadata() {
    let h = Harness::new();
    h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    {
        let mut cloud = h.api.0.lock().unwrap();
        let unrelated: Vec<_> = (0..50).map(|i| json!({"id": format!("{i:032x}"), "name": "unrelated"})).collect();
        cloud.token_pages = vec![envelope(json!(unrelated)), envelope(json!(cloud.rows(Resource::BucketToken)))];
    }
    let tokens = h.r2.list_tokens(WORKSPACE).await.unwrap();
    assert_eq!(tokens.len(), 1);
    assert_eq!(tokens[0].id, TOKEN_ID);
    h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn r2_revokes_the_recorded_token_even_if_it_is_renamed_and_has_no_list_policy() {
    let h = Harness::new();
    h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    {
        let mut cloud = h.api.0.lock().unwrap();
        let token = &mut cloud.resources.get_mut(&Resource::BucketToken).unwrap()[0];
        token["name"] = json!("renamed");
        token.as_object_mut().unwrap().remove("policies");
    }
    h.r2.delete_token(WORKSPACE).await.unwrap();
    assert!(h.api.0.lock().unwrap().rows(Resource::BucketToken).is_empty());
    h.r2.delete_token(WORKSPACE).await.unwrap();
}

#[tokio::test]
async fn r2_revocation_confirms_absence_after_delete() {
    let h = Harness::new();
    h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    h.api.0.lock().unwrap().retain_deleted_token = true;
    review(h.r2.delete_token(WORKSPACE).await);
}

#[tokio::test]
async fn r2_incomplete_inventory_does_not_establish_revocation() {
    let h = Harness::new();
    h.api.0.lock().unwrap().token_pages = vec![json!({
        "success": true, "result": [],
        "result_info": {"page": 1, "per_page": 50, "total_count": 20},
    })];
    assert!(matches!(h.r2.delete_token(WORKSPACE).await, Err(Error::Uncertain)));
}

#[tokio::test]
async fn fly_template_supplies_krnl_serve_startup_settings() {
    use krnl_api::backup::BackupConfig;
    use krnl_api::remote_auth::{parse_allowed_origin, AuthMode, RemoteAuth, WorkosConfig};
    use krnl_api::storage::{parse_public_origin, DEFAULT_DELETE_GRACE};
    use krnl_api::storage_s3::S3Config;
    use std::time::Duration;

    let h = Harness::new();
    let storage = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    h.fly.ensure_volume(WORKSPACE).await.unwrap();
    h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await.unwrap();
    h.fly.ensure_machine(WORKSPACE, settings()).await.unwrap();
    let cloud = h.api.0.lock().unwrap();
    let env = &cloud.resources[&Resource::Machine][0]["config"]["env"];
    let secrets = &cloud.staged[0]["values"];
    let get = |name: &str| env[name].as_str().or_else(|| secrets[name].as_str());
    let mode: AuthMode = get("KRNL_AUTH_MODE").unwrap().parse().unwrap();
    assert!(mode == AuthMode::Workos);
    let mut auth =
        WorkosConfig::new(get("KRNL_WORKOS_JWKS_URL").unwrap().parse().unwrap(), get("KRNL_WORKOS_ISSUER").unwrap());
    auth.subject = get("KRNL_WORKOS_SUBJECT").map(str::to_owned);
    auth.org_id = get("KRNL_WORKOS_ORG_ID").map(str::to_owned);
    assert_eq!(auth.subject.as_deref(), Some("user_solo"));
    assert!(auth.org_id.is_none());
    RemoteAuth::workos(auth, get("KRNL_ADMIN_TOKEN")).unwrap();
    let origin = parse_public_origin(get("KRNL_PUBLIC_ORIGIN").unwrap()).unwrap();
    assert_eq!(origin.host_str(), get("KRNL_ALLOWED_HOSTS"));
    assert_eq!(
        parse_allowed_origin(get("KRNL_WORKOS_ALLOWED_ORIGIN").unwrap()).unwrap(),
        "https://cloud.krnlcloud.test",
    );
    assert!(S3Config::from_env(|name| get(name).map(str::to_owned)).unwrap().is_some());
    assert_eq!(get("KRNL_S3_PREFIX"), Some(format!("workspaces/{WORKSPACE}").as_str()));
    assert_eq!(get(krnl_api::backup::EXPORT_SCRATCH_ENV), Some("/tmp"));
    let interval = get("KRNL_BACKUP_INTERVAL_SECS").unwrap().parse().unwrap();
    let backups = BackupConfig::new(Duration::from_secs(interval), 24).unwrap();
    assert_eq!(interval, 3600);
    assert!(DEFAULT_DELETE_GRACE >= backups.window());
    assert_eq!(get("KRNL_INIT"), Some("1"));
    assert_eq!(get("KRNL_DB_KEY_HEX").unwrap().len(), 64);
}

#[tokio::test]
async fn fly_does_not_adopt_an_app_after_an_uncertain_create() {
    let h = Harness::new();
    h.fault(Resource::App, Fault::LostResponse);
    review(h.fly.ensure_app(WORKSPACE).await);
    review(h.fly.ensure_app(WORKSPACE).await);
    assert_eq!(h.fly.list_apps(WORKSPACE).await.unwrap().len(), 1);
    assert_eq!(h.journal.read(WORKSPACE, Resource::App).await.unwrap(), Some(Creation::Pending));
    assert_eq!(h.creates(Resource::App), 1);
}

#[tokio::test]
async fn fly_only_stages_secrets_to_the_verified_recorded_machine() {
    let h = Harness::new();
    h.fly_resources().await;
    let storage = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await.unwrap();
    {
        let mut cloud = h.api.0.lock().unwrap();
        let machines = cloud.resources.get_mut(&Resource::Machine).unwrap();
        let mut other = machines[0].clone();
        other["id"] = json!("other-machine");
        machines.push(other);
    }
    review(h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await);
    {
        let mut cloud = h.api.0.lock().unwrap();
        let machines = cloud.resources.get_mut(&Resource::Machine).unwrap();
        machines.pop();
        machines[0]["config"]["init"] = json!({"entrypoint": ["/other"]});
    }
    review(h.fly.stage_secrets(WORKSPACE, settings(), &h.escrow, &storage).await);
    assert_eq!(h.api.0.lock().unwrap().staged.len(), 1);
}

#[tokio::test]
async fn r2_can_revoke_a_created_token_even_when_escrow_fails() {
    let h = Harness::new();
    let unavailable = Escrow { fail: true, ..Default::default() };
    assert!(matches!(h.r2.allocate(WORKSPACE, &unavailable).await, Err(Error::Escrow)));
    h.r2.delete_token(WORKSPACE).await.unwrap();
    assert!(h.api.0.lock().unwrap().rows(Resource::BucketToken).is_empty());
}

#[tokio::test]
async fn r2_retries_escrow_after_a_lost_ack_without_minting_another_token() {
    let h = Harness::new();
    h.escrow.lose_r2_ack.store(true, Ordering::Relaxed);
    assert!(matches!(h.r2.allocate(WORKSPACE, &h.escrow).await, Err(Error::Uncertain)));
    let replay = h.r2.allocate(WORKSPACE, &h.escrow).await.unwrap();
    assert_eq!(replay.credentials().access_key_id(), TOKEN_ID);
    assert_eq!(h.creates(Resource::BucketToken), 1);
}

#[tokio::test]
async fn fly_team_template_binds_the_organisation() {
    let h = Harness::new();
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    h.fly.ensure_volume(WORKSPACE).await.unwrap();
    h.fly
        .ensure_machine(WORKSPACE, MachineSettings { identity: WorkosIdentity::Team("org_team"), ..settings() })
        .await
        .unwrap();
    let cloud = h.api.0.lock().unwrap();
    let env = &cloud.resources[&Resource::Machine][0]["config"]["env"];
    assert_eq!(env["KRNL_WORKOS_ORG_ID"], "org_team");
    assert!(env.get("KRNL_WORKOS_SUBJECT").is_none());
}

#[tokio::test]
async fn fly_accepts_an_existing_machine_with_the_default_export_scratch_directory() {
    let h = Harness::new();
    h.fly_resources().await;
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.resources.get_mut(&Resource::Machine).unwrap()[0]["config"]["env"]
            .as_object_mut()
            .unwrap()
            .remove(krnl_api::backup::EXPORT_SCRATCH_ENV);
    }
    h.fly.start_machine(WORKSPACE, settings()).await.unwrap();
}
