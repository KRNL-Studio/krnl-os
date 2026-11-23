//! Attach provenance to a pre-provenance import without replaying its writes.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{ensure, Result};
use axum::http::StatusCode;
use axum::response::Response;
use krnl_core::sync_types::TypedRowId;
use krnl_core::Table;
use serde_json::{json, Value};

use super::Control;

// This plan predates the importer that rewrites managed references.
pub(super) const LEGACY_IMPORTER_PLAN: u32 = 1;

mod archive;
mod files;
mod inventory;
#[cfg(test)]
mod tests;

#[derive(Debug)]
pub(super) struct RepairRequired;

impl std::fmt::Display for RepairRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Choose this workspace's original export file to verify its import before turning on sync.")
    }
}

impl std::error::Error for RepairRequired {}

#[derive(Debug)]
pub(super) struct Refusal {
    code: &'static str,
    message: &'static str,
    row: Option<(String, String)>,
}

impl Refusal {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message, row: None }
    }

    fn row(table: &str, id: &str) -> Self {
        Self {
            code: "import_row_unverified",
            message: "This row cannot be matched to the original export. Keep this profile and try the unmodified original export or a backup with the original row history.",
            row: Some((table.into(), id.into())),
        }
    }

    fn mismatch() -> Self {
        Self::new("import_archive_mismatch", "The file does not match this profile's import history. Choose the unmodified original export, or keep using this profile locally.")
    }

    fn attachment(id: &str) -> Self {
        Self {
            message: "The export is missing the original bytes for this attachment or they do not match the bytes in this profile. Choose the original export with those bytes, or keep using this profile locally.",
            ..Self::row(Table::Storage.name(), id)
        }
    }

    fn response(&self) -> Response {
        let mut body = json!({"error": self.code, "message": self.message});
        if let Some((table, id)) = &self.row {
            body["row"] = json!({"table":table, "id":id});
        }
        let status =
            if self.code == "import_repair_owner_required" { StatusCode::FORBIDDEN } else { StatusCode::CONFLICT };
        crate::json_answer(status, body)
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Some((table, id)) = &self.row {
            write!(f, "{table} {id}: ")?;
        }
        f.write_str(self.message)
    }
}

impl std::error::Error for Refusal {}

impl Control {
    pub(super) async fn repair_import(self: &Arc<Self>, workspace: String, path: PathBuf) -> Response {
        if !self.status().rollout_enabled {
            return crate::json_answer(StatusCode::FORBIDDEN, json!({"error":"rollout_disabled"}));
        }
        let session = self.session.lock().await;
        if session.settings.left || session.settings.workspace.is_some() {
            return Refusal::new(
                "profile_conflict",
                "Repair the original import before this profile enrolls in device sync.",
            )
            .response();
        }
        let _requests = self.requests.write().await;
        let control = self.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<Value> {
            let workspace = TypedRowId::new(Table::Workspaces, workspace)?;
            let ctx = crate::rpc::Ctx::new(&control.app, &control.app.identity);
            control.app.store.read(|r| {
                let member = crate::access::member_of(&ctx, r, workspace.id())?;
                ensure!(
                    member.as_ref().and_then(|member| member.get("role")).and_then(Value::as_str) == Some("owner"),
                    Refusal::new("import_repair_owner_required", "Only the workspace owner can verify this export.")
                );
                Ok(())
            })?;
            let mut archive = archive::Archive::open(&path)?;
            control.app.store.write(|w| inventory::repair(w, &workspace, &mut archive))
        })
        .await;
        match result {
            Ok(Ok(repair)) => crate::json_answer(StatusCode::OK, json!({"repair":repair, "status":self.status()})),
            Ok(Err(error)) => error.downcast_ref::<Refusal>().map_or_else(
                || {
                    Refusal::new(
                        "import_archive_invalid",
                        "This export could not be verified. Choose the original KRNL workspace export.",
                    )
                    .response()
                },
                Refusal::response,
            ),
            Err(_) => crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error":"unavailable"})),
        }
    }
}
