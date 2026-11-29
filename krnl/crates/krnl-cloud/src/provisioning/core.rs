use std::net::SocketAddrV6;
use std::time::Duration;

use async_trait::async_trait;
use krnl_api::backup::PortableReceipt;
use krnl_api::hosted::provisioning::{
    PortableRequest, WorkspaceBootstrap, BOOTSTRAP_PATH, EXPORT_PATH, FENCE_PATH, FINAL_BACKUP_PATH,
    HOST as PRIVATE_HOST, IDENTITY_PATH,
};
use reqwest::header::HOST;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::providers::{Error, Result};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const BACKUP_TIMEOUT: Duration = Duration::from_secs(40);
const MAX_REPLY_BYTES: usize = 4096;

pub(crate) struct Target<'a> {
    pub address: SocketAddrV6,
    pub host: &'a str,
}

pub(crate) struct VerifiedBackup {
    pub reference: String,
    pub created_at: i64,
}

#[async_trait]
pub(crate) trait Core: Send + Sync {
    async fn ready(&self, target: &Target<'_>) -> Result<()>;
    async fn export(&self, target: &Target<'_>, admin_token: &str, input: PortableRequest) -> Result<PortableReceipt>;
    /// The workspace ID persisted by the core on its own volume.
    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid>;
    async fn set_fence(&self, target: Target<'_>, admin_token: &str, read_only: bool) -> Result<()>;
    async fn verify_backup(&self, target: &Target<'_>, admin_token: &str) -> Result<VerifiedBackup>;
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
    let mut reply = request.send().await.map_err(|_| Error::Uncertain)?;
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

fn verified_backup(body: &[u8]) -> Result<VerifiedBackup> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Backup {
        reference: String,
        created_at: i64,
    }
    let backup: Backup =
        serde_json::from_slice(body).map_err(|_| Error::OperatorReview("invalid core backup receipt"))?;
    if backup.reference.trim().is_empty() || backup.reference.len() > 1024 || backup.created_at <= 0 {
        return Err(Error::OperatorReview("invalid core backup receipt"));
    }
    Ok(VerifiedBackup { reference: backup.reference, created_at: backup.created_at })
}

#[async_trait]
impl Core for PrivateCore {
    async fn export(&self, target: &Target<'_>, admin_token: &str, input: PortableRequest) -> Result<PortableReceipt> {
        let body = bounded_reply(
            self.0
                .post(format!("http://{}{EXPORT_PATH}", target.address))
                .header(HOST, PRIVATE_HOST)
                .bearer_auth(admin_token)
                .timeout(crate::lifecycle::export::TIMEOUT)
                .json(&input),
        )
        .await?;
        serde_json::from_slice(&body).map_err(|_| Error::Uncertain)
    }

    async fn ready(&self, target: &Target<'_>) -> Result<()> {
        let body =
            bounded_reply(self.0.get(format!("http://{}/healthz", target.address)).header(HOST, target.host)).await?;
        let health: Value = serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?;
        if health["ready"] != true || health["database"] != "ok" {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Identity {
            workspace_id: Uuid,
        }
        let body = bounded_reply(
            self.0
                .get(format!("http://{}{IDENTITY_PATH}", target.address))
                .header(HOST, PRIVATE_HOST)
                .bearer_auth(admin_token),
        )
        .await?;
        let identity: Identity =
            serde_json::from_slice(&body).map_err(|_| Error::OperatorReview("invalid core workspace identity"))?;
        Ok(identity.workspace_id)
    }

    async fn set_fence(&self, target: Target<'_>, admin_token: &str, read_only: bool) -> Result<()> {
        let body = bounded_reply(
            self.0
                .post(format!("http://{}{FENCE_PATH}", target.address))
                .header(HOST, PRIVATE_HOST)
                .bearer_auth(admin_token)
                .json(&serde_json::json!({ "readOnly": read_only })),
        )
        .await?;
        let reply: Value = serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?;
        if reply["readOnly"] != read_only {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn verify_backup(&self, target: &Target<'_>, admin_token: &str) -> Result<VerifiedBackup> {
        let body = bounded_reply(
            self.0
                .post(format!("http://{}{FINAL_BACKUP_PATH}", target.address))
                .header(HOST, PRIVATE_HOST)
                .bearer_auth(admin_token)
                .timeout(BACKUP_TIMEOUT),
        )
        .await?;
        verified_backup(&body)
    }

    async fn bootstrap_and_backup(
        &self,
        target: &Target<'_>,
        admin_token: &str,
        input: WorkspaceBootstrap,
    ) -> Result<VerifiedBackup> {
        let body = bounded_reply(
            self.0
                .post(format!("http://{}{BOOTSTRAP_PATH}", target.address))
                .header(HOST, PRIVATE_HOST)
                .bearer_auth(admin_token)
                .json(&input)
                .timeout(BACKUP_TIMEOUT),
        )
        .await
        .map_err(|error| match error {
            Error::Http(404 | 405) => Error::OperatorReview("the private core does not support workspace bootstrap"),
            Error::Http(400 | 409 | 415 | 422) => Error::OperatorReview("the private core refused workspace bootstrap"),
            other => other,
        })?;
        verified_backup(&body)
    }
}

#[cfg(test)]
mod tests;
