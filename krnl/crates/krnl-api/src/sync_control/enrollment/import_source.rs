use anyhow::{ensure, Result};
use krnl_core::{
    sync_types::{Change, Field, ImportOrigin, TypedRowId},
    Table,
};
use krnl_identity::log::ImportPin;
use krnl_store::import_provenance::workspace_origin;
use krnl_store::{
    import_provenance::{row_origin, source_seed_origin},
    sign_in::{bound_user, Binding, Via},
    sync_seed::{ArchivePersonPin, BaselineManifestV2, BaselineOriginV2, BaselineRowV2},
    Read,
};
use krnl_sync::profile::welcome_v2::common_baseline_row;
use serde_json::Value;
use std::collections::BTreeSet;

pub(super) fn portable_native_member(doc: &krnl_store::Doc) -> bool {
    matches!(doc.get("kind").and_then(Value::as_str), Some("human" | "agent"))
        && matches!(doc.get("role").and_then(Value::as_str), Some("owner" | "admin" | "member" | "guest"))
        && doc.get("name").and_then(Value::as_str).is_some_and(|name| !name.is_empty())
}

/// A historical form actor can have the form title in its directory name.
/// Keep its typed ID available to scoped forms without disclosing that title.
pub(super) fn private_form_actors(read: &Read<'_>, workspace: &TypedRowId) -> Result<BTreeSet<String>> {
    let mut statement = read.conn().prepare(
        "with recursive private_folders(id) as (
            select id from folders where doc ->> '$.workspaceId' = ?1 and doc ->> '$.restrictedTo' is not null
            union
            select f.id from folders f join private_folders p on f.doc ->> '$.parentId' = p.id
            where f.doc ->> '$.workspaceId' = ?1
         )
         select distinct actor.id from databaseForms form
         join databases d on d.id = form.doc ->> '$.databaseId'
         join private_folders p on d.doc ->> '$.folderId' = p.id
         join members actor on actor.id = form.doc ->> '$.actorId'
         where form.doc ->> '$.workspaceId' = ?1 and actor.doc ->> '$.workspaceId' = ?1
           and actor.doc ->> '$.kind' = 'agent' and actor.doc ->> '$.userId' is null",
    )?;
    let actors = statement
        .query_map([workspace.id()], |row| row.get(0))?
        .collect::<krnl_store::rusqlite::Result<BTreeSet<_>>>()?;
    Ok(actors)
}

pub(super) fn hide_private_form_actor_name(row: &mut BaselineRowV2, actors: &BTreeSet<String>) {
    if row.row.table() == Table::Members && actors.contains(row.row.id()) {
        row.operations.retain(|operation| {
            !matches!(&operation.change, Change::Set { field: Field::Column(field), .. } if field == "name")
        });
    }
}

pub(super) fn verified_origin(read: &Read<'_>, workspace: &TypedRowId, token: &str) -> Result<Option<ImportOrigin>> {
    let origin = workspace_origin(read, workspace.id())?;
    ensure!(
        origin.is_some() || !matches!(bound_user(read, token)?, Binding::Bound { via: Via::Import, .. }),
        super::super::import_repair::RepairRequired
    );
    Ok(origin)
}

pub(super) fn common(
    read: &Read<'_>,
    row: TypedRowId,
    origin: Option<&ImportOrigin>,
    people: &mut Vec<ArchivePersonPin>,
) -> Result<Option<BaselineRowV2>> {
    if !matches!(row.table(), Table::Workspaces | Table::Users | Table::Members) {
        return Ok(None);
    }
    let row_origin = if let Some(other) = row_origin(read, &row)?
        .filter(|other| row.table() == Table::Users && origin.is_some_and(|primary| primary != other))
    {
        people.push(ArchivePersonPin { user: row.clone(), origin: other });
        BaselineOriginV2::ImportedPerson
    } else {
        source_seed_origin(read, &row, origin)?
    };
    common_baseline_row(read, row, row_origin)
}

pub(super) fn manifest(
    read: &Read<'_>,
    workspace: TypedRowId,
    origin: Option<ImportOrigin>,
    pages: Vec<[u8; 32]>,
    people: Vec<ArchivePersonPin>,
) -> Result<BaselineManifestV2> {
    if let Some(primary) = origin {
        let other: bool =
            read.conn().query_row("select exists(select 1 from workspaces where id<>?1)", [workspace.id()], |row| {
                row.get(0)
            })?;
        if other || !people.is_empty() || primary.importer_plan == super::super::import_repair::LEGACY_IMPORTER_PLAN {
            return BaselineManifestV2::with_archive_people(workspace, primary, pages, people);
        }
        return Ok(BaselineManifestV2::new(workspace, Some(primary), pages));
    }
    Ok(BaselineManifestV2::new(workspace, None, pages))
}

pub(super) fn pin(origin: Option<&ImportOrigin>) -> Option<ImportPin> {
    origin.map(|origin| ImportPin { archive_sha256: origin.archive_sha256, importer_plan: origin.importer_plan })
}
