use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
    app_reply_id: Option<String>,
    omit_new_app: bool,
    omit_detail_network: bool,
    replacing: bool,
    refuse_next_start: bool,
    machine_updates: usize,
    configured_image_digest: Option<String>,
    storage_endpoint: Option<Url>,
    lose_volume_delete: bool,
    deletes: Vec<Resource>,
    /// Every start, stop and suspend that Fly was sent, in order.
    commands: Vec<String>,
    commands_down: bool,
    lose_suspend_reply: bool,
    guest: Guest,
}

/// The core inside the machine, as far as sleep goes. A resumed machine still has the time it slept at.
#[derive(Default)]
pub(crate) struct Guest {
    /// What time it is. None: a core from before sleep.
    pub(crate) clock: Option<Box<dyn Fn() -> i64 + Send>>,
    /// How many looks after a resume still see the old time.
    pub(crate) late_clock: usize,
    behind: usize,
    pub(crate) busy: bool,
    pub(crate) wake_at: Option<i64>,
    pub(crate) fail_backup: bool,
    /// The next ask ends before the copy does.
    pub(crate) late_copy: bool,
    pub(crate) asked: usize,
    pub(crate) fenced: bool,
    /// What it says of its backups and volume. None: a core from before that question.
    pub(crate) vitals: Option<krnl_api::hosted::provisioning::Vitals>,
    pub(crate) pause_health: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Guest {
    pub(crate) fn now(&mut self) -> Option<i64> {
        let now = self.clock.as_ref()?();
        if self.behind > 0 {
            self.behind -= 1;
            return Some(now - 3600);
        }
        Some(now)
    }
}

fn growing_mount(volume: &Value) -> Value {
    json!([{
        "volume": volume["id"], "path": "/data",
        "extend_threshold_percent": 80, "add_size_gb": 1, "size_gb_limit": 10,
    }])
}

fn add_mount_details(config: &mut Value, volume: &Value) {
    config["init"] = json!({});
    config["restart"] = json!({"policy":"on-failure", "max_retries":10});
    config["services"][0]["force_instance_key"] = Value::Null;
    config["services"][0]["autostop"] = json!(false);
    config["services"][0]["ports"][0].as_object_mut().unwrap().remove("force_https");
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
        if let ["apps", _, "machines", machine_id, ..] = path {
            if let Some(machine) = self.rows(Resource::Machine).first() {
                assert_eq!(machine["id"], *machine_id);
            }
        }
        let response = match (method, path) {
            (Method::GET, ["apps"]) => {
                if std::mem::take(&mut self.lose_app_listing) {
                    return Err(Error::Uncertain);
                }
                assert!(url.query_pairs().any(|(key, value)| key == "org_slug" && value == "krnl-paid"));
                let mut apps = self.rows(Resource::App);
                if self.omit_new_app {
                    apps.clear();
                }
                for app in &mut apps {
                    app.as_object_mut().unwrap().remove("organization");
                }
                json!({"apps": apps, "total_apps": apps.len()})
            }
            (Method::POST, ["apps"]) => {
                assert_eq!(body["name"], name);
                assert_eq!(body["org_slug"], "krnl-paid");
                assert_eq!(body["network"], name);
                assert_eq!(body["idempotency_key"], name);
                return self.add(
                    Resource::App,
                    json!({"id": "app-id", "name": name, "network": name, "status": "pending",
                           "organization": {"slug": "krnl-paid"}, "internal_numeric_id": 123}),
                    json!({"id": self.app_reply_id.as_deref().unwrap_or("app-id"), "created_at": 1797858625000_i64}),
                );
            }
            (Method::GET, ["apps", app]) if *app == name => {
                let mut row = self.rows(Resource::App).pop().ok_or(Error::Http(404))?;
                if self.omit_detail_network {
                    row.as_object_mut().unwrap().remove("network");
                }
                row
            }
            (Method::GET, ["apps", app, "ip_assignments"]) if *app == name => {
                json!({"ips": self.rows(Resource::Flycast)})
            }
            (Method::POST, ["apps", app, "ip_assignments"]) if *app == name => {
                assert_eq!(body, json!({"type": "private_v6", "org_slug": "krnl-paid", "network": "gateway"}));
                let ip = json!({"ip": ADDRESS, "region": "global", "service_name": null, "shared": false,
                                "created_at": "2026-12-21T00:00:00Z", "egress": false, "ip_pair": null, "network": {"name": "gateway", "org_slug": "krnl-paid"}});
                return self.add(Resource::Flycast, ip.clone(), ip);
            }
            (Method::GET, ["apps", app, "volumes"]) if *app == name => json!(self.rows(Resource::Volume)),
            (Method::POST, ["apps", app, "volumes"]) if *app == name => {
                assert_eq!(body["region"], "sin");
                if !self.creates.contains_key(&Resource::Volume) {
                    assert_eq!(body["size_gb"], 3, "a new workspace's disk");
                }
                assert_eq!(body["encrypted"], true);
                let mut volume = body;
                volume["id"] =
                    json!(format!("vol_{}", 123 + self.creates.get(&Resource::Volume).copied().unwrap_or_default()));
                volume["state"] = json!("created");
                volume["attached_machine_id"] = Value::Null;
                volume["attached_alloc_id"] = Value::Null;
                volume["type"] = json!("local");
                volume["fstype"] = json!("ext4");
                return self.add(Resource::Volume, volume.clone(), volume);
            }
            (Method::GET, ["apps", app, "machines"]) if *app == name => json!(self.rows(Resource::Machine)),
            (Method::POST, ["apps", app, "machines"]) if *app == name => {
                assert_eq!(body["region"], "sin");
                assert_eq!(body["skip_launch"], true);
                assert_eq!(body["name"], name);
                assert_eq!(body["config"]["guest"], json!({"cpu_kind": "shared", "cpus": 1, "memory_mb": 512}));
                let volume = self.resources[&Resource::Volume].last().unwrap().clone();
                assert_eq!(body["config"]["mounts"], growing_mount(&volume));
                assert_eq!(body["config"]["metadata"]["krnl_workspace_id"], WORKSPACE.to_string());
                assert_eq!(
                    body["config"]["services"][0]["ports"],
                    json!([{"port": 80, "handlers": ["http"], "force_https": false}])
                );
                let mut machine = body;
                let number = self.creates.get(&Resource::Machine).copied().unwrap_or_default();
                let id = if number == 0 { "machine-id".into() } else { format!("machine-{number}") };
                machine["id"] = json!(id);
                machine["state"] = json!("created");
                machine["version"] = json!("version-1");
                machine["instance_id"] = json!("instance-1");
                add_mount_details(&mut machine["config"], &volume);
                let result = self.add(Resource::Machine, machine.clone(), machine);
                if !self.rows(Resource::Machine).is_empty() {
                    self.resources.get_mut(&Resource::Volume).unwrap().last_mut().unwrap()["attached_machine_id"] =
                        json!(id);
                }
                return result;
            }
            (Method::POST, ["apps", app, "machines", _]) if *app == name => {
                let volume = self.resources[&Resource::Volume].last().unwrap().clone();
                let machine = &mut self.resources.get_mut(&Resource::Machine).unwrap()[0];
                if body["current_version"] != machine["version"] {
                    return Err(Error::Http(409));
                }
                assert_eq!(body["skip_launch"], true);
                assert_eq!(body["config"]["mounts"], growing_mount(&volume));
                machine["config"] = body["config"].clone();
                add_mount_details(&mut machine["config"], &volume);
                self.machine_updates += 1;
                self.replacing = true;
                machine["version"] = json!(format!("version-{}", self.machine_updates + 1));
                machine["state"] = json!("stopped");
                machine.clone()
            }
            (Method::POST, ["apps", app, "machines", _, action @ ("start" | "stop" | "suspend")]) if *app == name => {
                self.commands.push((*action).into());
                if self.commands_down {
                    return Err(Error::Uncertain);
                }
                if *action == "start" && (self.replacing || std::mem::take(&mut self.refuse_next_start)) {
                    return Err(Error::Http(412));
                }
                if *action == "stop" {
                    assert_eq!(body, json!({"signal":"SIGTERM", "timeout":"45s"}));
                }
                let machine = &mut self.resources.get_mut(&Resource::Machine).unwrap()[0];
                if *action == "suspend" && machine["state"] != "started" {
                    return Err(Error::Http(412));
                }
                self.guest.behind = if machine["state"] == "suspended" { self.guest.late_clock } else { 0 };
                machine["state"] = json!(match *action {
                    "start" => "started",
                    "stop" => "stopped",
                    _ => "suspended",
                });
                if *action == "suspend" && std::mem::take(&mut self.lose_suspend_reply) {
                    return Err(Error::Uncertain);
                }
                json!({"ok": true})
            }
            (Method::GET, ["apps", app, "machines", _, "wait"]) if *app == name => {
                let expected = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
                let actual =
                    self.rows(Resource::Machine).pop().map(|m| m["state"].clone()).unwrap_or(json!("destroyed"));
                assert!(url.query_pairs().any(|(key, value)| key == "timeout" && value == "30"));
                if actual != expected.as_ref() {
                    check_status(reqwest::StatusCode::REQUEST_TIMEOUT)?;
                }
                if expected == "stopped" {
                    self.replacing = false;
                }
                json!({"ok":true, "state":actual, "event_id":"event", "version":"version-2"})
            }
            (Method::POST, ["apps", app, "secrets"]) if *app == name => {
                self.staged.push(body);
                json!({"version": self.staged.len()})
            }
            (Method::DELETE, ["apps", app, "machines", _]) if *app == name => {
                if self.rows(Resource::Machine)[0]["state"] != "stopped"
                    && !url.query_pairs().any(|(key, value)| key == "force" && value == "true")
                {
                    return Err(Error::Http(409));
                }
                self.resources.remove(&Resource::Machine);
                self.deletes.push(Resource::Machine);
                if let Some(volumes) = self.resources.get_mut(&Resource::Volume) {
                    volumes.last_mut().unwrap()["attached_machine_id"] = Value::Null;
                }
                json!({"ok":true})
            }
            (Method::DELETE, ["apps", app, "volumes", id]) if *app == name => {
                let volumes = self.resources.get_mut(&Resource::Volume).unwrap();
                let index = volumes.iter().position(|v| v["id"] == *id).unwrap();
                let mut deleted = volumes.remove(index);
                deleted["state"] = json!("destroyed");
                self.deletes.push(Resource::Volume);
                if std::mem::take(&mut self.lose_volume_delete) {
                    return Err(Error::Uncertain);
                }
                deleted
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
                assert_eq!(body, json!({"name": name, "locationHint": "apac"}));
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
        Ok(Zeroizing::new(if response.is_null() { Vec::new() } else { serde_json::to_vec(&response).unwrap() }))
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

    pub(crate) fn lose_disk_and_machine(&self) {
        let mut cloud = self.0 .0.lock().unwrap();
        cloud.resources.remove(&Resource::Machine);
        cloud.resources.remove(&Resource::Volume);
    }

    /// What Fly does by itself when a disk is nearly full: the disk and the machine's mount both say the new size.
    pub(crate) fn grow_disk(&self, size_gb: u32) {
        let mut cloud = self.0 .0.lock().unwrap();
        cloud.resources.get_mut(&Resource::Volume).unwrap().last_mut().unwrap()["size_gb"] = json!(size_gb);
        cloud.resources.get_mut(&Resource::Machine).unwrap()[0]["config"]["mounts"][0]["size_gb"] = json!(size_gb);
    }

    pub(crate) fn volumes(&self) -> Vec<Value> {
        self.0 .0.lock().unwrap().rows(Resource::Volume)
    }

    pub(crate) fn interrupt_create(&self, resource: Resource) {
        self.0 .0.lock().unwrap().faults.insert(resource, Fault::BeforeWrite);
    }

    pub(crate) fn lose_reply(&self, resource: Resource) {
        self.0 .0.lock().unwrap().faults.insert(resource, Fault::LostResponse);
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

    pub(crate) fn machine_config(&self) -> Value {
        self.0 .0.lock().unwrap().resources[&Resource::Machine][0]["config"].clone()
    }

    pub(crate) fn machine_env(&self) -> Value {
        self.0 .0.lock().unwrap().resources[&Resource::Machine][0]["config"]["env"].clone()
    }

    pub(crate) fn exit_machine(&self) {
        self.0 .0.lock().unwrap().resources.get_mut(&Resource::Machine).unwrap()[0]["state"] = json!("stopped");
    }

    /// The commands sent since the last time this was asked.
    pub(crate) fn commands(&self) -> Vec<String> {
        std::mem::take(&mut self.0 .0.lock().unwrap().commands)
    }

    pub(crate) fn commands_down(&self, down: bool) {
        self.0 .0.lock().unwrap().commands_down = down;
    }

    pub(crate) fn lose_suspend_reply(&self) {
        self.0 .0.lock().unwrap().lose_suspend_reply = true;
    }

    pub(crate) fn guest<T>(&self, f: impl FnOnce(&mut Guest) -> T) -> T {
        f(&mut self.0 .0.lock().unwrap().guest)
    }

    pub(crate) fn refuse_next_start(&self) {
        self.0 .0.lock().unwrap().refuse_next_start = true;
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
async fn fly_reads_by_name_and_records_only_the_confirmed_inventory_id() {
    for reply in [None, Some(resource_name(WORKSPACE)), Some("different-id".into())] {
        let h = Harness::new();
        h.api.0.lock().unwrap().app_reply_id = reply.clone();
        let result = h.fly.ensure_app(WORKSPACE).await;
        if reply.as_deref() == Some("different-id") {
            review(result);
            assert_eq!(h.journal.read(WORKSPACE, Resource::App).await.unwrap(), Some(Creation::Pending));
        } else {
            assert_eq!(result.unwrap().id, "app-id");
            assert_eq!(
                h.journal.read(WORKSPACE, Resource::App).await.unwrap(),
                Some(Creation::Recorded("app-id".into()))
            );
        }
    }
}

/// Fly makes a disk larger by itself. It stays the workspace's disk: it starts, changes its core and is removed.
#[tokio::test]
async fn a_disk_that_fly_made_larger_is_still_the_workspaces() {
    let h = Harness::new();
    let first = h.fly_resources().await;
    ProvisioningCloud(h.api.clone()).grow_disk(5);
    assert_eq!(h.fly.ensure_volume(WORKSPACE).await.unwrap().id, first.0);
    h.fly.start_machine(WORKSPACE, settings()).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Started).await.unwrap();
    h.fly.stop_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Stopped).await.unwrap();
    // A machine made before disks could grow gets that with its next change.
    for setting in ["extend_threshold_percent", "add_size_gb", "size_gb_limit"] {
        let mut cloud = h.api.0.lock().unwrap();
        let machine = &mut cloud.resources.get_mut(&Resource::Machine).unwrap()[0];
        machine["config"]["mounts"][0].as_object_mut().unwrap().remove(setting).unwrap();
    }
    h.fly.update_machine(WORKSPACE, MachineSettings { initialise: false, ..settings() }).await.unwrap();
    let mount = h.api.0.lock().unwrap().resources[&Resource::Machine][0]["config"]["mounts"][0].clone();
    assert_eq!(mount["size_gb"], 5);
    assert_eq!(mount["size_gb_limit"], 10);
    h.fly.delete_machine(WORKSPACE).await.unwrap();
    h.fly.wait_for_machine(WORKSPACE, MachineState::Destroyed).await.unwrap();
    h.fly.delete_volume(WORKSPACE).await.unwrap();
    assert!(h.api.0.lock().unwrap().rows(Resource::Volume).is_empty());
}

#[tokio::test]
async fn fly_app_name_rejection_requires_review() {
    let h = Harness::new();
    h.fault(Resource::App, Fault::Rejected(422));
    review(h.fly.ensure_app(WORKSPACE).await);
    assert_eq!(h.journal.read(WORKSPACE, Resource::App).await.unwrap(), Some(Creation::Rejected(422)));
}

#[tokio::test]
async fn fly_accepts_unscoped_flycast_and_default_machine_fields_but_rejects_service_scope() {
    let h = Harness::new();
    h.fly_resources().await;
    h.api.0.lock().unwrap().resources.get_mut(&Resource::Flycast).unwrap()[0]["service_name"] = json!("other");
    review(h.fly.ensure_flycast(WORKSPACE).await);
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
        h.fly.wait_for_machine(WORKSPACE, MachineState::Stopped).await.unwrap();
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
async fn a_read_that_fails_before_a_volume_is_asked_for_can_be_tried_again() {
    struct NoMachineList(Arc<TestTransport>);
    #[async_trait]
    impl Transport for NoMachineList {
        async fn send(
            &self,
            method: Method,
            url: Url,
            body: Option<Vec<u8>>,
            idempotency_key: Option<&str>,
        ) -> Result<Zeroizing<Vec<u8>>> {
            if method == Method::GET && url.path().ends_with("/machines") {
                return Err(Error::Uncertain);
            }
            self.0.send(method, url, body, idempotency_key).await
        }
    }

    let h = Harness::new();
    h.fly.ensure_app(WORKSPACE).await.unwrap();
    let cut_off = fly::Client::with_test_transport(h.journal.clone(), Arc::new(NoMachineList(h.api.clone())));
    assert!(matches!(cut_off.ensure_volume(WORKSPACE).await, Err(Error::Uncertain)));
    assert_eq!(h.creates(Resource::Volume), 0);
    h.fly.ensure_volume(WORKSPACE).await.unwrap();
    assert_eq!(h.creates(Resource::Volume), 1);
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
        ("/mounts/0/size_gb", json!(2)),
        ("/mounts/0/encrypted", json!(false)),
        ("/services/0/ports/0/start_port", json!(80)),
        ("/services/0/force_instance_key", json!("other")),
        ("/services/0/autostart", json!(true)),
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

/// Counts how many requests are on their way at once.
struct Overlap {
    api: Arc<TestTransport>,
    now: AtomicUsize,
    /// Each request that ended, and the most that were on their way with it.
    done: Mutex<Vec<(Method, usize)>>,
}

#[async_trait]
impl Transport for Overlap {
    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        idempotency_key: Option<&str>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        self.now.fetch_add(1, Ordering::SeqCst);
        // Whoever else is ready to ask does so now.
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        let answer = self.api.send(method.clone(), url, body, idempotency_key).await;
        self.done.lock().unwrap().push((method, self.now.load(Ordering::SeqCst)));
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        self.now.fetch_sub(1, Ordering::SeqCst);
        answer
    }
}

#[tokio::test]
async fn a_start_asks_for_everything_at_once_and_starts_only_after_every_answer() {
    let h = Harness::new();
    h.fly_resources().await;
    let api = Arc::new(Overlap { api: h.api.clone(), now: AtomicUsize::new(0), done: Mutex::default() });
    let fly = fly::Client::with_test_transport(h.journal.clone(), api.clone());
    let asked = || std::mem::take(&mut *api.done.lock().unwrap());
    let four = vec![(Method::GET, 4); 4];

    fly.start_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(asked(), [four.clone(), vec![(Method::POST, 1)]].concat());
    fly.verify_running_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(asked(), four);
    fly.suspend_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(asked(), [vec![(Method::GET, 3); 3], vec![(Method::POST, 1)]].concat());

    // Any one answer that is wrong keeps the machine as it is.
    for (resource, field, value) in [
        (Resource::App, "network", json!("another-network")),
        (Resource::App, "id", json!("another-app")),
        (Resource::Flycast, "ip", json!("fdaa:0:1::4")),
        (Resource::Volume, "id", json!("vol_other")),
        (Resource::Volume, "encrypted", json!(false)),
        (Resource::Machine, "id", json!("another-machine")),
        (Resource::Machine, "region", json!("fra")),
    ] {
        let row = |value: Value| {
            let mut cloud = api.api.0.lock().unwrap();
            std::mem::replace(&mut cloud.resources.get_mut(&resource).unwrap()[0][field], value)
        };
        let right = row(value);
        review(fly.start_machine(WORKSPACE, settings()).await);
        assert_eq!(asked(), four, "{resource:?} {field}");
        row(right);
    }
    let gone = h.api.0.lock().unwrap().resources.remove(&Resource::Flycast).unwrap();
    review(fly.start_machine(WORKSPACE, settings()).await);
    h.api.0.lock().unwrap().resources.insert(Resource::Flycast, gone);
    assert_eq!(h.api.0.lock().unwrap().commands, ["start", "suspend"]);
    fly.start_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(h.api.0.lock().unwrap().commands, ["start", "suspend", "start"]);
}

#[tokio::test(start_paused = true)]
async fn a_machine_that_was_off_is_given_time_to_listen_before_anyone_calls_it() {
    let mut h = Harness::new();
    h.fly_resources().await;
    h.fly.first_look = fly::FIRST_LOOK;
    let start = async || {
        let asked = tokio::time::Instant::now();
        h.fly.start_machine(WORKSPACE, settings()).await.unwrap();
        asked.elapsed()
    };
    assert_eq!(start().await, fly::FIRST_LOOK);
    assert_eq!(start().await, std::time::Duration::ZERO, "it was awake");
    h.fly.suspend_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(start().await, std::time::Duration::ZERO, "it was asleep, and listens as it wakes");
    h.fly.stop_machine(WORKSPACE).await.unwrap();
    assert_eq!(start().await, fly::FIRST_LOOK);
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

#[tokio::test]
async fn fly_confirms_app_when_the_list_lags_or_the_detail_omits_the_network() {
    for lag in [true, false] {
        let h = Harness::new();
        {
            let mut cloud = h.api.0.lock().unwrap();
            cloud.omit_new_app = lag;
            cloud.omit_detail_network = !lag;
        }
        assert_eq!(h.fly.ensure_app(WORKSPACE).await.unwrap().id, "app-id");
        h.fly.ensure_flycast(WORKSPACE).await.unwrap();
        assert_eq!(h.creates(Resource::App), 1);
    }
}

#[tokio::test]
async fn fly_waits_for_a_creating_volume_and_accepts_empty_init_defaults() {
    let h = Harness::new();
    h.fly_resources().await;
    {
        let mut cloud = h.api.0.lock().unwrap();
        cloud.resources.get_mut(&Resource::Volume).unwrap()[0]["state"] = json!("creating");
        cloud.resources.get_mut(&Resource::Machine).unwrap()[0]["config"]["init"] =
            json!({"exec": null, "entrypoint": null, "cmd": null, "tty": false});
    }
    assert!(matches!(h.fly.ensure_volume(WORKSPACE).await, Err(Error::Uncertain)));
    h.api.0.lock().unwrap().resources.get_mut(&Resource::Volume).unwrap()[0]["state"] = json!("created");
    h.fly.start_machine(WORKSPACE, settings()).await.unwrap();
    assert_eq!(h.creates(Resource::Volume), 1);
}

#[tokio::test]
async fn pending_app_recovery_requires_the_right_organisation_network_and_empty_inventory() {
    for field in ["organisation", "network", "address", "volume", "machine"] {
        let h = Harness::new();
        h.fault(Resource::App, Fault::LostResponse);
        review(h.fly.ensure_app(WORKSPACE).await);
        {
            let mut cloud = h.api.0.lock().unwrap();
            let app = &mut cloud.resources.get_mut(&Resource::App).unwrap()[0];
            match field {
                "organisation" => app["organization"]["slug"] = json!("foreign"),
                "network" => app["network"] = json!("other"),
                "address" => {
                    cloud.resources.insert(
                        Resource::Flycast,
                        vec![json!({"ip":ADDRESS, "network":{"name":"gateway","org_slug":"krnl-paid"}})],
                    );
                }
                "volume" => {
                    cloud.resources.insert(Resource::Volume, vec![json!({"id":"vol_other","name":"other","region":"sin","size_gb":3,"encrypted":true,"state":"created"})]);
                }
                "machine" => {
                    cloud.resources.insert(
                        Resource::Machine,
                        vec![json!({"id":"other","name":"other","state":"stopped","region":"sin","config":{}})],
                    );
                }
                _ => unreachable!(),
            }
        }
        review(h.fly.recover_pending_app(WORKSPACE).await);
        assert_eq!(h.journal.read(WORKSPACE, Resource::App).await.unwrap(), Some(Creation::Pending));
        assert_eq!(h.creates(Resource::App), 1);
    }
}
