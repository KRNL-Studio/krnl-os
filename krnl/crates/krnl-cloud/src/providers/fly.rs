use std::net::{IpAddr, Ipv6Addr};
use std::sync::Arc;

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

const BASE: &str = "https://api.machines.dev/v1";
const REGION: &str = "sin";
const IMAGE_ENV: &str = "KRNL_CLOUD_FLY_IMAGE_DIGEST";
const TOKEN_ENV: &str = "KRNL_CLOUD_FLY_TOKEN";
const ORG_ENV: &str = "KRNL_CLOUD_FLY_ORG";
const NETWORK_ENV: &str = "KRNL_CLOUD_FLY_GATEWAY_NETWORK";

#[derive(Deserialize)]
pub struct App {
    pub id: String,
    pub name: String,
    pub network: String,
    organization: Option<Organisation>,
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
    Destroyed,
}

impl MachineState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Stopped => "stopped",
            Self::Destroyed => "destroyed",
        }
    }
}

#[derive(Clone, Copy)]
pub enum WorkosIdentity<'a> {
    Solo(&'a str),
    Team(&'a str),
}

pub struct MachineSettings<'a> {
    /// The canonical workspace hostname chosen by the worker.
    pub host: &'a str,
    pub identity: WorkosIdentity<'a>,
    pub workos_issuer: &'a str,
    pub workos_jwks_url: &'a str,
    pub workos_audience: Option<&'a str>,
    pub workos_allowed_origin: &'a str,
    /// Set only for a recorded new workspace.
    pub initialise: bool,
    pub restore: Option<(Uuid, &'a str)>,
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
    async fn wait_for_machine(&self, workspace: Uuid, state: MachineState) -> Result<()>;
    async fn list_apps(&self, workspace: Uuid) -> Result<Vec<App>>;
    async fn list_volumes(&self, workspace: Uuid) -> Result<Vec<Volume>>;
    async fn list_machines(&self, workspace: Uuid) -> Result<Vec<Machine>>;
    async fn delete_flycast(&self, workspace: Uuid) -> Result<()>;
    async fn delete_machine(&self, workspace: Uuid) -> Result<()>;
    async fn delete_volume(&self, workspace: Uuid) -> Result<()>;
    async fn delete_app(&self, workspace: Uuid) -> Result<()>;
}

#[async_trait]
pub(crate) trait ProvisioningFly: Fly {
    fn configured_image_digest(&self) -> &str;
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
            image: format!("registry.fly.io/krnl-serve@sha256:{}", "a".repeat(64)),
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
        })
    }

    async fn find_app(&self, workspace: Uuid) -> Result<Option<App>> {
        let name = resource_name(workspace);
        one(self.list_apps(workspace).await?, |app| {
            app.name == name && app.network == name && app.organization.as_ref().is_none_or(|org| org.slug == self.org)
        })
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
            #[serde(default)]
            service_name: String,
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
                && ip.service_name.is_empty()
                && ip
                    .network
                    .as_ref()
                    .is_some_and(|network| network.org_slug == self.org && network.name == self.gateway_network)
        })?;
        Ok(assignment.and_then(|assignment| match assignment.ip {
            IpAddr::V6(address) => Some(address),
            IpAddr::V4(_) => None,
        }))
    }

    async fn find_volume(&self, app: &App, workspace: Uuid) -> Result<Option<Volume>> {
        let volumes = self.volumes(app).await?;
        one(volumes, |volume: &Volume| {
            volume.name == volume_name(workspace)
                && volume.region == REGION
                && volume.encrypted
                && volume.size_gb == 3
                && volume.state == "created"
                && volume.attached_alloc_id.is_none()
        })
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
            "mounts": [{"volume": volume.id, "path": "/data"}],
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
            if let Some((seed, object)) = settings.restore {
                config["env"]["KRNL_BACKUP_KEY"] = json!(object);
                config["env"][krnl_api::hosted::provisioning::SEED_ENV] = json!(seed);
            } else {
                config["env"]["KRNL_INIT"] = json!("1");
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

fn valid_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

fn volume_name(workspace: Uuid) -> String {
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
                // Fly returns the app name from create and a stable ID from inventory.
                if reply.id != name {
                    return Err(Error::OperatorReview("Fly created an unexpected app"));
                }
                let app: App = self.http.get(&["apps", &reply.id], &[]).await.map_err(|error| match error {
                    Error::Http(_) => Error::Uncertain,
                    error => error,
                })?;
                if app.name != name
                    || app.network != name
                    || app.organization.as_ref().is_none_or(|org| org.slug != self.org)
                    || app.id.is_empty()
                    || app.id == name
                {
                    return Err(Error::OperatorReview("Fly inventory did not confirm the created app"));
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
            || self.find_volume(&app, workspace),
            || async {
                // Check before creating even when the app contains a machine whose volume is gone.
                if !self.machines(&app).await?.is_empty() {
                    return Err(Error::OperatorReview("Fly app already contains a machine"));
                }
                let response: Id = self
                    .http
                    .post(
                        &["apps", &app.name, "volumes"],
                        json!({
                            "name": volume_name(workspace), "region": REGION, "size_gb": 3, "encrypted": true,
                        }),
                    )
                    .await?;
                Ok(response.id)
            },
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
            || async {
                if volume.attached_machine_id.is_some() {
                    return Err(Error::OperatorReview("Fly volume already has a machine"));
                }
                let response: Id = self
                    .http
                    .post(
                        &["apps", &app.name, "machines"],
                        json!({
                            "name": app.name, "region": REGION, "config": config, "skip_launch": true,
                        }),
                    )
                    .await?;
                Ok(response.id)
            },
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
        if machine.id != before.id || !bound_machine(&machine, &app, workspace, &volume) {
            return Err(Error::OperatorReview("Fly did not update the recorded machine"));
        }
        verify_config(&machine, &config)?;
        Ok(machine)
    }

    async fn start_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<()> {
        let app = self.app(workspace).await?;
        let (machine, volume) = self.machine(&app, workspace).await?;
        verify_config(&machine, &self.machine_config(workspace, &volume, &settings)?)?;
        self.verify_private_ingress(&app, workspace).await?;
        if machine.state == "started" {
            return Ok(());
        }
        self.http.command(Method::POST, &["apps", &app.name, "machines", &machine.id, "start"], &[], None).await
    }

    async fn verify_running_machine(&self, workspace: Uuid, settings: MachineSettings<'_>) -> Result<Ipv6Addr> {
        let app = self.app(workspace).await?;
        let (machine, volume) = self.machine(&app, workspace).await?;
        verify_config(&machine, &self.machine_config(workspace, &volume, &settings)?)?;
        if machine.state != "started" {
            return Err(Error::Uncertain);
        }
        self.verify_private_ingress(&app, workspace).await
    }

    async fn stop_machine(&self, workspace: Uuid) -> Result<()> {
        let app = self.app(workspace).await?;
        let (machine, _) = self.machine(&app, workspace).await?;
        if machine.state == "stopped" {
            return Ok(());
        }
        let body = br#"{"signal":"SIGTERM","timeout":"45s"}"#.to_vec();
        self.http.command(Method::POST, &["apps", &app.name, "machines", &machine.id, "stop"], &[], Some(body)).await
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
        let name = volume_name(workspace);
        Ok(self.volumes(&app).await?.into_iter().filter(|volume| volume.name == name).collect())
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
        let Some(volume) = self.find_volume(&app, workspace).await? else { return Ok(()) };
        self.check_record(workspace, Resource::Volume, Some(&volume), |vol| &vol.id).await?;
        if volume.attached_machine_id.is_some() || !self.machines(&app).await?.is_empty() {
            return Err(Error::OperatorReview("Fly volume still has an attached machine"));
        }
        self.http.command(Method::DELETE, &["apps", &app.name, "volumes", &volume.id], &[], None).await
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
                && mount.get("size_gb").is_none_or(|size| size.as_u64() == Some(u64::from(volume.size_gb)))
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
    if services[0]["autostop"] == false {
        services[0]["autostop"] = json!("off");
    }
    if let Some(port) = services.pointer_mut("/0/ports/0").and_then(Value::as_object_mut) {
        port.entry("force_https").or_insert(json!(false));
    }

    let no_overrides = ["containers", "processes", "container", "entrypoint", "cmd", "exec", "files", "statics"]
        .iter()
        .all(|key| actual[key].is_null() || actual[key].as_array().is_some_and(Vec::is_empty))
        && (actual["init"].is_null() || actual["init"].as_object().is_some_and(serde_json::Map::is_empty));
    if digest != expected_digest
        || actual["guest"] != expected["guest"]
        || actual["env"] != env
        || services != expected["services"]
        || !no_overrides
    {
        return Err(Error::OperatorReview("unexpected Fly machine configuration"));
    }
    match machine.state.as_str() {
        "created" | "stopped" | "started" => Ok(()),
        "starting" | "stopping" | "replacing" => Err(Error::Uncertain),
        _ => Err(Error::OperatorReview("unexpected Fly machine state")),
    }
}
