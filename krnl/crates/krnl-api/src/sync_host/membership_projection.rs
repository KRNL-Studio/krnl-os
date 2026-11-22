//! Stable app IDs for rows projected independently from signed membership.
use anyhow::{Context, Result};
use krnl_core::{id::id_from_bytes, Table};
use krnl_identity::{log::Member, Hash32};
use krnl_store::{Doc, Write};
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
    let id = projected_id(Table::Members, workspace, user_row);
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
    let id = projected_id(Table::Grants, member, project);
    let member_row = w.get(Table::Members, member)?.context("projected grant has no member")?;
    let created = member_row["_creationTime"].as_f64().context("projected grant member has no creation time")?;
    w.insert_moved(
        Table::Grants,
        &id,
        created,
        fields(json!({"workspaceId": workspace, "memberId": member, "projectId": project, "perms": perms})),
    )
}

fn projected_id(table: Table, parent: &str, target: &str) -> String {
    let identity = format!("krnl/signed-membership/2/{}/{parent}/{target}", table.name());
    let hash = Hash32::of(identity.as_bytes());
    id_from_bytes(table.number(), hash.0[..16].try_into().expect("16-byte prefix"))
}
