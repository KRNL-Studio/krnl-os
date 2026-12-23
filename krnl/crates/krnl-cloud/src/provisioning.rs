pub(crate) mod bring_in;
pub(crate) mod core;
pub(crate) mod journal;
pub(crate) mod restore;
pub(crate) mod sleep;
pub(crate) mod upgrade;
pub(crate) mod visit;
pub(crate) mod vitals;

#[cfg(test)]
pub(crate) mod tests;

use std::net::{Ipv6Addr, SocketAddrV6};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context};
use krnl_api::backup::{self, PortableReceipt};
use krnl_api::hosted::provisioning::{PortableRequest, WorkspaceBootstrap};
use krnl_api::storage_s3::S3Client;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::billing::queue::{self, Job};
use crate::db::{normalise_slug, ControlDb, Plan};
use crate::providers::fly::{self, MachineSettings, MachineState, ProvisioningFly, WorkosIdentity};
use crate::providers::r2::{self, CredentialEscrow, R2};
use crate::providers::secrets::{KeyEscrow, WorkspaceSecrets};
use crate::providers::{workos, CreationJournal, Error, Result};

use self::core::{Core, PrivateCore, Target, VerifiedBackup};
use self::journal::Lease;

/// With the 30 s a machine has to start, this leaves time for the checks after it within one job.
const BOOT_WAIT: Duration = Duration::from_secs(20);
const BOOT_POLL: Duration = Duration::from_millis(250);
/// How often to ask at once for a moved workspace's backup before backing off.
const RECEIPT_TRIES: u32 = 30;

type Providers = (Box<dyn ProvisioningFly>, Box<dyn R2>);
type Connect = dyn Fn(Arc<dyn CreationJournal>) -> Providers + Send + Sync;

pub(crate) struct Worker {
    connect: Box<Connect>,
    pub(crate) workos: workos::Client,
    pub(crate) keys: Arc<dyn KeyEscrow>,
    storage_keys: Arc<dyn CredentialEscrow>,
    pub(crate) core: Box<dyn Core>,
    pub(crate) power: Arc<sleep::Power>,
    binding: Binding,
    /// How long one check waits for a core that is still starting.
    boot_wait: Duration,
}

struct Binding {
    base_domain: String,
    origin: String,
    issuer: String,
    jwks: String,
    audience: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    WorkosOrganisation,
    WorkosOwner,
    App,
    Flycast,
    Volume,
    Escrow,
    FlySecrets,
    Bucket,
    BucketToken,
    StorageSecrets,
    Machine,
    RequestInitialStart,
    StartInitial,
    InitialHealth,
    StopInitial,
    RemoveInit,
    StartRegular,
    VerifyIdentity,
    VerifyBackup,
    Open,
    Complete,
}

impl Step {
    const CHECKPOINTS: [(Self, &'static str); 21] = [
        (Self::WorkosOrganisation, "workos_organisation"),
        (Self::WorkosOwner, "workos_owner"),
        (Self::App, "app"),
        (Self::Flycast, "flycast"),
        (Self::Volume, "volume"),
        (Self::Escrow, "escrow"),
        (Self::FlySecrets, "fly_secrets"),
        (Self::Bucket, "bucket"),
        (Self::BucketToken, "bucket_token"),
        (Self::StorageSecrets, "storage_secrets"),
        (Self::Machine, "machine"),
        (Self::RequestInitialStart, "request_initial_start"),
        (Self::StartInitial, "start_initial"),
        (Self::InitialHealth, "initial_health"),
        (Self::StopInitial, "stop_initial"),
        (Self::RemoveInit, "remove_init"),
        (Self::StartRegular, "start_regular"),
        (Self::VerifyIdentity, "verify_identity"),
        (Self::VerifyBackup, "verify_backup"),
        (Self::Open, "open"),
        (Self::Complete, "complete"),
    ];

    fn name(self) -> &'static str {
        Self::CHECKPOINTS[self as usize].1
    }

    fn next(self) -> Self {
        Self::CHECKPOINTS[self as usize + 1].0
    }

    fn read(name: &str) -> Option<Self> {
        Self::CHECKPOINTS.iter().find_map(|&(step, label)| (label == name).then_some(step))
    }
}

struct Seed {
    id: Uuid,
    object: String,
}

struct State {
    seed: Option<Seed>,
    step: Step,
    recover_app: bool,
    entitled: bool,
    display_name: String,
    machine: MachineBinding,
}

struct MachineBinding {
    host: String,
    subject: String,
    plan: Plan,
    workos_org: Option<String>,
    flycast: Option<String>,
    image_digest: Option<String>,
}

fn binding(conn: &Connection, workspace: &str, domain: &str) -> anyhow::Result<MachineBinding> {
    Ok(conn.query_row(
        "SELECT w.slug, w.plan, a.workos_subject, w.workos_org_id, r.flycast_ip, r.installed_image_digest
                 FROM workspaces w JOIN accounts a ON a.id = w.owner_id JOIN resources r ON r.workspace_id = w.id
                 WHERE w.id = ?1 AND r.provision_step = 'complete'",
        [workspace],
        |row| {
            let slug = row.get::<_, String>(0)?;
            let plan = match row.get::<_, String>(1)?.as_str() {
                "solo" => Plan::Solo,
                "team" => Plan::Team,
                _ => return Err(krnl_store::rusqlite::Error::InvalidQuery),
            };
            Ok(MachineBinding {
                host: format!("{slug}.{domain}"),
                plan,
                subject: row.get(2)?,
                workos_org: row.get(3)?,
                flycast: row.get(4)?,
                image_digest: row.get(5)?,
            })
        },
    )?)
}

impl MachineBinding {
    fn workos_org(&self) -> Result<&str> {
        self.workos_org.as_deref().ok_or(Error::OperatorReview("workspace has no WorkOS organisation binding"))
    }

    fn target(&self) -> Result<Target<'_>> {
        let ip: Ipv6Addr = self
            .flycast
            .as_deref()
            .and_then(|ip| ip.parse().ok())
            .filter(|ip: &Ipv6Addr| ip.segments()[0] == 0xfdaa)
            .ok_or(Error::OperatorReview("recorded private Flycast address is invalid"))?;
        Ok(Target { address: SocketAddrV6::new(ip, 80, 0, 0), host: &self.host })
    }

    fn verified_target(&self, ip: Ipv6Addr) -> Result<Target<'_>> {
        let target = self.target()?;
        if target.address.ip() != &ip {
            return Err(Error::OperatorReview("private Flycast address changed"));
        }
        Ok(target)
    }
}

enum Work {
    Done,
    Paused,
    Review(&'static str),
    Run(State),
}

#[derive(Default)]
struct Evidence {
    network: Option<String>,
    bucket: Option<String>,
    backup: Option<VerifiedBackup>,
    upstream: Option<String>,
}

impl Worker {
    pub(crate) fn read(
        base_domain: &str,
        origin: String,
        issuer: String,
        jwks: String,
        audience: Option<String>,
        escrow: Arc<impl KeyEscrow + CredentialEscrow + 'static>,
        get: &impl Fn(&str) -> Option<String>,
    ) -> Result<Self> {
        let fly = fly::Client::read(get)?;
        let r2 = r2::Client::read(get)?;
        Ok(Self {
            connect: Box::new(move |journal| (Box::new(fly(journal.clone())), Box::new(r2(journal)))),
            workos: workos::Client::read(get)?,
            keys: escrow.clone(),
            storage_keys: escrow,
            core: Box::new(PrivateCore::new()?),
            power: Arc::new(sleep::Power::new(crate::now)),
            binding: Binding { base_domain: base_domain.into(), origin, issuer, jwks, audience },
            boot_wait: BOOT_WAIT,
        })
    }

    pub(crate) async fn run_step(
        &self,
        db: &ControlDb,
        job: Job,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> anyhow::Result<()> {
        let lease = Lease::new(db.clone(), &job, clock).context("invalid provisioning job")?;
        let setup = lease.clone();
        let domain = self.binding.base_domain.clone();
        let work = db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let work = prepare(&tx, &setup, &domain)?;
                tx.commit()?;
                Ok(work)
            })
            .await?;
        let result = match &work {
            Work::Run(state) => tokio::time::timeout(queue::WORK_TIMEOUT, self.advance(&lease, state))
                .await
                .unwrap_or(Err(Error::Uncertain)),
            _ => Ok(Evidence::default()),
        };
        db.run(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let now = lease.now();
            if lease.held(&tx, now)? {
                finish(&tx, &lease, &job, work, result, now)?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }

    async fn load_keys(&self, lease: &Lease) -> Result<WorkspaceSecrets> {
        WorkspaceSecrets::load_escrowed(lease.workspace, &*self.keys).await
    }

    async fn verify_identity(&self, id: Uuid, target: &Target<'_>, admin_token: &str) -> Result<()> {
        if self.core.workspace_id(target, admin_token).await? != id {
            return Err(Error::OperatorReview("core reported a different workspace ID"));
        }
        Ok(())
    }

    /// A started machine still has to open its database, and a restored one has to download it first.
    /// Look again here rather than give the step back: a retry waits 15 s, then twice as long each
    /// time, and nobody can write while a workspace moves in.
    async fn booted(&self, target: &Target<'_>) -> Result<bool> {
        let deadline = tokio::time::Instant::now() + self.boot_wait;
        loop {
            match self.core.ready(target).await {
                Err(Error::Uncertain | Error::Http(503)) if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(BOOT_POLL).await;
                }
                answer => return answer,
            }
        }
    }

    async fn confirm_team_owner(&self, id: Uuid, machine: &MachineBinding) -> Result<()> {
        if matches!(machine.plan, Plan::Team) {
            let org = machine.workos_org()?;
            self.workos.confirm_organisation(id, org).await?;
            self.workos.confirm_owner(org, &machine.subject).await?;
        }
        Ok(())
    }

    fn machine_settings<'a>(&'a self, machine: &'a MachineBinding) -> Result<MachineSettings<'a>> {
        Ok(MachineSettings {
            host: &machine.host,
            identity: match machine.plan {
                Plan::Solo => WorkosIdentity::Solo(&machine.subject),
                Plan::Team => WorkosIdentity::Team(machine.workos_org()?),
            },
            workos_issuer: &self.binding.issuer,
            workos_jwks_url: &self.binding.jwks,
            workos_audience: self.binding.audience.as_deref(),
            workos_allowed_origin: &self.binding.origin,
            initialise: false,
            restore: None,
        })
    }

    pub(crate) async fn remove_workspace_resource(
        &self,
        lease: &Lease,
        step: crate::lifecycle::removal::Step,
    ) -> Result<bool> {
        use crate::lifecycle::removal::Step;
        let id = lease.workspace;
        let (fly, r2) = (self.connect)(Arc::new(lease.clone()));
        match step {
            Step::Machine => {
                fly.delete_machine(id).await?;
                if !fly.list_machines(id).await?.is_empty() {
                    return Err(Error::Uncertain);
                }
            }
            Step::Volume => {
                fly.delete_volume(id).await?;
                if !fly.list_volumes(id).await?.is_empty() {
                    return Err(Error::Uncertain);
                }
            }
            Step::App => {
                fly.delete_flycast(id).await?;
                fly.delete_app(id).await?;
                if !fly.list_apps(id).await?.is_empty() {
                    return Err(Error::Uncertain);
                }
            }
            Step::Objects => r2.clear_workspace(id, &*self.storage_keys).await?,
            Step::Bucket => {
                // Recheck the bucket in case a provider completed a late multipart write.
                r2.clear_workspace(id, &*self.storage_keys).await?;
                r2.delete_workspace_bucket(id).await?;
            }
            Step::Token => r2.delete_token(id).await?,
            Step::Escrow => return self.keys.remove(id).await,
            Step::Workos => {
                let (plan, org): (String, Option<String>) = lease
                    .journal(id, |conn, id| {
                        Ok(conn.query_row("SELECT plan, workos_org_id FROM workspaces WHERE id = ?1", [id], |row| {
                            Ok((row.get(0)?, row.get(1)?))
                        })?)
                    })
                    .await?;
                if plan == "team" {
                    self.workos.delete_organisation(id, org.as_deref()).await?;
                }
            }
            _ => unreachable!("control plane removal step"),
        }
        Ok(false)
    }

    pub(crate) async fn storage(&self, id: Uuid) -> Result<S3Client> {
        let credentials = self.storage_keys.load(id).await?.ok_or(Error::Escrow)?;
        // Constructing an S3 client uses the deterministic bucket name and the
        // bucket-scoped escrow credentials. It never creates a provider resource.
        let (_, r2) = (self.connect)(Arc::new(crate::providers::NoCreationJournal));
        r2.storage(id, &credentials)
    }

    pub(crate) async fn make_export(
        &self,
        lease: &Lease,
        export: Uuid,
        attempt: Uuid,
        key: Zeroizing<[u8; 32]>,
    ) -> Result<(String, PortableReceipt)> {
        let id = lease.workspace;
        let (access, slug, upstream, backup): (String, String, Option<String>, Option<String>) = lease
            .journal(id, |conn, id| {
                Ok(conn.query_row(
                    "SELECT w.access_state, w.slug, r.upstream_addr, CASE WHEN r.lifecycle_step = 'suspended'
                  THEN r.last_verified_backup ELSE NULL END FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                 WHERE w.id = ?1 AND r.provision_step = 'complete'",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?)
            })
            .await?;
        let storage = self.storage(id).await?;
        let object = backup::portable_object(&storage, export, attempt);
        let keys = self.load_keys(lease).await?;
        let receipt = if access == "active" {
            // The export's job keeps it awake from here on.
            self.rouse(&lease.db, &id.to_string()).await?;
            let address = upstream.as_deref().and_then(|addr| addr.parse().ok()).ok_or(Error::Uncertain)?;
            let host = format!("{slug}.{}", self.binding.base_domain);
            let target = Target { address, host: &host };
            self.verify_identity(id, &target, keys.admin_token()).await?;
            self.core
                .export(
                    &target,
                    keys.admin_token(),
                    PortableRequest { export_id: export, attempt, unlock_key_hex: hex::encode(key.as_ref()) },
                )
                .await?
        } else {
            let backup = backup.ok_or(Error::Uncertain)?;
            let upload = object.clone();
            tokio::task::spawn_blocking(move || {
                backup::retained_portable_export(&storage, &backup, keys.db_key(), &upload, &key)
            })
            .await
            .map_err(|_| Error::Uncertain)?
            .map_err(|_| Error::Uncertain)?
        };
        Ok((object, receipt))
    }

    pub(crate) async fn advance_lifecycle(
        &self,
        lease: &Lease,
        step: crate::lifecycle::Step,
    ) -> Result<Option<VerifiedBackup>> {
        use crate::lifecycle::Step;

        let id = lease.workspace;
        // A wake that began before access closed has ended once this is held, and none can begin after it.
        let _held = self.power.hold(id).await;
        let domain = self.binding.base_domain.clone();
        let (machine, asleep) = lease
            .journal(id, move |conn, workspace| {
                let asleep = conn.query_row(
                    "SELECT sleep_step IS NOT NULL FROM resources WHERE workspace_id = ?1",
                    [workspace],
                    |row| row.get::<_, bool>(0),
                )?;
                Ok((binding(conn, workspace, &domain)?, asleep))
            })
            .await?;
        let (mut fly, _) = (self.connect)(Arc::new(lease.clone()));
        fly.use_image_digest(recorded_image(&machine)?)?;
        let settings = || self.machine_settings(&machine);

        if step == Step::Fence && asleep {
            // The final backup needs a machine that is awake and knows the time.
            self.bring_up(&lease.db, id).await?;
        } else if step == Step::Fence {
            // A previous resume may have lost entitlement as it tried to start.
            fly.start_machine(id, settings()?).await?;
        }
        match step {
            Step::Stop => {
                // The provisioned configuration already has autostart disabled.
                fly.stop_machine(id).await?;
                fly.wait_for_machine(id, MachineState::Stopped).await?;
            }
            Step::Start => {
                fly.start_machine(id, settings()?).await?;
            }
            Step::Fence | Step::Backup | Step::Open => {
                let target = machine.verified_target(fly.verify_running_machine(id, settings()?).await?)?;
                if step == Step::Open {
                    self.core.ready(&target).await?;
                }
                let keys = self.load_keys(lease).await?;
                self.verify_identity(id, &target, keys.admin_token()).await?;
                if step == Step::Backup {
                    return self.core.verify_backup(&target, keys.admin_token()).await.map(Some);
                }
                if step == Step::Open {
                    self.confirm_team_owner(id, &machine).await?;
                    // Recheck the lease and both reviews after the provider calls.
                    lease
                        .journal(id, |conn, workspace| {
                            Ok(conn.query_row(
                                "SELECT 1 FROM resources WHERE workspace_id = ?1
                             AND provision_review IS NULL AND lifecycle_review IS NULL",
                                [workspace],
                                |_| Ok(()),
                            )?)
                        })
                        .await?;
                }
                self.core.set_fence(target, keys.admin_token(), step == Step::Fence).await?;
            }
        }
        Ok(None)
    }

    async fn advance(&self, lease: &Lease, state: &State) -> Result<Evidence> {
        let id = lease.workspace;
        match state.step {
            Step::WorkosOrganisation => {
                if let Some(org) = &state.machine.workos_org {
                    self.workos.confirm_organisation(id, org).await?;
                } else {
                    let org = self.workos.create_organisation(id, &state.display_name).await?;
                    lease.record_workos_org(org).await?;
                }
                return Ok(Evidence::default());
            }
            Step::WorkosOwner => {
                let org = state.machine.workos_org()?;
                self.workos.confirm_organisation(id, org).await?;
                self.workos.ensure_owner(id, org, &state.machine.subject).await?;
                return Ok(Evidence::default());
            }
            _ => {}
        }
        let (mut fly, r2) = (self.connect)(Arc::new(lease.clone()));
        match state.step {
            Step::Machine => {
                let digest = lease.pin_image_digest(fly.configured_image_digest()).await?;
                fly.use_image_digest(&digest)?;
            }
            Step::StartInitial if state.entitled => fly.use_image_digest(recorded_image(&state.machine)?)?,
            Step::InitialHealth if state.entitled && state.seed.is_some() => {
                fly.use_image_digest(recorded_image(&state.machine)?)?;
            }
            Step::RemoveInit | Step::StartRegular | Step::VerifyIdentity | Step::VerifyBackup | Step::Open => {
                fly.use_image_digest(recorded_image(&state.machine)?)?;
            }
            _ => {}
        }
        let regular = MachineSettings {
            restore: state.seed.as_ref().map(|seed| fly::Restore::Import(seed.id, &seed.object)),
            ..self.machine_settings(&state.machine)?
        };
        let initial = || MachineSettings { initialise: true, ..regular };
        if matches!(state.step, Step::StartInitial | Step::StartRegular) && state.entitled && !lease.entitled().await? {
            return Err(Error::Uncertain);
        }
        let mut evidence = Evidence::default();
        match state.step {
            Step::App if state.recover_app => evidence.network = Some(fly.recover_pending_app(id).await?.network),
            Step::App => evidence.network = Some(fly.ensure_app(id).await?.network),
            Step::Flycast => {
                fly.ensure_flycast(id).await?;
            }
            Step::Volume => {
                fly.ensure_volume(id).await?;
            }
            Step::Escrow => {
                WorkspaceSecrets::escrow(id, &*self.keys).await?;
            }
            Step::FlySecrets => {
                fly.stage_escrowed_secrets(id, initial(), &*self.keys, None).await?;
            }
            Step::Bucket => evidence.bucket = Some(r2.ensure_bucket(id).await?.name),
            Step::BucketToken => {
                r2.allocate(id, &*self.storage_keys).await?;
            }
            Step::StorageSecrets => {
                let storage = r2.allocate(id, &*self.storage_keys).await?;
                fly.stage_escrowed_secrets(id, initial(), &*self.keys, Some(&storage)).await?;
            }
            Step::Machine => {
                fly.ensure_machine(id, initial()).await?;
            }
            // Checkpoint the start intent so suspension can clean up after a lost reply.
            Step::RequestInitialStart => {}
            Step::StartInitial if state.entitled => {
                fly.start_machine(id, initial()).await?;
            }
            Step::InitialHealth if state.entitled => {
                if state.seed.is_some() {
                    // A restore may have stopped before its first healthy reply.
                    if !lease.entitled().await? {
                        return Err(Error::Uncertain);
                    }
                    fly.start_machine(id, initial()).await?;
                }
                fly.wait_for_machine(id, MachineState::Started).await?;
                let fenced = self.booted(&state.machine.target()?).await?;
                if state.seed.is_some() && !fenced {
                    return Err(Error::Uncertain);
                }
            }
            Step::StartInitial | Step::InitialHealth if state.seed.is_some() => {
                fly.stop_machine(id).await?;
                fly.wait_for_machine(id, MachineState::Stopped).await?;
            }
            Step::StartInitial | Step::InitialHealth => {}
            Step::StopInitial => {
                fly.stop_machine(id).await?;
                fly.wait_for_machine(id, MachineState::Stopped).await?;
            }
            Step::RemoveInit => {
                let updated = fly.update_machine(id, regular).await?;
                // The update can return before Fly finishes replacing the instance.
                if updated.state != "started" {
                    fly.wait_for_machine(id, MachineState::Stopped).await?;
                }
            }
            Step::StartRegular => {
                fly.start_machine(id, regular).await?;
            }
            Step::VerifyIdentity => {
                let target = state.machine.verified_target(fly.verify_running_machine(id, regular).await?)?;
                self.booted(&target).await?;
                let keys = self.load_keys(lease).await?;
                self.verify_identity(id, &target, keys.admin_token()).await?;
            }
            Step::VerifyBackup | Step::Open => {
                let target = state.machine.verified_target(fly.verify_running_machine(id, regular).await?)?;
                let keys = self.load_keys(lease).await?;
                self.verify_identity(id, &target, keys.admin_token()).await?;
                let input = WorkspaceBootstrap {
                    workspace_id: id,
                    name: state.display_name.clone(),
                    owner_subject: state.machine.subject.clone(),
                    organisation: state.machine.workos_org.clone(),
                    seed: state.seed.as_ref().map(|seed| seed.id),
                    // Opening must never reuse the earlier staging check.
                    verification: state.seed.as_ref().map(|_| {
                        if state.step == Step::Open {
                            lease.generation
                        } else {
                            -lease.generation
                        }
                    }),
                };
                // An older Open checkpoint may hold a receipt from before bootstrap.
                let backup = self.core.bootstrap_and_backup(&target, keys.admin_token(), input).await?;
                if backup.reference.trim().is_empty() {
                    return Err(Error::OperatorReview("verified backup reference is missing"));
                }
                if state.step == Step::Open {
                    self.confirm_team_owner(id, &state.machine).await?;
                    let address = target.address.to_string();
                    if state.seed.is_some() {
                        // After this commit even a lost reply must take the full
                        // suspension path. Keep the address private until finish.
                        let opening = address.clone();
                        let reference = backup.reference.clone();
                        let clock = lease.clone();
                        lease.journal(id, move |conn, workspace| {
                            let now = clock.now();
                            let recorded: Option<String> = conn.query_row(
                                "SELECT b.opening_addr FROM bring_ins b JOIN workspaces w ON w.id = b.workspace_id
                                 JOIN resources r ON r.workspace_id = w.id JOIN accounts a ON a.id = w.owner_id
                                 WHERE w.id = ?1 AND b.released = 1 AND NOT b.operator_held AND w.access_state = 'active'
                                   AND w.billing_access_until > ?2 AND w.slug = b.target_slug AND b.buyer = a.workos_subject
                                   AND r.provision_step = 'open' AND r.provision_review IS NULL
                                   AND r.lifecycle_review IS NULL AND r.upstream_addr IS NULL",
                                params![workspace, now], |row| row.get(0))?;
                            if let Some(recorded) = recorded {
                                ensure!(recorded == opening);
                                // Resume retires the final receipt. Restore the checkpoint
                                // with this generation's verified backup before lifting the fence.
                                conn.execute(
                                    "UPDATE resources SET last_verified_backup = ?2,
                                         last_verified_backup_at = max(coalesce(last_verified_backup_at, 0), ?3)
                                     WHERE workspace_id = ?1 AND last_verified_backup IS NULL",
                                    params![workspace, reference, backup.created_at],
                                )?;
                            } else {
                                conn.execute("UPDATE bring_ins SET opening_addr = ?2 WHERE workspace_id = ?1",
                                    params![workspace, opening])?;
                                bring_in::audit(conn, workspace, "worker", "opening", now, None, None)?;
                            }
                            Ok(())
                        }).await?;
                        self.core.set_fence(target, keys.admin_token(), false).await?;
                    }
                    evidence.upstream = Some(address);
                }
                evidence.backup = Some(backup);
            }
            Step::WorkosOrganisation | Step::WorkosOwner | Step::Complete => unreachable!("not a Fly or R2 step"),
        }
        Ok(evidence)
    }
}

fn recorded_image(state: &MachineBinding) -> Result<&str> {
    state.image_digest.as_deref().ok_or(Error::OperatorReview("workspace image digest is missing"))
}

fn prepare(conn: &Connection, lease: &Lease, domain: &str) -> anyhow::Result<Work> {
    let now = lease.now();
    if !lease.held(conn, now)? {
        return Ok(Work::Done);
    }
    let workspace = lease.workspace.to_string();
    let workspace_row = conn
        .query_row(
            "SELECT w.slug, w.plan, w.access_state, w.billing_access_until, a.workos_subject,
                    w.display_name, w.workos_org_id
             FROM workspaces w JOIN accounts a ON a.id = w.owner_id
             WHERE w.id = ?1 AND w.generation = ?2",
            params![workspace, lease.generation],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((slug, plan, access, until, subject, display_name, workos_org)) = workspace_row else {
        return Ok(Work::Done);
    };
    if access == "deleted" {
        return Ok(Work::Done);
    }
    let entitled = access == "active" && until.is_some_and(|end| end > now);
    let (plan, first) = match plan.as_str() {
        "solo" => (Plan::Solo, Step::App),
        "team" => (Plan::Team, Step::WorkosOrganisation),
        _ => return Ok(Work::Review("workspace plan is invalid")),
    };
    if entitled {
        conn.execute(
            "INSERT INTO resources (workspace_id, provision_step, provision_generation) VALUES (?1, ?2, ?3)
             ON CONFLICT (workspace_id) DO NOTHING",
            params![workspace, first.name(), lease.generation],
        )?;
    }
    let resource = conn
        .query_row(
            "SELECT provision_step, provision_generation, flycast_ip, provision_review, installed_image_digest
             FROM resources WHERE workspace_id = ?1",
            [&workspace],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?;
    let Some((step, generation, flycast, review, image_digest)) = resource else { return Ok(Work::Paused) };
    if review.is_some() {
        return Ok(Work::Done);
    }
    let step = step.as_deref().and_then(Step::read).filter(|_| generation == Some(lease.generation));
    if step == Some(Step::Complete) {
        return Ok(Work::Done);
    }
    if !entitled
        && !matches!(step, Some(Step::StartInitial | Step::InitialHealth | Step::StopInitial | Step::RemoveInit))
    {
        return Ok(Work::Paused);
    }
    let Some(step) = step else {
        return Ok(Work::Review("workspace has resources outside this provisioning attempt"));
    };
    if matches!(plan, Plan::Solo) && matches!(step, Step::WorkosOrganisation | Step::WorkosOwner) {
        return Ok(Work::Review("solo workspace has a Team provisioning checkpoint"));
    }
    let Some(slug) = slug.filter(|slug| normalise_slug(slug).as_ref() == Some(slug)) else {
        return Ok(Work::Review("workspace has no valid assigned slug"));
    };
    let hold = conn
        .query_row(
            "SELECT buyer, seed, object, released AND NOT operator_held FROM bring_ins WHERE workspace_id = ?1",
            [&workspace],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    let mut seed = None;
    if let Some((buyer, import, object, released)) = hold {
        if buyer != subject {
            return Ok(Work::Review("the bring-in buyer changed"));
        }
        if let (Some(id), Some(object)) = (import, object) {
            seed = Some(Seed { id: Uuid::parse_str(&id)?, object });
        }
        if (seed.is_none() && step as usize >= Step::Machine as usize) || (step == Step::Open && !released) {
            return Ok(Work::Paused);
        }
    }
    // Only the old create-ID check proved a successful POST without saving its ID.
    // A lost reply or a new ID mismatch still needs independent proof.
    let recover_app = step == Step::App
        && conn.query_row(
            "SELECT EXISTS (
            SELECT 1 FROM resource_create_attempts a JOIN resources r USING (workspace_id)
            WHERE a.workspace_id = ?1 AND a.kind = 'fly_app_id' AND a.rejection IS NULL AND r.fly_app_id IS NULL
              AND (SELECT generation = ?2 AND job_id = ?3 AND step = 'app' AND reason = 'Fly created an unexpected app'
                   FROM provision_retry_audit WHERE workspace_id = ?1 ORDER BY id DESC LIMIT 1)
         )",
            params![workspace, lease.generation, lease.job_id],
            |row| row.get::<_, bool>(0),
        )?;
    Ok(Work::Run(State {
        recover_app,
        seed,
        step,
        entitled,
        display_name,
        machine: MachineBinding { host: format!("{slug}.{domain}"), plan, subject, workos_org, flycast, image_digest },
    }))
}

fn finish(
    conn: &Connection,
    lease: &Lease,
    job: &Job,
    work: Work,
    result: Result<Evidence>,
    now: i64,
) -> anyhow::Result<()> {
    let workspace = lease.workspace.to_string();
    let rebased: bool = conn.query_row(
        "SELECT generation IS NOT ?2 FROM jobs WHERE id = ?1",
        params![job.id, lease.generation],
        |row| row.get(0),
    )?;
    if rebased {
        return queue::reschedule(conn, job, now, 0);
    }
    let fence: Option<bool> = conn
        .query_row(
            "SELECT access_state = 'active' AND coalesce(billing_access_until > ?3, 0)
         FROM workspaces WHERE id = ?1 AND generation = ?2 AND access_state <> 'deleted'",
            params![workspace, lease.generation, now],
            |row| row.get(0),
        )
        .optional()?;
    let mut review = None;
    match (work, result, fence) {
        (_, _, None) | (Work::Done, _, _) => {}
        (Work::Paused, _, _) => return queue::reschedule(conn, job, now + 60, 0),
        (Work::Review(reason), _, _) | (Work::Run(_), Err(Error::OperatorReview(reason)), _) => review = Some(reason),
        (Work::Run(_), Err(Error::Config(_)), _) => review = Some("provisioning configuration is invalid"),
        (Work::Run(state), Err(error), Some(true))
            if matches!(state.step, Step::InitialHealth | Step::VerifyIdentity)
                && job.attempts >= 5
                && !matches!(error, Error::Http(412)) =>
        {
            review = Some("workspace did not become healthy after six boot checks");
        }
        // The core of a large workspace takes longer over a backup than one request may wait. It goes on without
        // us and keeps the receipt, and nobody can write until we collect it.
        (Work::Run(state), Err(Error::Uncertain), _)
            if state.seed.is_some()
                && matches!(state.step, Step::VerifyBackup | Step::Open)
                && job.attempts < RECEIPT_TRIES =>
        {
            return queue::reschedule(conn, job, now + 2, job.attempts + 1);
        }
        (Work::Run(state), Err(_), _) => {
            if job.attempts == 5 {
                tracing::warn!(job_id = job.id, step = state.step.name(), "workspace provisioning is still retrying");
            }
            return queue::retry(conn, job, now);
        }
        (Work::Run(state), Ok(evidence), Some(entitled)) => {
            if state.seed.is_some() && !state.entitled && matches!(state.step, Step::StartInitial | Step::InitialHealth)
            {
                // The machine is stopped. Keep its restore settings and repeat
                // the start on renewal. Only fenced health permits RemoveInit.
                conn.execute(
                    "UPDATE resources SET provision_step = ?2 WHERE workspace_id = ?1 AND provision_generation = ?3",
                    params![workspace, Step::StartInitial.name(), lease.generation],
                )?;
                return queue::reschedule(conn, job, now + 60, 0);
            }
            if state.step == Step::Open && !entitled {
                return queue::reschedule(conn, job, now + 60, 0);
            }
            let next = state.step.next();
            let changed = conn.execute(
                "UPDATE resources SET provision_step = ?2,
                    fly_network = coalesce(?3, fly_network), r2_bucket_name = coalesce(?4, r2_bucket_name),
                    last_verified_backup = CASE
                        WHEN ?5 IS NULL THEN last_verified_backup
                        WHEN last_verified_backup IS NULL OR last_verified_backup_at IS NULL OR ?6 >= last_verified_backup_at THEN ?5
                        ELSE last_verified_backup
                    END,
                    last_verified_backup_at = CASE
                        WHEN ?6 IS NULL THEN last_verified_backup_at
                        WHEN last_verified_backup_at IS NULL OR ?6 > last_verified_backup_at THEN ?6
                        ELSE last_verified_backup_at
                    END,
                    upstream_addr = ?7
                 WHERE workspace_id = ?1 AND provision_step = ?8 AND provision_generation = ?9
                   AND provision_review IS NULL AND (?7 IS NULL OR (
                      fly_app_id IS NOT NULL AND fly_network IS NOT NULL AND flycast_ip IS NOT NULL
                      AND fly_volume_id IS NOT NULL AND fly_machine_id IS NOT NULL AND installed_image_digest IS NOT NULL
                      AND r2_bucket_id IS NOT NULL AND r2_bucket_name IS NOT NULL AND r2_token_id IS NOT NULL
                      AND last_verified_backup IS NOT NULL AND last_verified_backup_at IS NOT NULL
                   ))",
                params![
                    workspace, next.name(), evidence.network, evidence.bucket,
                    evidence.backup.as_ref().map(|backup| &backup.reference),
                    evidence.backup.as_ref().map(|backup| backup.created_at),
                    evidence.upstream, state.step.name(), lease.generation
                ],
            )?;
            if changed == 0 {
                review = Some("workspace is missing a recorded provisioning checkpoint");
            } else if next != Step::Complete {
                return queue::reschedule(conn, job, now, 0);
            } else {
                ensure!(evidence.upstream.is_some());
                if state.seed.is_some() {
                    bring_in::audit(conn, &workspace, "worker", "opened", now, None, None)?;
                }
                conn.execute("UPDATE workspaces SET observed_state = 'ready' WHERE id = ?1", [&workspace])?;
            }
        }
    }
    if let Some(reason) = review {
        conn.execute(
            "UPDATE resources SET provision_review = ?2, upstream_addr = NULL WHERE workspace_id = ?1",
            params![workspace, reason],
        )?;
        tracing::warn!(job_id = job.id, %workspace, reason, "workspace provisioning needs operator review");
    }
    conn.execute("DELETE FROM jobs WHERE id = ?1", [job.id])?;
    Ok(())
}
