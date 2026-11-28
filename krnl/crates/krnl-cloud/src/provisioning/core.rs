use std::net::SocketAddrV6;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::header::HOST;
use serde_json::Value;
use uuid::Uuid;

use crate::providers::{Error, Result};

pub(super) struct Target<'a> {
    pub address: SocketAddrV6,
    pub host: &'a str,
}

pub(super) struct VerifiedBackup {
    pub reference: String,
}

#[async_trait]
pub(super) trait Core: Send + Sync {
    async fn ready(&self, target: &Target<'_>) -> Result<()>;
    /// The workspace ID persisted by the core on its own volume.
    async fn workspace_id(&self, target: &Target<'_>, admin_token: &str) -> Result<Uuid>;
    /// Reuse a verified first backup on replay, including after a lost reply.
    async fn first_verified_backup(&self, target: &Target<'_>, admin_token: &str) -> Result<VerifiedBackup>;
}

pub(super) struct PrivateCore(reqwest::Client);

impl PrivateCore {
    pub(super) fn new() -> Result<Self> {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map(Self)
            .map_err(|_| Error::Config("private core client"))
    }
}

#[async_trait]
impl Core for PrivateCore {
    async fn ready(&self, target: &Target<'_>) -> Result<()> {
        let mut reply = self
            .0
            .get(format!("http://{}/healthz", target.address))
            .header(HOST, target.host)
            .send()
            .await
            .map_err(|_| Error::Uncertain)?;
        if !reply.status().is_success() {
            return Err(Error::Http(reply.status().as_u16()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| Error::Uncertain)? {
            if body.len() + chunk.len() > 4096 {
                return Err(Error::Uncertain);
            }
            body.extend_from_slice(&chunk);
        }
        let health: Value = serde_json::from_slice(&body).map_err(|_| Error::Uncertain)?;
        if health["ready"] != true || health["database"] != "ok" {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn workspace_id(&self, _: &Target<'_>, _: &str) -> Result<Uuid> {
        Err(Error::OperatorReview("core has no persisted workspace identity endpoint"))
    }

    async fn first_verified_backup(&self, _: &Target<'_>, _: &str) -> Result<VerifiedBackup> {
        // The core only offers scheduled backups and CLI recovery today.
        Err(Error::OperatorReview("core has no one-shot verified backup endpoint"))
    }
}
