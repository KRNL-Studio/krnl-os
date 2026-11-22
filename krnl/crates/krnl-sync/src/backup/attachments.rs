//! Resolve a file's claim against the admitted app snapshot captured by the checkpoint.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::{ControlPlace, State};
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::{Doc, Read};

use crate::row_admission::{admitted_claim_scope, AdmissionView, RowState};
use crate::scope::v2_address;

pub fn claim_scope(read: &Read<'_>, state: &State, claim: &TypedRowId, storage: &TypedRowId) -> Result<Scope> {
    ensure!(
        matches!(claim.table(), Table::DocMedia | Table::IssueMedia | Table::BoardMedia)
            && storage.table() == Table::Storage,
        "invalid backup attachment claim"
    );
    let pin =
        state.shared_controls().and_then(|controls| controls.bootstrap.as_ref()).context("no backup bootstrap")?;
    let view = ClaimView { read, state, workspace: TypedRowId::new(Table::Workspaces, pin.workspace_row.clone())? };
    let RowState::Live(doc) = view.row(claim)? else {
        anyhow::bail!("backup attachment claim is not admitted");
    };
    ensure!(
        doc.get("storageId").and_then(serde_json::Value::as_str) == Some(storage.id()),
        "backup attachment claim names a different file"
    );
    admitted_claim_scope(&view, claim, &doc).map_err(|error| anyhow::anyhow!("backup attachment route: {error:?}"))
}

struct ClaimView<'a, 'db> {
    read: &'a Read<'db>,
    state: &'a State,
    workspace: TypedRowId,
}

impl AdmissionView for ClaimView<'_, '_> {
    fn workspace(&self) -> &TypedRowId {
        &self.workspace
    }

    fn row(&self, id: &TypedRowId) -> Result<RowState> {
        Ok(match self.read.sync_row_state_v2(id)? {
            SyncRowStateV2::Live(_) => self.read.get(id.table(), id.id())?.map_or(RowState::Missing, RowState::Live),
            SyncRowStateV2::Tombstoned(_) => RowState::Tombstoned,
            _ => RowState::Missing,
        })
    }

    fn epoch(&self, place: &Place, feature: Feature) -> Option<u64> {
        let scope = Scope { workspace: self.workspace.clone(), place: place.clone(), feature, epoch: 1 };
        self.state.shared_controls()?.policies.get(&v2_address(&scope)).map(|policy| policy.epoch)
    }

    fn restricted_folder(&self, folder: &TypedRowId) -> bool {
        self.state
            .controls
            .policies
            .keys()
            .any(|address| matches!(&address.place, ControlPlace::RestrictedFolder(id) if id == folder.id()))
    }

    fn is_bound_user(&self, user: &TypedRowId) -> bool {
        self.state.controls.bindings.values().any(|id| id == user.id())
    }

    // This view only resolves claim ancestry. It never admits a mutation.
    fn audience_can_read(&self, _: &Scope, _: &Scope) -> bool {
        false
    }

    fn attachment_scope(&self, _: &TypedRowId) -> Option<Scope> {
        None
    }

    fn computed_cell(&self, _: &Doc, _: &str) -> Result<bool> {
        Ok(false)
    }
}
