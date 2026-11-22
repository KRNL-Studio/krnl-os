use anyhow::{ensure, Result};
use krnl_core::sync_types::TypedRowId;
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{DeviceId, Hash32};
use krnl_store::{Doc, Store};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::peer_member;
use crate::access::Perms;
use crate::functions::{fields, now_ms, str_of, RUNNER_BINDING};

pub(super) fn delegated_hash(workspace: &str, origin: &str, key: &str, hash: &str) -> Result<String> {
    let claim = serde_json::to_vec(&("krnl signed replica runner/2", workspace, origin, key, hash))?;
    Ok(format!("sync-runner:{}", Hash32::of(&claim).hex()))
}

/// A live local device key is vouched for by the enrolled endpoint that received its bearer.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RunnerBinding {
    key: String,
    perms: Perms,
}

impl RunnerBinding {
    pub(super) fn from_key(key: &Doc) -> AppResult<Self> {
        if key.contains_key(RUNNER_BINDING) {
            return Err(AppError::Unauthenticated);
        }
        Ok(Self { key: str_of(key, "_id").to_owned(), perms: Perms::of(&key["perms"])? })
    }

    pub(super) fn bind(
        &self,
        store: &Store,
        workspace: &str,
        user: &str,
        device: DeviceId,
        hash: &str,
    ) -> Result<String> {
        ensure!(
            hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            AppError::Unauthenticated
        );
        let row = TypedRowId::new(Table::ApiKeys, self.key.clone())?;
        let bound_to = hex::encode(device.0 .0);
        // The prefixed lookup cannot match the hex digest accepted from an HTTP bearer.
        // The replica's own key hash stays outside the authority's key table.
        let token_hash = delegated_hash(workspace, &bound_to, row.id(), hash)?;
        store.write(|write| {
            write.project_locally(|write| {
                let member = peer_member(write, workspace, user)?;
                let owner = str_of(&member, "_id");
                ensure!(crate::access::is_admin(&member), AppError::forbidden());
                let perms = json!(self.perms);
                if let Some(existing) = write.get(Table::ApiKeys, row.id())? {
                    ensure!(
                        existing.get(RUNNER_BINDING).and_then(serde_json::Value::as_str) == Some(&bound_to)
                            && str_of(&existing, "workspaceId") == workspace
                            && str_of(&existing, "createdBy") == owner
                            && str_of(&existing, "tokenHash") == token_hash
                            && existing.get("revoked").and_then(serde_json::Value::as_bool) != Some(true),
                        AppError::Unauthenticated
                    );
                    if existing["perms"] != perms {
                        write.patch(Table::ApiKeys, row.id(), fields(json!({"perms":perms})))?;
                    }
                } else {
                    write.insert_moved(
                        Table::ApiKeys,
                        row.id(),
                        now_ms(),
                        fields(json!({
                            "workspaceId":workspace, "createdBy":owner, "tokenHash":token_hash,
                            "perms":perms, "revoked":false, "label":"Forwarded runner",
                            (RUNNER_BINDING):bound_to,
                        })),
                    )?;
                }
                Ok(())
            })
        })?;
        Ok(token_hash)
    }
}
