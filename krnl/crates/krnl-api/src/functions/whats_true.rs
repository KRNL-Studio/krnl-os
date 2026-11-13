//! Product docs' loading read. TS: hub/convex/whatsTrue.ts:47-93.
//!
//! Native has no provisioning or token-sealing service. `available` is false and `provisioning`
//! is null for everyone, including admins. These fields describe this device's configuration,
//! not whether an imported product exists. Kept links remain visible, without opening a token.
use super::args::{args, id_arg};
use super::{str_of, Functions, Run};
use crate::access::{access, is_admin, live_project, seen_member, Level};
use crate::rpc::{Ctx, Reply};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{kept_field, Read};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[("whatsTrue:status", Run::Query(status))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusArgs {
    project_id: String,
}

// TS: whatsTrue.ts:47 (linkOf). whatsTrueLinks (10360) is retained in importedRows, not a native
// table. Match both workspace stamps before LIMIT, using the existing indexed kept-field contract.
// Read only public fields and token-id presence, never the sealed credential. The first row wins
// in creation order, as by_projectId.first() does. Reading never activates or removes a kept row.
fn product(r: &Read, workspace: &str, project: &str) -> AppResult<Value> {
    let sql = format!(
        "select json_object('name', json_extract(doc, '$.name'),
                            'slug', json_extract(doc, '$.slug'),
                            'origin', json_extract(doc, '$.origin'),
                            'provisioned', json_type(doc, '$.tokenId') = 'text')
         from importedRows where tbl = 'whatsTrueLinks' and workspaceId = ?1
         and {} = ?2 and {} = ?1
         order by created, id limit 1",
        kept_field("projectId"),
        kept_field("workspaceId")
    );
    let saved: Option<String> =
        r.conn().query_row(&sql, [workspace, project], |row| row.get(0)).optional().map_err(anyhow::Error::from)?;
    let Some(saved) = saved else { return Ok(Value::Null) };
    let saved: Value = serde_json::from_str(&saved).map_err(anyhow::Error::from)?;
    // Required public fields must stay strings. A corrupt retained link is an error, not an
    // invented product or an apparent unlink. Malformed optional token ids cannot claim provisioning.
    let text = |key: &str| {
        saved[key].as_str().ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid retained product docs link")))
    };
    let (name, slug, origin) = (text("name")?, text("slug")?, text("origin")?);
    Ok(json!({ "name": name, "slug": slug, "appUrl": format!("{origin}/app/p/{slug}"),
        "provisioned": saved["provisioned"] == 1 }))
}

// TS: whatsTrue.ts:53-93 (rights, status). Validation, live project, membership, human session,
// knowledge access, then link projection, in that order. Admin status never skips project access.
fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StatusArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let project = live_project(r, &a.project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let workspace = str_of(&project, "workspaceId");
    let (_, me) =
        seen_member(ctx, r, workspace)?.ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    if str_of(me.get(), "kind") != "human" {
        return Err(AppError::app("forbidden", "Use a human session"));
    }
    if access(ctx, r, me.get()).perms(Some(&a.project_id))?.docs < Level::View {
        return Err(AppError::app("forbidden", "You need access to knowledge in this project"));
    }
    let out = json!({ "product": product(r, workspace, &a.project_id)?, "canManage": is_admin(me.get()),
        "available": false, "provisioning": null });
    Ok(me.map(|_| out))
}

#[cfg(test)]
mod tests;
