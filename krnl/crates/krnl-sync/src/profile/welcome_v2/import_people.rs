//! Display records authorized by the signed import manifest. The baseline carries
//! their original row IDs; only the membership graph can grant a device access.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Change, Field, RowOrigin, TypedRowId};
use krnl_core::Table;
use krnl_identity::State;
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::sync_seed::{BaselineOriginV2, BaselinePageV2, BaselineRowV2};
use krnl_store::Read;
use serde_json::Value;

use super::WelcomeV2;

pub(super) fn is_display_row(pin: &WelcomeV2, row: &BaselineRowV2, archive_people: bool) -> bool {
    pin.origin.is_some() && (row.origin == BaselineOriginV2::Imported || archive_people)
}

pub(super) fn validate_member(
    read: &Read<'_>,
    pin: &WelcomeV2,
    page: &BaselinePageV2,
    row: &BaselineRowV2,
    archive_people: bool,
) -> Result<()> {
    validate_historical_member(&pin.workspace_row, row, |id| {
        Ok(page.rows.iter().any(|candidate| &candidate.row == id && is_display_row(pin, candidate, archive_people))
            || matches!(read.sync_row_state_v2(id)?, SyncRowStateV2::Live(_)))
    })
}

pub(crate) fn validate_historical_member(
    workspace: &TypedRowId,
    row: &BaselineRowV2,
    has_user: impl FnOnce(&TypedRowId) -> Result<bool>,
) -> Result<()> {
    validate_display_member(workspace, row, has_user, false)
}

pub(super) fn validate_display_member(
    workspace: &TypedRowId,
    row: &BaselineRowV2,
    has_user: impl FnOnce(&TypedRowId) -> Result<bool>,
    allow_private_actor: bool,
) -> Result<()> {
    ensure!(
        row.operations.iter().all(|op| super::common_field(Table::Members, op)),
        "historical member contains a nonportable field"
    );
    let field = |name: &str| {
        row.operations.iter().find_map(|op| match &op.change {
            Change::Set { field: Field::Column(field), value } if field == name => Some(value),
            _ => None,
        })
    };
    let text = |name: &str| field(name).and_then(Value::as_str);
    let private_actor =
        allow_private_actor && text("kind") == Some("agent") && text("userId").is_none() && text("name").is_none();
    ensure!(
        text("workspaceId") == Some(workspace.id())
            && (private_actor || text("name").is_some_and(|name| !name.is_empty())),
        "historical member has a different workspace or no name"
    );
    ensure!(matches!(text("kind"), Some("human" | "agent")), "invalid historical member kind");
    if text("kind") == Some("human") || text("userId").is_some() {
        let user = text("userId").context("historical person has no user row")?;
        let id = TypedRowId::new(Table::Users, user.into())?;
        ensure!(has_user(&id)?, "historical person has no authenticated profile");
    }
    Ok(())
}

/// The source and receiver recorded this origin only from the signed baseline.
/// This check permits typed author, assignee and mention references, never sign-in.
pub(in crate::profile) fn has_pinned_member(read: &Read<'_>, state: &State, id: &TypedRowId) -> Result<bool> {
    let Some(bootstrap) = &state.controls.bootstrap else { return Ok(false) };
    match read.sync_row_state_v2(id)? {
        SyncRowStateV2::Live(RowOrigin::Imported(origin)) => Ok(bootstrap.origin.as_ref().is_some_and(|pin| {
            origin.archive_sha256 == pin.archive_sha256 && origin.importer_plan == pin.importer_plan
        })),
        SyncRowStateV2::Live(RowOrigin::LegacyBaseline { manifest }) if manifest == bootstrap.baseline.0 => {
            Ok(read.baseline_manifest_v2()?.is_some_and(|manifest| {
                if bootstrap.origin.is_some() {
                    manifest.archive_people_format()
                } else {
                    manifest.native_people_format()
                }
            }))
        }
        _ => Ok(false),
    }
}
