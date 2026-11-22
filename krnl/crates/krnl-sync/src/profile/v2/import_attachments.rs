use anyhow::Result;
use krnl_core::sync_types::{Scope, TypedRowId};
use krnl_core::Table;

use super::{BlobManifest, SignedBlobManifest, State, V2Profile, View};

impl V2Profile {
    pub(super) fn sign_source_blob(&self, state: &State, body: BlobManifest) -> Result<SignedBlobManifest> {
        self.profile.store.read(|read| SignedBlobManifest::sign_for_storage(body, &self.profile.device, read, state))
    }
}

impl View<'_, '_> {
    pub(super) fn source_attachment_scope(
        &self,
        id: &TypedRowId,
        claim: &TypedRowId,
        scope: &Scope,
    ) -> Result<Option<Scope>> {
        if !self.source_seed || !matches!(claim.table(), Table::DocMedia | Table::IssueMedia | Table::BoardMedia) {
            return Ok(None);
        }
        let claim_matches = self
            .overlay
            .get(claim)
            .and_then(Option::as_ref)
            .is_some_and(|doc| doc.get("storageId").and_then(serde_json::Value::as_str) == Some(id.id()));
        let stored = self.read.get(Table::Storage, id.id())?.is_some_and(|doc| {
            doc.get("workspaceId").and_then(serde_json::Value::as_str) == Some(scope.workspace.id())
        });
        Ok((claim_matches && stored).then(|| scope.clone()))
    }
}
