use std::net::SocketAddrV6;
use std::time::Duration;

use async_trait::async_trait;
use krnl_api::backup::PortableReceipt;
use krnl_api::hosted::provisioning::{
    PortableRequest, Rest, Vitals, WorkspaceBootstrap, BOOTSTRAP_PATH, EXPORT_PATH, FENCE_PATH, FINAL_BACKUP_PATH,
    HOST as PRIVATE_HOST, IDENTITY_PATH, PREPARE_UPDATE_PATH, SLEEP_PATH, UPDATE_BACKUP_PATH, VITALS_PATH,
};
use krnl_api::snapshot::bring_in::DamagedAttachment;
use reqwest::header::HOST;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::providers::{Error, Result};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const BACKUP_TIMEOUT: Duration = Duration::from_secs(40);
/// How long a silent core gets before it counts as lost. A small machine that has used up its share of the
/// processor can take far longer than `REQUEST_TIMEOUT` to answer, and it still holds the newest writes.
const LOST_TIMEOUT: Duration = Duration::from_secs(30);
/// A copy of everything, however much there is: half a gigabyte takes a small Machine two minutes.
/// A job's own time limit still ends it sooner.
const FINAL_BACKUP_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_REPLY_BYTES: usize = 4096;

pub(crate) struct Health {
    pub read_only: bool,
    pub commit: Option<String>,
    /// The core's clock. A core from before sleep does not say.
    pub now: Option<i64>,
}

#[derive(Clone, Copy)]
pub(crate) struct Target<'a> {
    pub address: SocketAddrV6,
    pub host: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifiedBackup {
    pub reference: String,
    pub created_at: i64,
}

pub(crate) type FileCheck<'a> = (Uuid, &'a DamagedAttachment);

#[async_trait]
pub(crate) trait Core: Send + Sync {
    async fn ready(&self, target: &Target<'_>) -> Result<bool> {
        Ok(self.health(target).await?.read_only)
    }
    async fn health(&self, target: &Target<'_>) -> Result<Health>;
    async fn answers(&self, target: &Target<'_>) -> Result<bool> {
        self.health(target).await.map(|_| true)
    }
    async fn export(&self, target: &Target<'_>, admin_token: &str, input: PortableRequest) -> Result<PortableReceipt>;
    /// The workspace ID persisted by the core on its own volume.
    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid>;
    async fn confirm_attachment(&self, address: SocketAddrV6, token: &str, check: FileCheck<'_>) -> Result<()>;
    async fn set_fence(&self, target: Target<'_>, admin_token: &str, read_only: bool) -> Result<()>;
    async fn verify_backup(&self, target: &Target<'_>, admin_token: &str) -> Result<VerifiedBackup>;
    /// Before the fence of an update: make the whole copy that `verify_update` goes on top of, while people still
    /// write. False: this core cannot, so its final backup is a whole one.
    async fn prepare_update(&self, _target: &Target<'_>, _admin_token: &str) -> Result<bool> {
        Ok(false)
    }
    /// The final backup of an update, behind the fence: that copy and the last changes, or a whole copy if the core
    /// finds those are not enough. None: the core is from before this question.
    async fn verify_update(&self, _target: &Target<'_>, _admin_token: &str) -> Result<Option<VerifiedBackup>> {
        Ok(None)
    }
    /// Back up what changed and say whether the machine may sleep. None: something is running, or the core is
    /// from before sleep. Either way it stays awake.
    async fn prepare_sleep(&self, _target: &Target<'_>, _admin_token: &str) -> Result<Option<Rest>> {
        Ok(None)
    }
    /// How its backups and its volume are. None: the core is from before this question.
    async fn vitals(&self, _target: &Target<'_>, _admin_token: &str) -> Result<Option<Vitals>> {
        Ok(None)
    }
    /// Bootstrap the purchased workspace and reuse its verified first backup on replay.
    async fn bootstrap_and_backup(
        &self,
        target: &Target<'_>,
        admin_token: &str,
        input: WorkspaceBootstrap,
    ) -> Result<VerifiedBackup>;
}

pub(crate) struct PrivateCore(reqwest::Client);

impl PrivateCore {
    fn get(&self, address: SocketAddrV6, path: &str, token: &str) -> reqwest::RequestBuilder {
        self.0.get(format!("http://{address}{path}")).header(HOST, PRIVATE_HOST).bearer_auth(token)
    }

    fn post(&self, address: SocketAddrV6, path: &str, token: &str) -> reqwest::RequestBuilder {
        self.0.post(format!("http://{address}{path}")).header(HOST, PRIVATE_HOST).bearer_auth(token)
    }

    pub(crate) fn new() -> Result<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(REQUEST_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map(Self)
            .map_err(|_| Error::Config("private core client"))
    }
}

async fn bounded_reply(request: reqwest::RequestBuilder) -> Result<Vec<u8>> {
    read_reply(request.send().await.map_err(|_| Error::Uncertain)?).await
}

/// The reply of a route that an older core does not have. That core refuses the private host name for it with
/// 403. A core that has the route answers a wrong token with 401.
async fn newer_reply(request: reqwest::RequestBuilder) -> Result<Option<Vec<u8>>> {
    let reply = request.send().await.map_err(|_| Error::Uncertain)?;
    if matches!(reply.status().as_u16(), 403..=405) {
        return Ok(None);
    }
    read_reply(reply).await.map(Some)
}

async fn read_reply(mut reply: reqwest::Response) -> Result<Vec<u8>> {
    match reply.status().as_u16() {
        401 | 403 => return Err(Error::OperatorReview("the private core rejected the provisioning request")),
        408 | 504 => return Err(Error::Uncertain),
        _ if reply.status().is_success() => {}
        status => return Err(Error::Http(status)),
    }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(|_| Error::Uncertain)? {
        if chunk.len() > MAX_REPLY_BYTES - body.len() {
            return Err(Error::Uncertain);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub(super) fn verified_backup(body: &[u8]) -> Result<VerifiedBackup> {
    let backup: VerifiedBackup =
        serde_json::from_slice(body).map_err(|_| Error::OperatorReview("invalid core backup receipt"))?;
    if backup.reference.trim().is_empty() || backup.reference.len() > 1024 || backup.created_at <= 0 {
        return Err(Error::OperatorReview("invalid core backup receipt"));
    }
    Ok(backup)
}

#[async_trait]
impl Core for PrivateCore {
    async fn export(&self, target: &Target<'_>, admin_token: &str, input: PortableRequest) -> Result<PortableReceipt> {
        let body = bounded_reply(
            self.post(target.address, EXPORT_PATH, admin_token).timeout(crate::lifecycle::export::TIMEOUT).json(&input),
        )
        .await?;
        serde_json::from_slice(&body).map_err(|_| Error::Uncertain)
    }

    // A moved, fenced or unhealthy core can still answer. Never treat a
    // malformed health document or an access refusal as permission to replace it.
    async fn answers(&self, target: &Target<'_>) -> Result<bool> {
        let request = self.0.get(format!("http://{}/healthz", target.address)).header(HOST, target.host);
        match request.timeout(LOST_TIMEOUT).send().await {
            // Flycast may answer for a missing machine. The core's own 503 is JSON.
            Ok(reply) => Ok(!matches!(reply.status().as_u16(), 502..=504)
                || reply
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .is_some_and(|v| v.as_bytes().starts_with(b"application/json"))),
            Err(e) if e.is_connect() || e.is_timeout() => Ok(false),
            Err(_) => Err(Error::Uncertain),
        }
    }

    async fn health(&self, target: &Target<'_>) -> Result<Health> {
        let body =
            bounded_reply(self.0.get(format!("http://{}/healthz", target.address)).header(HOST, target.host)).await?;
        let health: Value = serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?;
        if health["ready"] != true || health["database"] != "ok" || health["moved"] == true {
            return Err(Error::Uncertain);
        }
        Ok(Health {
            read_only: health["readOnly"] == true,
            commit: health["commit"].as_str().map(str::to_owned),
            now: health["now"].as_i64(),
        })
    }

    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Identity {
            workspace_id: Uuid,
        }
        let body = bounded_reply(self.get(target.address, IDENTITY_PATH, admin_token)).await?;
        let identity: Identity =
            serde_json::from_slice(&body).map_err(|_| Error::OperatorReview("invalid core workspace identity"))?;
        Ok(identity.workspace_id)
    }

    async fn confirm_attachment(&self, address: SocketAddrV6, token: &str, check: FileCheck<'_>) -> Result<()> {
        let reply = self.post(address, IDENTITY_PATH, token).json(&check).send().await.map_err(|_| Error::Uncertain)?;
        if reply.status() != reqwest::StatusCode::NO_CONTENT {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn set_fence(&self, target: Target<'_>, admin_token: &str, read_only: bool) -> Result<()> {
        let body = bounded_reply(
            self.post(target.address, FENCE_PATH, admin_token).json(&serde_json::json!({ "readOnly": read_only })),
        )
        .await?;
        let reply: Value = serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?;
        if reply["readOnly"] != read_only {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn verify_backup(&self, target: &Target<'_>, admin_token: &str) -> Result<VerifiedBackup> {
        let body =
            bounded_reply(self.post(target.address, FINAL_BACKUP_PATH, admin_token).timeout(FINAL_BACKUP_TIMEOUT))
                .await?;
        verified_backup(&body)
    }

    async fn prepare_update(&self, target: &Target<'_>, admin_token: &str) -> Result<bool> {
        let asked = self.post(target.address, PREPARE_UPDATE_PATH, admin_token).timeout(FINAL_BACKUP_TIMEOUT);
        match newer_reply(asked).await {
            Ok(Some(body)) => verified_backup(&body).map(|_| true),
            Ok(None) | Err(Error::Http(409)) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn verify_update(&self, target: &Target<'_>, admin_token: &str) -> Result<Option<VerifiedBackup>> {
        let asked = self.post(target.address, UPDATE_BACKUP_PATH, admin_token).timeout(FINAL_BACKUP_TIMEOUT);
        newer_reply(asked).await?.map(|body| verified_backup(&body)).transpose()
    }

    async fn prepare_sleep(&self, target: &Target<'_>, admin_token: &str) -> Result<Option<Rest>> {
        let asked = self.post(target.address, SLEEP_PATH, admin_token).timeout(BACKUP_TIMEOUT);
        match newer_reply(asked).await {
            Ok(Some(body)) => {
                verified_backup(&body)?;
                serde_json::from_slice(&body).map(Some).map_err(|_| Error::Uncertain)
            }
            Ok(None) | Err(Error::Http(409)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn vitals(&self, target: &Target<'_>, admin_token: &str) -> Result<Option<Vitals>> {
        let body = newer_reply(self.get(target.address, VITALS_PATH, admin_token)).await?;
        body.map(|body| serde_json::from_slice(&body)).transpose().map_err(|_| Error::Uncertain)
    }

    async fn bootstrap_and_backup(
        &self,
        target: &Target<'_>,
        admin_token: &str,
        input: WorkspaceBootstrap,
    ) -> Result<VerifiedBackup> {
        let body =
            bounded_reply(self.post(target.address, BOOTSTRAP_PATH, admin_token).json(&input).timeout(BACKUP_TIMEOUT))
                .await
                .map_err(|error| match error {
                    Error::Http(404 | 405) => {
                        Error::OperatorReview("the private core does not support workspace bootstrap")
                    }
                    Error::Http(400 | 409 | 415 | 422) => {
                        Error::OperatorReview("the private core refused workspace bootstrap")
                    }
                    other => other,
                })?;
        verified_backup(&body)
    }
}

#[cfg(test)]
mod tests;

pub(crate) async fn change_person(
    address: std::net::SocketAddr,
    admin: &str,
    change: krnl_api::hosted::provisioning::PersonChange,
) -> Result<Option<String>> {
    use krnl_api::hosted::provisioning::PEOPLE_PATH;
    #[derive(Deserialize)]
    struct Applied {
        member: Option<String>,
    }
    let body = bounded_reply(
        PrivateCore::new()?
            .0
            .post(format!("http://{address}{PEOPLE_PATH}"))
            .header(HOST, PRIVATE_HOST)
            .bearer_auth(admin)
            .json(&change),
    )
    .await?;
    Ok(serde_json::from_slice::<Applied>(&body).map_err(|_| Error::Uncertain)?.member)
}

/// What a core says about sharing some projects.
pub(crate) enum Checked {
    /// One of them is gone, or is not this workspace's.
    Refused,
    /// A core from before sharing. It takes guests in a Team, at View.
    Old,
    New(krnl_api::hosted::provisioning::Sharing),
}

/// `by` is the WorkOS subject of whoever wants to share. With no projects it asks only who the guests are.
pub(crate) async fn check_sharing(
    address: std::net::SocketAddr,
    admin: &str,
    workspace: &str,
    by: Option<&str>,
    member: Option<&str>,
    projects: &[String],
) -> Result<Checked> {
    use krnl_api::hosted::provisioning::PROJECTS_PATH;
    let validated = bounded_reply(
        PrivateCore::new()?
            .0
            .post(format!("http://{address}{PROJECTS_PATH}"))
            .header(HOST, PRIVATE_HOST)
            .bearer_auth(admin)
            .json(&serde_json::json!({"workspace":workspace,"by":by,"member":member,"projects":projects})),
    )
    .await;
    match validated {
        Ok(body) if body.is_empty() => Ok(Checked::Old),
        Ok(body) => Ok(Checked::New(serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?)),
        Err(Error::Http(409)) => Ok(Checked::Refused),
        Err(e) => Err(e),
    }
}

impl PrivateCore {
    pub(super) async fn visit(
        &self,
        target: &Target<'_>,
        token: &str,
        workspace: Uuid,
        reason: &str,
    ) -> anyhow::Result<String> {
        let request = self
            .post(target.address, krnl_api::hosted::provisioning::VISIT_PATH, token)
            .json(&serde_json::json!({"workspace":workspace,"reason":reason}));
        let data = bounded_reply(request).await.map_err(|e| match e {
            Error::Http(409) => anyhow::anyhow!("This workspace has not allowed a visit, or the permission has ended."),
            _ => anyhow::anyhow!("The workspace could not start a visit."),
        })?;
        let reply: Value =
            serde_json::from_slice(&data).map_err(|_| anyhow::anyhow!("The workspace did not send a visit link."))?;
        reply["code"]
            .as_str()
            .filter(|s| {
                s.split_once('.').is_some_and(|(id, key)| {
                    krnl_core::id::is_id_of(id, krnl_core::Table::SupportAccess)
                        && key.len() == 64
                        && key.bytes().all(|b| b.is_ascii_hexdigit())
                })
            })
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("The workspace did not send a visit link."))
    }
}
