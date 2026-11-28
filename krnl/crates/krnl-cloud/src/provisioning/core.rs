use std::net::SocketAddrV6;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::header::{HeaderValue, AUTHORIZATION, HOST};
use serde_json::Value;
use zeroize::Zeroizing;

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
    async fn verify_binding(&self, target: &Target<'_>, admin_token: &str) -> Result<()>;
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

    async fn get(&self, target: &Target<'_>, path: &str, token: Option<&str>) -> Result<Value> {
        let mut req = self.0.get(format!("http://{}{path}", target.address)).header(HOST, target.host);
        if let Some(token) = token {
            let value = Zeroizing::new(format!("Bearer {token}"));
            let mut auth = HeaderValue::from_str(&value).map_err(|_| Error::Escrow)?;
            auth.set_sensitive(true);
            req = req.header(AUTHORIZATION, auth);
        }
        let mut reply = req.send().await.map_err(|_| Error::Uncertain)?;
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
        serde_json::from_slice(&body).map_err(|_| Error::Uncertain)
    }
}

#[async_trait]
impl Core for PrivateCore {
    async fn ready(&self, target: &Target<'_>) -> Result<()> {
        let health = self.get(target, "/healthz", None).await?;
        if health["ready"] != true || health["database"] != "ok" {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn verify_binding(&self, target: &Target<'_>, admin_token: &str) -> Result<()> {
        // Fly verifies the workspace ID on the recorded machine. Only that app
        // receives this workspace's admin token, so this also checks the listener.
        match self.get(target, "/api/admin/fence", Some(admin_token)).await {
            Ok(reply) if reply["ok"] == true && reply["readOnly"] == false => Ok(()),
            Ok(_) | Err(Error::Http(401 | 403 | 404)) => {
                Err(Error::OperatorReview("core did not confirm workspace binding"))
            }
            Err(error) => Err(error),
        }
    }

    async fn first_verified_backup(&self, _: &Target<'_>, _: &str) -> Result<VerifiedBackup> {
        // The core only offers scheduled backups and CLI recovery today.
        Err(Error::OperatorReview("core has no one-shot verified backup endpoint"))
    }
}
