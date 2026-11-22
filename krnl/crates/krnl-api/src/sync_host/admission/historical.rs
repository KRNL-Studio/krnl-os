//! An authority's explicit choice of which archived local identity a signed
//! invitation will take over. Display names in a request are not identity proof.

use anyhow::{ensure, Result};
use krnl_core::{
    sync_types::{ImportOrigin, TypedRowId},
    Table,
};
use krnl_identity::State;
use krnl_store::Read;
use serde_json::Value;

use super::AdmissionError;

pub(super) fn user_row(read: &Read<'_>, state: &State, member: &str) -> Result<TypedRowId> {
    let pin =
        state.controls.bootstrap.as_ref().filter(|pin| pin.origin.is_some()).ok_or(AdmissionError::HistoricalMember)?;
    let origin = pin.origin.as_ref().expect("checked archive pin");
    let origin = ImportOrigin { archive_sha256: origin.archive_sha256, importer_plan: origin.importer_plan };
    let id = TypedRowId::new(Table::Members, member.to_owned()).map_err(|_| AdmissionError::HistoricalMember)?;
    ensure!(
        krnl_store::import_provenance::row_origin(read, &id)? == Some(origin.clone()),
        AdmissionError::HistoricalMember
    );
    let row = read.get(Table::Members, member)?.ok_or(AdmissionError::HistoricalMember)?;
    ensure!(
        row.get("workspaceId").and_then(Value::as_str) == Some(pin.workspace_row.as_str())
            && row.get("kind").and_then(Value::as_str) == Some("human")
            && row.get("removed").and_then(Value::as_bool) != Some(true),
        AdmissionError::HistoricalMember
    );
    let user = row.get("userId").and_then(Value::as_str).ok_or(AdmissionError::HistoricalMember)?;
    let user = TypedRowId::new(Table::Users, user.to_owned()).map_err(|_| AdmissionError::HistoricalMember)?;
    let manifest = read.baseline_manifest_v2()?;
    let user_origin = manifest.as_ref().and_then(|manifest| manifest.archive_for_person(&user)).unwrap_or(&origin);
    ensure!(
        krnl_store::import_provenance::row_origin(read, &user)?.as_ref() == Some(user_origin)
            && read.get(Table::Users, user.id())?.is_some()
            && !state.controls.bindings.values().any(|binding| binding == user.id()),
        AdmissionError::HistoricalMember
    );
    Ok(user)
}
