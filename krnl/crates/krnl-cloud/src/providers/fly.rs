use std::net::{IpAddr, Ipv6Addr};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::{Method, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::http::Http;
use super::r2::Allocation;
use super::secrets::{KeyEscrow, WorkspaceSecrets};
use super::{ensure, one, recorded_id, required, resource_name, Creation, CreationJournal, Error, Resource, Result};

/// A new workspace's disk. Fly makes it a gigabyte larger each time it is nearly full, up to the limit.
pub(crate) const VOLUME_GB: u32 = 3;
const VOLUME_LIMIT_GB: u32 = 10;
const BASE: &str = "https://api.machines.dev/v1";
const REGION: &str = "sin";
/// From Fly's "started" until a machine that was off listens. Whoever calls before that is refused, and then Fly's
/// proxy lets nobody in for about ten seconds. Measured: the core listens within a quarter of a second.
pub(super) const FIRST_LOOK: Duration = Duration::from_millis(500);
const IMAGE_ENV: &str = "KRNL_CLOUD_FLY_IMAGE_DIGEST";
const TOKEN_ENV: &str = "KRNL_CLOUD_FLY_TOKEN";
const ORG_ENV: &str = "KRNL_CLOUD_FLY_ORG";
const NETWORK_ENV: &str = "KRNL_CLOUD_FLY_GATEWAY_NETWORK";

#[derive(Deserialize)]
pub struct App {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub network: String,
    organization: Option<Organisation>,
}

impl App {
    /// Enough to ask about what is in a workspace's app. It says nothing of whether that is the recorded one.
    fn named(workspace: Uuid) -> Self {
        let name = resource_name(workspace);
        Self { id: String::new(), network: name.clone(), name, organization: None }
    }
}

#[derive(Deserialize)]
struct Organisation {
    slug: String,
}

#[derive(Deserialize)]
pub struct Volume {
    pub id: String,
    pub name: String,
    pub region: String,
    pub size_gb: u32,
    pub encrypted: bool,
    pub state: String,
    pub attached_machine_id: Option<String>,
    attached_alloc_id: Option<String>,
}

#[derive(Deserialize)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub region: String,
    pub state: String,
    version: Option<String>,
    config: Value,
}

#[derive(Clone, Copy)]
pub enum MachineState {
    Started,
    Stopped,
    Suspended,
    Destroyed,
}

impl MachineState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Stopped => "stopped",
            Self::Suspended => "suspended",
            Self::Destroyed => "destroyed",
        }
    }
}

#[derive(Clone, Copy)]
pub enum WorkosIdentity<'a> {
    Solo(&'a str),
    Team(&'a str),
}

#[derive(Clone, Copy)]
pub enum Restore<'a> {
    Import(Uuid, &'a str),
    /// A whole backup, and whether to put what was sent after it on top.
    Backup(&'a str, bool),
}

#[derive(Clone, Copy)]
pub struct MachineSettings<'a> {
    /// The canonical workspace hostname chosen by the worker.
    pub host: &'a str,
    pub identity: WorkosIdentity<'a>,
    pub workos_issuer: &'a str,
    pub workos_jwks_url: &'a str,
    pub workos_audience: Option<&'a str>,
    pub workos_allowed_origin: &'a str,
    /// Set only for the first boot on a fresh disk.
    pub initialise: bool,
    pub restore: Option<Restore<'a>>,
}

#[async_trait]
pub trait Fly: Send + Sync {
    async fn ensure_app(&self, workspace: Uuid) -> Result<App>;
    async fn ensure_flycast(&self, workspace: Uuid) -> Result<Ipv6Addr>;
    async fn ensure_volume(&self, workspace: Uuid) -> Result<Volume>;
    async fn stage_secrets(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        escrow: &dyn KeyEscrow,
        storage: &Allocation,
    ) -> Result<()>;
    async fn ensure_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Machine>;
    async fn update_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Machine>;
    async fn start_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()>;
    async fn verify_running_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Ipv6Addr>;
    async fn stop_machine(&self, workspace: Uuid) -> Result<()>;
    /// Keep the machine's memory and stop paying for its processor. `start_machine` brings it back.
    async fn suspend_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()>;
    async fn wait_for_machine(&self, workspace: Uuid, state: MachineState) -> Result<()>;
    async fn list_apps(&self, workspace: Uuid) -> Result<Vec<App>>;
    async fn list_volumes(&self, workspace: Uuid) -> Result<Vec<Volume>>;
    async fn list_machines(&self, workspace: Uuid) -> Result<Vec<Machine>>;
    async fn delete_flycast(&self, workspace: Uuid) -> Result<()>;
    async fn delete_machine(&self, workspace: Uuid) -> Result<()>;
    async fn delete_volume(&self, workspace: Uuid) -> Result<()>;
    async fn delete_app(&self, workspace: Uuid) -> Result<()>;
}

/// A replacement has one durable create request. Retry a definite rejection.
/// An uncertain reply can only be resolved by finding the exact resource.
pub(crate) enum Submission {
    Send,
    Rejected,
    Found,
}

pub(crate) type CheckSubmission<'a> = &'a (dyn Fn(Submission) -> Result<()> + Sync);

async fn submit(
    check: CheckSubmission<'_>,
    create: impl std::future::Future<Output = Result<String>>,
) -> Result<String> {
    check(Submission::Send)?;
    let result = create.await;
    if matches!(result, Err(Error::Http(400..=408 | 410..=499))) {
        check(Submission::Rejected)?;
    }
    result
}

#[async_trait]
pub(crate) trait ProvisioningFly: Fly {
    async fn recover_pending_app(&self, workspace: Uuid) -> Result<App>;
    async fn retire_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()>;
    async fn replacement_volume(&self, workspace: Uuid, name: &str, check: CheckSubmission<'_>) -> Result<Volume>;
    async fn replacement_machine(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        check: CheckSubmission<'_>,
    ) -> Result<Machine>;
    fn configured_image_digest(&self) -> &str;
    async fn install_image(&self, workspace: Uuid, settings: MachineSettings<'_>, previous: &str) -> Result<()>;
    fn use_image_digest(&mut self, digest: &str) -> Result<()>;

    async fn stage_escrowed_secrets(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        escrow: &dyn KeyEscrow,
        storage: Option<&Allocation>,
    ) -> Result<()>;
}

pub struct Client {
    http: Http,
    journal: Arc<dyn CreationJournal>,
    org: String,
    gateway_network: String,
    image: String,
    pub(super) first_look: Duration,
}

impl Client {
    #[cfg(test)]
    pub(super) fn with_test_transport(
        journal: Arc<dyn CreationJournal>,
        transport: Arc<dyn super::http::Transport>,
    ) -> Self {
        Self {
            http: Http::with_transport(BASE, transport),
            journal,
            org: "krnl-paid".into(),
            gateway_network: "gateway".into(),
            image: format!("registry.fly.io/krnl-cloud-core@sha256:{}", "a".repeat(64)),
            first_look: Duration::ZERO,
        }
    }

    /// Use an organisation token for the dedicated paid workspace organisation.
    pub fn from_env(journal: Arc<dyn CreationJournal>) -> Result<Self> {
        Ok(Self::read(&|key| std::env::var(key).ok())?(journal))
    }

    pub(crate) fn read(
        get: &dyn Fn(&str) -> Option<String>,
    ) -> Result<impl Fn(Arc<dyn CreationJournal>) -> Self + use<>> {
        let org = required(&get, ORG_ENV)?;
        if !label(&org) || org == "personal" {
            return Err(Error::Config(ORG_ENV));
        }
        let gateway_network = required(&get, NETWORK_ENV)?;
        if !label(&gateway_network) {
            return Err(Error::Config(NETWORK_ENV));
        }
        let image = required(&get, IMAGE_ENV)?;
        if !image.rsplit_once('@').is_some_and(|(name, digest)| {
            !name.is_empty()
                && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-._/:".contains(&byte))
                && valid_digest(digest)
        }) {
            return Err(Error::Config(IMAGE_ENV));
        }
        let token = Zeroizing::new(required(&get, TOKEN_ENV)?);
        let http = Http::new(BASE, token, TOKEN_ENV)?;
        Ok(move |journal| Self {
            http: http.clone(),
            journal,
            org: org.clone(),
            gateway_network: gateway_network.clone(),
            image: image.clone(),
            first_look: FIRST_LOOK,
        })
    }

    async fn find_app(&self, workspace: Uuid) -> Result<Option<App>> {
        let name = resource_name(workspace);
        let apps = self.list_apps(workspace).await?;
        // A paginated list can omit apps created just before its first page.
        if apps.is_empty() && matches!(self.journal.read(workspace, Resource::App).await?, Some(Creation::Recorded(_)))
        {
            return match self.confirmed_app(workspace).await {
                Ok(app) => Ok(Some(app)),
                Err(Error::Http(404)) => Ok(None),
                Err(error) => Err(error),
            };
        }
        one(apps, |app| {
            app.name == name && app.network == name && app.organization.as_ref().is_none_or(|org| org.slug == self.org)
        })
    }

    async fn confirmed_app(&self, workspace: Uuid) -> Result<App> {
        let name = resource_name(workspace);
        let mut app: App = self.http.get(&["apps", &name], &[]).await?;
        if app.network.is_empty() {
            // The GET example omits the network. Only trust a listing for the same stable ID.
            let listed = one(self.list_apps(workspace).await?, |listed| listed.id == app.id && listed.name == name)?;
            if let Some(listed) = listed {
                app.network = listed.network;
            }
        }
        if app.name != name
            || app.network != name
            || app.organization.as_ref().is_none_or(|org| org.slug != self.org)
            || app.id.is_empty()
            || app.id == name
        {
            return Err(Error::OperatorReview("Fly inventory did not confirm the created app"));
        }
        Ok(app)
    }

    async fn app(&self, workspace: Uuid) -> Result<App> {
        self.check_record(workspace, Resource::App, self.find_app(workspace).await?, |app| &app.id)
            .await?
            .ok_or(Error::OperatorReview("recorded Fly app is missing"))
    }

    async fn removal_app(&self, workspace: Uuid) -> Result<Option<App>> {
        let app = self.find_app(workspace).await?;
        if matches!(self.journal.read(workspace, Resource::App).await?, Some(Creation::Pending)) {
            // Removal holds the fenced deletion lease after provisioning has drained.
            match &app {
                Some(app) => self.journal.record(workspace, Resource::App, &app.id).await?,
                None => self.journal.clear_pending(workspace, Resource::App).await?,
            }
        }
        self.check_record(workspace, Resource::App, app, |app| &app.id).await
    }

    async fn check_removal_intent(&self, workspace: Uuid, resource: Resource) -> Result<()> {
        if matches!(self.journal.read(workspace, resource).await?, Some(Creation::Pending)) {
            return Err(Error::OperatorReview("Fly resource creation is unresolved"));
        }
        Ok(())
    }

    async fn check_record<T>(
        &self,
        workspace: Uuid,
        resource: Resource,
        found: Option<T>,
        id: impl FnOnce(&T) -> &str,
    ) -> Result<Option<T>> {
        if let Some(item) = &found {
            let recorded = self.journal.read(workspace, resource).await?;
            if recorded_id(recorded.as_ref()) != Some(id(item)) {
                return Err(Error::OperatorReview("unexpected ID for Fly resource"));
            }
        }
        Ok(found)
    }

    async fn find_ip(&self, app: &App) -> Result<Option<Ipv6Addr>> {
        #[derive(Deserialize)]
        struct IpList {
            ips: Vec<Assignment>,
        }
        #[derive(Deserialize)]
        struct Assignment {
            ip: IpAddr,
            network: Option<Network>,
            #[serde(default)]
            egress: bool,
            service_name: Option<String>,
        }
        #[derive(Deserialize)]
        struct Network {
            #[serde(default)]
            name: String,
            org_slug: String,
        }
        let result: IpList = self.http.get(&["apps", &app.name, "ip_assignments"], &[]).await?;
        let assignment = one(result.ips, |ip| {
            matches!(ip.ip, IpAddr::V6(address) if address.segments()[0] == 0xfdaa)
                && !ip.egress
                && ip.service_name.as_deref().is_none_or(str::is_empty)
                && ip.network.as_ref().is_some_and(|network| {
                    network.org_slug == self.org
                        && (network.name == self.gateway_network
                            || (network.name.is_empty() && self.gateway_network == "default"))
                })
        })?;
        Ok(assignment.and_then(|assignment| match assignment.ip {
            IpAddr::V6(address) => Some(address),
            IpAddr::V4(_) => None,
        }))
    }

    async fn find_volume(&self, app: &App, workspace: Uuid) -> Result<Option<Volume>> {
        let (name, volumes) = self.current_volumes(app, workspace).await?;
        Self::named_volume(volumes, &name)
    }

    /// Ignore only detached disks recorded for this workspace. Unknown inventory
    /// still fails the single-volume check, even if it has a different name.
    async fn current_volumes(&self, app: &App, workspace: Uuid) -> Result<(String, Vec<Volume>)> {
        let mut history = self.journal.volume_history(workspace).await?;
        let recorded = self.journal.read(workspace, Resource::Volume).await?;
        let name =
            recorded_id(recorded.as_ref()).and_then(|id| history.remove(id)).unwrap_or_else(|| volume_name(workspace));
        let mut current = Vec::new();
        for disk in self.volumes(app).await? {
            if let Some(expected) = history.remove(&disk.id) {
                if disk.name != expected || disk.attached_machine_id.is_some() || disk.attached_alloc_id.is_some() {
                    return Err(Error::OperatorReview("a retained Fly volume changed or is still attached"));
                }
            } else {
                current.push(disk);
            }
        }
        Ok((name, current))
    }

    fn named_volume(volumes: Vec<Volume>, name: &str) -> Result<Option<Volume>> {
        let volume = one(volumes, |volume: &Volume| {
            volume.name == name
                && volume.region == REGION
                && volume.encrypted
                && volume.size_gb >= VOLUME_GB
                && volume.attached_alloc_id.is_none()
        })?;
        match volume.as_ref().map(|volume| volume.state.as_str()) {
            None | Some("created") => Ok(volume),
            Some("creating" | "scheduling_destroy" | "pending_destroy" | "destroying") => Err(Error::Uncertain),
            _ => Err(Error::OperatorReview("unexpected Fly volume state")),
        }
    }

    async fn stop(&self, app: &App, machine: &Machine) -> Result<()> {
        let body = br#"{"signal":"SIGTERM","timeout":"45s"}"#.to_vec();
        self.http.command(Method::POST, &["apps", &app.name, "machines", &machine.id, "stop"], &[], Some(body)).await
    }

    async fn create_volume(&self, app: &App, name: &str, size_gb: u32) -> Result<String> {
        let response: Id = self
            .http
            .post(
                &["apps", &app.name, "volumes"],
                json!({"name": name, "region": REGION, "size_gb": size_gb, "encrypted": true}),
            )
            .await?;
        Ok(response.id)
    }

    async fn create_machine(&self, app: &App, volume: &Volume, config: &Value) -> Result<String> {
        if volume.attached_machine_id.is_some() {
            return Err(Error::OperatorReview("Fly volume already has a machine"));
        }
        let response: Id = self
            .http
            .post(
                &["apps", &app.name, "machines"],
                json!({"name": app.name, "region": REGION, "config": config, "skip_launch": true}),
            )
            .await?;
        Ok(response.id)
    }

    async fn volumes(&self, app: &App) -> Result<Vec<Volume>> {
        self.http.get(&["apps", &app.name, "volumes"], &[]).await
    }

    async fn machines(&self, app: &App) -> Result<Vec<Machine>> {
        self.http.get(&["apps", &app.name, "machines"], &[]).await
    }

    async fn verify_private_ingress(&self, app: &App, workspace: Uuid) -> Result<Ipv6Addr> {
        let ip = self.find_ip(app).await?.ok_or(Error::OperatorReview("private Flycast address is missing"))?;
        self.check_record(workspace, Resource::Flycast, Some(ip.to_string()), String::as_str).await?;
        Ok(ip)
    }

    async fn volume(&self, app: &App, workspace: Uuid) -> Result<Volume> {
        self.check_record(workspace, Resource::Volume, self.find_volume(app, workspace).await?, |volume| &volume.id)
            .await?
            .ok_or(Error::OperatorReview("recorded Fly volume is missing"))
    }

    async fn find_machine(&self, app: &App, workspace: Uuid, volume: &Volume) -> Result<Option<Machine>> {
        one(self.machines(app).await?, |machine| bound_machine(machine, app, workspace, volume))
    }

    async fn machine(&self, app: &App, workspace: Uuid) -> Result<(Machine, Volume)> {
        let volume = self.volume(app, workspace).await?;
        let machine = self
            .check_record(workspace, Resource::Machine, self.find_machine(app, workspace, &volume).await?, |m| &m.id)
            .await?
            .ok_or(Error::OperatorReview("recorded Fly machine is missing"))?;
        Ok((machine, volume))
    }

    /// The same three at once, for a start that somebody waits for. The app's name is known before its listing
    /// answers. Nothing is used until every answer has passed the checks above, in their order.
    async fn current(&self, workspace: Uuid) -> Result<(App, Machine, Volume)> {
        let named = App::named(workspace);
        let (app, volume, machines) =
            tokio::join!(self.app(workspace), self.volume(&named, workspace), self.machines(&named));
        let (app, volume) = (app?, volume?);
        let machine = one(machines?, |machine| bound_machine(machine, &app, workspace, &volume))?;
        let machine = self
            .check_record(workspace, Resource::Machine, machine, |m| &m.id)
            .await?
            .ok_or(Error::OperatorReview("recorded Fly machine is missing"))?;
        Ok((app, machine, volume))
    }

    async fn replace_stopped(
        &self,
        workspace: Uuid,
        app: &App,
        before: Machine,
        volume: &Volume,
        config: Value,
        expected: &Value,
    ) -> Result<Machine> {
        if before.state != "stopped" {
            return Err(Error::Uncertain);
        }
        let version = before
            .version
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .ok_or(Error::OperatorReview("recorded Fly machine has no version"))?;
        let machine: Machine = self
            .http
            .post(
                &["apps", &app.name, "machines", &before.id],
                json!({
                    "config": config, "skip_launch": true, "current_version": version,
                }),
            )
            .await?;
        if machine.id != before.id || !bound_machine(&machine, app, workspace, volume) {
            return Err(Error::OperatorReview("Fly did not update the recorded machine"));
        }
        verify_config(&machine, expected)?;
        Ok(machine)
    }

    fn machine_config(&self, workspace: Uuid, volume: &Volume, settings: &MachineSettings<'_>) -> Result<Value> {
        if !settings.host.contains('.') || !settings.host.split('.').all(label) {
            return Err(Error::Config("workspace hostname"));
        }
        let (identity_key, identity) = match settings.identity {
            WorkosIdentity::Solo(subject) => ("KRNL_WORKOS_SUBJECT", subject),
            WorkosIdentity::Team(org_id) => ("KRNL_WORKOS_ORG_ID", org_id),
        };
        if identity.trim().is_empty() || identity.trim() != identity {
            return Err(Error::Config(identity_key));
        }
        if settings.workos_issuer.trim().is_empty() || settings.workos_issuer.trim() != settings.workos_issuer {
            return Err(Error::Config("KRNL_WORKOS_ISSUER"));
        }
        if !Url::parse(settings.workos_jwks_url).is_ok_and(|url| url.scheme() == "https" && url.host_str().is_some()) {
            return Err(Error::Config("KRNL_WORKOS_JWKS_URL"));
        }
        let workos_origin = krnl_api::remote_auth::parse_allowed_origin(settings.workos_allowed_origin)
            .ok()
            .filter(|origin| origin.starts_with("https://"))
            .ok_or(Error::Config("KRNL_WORKOS_ALLOWED_ORIGIN"))?;
        let mut config = json!({
            "image": self.image,
            "guest": {"cpu_kind": "shared", "cpus": 1, "memory_mb": 512},
            "mounts": [{
                "volume": volume.id, "path": "/data",
                "extend_threshold_percent": 80, "add_size_gb": 1, "size_gb_limit": VOLUME_LIMIT_GB,
            }],
            "metadata": {"krnl_workspace_id": workspace.to_string()},
            "env": {
                "KRNL_DB": "/data/krnl.db",
                (krnl_api::backup::EXPORT_SCRATCH_ENV): "/tmp",
                "KRNL_LISTEN": "0.0.0.0:8080",
                "KRNL_PUBLIC_ORIGIN": format!("https://{}", settings.host),
                "KRNL_ALLOWED_HOSTS": settings.host,
                "KRNL_AUTH_MODE": "workos",
                (krnl_api::hosted::provisioning::WORKSPACE_ID_ENV): workspace.to_string(),
                "KRNL_WORKOS_ISSUER": settings.workos_issuer,
                "KRNL_WORKOS_JWKS_URL": settings.workos_jwks_url,
                "KRNL_WORKOS_ALLOWED_ORIGIN": workos_origin,
                "KRNL_BLOB_BACKEND": "s3",
                "KRNL_S3_REGION": "auto",
                "KRNL_S3_PREFIX": format!("workspaces/{workspace}"),
                "KRNL_BACKUP_INTERVAL_SECS": "3600",
            },
            "services": [{
                "protocol": "tcp", "internal_port": 8080,
                "ports": [{"port": 80, "handlers": ["http"], "force_https": false}],
                "autostart": false, "autostop": "off",
            }],
        });
        config["env"][identity_key] = json!(identity);
        if matches!(settings.identity, WorkosIdentity::Team(_)) {
            config["env"]["KRNL_WORKOS_ADMIN_ROLES"] = json!(super::workos::ADMIN_ROLE);
        }
        if let Some(audience) = settings.workos_audience {
            if audience.is_empty() || audience.trim() != audience {
                return Err(Error::Config("KRNL_WORKOS_AUDIENCE"));
            }
            config["env"]["KRNL_WORKOS_AUDIENCE"] = json!(audience);
        }
        if settings.initialise {
            match settings.restore {
                Some(Restore::Import(seed, object)) => {
                    config["env"]["KRNL_BACKUP_KEY"] = json!(object);
                    config["env"][krnl_api::hosted::provisioning::SEED_ENV] = json!(seed);
                }
                Some(Restore::Backup(object, changes)) => {
                    config["env"]["KRNL_BACKUP_KEY"] = json!(object);
                    config["env"]["KRNL_RESTORE"] = json!("1");
                    if changes {
                        config["env"]["KRNL_BACKUP_CHANGES"] = json!("1");
                    }
                }
                None => config["env"]["KRNL_INIT"] = json!("1"),
            }
        }
        Ok(config)
    }
}

fn label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && !value.starts_with('-')
        && !value.ends_with('-')
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub(crate) fn valid_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

pub(crate) fn volume_name(workspace: Uuid) -> String {
    // The full ID is already in the app namespace.
    format!("data_{}", &workspace.simple().to_string()[..24])
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[async_trait]
impl Fly for Client {
    async fn ensure_app(&self, workspace: Uuid) -> Result<App> {
        let name = resource_name(workspace);
        if name == self.gateway_network {
            return Err(Error::OperatorReview("workspace network equals the gateway network"));
        }
        ensure(
            &*self.journal,
            workspace,
            Resource::App,
            |app: &App| &app.id,
            || self.find_app(workspace),
            || async {
                let reply: Id = self
                    .http
                    .post(
                        &["apps"],
                        json!({
                            "name": name, "org_slug": self.org, "network": name, "idempotency_key": name,
                        }),
                    )
                    .await?;
                // The live API returns the stable ID. The published schema describes the name.
                let app = self.confirmed_app(workspace).await.map_err(|error| match error {
                    // A failed read after a successful POST is not a rejected create.
                    Error::Http(_) => Error::Uncertain,
                    error => error,
                })?;
                if reply.id != app.id && reply.id != name {
                    return Err(Error::OperatorReview("Fly create ID does not match app inventory"));
                }
                Ok(app.id)
            },
        )
        .await
    }

    async fn ensure_flycast(&self, workspace: Uuid) -> Result<Ipv6Addr> {
        let app = self.app(workspace).await?;
        let endpoint = ["apps", &app.name, "ip_assignments"];
        #[derive(Deserialize)]
        struct Assigned {
            ip: Ipv6Addr,
        }
        let observed = || async { Ok(self.find_ip(&app).await?.map(|ip| (ip.to_string(), ip))) };
        let (_, ip) = ensure(
            &*self.journal,
            workspace,
            Resource::Flycast,
            |(id, _)| id,
            observed,
            || async {
                let response: Assigned = self
                    .http
                    .post(
                        &endpoint,
                        json!({
                            "type": "private_v6", "org_slug": self.org, "network": self.gateway_network,
                        }),
                    )
                    .await?;
                Ok(response.ip.to_string())
            },
        )
        .await?;
        Ok(ip)
    }

    async fn ensure_volume(&self, workspace: Uuid) -> Result<Volume> {
        let app = self.app(workspace).await?;
        ensure(
            &*self.journal,
            workspace,
            Resource::Volume,
            |volume: &Volume| &volume.id,
            || async {
                let volume = self.find_volume(&app, workspace).await?;
                // A machine whose volume is gone. Look before the create is claimed: a read that fails after the
                // claim would look like a lost create and need a person.
                if volume.is_none() && !self.machines(&app).await?.is_empty() {
                    return Err(Error::OperatorReview("Fly app already contains a machine"));
                }
                Ok(volume)
            },
            || async { self.create_volume(&app, &volume_name(workspace), VOLUME_GB).await },
        )
        .await
    }

    async fn stage_secrets(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        escrow: &dyn KeyEscrow,
        storage: &Allocation,
    ) -> Result<()> {
        WorkspaceSecrets::escrow(workspace, escrow).await?;
        self.stage_escrowed_secrets(workspace, settings, escrow, Some(storage)).await
    }

    async fn ensure_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Machine> {
        let app = self.app(workspace).await?;
        let volume = self.volume(&app, workspace).await?;
        let config = self.machine_config(workspace, &volume, &settings)?;
        let machine = ensure(
            &*self.journal,
            workspace,
            Resource::Machine,
            |machine: &Machine| &machine.id,
            || async {
                let machine = self.find_machine(&app, workspace, &volume).await?;
                if let Some(machine) = &machine {
                    verify_config(machine, &config)?;
                }
                Ok(machine)
            },
            || self.create_machine(&app, &volume, &config),
        )
        .await?;
        Ok(machine)
    }

    async fn update_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Machine> {
        if settings.initialise {
            return Err(Error::OperatorReview("cannot initialise an existing Fly machine"));
        }
        let app = self.app(workspace).await?;
        let (before, volume) = self.machine(&app, workspace).await?;
        let mut config = self.machine_config(workspace, &volume, &settings)?;
        match verify_config(&before, &config) {
            Ok(()) => return Ok(before),
            Err(Error::OperatorReview(_)) => {}
            Err(error) => return Err(error),
        }
        let initial = MachineSettings { initialise: true, ..settings };
        verify_config(&before, &self.machine_config(workspace, &volume, &initial)?)?;
        config["image"] = before.config["image"].clone();
        self.replace_stopped(workspace, &app, before, &volume, config.clone(), &config).await
    }

    async fn start_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()> {
        let named = App::named(workspace);
        let (current, ingress) = tokio::join!(self.current(workspace), self.verify_private_ingress(&named, workspace));
        let (app, machine, volume) = current?;
        verify_config(&machine, &self.machine_config(workspace, &volume, &settings)?)?;
        ingress?;
        if machine.state == "started" {
            return Ok(());
        }
        self.http.command(Method::POST, &["apps", &app.name, "machines", &machine.id, "start"], &[], None).await?;
        // One that was asleep listens already.
        if machine.state != "suspended" {
            tokio::time::sleep(self.first_look).await;
        }
        Ok(())
    }

    async fn verify_running_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Ipv6Addr> {
        let named = App::named(workspace);
        let (current, ingress) = tokio::join!(self.current(workspace), self.verify_private_ingress(&named, workspace));
        let (_, machine, volume) = current?;
        verify_config(&machine, &self.machine_config(workspace, &volume, &settings)?)?;
        if machine.state != "started" {
            return Err(Error::Uncertain);
        }
        ingress
    }

    async fn stop_machine(&self, workspace: Uuid) -> Result<()> {
        let (app, machine, _) = self.current(workspace).await?;
        if machine.state == "stopped" {
            return Ok(());
        }
        self.stop(&app, &machine).await
    }

    async fn suspend_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()> {
        let (app, machine, volume) = self.current(workspace).await?;
        verify_config(&machine, &self.machine_config(workspace, &volume, &settings)?)?;
        match machine.state.as_str() {
            "suspended" => Ok(()),
            "started" => {
                self.http
                    .command(Method::POST, &["apps", &app.name, "machines", &machine.id, "suspend"], &[], None)
                    .await
            }
            _ => Err(Error::Uncertain),
        }
    }

    async fn wait_for_machine(&self, workspace: Uuid, state: MachineState) -> Result<()> {
        let app = self.app(workspace).await?;
        // A destroyed machine may already have disappeared from the list.
        let recorded = self.journal.read(workspace, Resource::Machine).await?;
        let id = recorded_id(recorded.as_ref()).ok_or(Error::OperatorReview("no recorded Fly machine"))?;
        self.http
            .command(
                Method::GET,
                &["apps", &app.name, "machines", id, "wait"],
                &[("state", state.as_str()), ("timeout", "30")],
                None,
            )
            .await
    }

    async fn list_apps(&self, workspace: Uuid) -> Result<Vec<App>> {
        #[derive(Deserialize)]
        struct Page {
            apps: Vec<App>,
            next_cursor: Option<String>,
        }
        let name = resource_name(workspace);
        let mut cursors = std::collections::HashSet::new();
        let mut apps = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut query = vec![("org_slug", self.org.as_str()), ("limit", "100")];
            if let Some(cursor) = &cursor {
                query.push(("cursor", cursor));
            }
            let page: Page = self.http.get(&["apps"], &query).await?;
            apps.extend(page.apps.into_iter().filter(|app| app.name == name || app.network == name));
            let Some(next) = page.next_cursor.filter(|value| !value.is_empty()) else { return Ok(apps) };
            if !cursors.insert(next.clone()) {
                return Err(Error::Uncertain);
            }
            cursor = Some(next);
        }
    }

    async fn list_volumes(&self, workspace: Uuid) -> Result<Vec<Volume>> {
        self.check_removal_intent(workspace, Resource::Volume).await?;
        let Some(app) = self.removal_app(workspace).await? else { return Ok(Vec::new()) };
        self.volumes(&app).await
    }

    async fn list_machines(&self, workspace: Uuid) -> Result<Vec<Machine>> {
        self.check_removal_intent(workspace, Resource::Machine).await?;
        let Some(app) = self.removal_app(workspace).await? else { return Ok(Vec::new()) };
        let id = workspace.to_string();
        Ok(self
            .machines(&app)
            .await?
            .into_iter()
            .filter(|machine| machine.name == app.name || machine.config["metadata"]["krnl_workspace_id"] == id)
            .collect())
    }

    async fn delete_flycast(&self, workspace: Uuid) -> Result<()> {
        self.check_removal_intent(workspace, Resource::Flycast).await?;
        let Some(app) = self.removal_app(workspace).await? else { return Ok(()) };
        let Some(ip) = self.find_ip(&app).await? else { return Ok(()) };
        let ip = ip.to_string();
        self.check_record(workspace, Resource::Flycast, Some(&ip), |ip| ip).await?;
        self.http.command(Method::DELETE, &["apps", &app.name, "ip_assignments", &ip], &[], None).await
    }

    async fn delete_machine(&self, workspace: Uuid) -> Result<()> {
        self.check_removal_intent(workspace, Resource::Machine).await?;
        let Some(app) = self.removal_app(workspace).await? else { return Ok(()) };
        if self.machines(&app).await?.is_empty() {
            return Ok(());
        }
        let (machine, _) = self.machine(&app, workspace).await?;
        self.http
            .command(Method::DELETE, &["apps", &app.name, "machines", &machine.id], &[("force", "true")], None)
            .await
    }

    async fn delete_volume(&self, workspace: Uuid) -> Result<()> {
        self.check_removal_intent(workspace, Resource::Volume).await?;
        let Some(app) = self.removal_app(workspace).await? else { return Ok(()) };
        let mut known = self.journal.volume_history(workspace).await?;
        if let Some(Creation::Recorded(id)) = self.journal.read(workspace, Resource::Volume).await? {
            known.entry(id).or_insert_with(|| volume_name(workspace));
        }
        let volumes = self.volumes(&app).await?;
        if !self.machines(&app).await?.is_empty() {
            return Err(Error::OperatorReview("Fly volume still has an attached machine"));
        }
        for disk in &volumes {
            if known.remove(&disk.id).as_ref() != Some(&disk.name)
                || disk.attached_machine_id.is_some()
                || disk.attached_alloc_id.is_some()
                || disk.region != REGION
                || !disk.encrypted
                || disk.size_gb < VOLUME_GB
            {
                return Err(Error::OperatorReview("unexpected or attached Fly volume"));
            }
            if disk.state != "created" {
                return Err(Error::Uncertain);
            }
        }
        for disk in volumes {
            self.http.command(Method::DELETE, &["apps", &app.name, "volumes", &disk.id], &[], None).await?;
        }
        Ok(())
    }

    async fn delete_app(&self, workspace: Uuid) -> Result<()> {
        let Some(app) = self.removal_app(workspace).await? else { return Ok(()) };
        if self.find_ip(&app).await?.is_some()
            || !self.machines(&app).await?.is_empty()
            || !self.volumes(&app).await?.is_empty()
        {
            return Err(Error::OperatorReview("Fly app still has workspace resources"));
        }
        self.http.command(Method::DELETE, &["apps", &app.name], &[], None).await
    }
}

#[async_trait]
impl ProvisioningFly for Client {
    async fn retire_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()> {
        let app = self.app(workspace).await?;
        self.verify_private_ingress(&app, workspace).await?;
        let (name, disks) = self.current_volumes(&app, workspace).await?;
        let Some(Creation::Recorded(id)) = self.journal.read(workspace, Resource::Volume).await? else {
            return Err(Error::Journal);
        };
        // A lost disk can disappear before its machine. Still require the recorded mount.
        let disk = match one(disks, |disk| {
            disk.id == id
                && disk.name == name
                && disk.region == REGION
                && disk.encrypted
                && disk.size_gb >= VOLUME_GB
                && disk.attached_alloc_id.is_none()
        })? {
            Some(disk) => disk,
            None => Volume {
                id,
                name,
                region: REGION.into(),
                size_gb: VOLUME_GB,
                encrypted: true,
                state: String::new(),
                attached_machine_id: None,
                attached_alloc_id: None,
            },
        };
        let found = self.find_machine(&app, workspace, &disk).await?;
        let Some(machine) = self.check_record(workspace, Resource::Machine, found, |m| &m.id).await? else {
            return Ok(());
        };
        verify_config(&machine, &self.machine_config(workspace, &disk, &settings)?)?;
        if machine.state != "stopped" {
            self.stop(&app, &machine).await?;
            self.wait_for_machine(workspace, MachineState::Stopped).await?;
        }
        self.http.command(Method::DELETE, &["apps", &app.name, "machines", &machine.id], &[], None).await?;
        if !self.machines(&app).await?.is_empty() {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    // The random name is committed before the request. After a lost reply accept
    // only that exact disk in the recorded app, with the previous disk detached.
    async fn replacement_volume(&self, workspace: Uuid, name: &str, check: CheckSubmission<'_>) -> Result<Volume> {
        let app = self.app(workspace).await?;
        if !self.machines(&app).await?.is_empty() {
            return Err(Error::OperatorReview("Fly app still has a machine"));
        }
        let find = || async {
            let (old_name, mut disks) = self.current_volumes(&app, workspace).await?;
            let recorded = self.journal.read(workspace, Resource::Volume).await?;
            let old = recorded_id(recorded.as_ref()).ok_or(Error::Journal)?;
            disks.retain(|d| {
                !(d.id == old && d.name == old_name && d.attached_machine_id.is_none() && d.attached_alloc_id.is_none())
            });
            let disk = Self::named_volume(disks, name)?;
            if disk.as_ref().is_some_and(|d| d.id == old || d.id.is_empty() || d.attached_machine_id.is_some()) {
                return Err(Error::OperatorReview("unexpected replacement volume"));
            }
            Ok(disk)
        };
        if let Some(disk) = find().await? {
            check(Submission::Found)?;
            return Ok(disk);
        }
        // The new disk must hold what the old one held. When the old one is gone its size is not known.
        let old = self.volumes(&app).await?.iter().map(|disk| disk.size_gb).max().unwrap_or(VOLUME_LIMIT_GB);
        let created = submit(check, self.create_volume(&app, name, old)).await?;
        super::verify_id(find().await?, &created, |v| &v.id)
    }

    async fn replacement_machine(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        check: CheckSubmission<'_>,
    ) -> Result<Machine> {
        let app = self.app(workspace).await?;
        let volume = self.volume(&app, workspace).await?;
        let config = self.machine_config(workspace, &volume, &settings)?;
        let machine = match self.find_machine(&app, workspace, &volume).await? {
            Some(found) => {
                check(Submission::Found)?;
                found
            }
            None => {
                if volume.attached_machine_id.is_some() {
                    return Err(Error::Uncertain);
                }
                let created = submit(check, self.create_machine(&app, &volume, &config)).await?;
                super::verify_id(self.find_machine(&app, workspace, &volume).await?, &created, |m| &m.id)?
            }
        };
        // The unique mount and exact restore object prove a replay after a lost create reply.
        verify_config(&machine, &config)?;
        Ok(machine)
    }

    async fn install_image(&self, workspace: Uuid, settings: MachineSettings<'_>, previous: &str) -> Result<()> {
        if settings.initialise || !valid_digest(previous) {
            return Err(Error::OperatorReview("invalid workspace image change"));
        }
        let app = self.app(workspace).await?;
        self.verify_private_ingress(&app, workspace).await?;
        let (machine, volume) = self.machine(&app, workspace).await?;
        let config = self.machine_config(workspace, &volume, &settings)?;
        // A replay can find either image, even after a lost update or start reply.
        if verify_config(&machine, &config).is_err() {
            let mut old = config.clone();
            old["image"] = json!(format!("registry.fly.io/krnl-cloud-core@{previous}"));
            verify_config(&machine, &old)?;
            self.stop_machine(workspace).await?;
            self.wait_for_machine(workspace, MachineState::Stopped).await?;
            let (before, volume) = self.machine(&app, workspace).await?;
            verify_config(&before, &old)?;
            // Keep Fly's defaults (including restart policy), metadata and older
            // scratch settings. Mount inventory fields are read-only.
            let mut preserved = before.config.clone();
            preserved["image"] = config["image"].clone();
            preserved["mounts"] = config["mounts"].clone();
            self.replace_stopped(workspace, &app, before, &volume, preserved, &config).await?;
        } else if machine.state == "started" {
            return Ok(());
        }
        self.wait_for_machine(workspace, MachineState::Stopped).await?;
        self.start_machine(workspace, settings).await?;
        self.wait_for_machine(workspace, MachineState::Started).await
    }

    async fn recover_pending_app(&self, workspace: Uuid) -> Result<App> {
        let listed = self.find_app(workspace).await?.ok_or(Error::OperatorReview("pending Fly app is missing"))?;
        let app = self.confirmed_app(workspace).await?;
        if app.id != listed.id
            || app.network == self.gateway_network
            || self.find_ip(&app).await?.is_some()
            || !self.volumes(&app).await?.is_empty()
            || !self.machines(&app).await?.is_empty()
        {
            return Err(Error::OperatorReview("pending Fly app changed or already has resources"));
        }
        self.journal.record(workspace, Resource::App, &app.id).await?;
        Ok(app)
    }

    fn configured_image_digest(&self) -> &str {
        self.image.rsplit_once('@').expect("validated image").1
    }

    fn use_image_digest(&mut self, digest: &str) -> Result<()> {
        if !valid_digest(digest) {
            return Err(Error::OperatorReview("recorded workspace image digest is invalid"));
        }
        let registry_image = self.image.rsplit_once('@').expect("validated image").0;
        self.image = format!("{registry_image}@{digest}");
        Ok(())
    }

    async fn stage_escrowed_secrets(
        &self,
        workspace: Uuid,
        settings: MachineSettings<'_>,
        escrow: &dyn KeyEscrow,
        storage: Option<&Allocation>,
    ) -> Result<()> {
        let secrets = WorkspaceSecrets::load_escrowed(workspace, escrow).await?;
        let app = self.app(workspace).await?;
        if storage.is_some_and(|allocation| allocation.workspace() != workspace) {
            return Err(Error::OperatorReview("R2 credentials belong to another workspace"));
        }
        let db_key = Zeroizing::new(hex::encode(secrets.db_key()));
        let mut values = std::collections::BTreeMap::from([
            ("KRNL_DB_KEY_HEX", db_key.as_str()),
            ("KRNL_ADMIN_TOKEN", secrets.admin_token()),
        ]);
        if let Some(storage) = storage {
            values.extend([
                ("KRNL_S3_BUCKET", storage.bucket()),
                ("KRNL_S3_ENDPOINT", storage.endpoint()),
                ("KRNL_S3_ACCESS_KEY_ID", storage.credentials().access_key_id()),
                ("KRNL_S3_SECRET_ACCESS_KEY", storage.credentials().secret_access_key()),
            ]);
        }
        #[derive(serde::Serialize)]
        struct Body<'a> {
            values: std::collections::BTreeMap<&'a str, &'a str>,
        }
        let machines = self.machines(&app).await?;
        let recorded = self.journal.read(workspace, Resource::Machine).await?;
        match (machines.as_slice(), recorded.as_ref()) {
            ([], None) => {}
            ([], Some(Creation::Rejected(status))) if *status != 409 => {}
            ([machine], Some(Creation::Recorded(id))) if machine.id == *id => {
                let volume = self.volume(&app, workspace).await?;
                if !bound_machine(machine, &app, workspace, &volume) {
                    return Err(Error::OperatorReview("unexpected machine binding for Fly secret staging"));
                }
                verify_config(machine, &self.machine_config(workspace, &volume, &settings)?)?;
            }
            _ => return Err(Error::OperatorReview("unexpected machine inventory for Fly secret staging")),
        }
        let body = serde_json::to_vec(&Body { values }).map_err(|_| Error::Uncertain)?;
        tracing::info!(%workspace, "Staging escrowed workspace secrets");
        self.http.command(Method::POST, &["apps", &app.name, "secrets"], &[], Some(body)).await
    }
}

fn bound_machine(machine: &Machine, app: &App, workspace: Uuid, volume: &Volume) -> bool {
    machine.name == app.name
        && machine.region == REGION
        && machine.config["metadata"]["krnl_workspace_id"] == workspace.to_string()
        && machine.config["mounts"].as_array().is_some_and(|mounts| {
            let [mount] = mounts.as_slice() else { return false };
            mount["volume"] == volume.id
                && mount["path"] == "/data"
                && mount.get("name").is_none_or(|name| name == &volume.name)
                && mount.get("size_gb").is_none_or(|size| size.as_u64() >= Some(u64::from(VOLUME_GB)))
                && mount.get("encrypted").is_none_or(|encrypted| encrypted == volume.encrypted)
        })
        && volume.attached_machine_id.as_ref().is_none_or(|id| id == &machine.id)
}

fn verify_config(machine: &Machine, expected: &Value) -> Result<()> {
    let actual = &machine.config;
    let digest = actual["image"].as_str().and_then(|image| image.rsplit_once('@')).map(|(_, digest)| digest);
    let expected_digest = expected["image"].as_str().and_then(|image| image.rsplit_once('@')).map(|(_, digest)| digest);

    let mut env = expected["env"].clone();
    if actual["env"].get(krnl_api::backup::EXPORT_SCRATCH_ENV).is_none() {
        // Older machines use the system temporary directory on the same scratch filesystem.
        env.as_object_mut().expect("machine template environment").remove(krnl_api::backup::EXPORT_SCRATCH_ENV);
    }

    let mut services = actual["services"].clone();
    if let Some(service) = services.get_mut(0).and_then(Value::as_object_mut) {
        // Fly adds null routing options and serialises "off" as false.
        service.retain(|_, value| !value.is_null());
        if service.get("autostop") == Some(&Value::Bool(false)) {
            service.insert("autostop".into(), json!("off"));
        }
    }
    if let Some(port) = services.pointer_mut("/0/ports/0").and_then(Value::as_object_mut) {
        port.entry("force_https").or_insert(json!(false));
    }

    let no_overrides = ["containers", "processes", "container", "entrypoint", "cmd", "exec", "files", "statics"]
        .iter()
        .all(|key| actual[key].is_null() || actual[key].as_array().is_some_and(Vec::is_empty))
        && (actual["init"].is_null()
            || actual["init"].as_object().is_some_and(|init| {
                init.iter().all(|(key, value)| match key.as_str() {
                    "exec" | "entrypoint" | "cmd" => value.is_null(),
                    "tty" => value == false,
                    _ => false,
                })
            }));
    if digest != expected_digest
        || actual["guest"] != expected["guest"]
        || actual["env"] != env
        || services != expected["services"]
        || !no_overrides
    {
        return Err(Error::OperatorReview("unexpected Fly machine configuration"));
    }
    match machine.state.as_str() {
        "created" | "stopped" | "started" | "suspended" => Ok(()),
        "pending" | "starting" | "stopping" | "suspending" | "replacing" => Err(Error::Uncertain),
        _ => Err(Error::OperatorReview("unexpected Fly machine state")),
    }
}
