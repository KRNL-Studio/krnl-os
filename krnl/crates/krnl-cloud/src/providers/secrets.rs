use async_trait::async_trait;
use rand::{rngs::OsRng, RngCore};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{escrow_failure, Error, Result};

pub struct WorkspaceSecrets {
    db_key: Zeroizing<[u8; 32]>,
    admin_token: Zeroizing<String>,
}

impl WorkspaceSecrets {
    pub(super) fn generate() -> Result<Self> {
        let mut db_key = Zeroizing::new([0; 32]);
        let mut admin = Zeroizing::new([0; 32]);
        OsRng.try_fill_bytes(db_key.as_mut()).map_err(|_| Error::Random)?;
        loop {
            OsRng.try_fill_bytes(admin.as_mut()).map_err(|_| Error::Random)?;
            if *db_key != *admin {
                break;
            }
        }
        Ok(Self { db_key, admin_token: Zeroizing::new(hex::encode(admin.as_slice())) })
    }

    pub fn from_escrow(db_key: Zeroizing<[u8; 32]>, admin_token: Zeroizing<String>) -> Self {
        Self { db_key, admin_token }
    }

    pub fn db_key(&self) -> &[u8; 32] {
        &self.db_key
    }

    pub fn admin_token(&self) -> &str {
        &self.admin_token
    }

    pub(crate) async fn escrow(workspace: Uuid, escrow: &dyn KeyEscrow) -> Result<Self> {
        let secrets = match escrow.load(workspace).await.map_err(escrow_failure)? {
            Some(secrets) => secrets,
            None => escrow.load_or_store(workspace, Self::generate()?).await.map_err(escrow_failure)?,
        };
        secrets.validate()?;
        Ok(secrets)
    }

    pub(crate) async fn load_escrowed(workspace: Uuid, escrow: &dyn KeyEscrow) -> Result<Self> {
        let secrets = escrow
            .load(workspace)
            .await
            .map_err(escrow_failure)?
            .ok_or(Error::OperatorReview("escrowed workspace keys are missing"))?;
        secrets.validate()?;
        Ok(secrets)
    }

    pub(super) fn validate(&self) -> Result<()> {
        let db_key = Zeroizing::new(hex::encode(self.db_key()));
        if *self.db_key() == [0; 32]
            || self.admin_token().len() != 64
            || !self.admin_token().bytes().all(|byte| byte.is_ascii_hexdigit())
            || db_key.eq_ignore_ascii_case(self.admin_token())
        {
            return Err(Error::Escrow);
        }
        Ok(())
    }
}

#[async_trait]
pub trait KeyEscrow: Send + Sync {
    /// Persist both secrets before returning them. Atomically return the original
    /// pair on replay, even if a prior caller did not receive the response.
    async fn load_or_store(&self, workspace: Uuid, proposed: WorkspaceSecrets) -> Result<WorkspaceSecrets>;

    /// Retrieve keys after the worker has checkpointed escrow. A missing pair
    /// requires operator review so the worker cannot replace a database key.
    async fn load(&self, workspace: Uuid) -> Result<Option<WorkspaceSecrets>>;
    /// Remove the workspace and storage secrets. True means an escrow record is locked.
    async fn remove(&self, workspace: Uuid) -> Result<bool>;
}
