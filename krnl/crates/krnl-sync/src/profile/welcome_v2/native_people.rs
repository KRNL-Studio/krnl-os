//! Validate native display records against the signed manifest. They preserve the IDs already
//! named by authors, assignees and form publishers. Only signed bindings can authenticate.

use anyhow::{ensure, Result};
use krnl_core::{
    sync_types::{Change, Field, RowOrigin, TypedRowId},
    Table,
};
use krnl_identity::State;
use krnl_store::{
    sync_rebuild::SyncRowStateV2,
    sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselineRowV2},
    Read, Write,
};
use serde_json::Value;

use super::WelcomeV2;

pub(super) fn genesis_user_row(state: &State) -> Option<&str> {
    let owner = state.members.values().find(|member| member.admitted_by == state.workspace.0)?;
    state.controls.bindings.get(&owner.card.user).map(String::as_str)
}

pub(super) fn is_extra_member(state: &State, row: &BaselineRowV2) -> bool {
    let user = row.operations.iter().find_map(|op| match &op.change {
        Change::Set { field: Field::Column(field), value } if field == "userId" => value.as_str(),
        _ => None,
    });
    user != genesis_user_row(state)
}

pub(super) fn validate_member(manifest: &BaselineManifestV2, pin: &WelcomeV2, row: &BaselineRowV2) -> Result<()> {
    ensure!(row.origin == BaselineOriginV2::Legacy, "native display member must have a native origin");
    super::import_people::validate_display_member(
        &pin.workspace_row,
        row,
        |user| Ok(manifest.carries_native_user(user)),
        true,
    )
}

/// Materialize the required directory field as part of replica activation.
pub(super) fn label_private_actors(tx: &Write<'_>, workspace: &TypedRowId) -> Result<()> {
    if !tx.baseline_manifest_v2()?.is_some_and(|manifest| manifest.native_people_format()) {
        return Ok(());
    }
    let ids = tx
        .conn()
        .prepare_cached(
            "select id from members where json_extract(doc, '$.workspaceId') = ?1
             and json_extract(doc, '$.kind') = 'agent' and json_type(doc, '$.userId') is null
             and json_type(doc, '$.name') is null",
        )?
        .query_map([workspace.id()], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    tx.project_locally(|tx| {
        for id in ids {
            let fields = [("name".into(), Value::String("Form submission".into()))].into_iter().collect();
            tx.patch(Table::Members, &id, fields)?;
        }
        Ok(())
    })
}

pub(crate) fn complete(read: &Read<'_>, pin: &WelcomeV2) -> Result<()> {
    let manifest = read.baseline_manifest_v2()?;
    let Some(manifest) = manifest.filter(BaselineManifestV2::native_people_format) else {
        return Ok(());
    };
    for user in manifest.native_users() {
        let state = read.sync_row_state_v2(user)?;
        ensure!(
            user.table() == Table::Users
                && state == SyncRowStateV2::Live(RowOrigin::LegacyBaseline { manifest: pin.baseline.0 }),
            "native display user missing from its pinned baseline"
        );
    }
    Ok(())
}

pub(super) fn carries_user(manifest: &BaselineManifestV2, row: &TypedRowId) -> bool {
    manifest.native_people_format() && manifest.carries_native_user(row)
}
