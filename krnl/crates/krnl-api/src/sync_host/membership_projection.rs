//! Stable app IDs for rows projected independently from signed membership.
use std::collections::BTreeMap;

use anyhow::{Context, Result};
use krnl_core::{id::id_from_bytes, Table};
use krnl_identity::{log::Member, DeviceId, Hash32, State, UserId};
use krnl_store::{rusqlite::OptionalExtension, Doc, Write};
use serde_json::{json, Value};

use super::role_name;
use crate::{access, functions::fields};

pub(crate) fn find_or_create(
    w: &Write,
    workspace: &str,
    user_row: &str,
    signed: Option<&Member>,
) -> Result<Option<Doc>> {
    let existing =
        access::unique(w, Table::Members, &[("workspaceId", json!(workspace)), ("userId", json!(user_row))])?;
    let Some(signed) = signed.filter(|_| existing.is_none()) else { return Ok(existing) };
    let mut id = projected_id(Table::Members, workspace, user_row);
    if w.get(Table::Members, &id)?.is_some_and(|previous| {
        previous["removed"] == true
            && previous["userId"].is_null()
            && previous["name"] == crate::functions::DELETED_USER
    }) {
        id = projected_id(Table::Members, &id, &signed.admitted_by.hex());
    }
    w.insert_moved(
        Table::Members,
        &id,
        signed.admitted_at_ms as f64,
        fields(json!({
            "workspaceId": workspace, "userId": user_row, "kind": "human",
            "name": signed.card.name, "role": role_name(signed.role),
        })),
    )?;
    w.get(Table::Members, &id)
}

pub(super) fn insert_grant(w: &Write, workspace: &str, member: &str, project: &str, perms: Value) -> Result<()> {
    insert_explicit_grant(w, workspace, member, Some(project), perms)
}

pub(super) fn insert_explicit_grant(
    w: &Write,
    workspace: &str,
    member: &str,
    project: Option<&str>,
    perms: Value,
) -> Result<()> {
    let id = projected_id(Table::Grants, member, project.unwrap_or(""));
    let member_row = w.get(Table::Members, member)?.context("projected grant has no member")?;
    let created = member_row["_creationTime"].as_f64().context("projected grant member has no creation time")?;
    let mut row = fields(json!({"workspaceId": workspace, "memberId": member, "perms": perms}));
    if let Some(project) = project {
        row.insert("projectId".to_owned(), json!(project));
    }
    w.insert_moved(Table::Grants, &id, created, row)
}

fn projected_id(table: Table, parent: &str, target: &str) -> String {
    let identity = format!("krnl/signed-membership/2/{}/{parent}/{target}", table.name());
    let hash = Hash32::of(identity.as_bytes());
    id_from_bytes(table.number(), hash.0[..16].try_into().expect("16-byte prefix"))
}

/// A core can learn both the removal and a subsequent admission in one round.
pub(super) fn apply_retirement(
    w: &Write,
    state: &State,
    user: UserId,
    member: &Doc,
    removal_times: &BTreeMap<Hash32, u64>,
) -> Result<bool> {
    let Some(hash) = state.removals.get(&user).and_then(|removals| removals.last()) else {
        return Ok(false);
    };
    let key = format!("sync:projected-removal/2/{}", user.0.hex());
    let prior: Option<String> =
        w.conn().query_row("select value from meta where key = ?1", [&key], |row| row.get(0)).optional()?;
    let value = hash.hex();
    if prior.as_ref() == Some(&value) {
        return Ok(false);
    }
    let at = *removal_times.get(hash).context("signed membership removal time is missing")?;
    crate::functions::project_signed_removal(w, member, at)?;
    w.conn().execute("insert or replace into meta (key, value) values (?1, ?2)", (&key, value))?;
    Ok(true)
}

pub(super) fn retire_local_device(
    w: &Write,
    state: &State,
    workspace: &str,
    local: DeviceId,
    removal_times: &BTreeMap<Hash32, u64>,
) -> Result<()> {
    let Some(device) = state.devices.get(&local) else { return Ok(()) };
    let Some(hash) = device.removed_by else { return Ok(()) };
    if state.removals.get(&device.card.user).is_some_and(|removals| removals.contains(&hash)) {
        return Ok(());
    }
    let Some(user) = state.controls.bindings.get(&device.card.user) else { return Ok(()) };
    if let Some(member) =
        access::unique(w, Table::Members, &[("workspaceId", json!(workspace)), ("userId", json!(user))])?
    {
        let at = *removal_times.get(&hash).context("signed device revocation time is missing")?;
        crate::functions::project_signed_device_revocation(w, &member, at)?;
    }
    Ok(())
}

/// A removed profile does not restart its endpoint. Finish any signed teardown
/// that arrived before its previous process could commit the app projection.
pub(super) fn recover_terminal(host: &super::SyncHost) -> Result<()> {
    let Some(app) = host.app.upgrade() else { return Ok(()) };
    let manifest = app.store.read(|r| Ok(super::doc_content::active_sync_manifest(r)?))?;
    let Some(manifest) = manifest else { return Ok(()) };
    // An unfinished source or welcome is still recovered by the normal startup path.
    if let Ok(Some(snapshot)) = host.profile.capture_snapshot() {
        let state = snapshot.state();
        if state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == manifest.workspace.id())
            && state.waiting.is_empty()
            && state.devices.get(&host.profile.device.id()).is_some_and(|device| device.removed)
        {
            host.policy.publish(krnl_store::Scopes::default())?;
        }
    }
    Ok(())
}
