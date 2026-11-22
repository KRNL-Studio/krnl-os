use anyhow::{ensure, Result};
use krnl_core::{
    sync_types::{ImportOrigin, TypedRowId},
    Table,
};
use krnl_identity::log::ImportPin;
use krnl_store::import_provenance::workspace_origin;
use krnl_store::{
    import_provenance::source_seed_origin,
    sign_in::{bound_user, Binding, Via},
    sync_seed::{BaselineOriginV2, BaselineRowV2},
    Read,
};
use krnl_sync::profile::welcome_v2::common_baseline_row;

pub(super) fn verified_origin(read: &Read<'_>, workspace: &TypedRowId, token: &str) -> Result<Option<ImportOrigin>> {
    let origin = workspace_origin(read, workspace.id())?;
    ensure!(
        origin.is_some() || !matches!(bound_user(read, token)?, Binding::Bound { via: Via::Import, .. }),
        "this imported workspace has no verified archive provenance"
    );
    Ok(origin)
}

pub(super) fn common(read: &Read<'_>, row: TypedRowId, origin: Option<&ImportOrigin>) -> Result<Option<BaselineRowV2>> {
    if !matches!(row.table(), Table::Workspaces | Table::Users | Table::Members) {
        return Ok(None);
    }
    let row_origin = source_seed_origin(read, &row, origin)?;
    ensure!(
        origin.is_none() || row_origin == BaselineOriginV2::Imported,
        "the imported workspace, users and historical members need verified archive provenance"
    );
    common_baseline_row(read, row, row_origin)
}

pub(super) fn pin(origin: Option<&ImportOrigin>) -> Option<ImportPin> {
    origin.map(|origin| ImportPin { archive_sha256: origin.archive_sha256, importer_plan: origin.importer_plan })
}
