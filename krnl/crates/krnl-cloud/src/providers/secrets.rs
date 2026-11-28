use async_trait::async_trait;
use rand::{rngs::OsRng, RngCore};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{Error, Result};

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
}

#[async_trait]
pub trait KeyEscrow: Send + Sync {
    /// Persist both secrets before returning them. Atomically return the original
    /// pair on replay, even if a prior caller did not receive the response.
    async fn load_or_store(&self, workspace: Uuid, proposed: WorkspaceSecrets) -> Result<WorkspaceSecrets>;
}
