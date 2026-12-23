//! Read-only workspace and personal exports. TS: hub/convex/exports.ts.
use super::{
    args::{args, id_arg, no_args, required},
    export_map::{self, Hop, Rule},
    export_rows::{attachment, without, Exporter},
    export_walk::{self, Step},
    files_access::read_file_for,
    history,
    js::truthy,
    str_of, Functions, Run,
};
use crate::{
    access::{in_workspace, is_admin, require_member, require_personal_data, take, viewer_for},
    rpc::{Ctx, Reply},
};
use krnl_core::{access::check, AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cell::RefCell;

pub const FUNCTIONS: Functions = &[
    ("exports:plan", Run::Query(plan)),
    ("exports:page", Run::Query(page)),
    ("exports:fileLinks", Run::Query(file_links)),
    ("exports:personalPlan", Run::Query(personal_plan)),
    ("exports:personalPage", Run::Query(personal_page)),
];
const ROW_MAX: usize = 1_500_000;
/// The core's own tables in a person's export, and only there: their About me page and its history.
const OWN: [Table; 2] = [Table::AboutPages, Table::AboutChanges];
const OWN_ONLY: &str = "in each person's own export (Export my data), not in this one";
fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}
fn tables_for(personal: bool) -> Vec<&'static str> {
    export_map::MAP
        .iter()
        .filter(|e| match e.rule {
            Rule::Open { workspace, personal: p, .. } => {
                if personal {
                    p
                } else {
                    workspace
                }
            }
            _ => false,
        })
        .map(|e| e.table)
        .chain(OWN.iter().filter(|_| personal).map(|t| t.name()))
        .collect()
}
// TS: hub/convex/exports.ts:54 planOf, 152 tableIn. The names are sent as they are stored; a missing one is
// left out of the answer, as Convex leaves out an undefined field.
fn plan_of(personal: bool, name: Option<&Value>, by: Option<&Value>) -> Value {
    let tables = tables_for(personal);
    let skipped = if personal {
        vec![]
    } else {
        export_map::MAP
            .iter()
            .filter_map(|e| match e.rule {
                Rule::Skip(why) => Some(json!({"table":e.table,"why":why})),
                Rule::Open { workspace: false, .. } => Some(json!({"table":e.table,"why":OWN_ONLY})),
                _ => None,
            })
            .chain(OWN.iter().map(|t| json!({"table":t.name(),"why":OWN_ONLY})))
            .collect()
    };
    let removed: Vec<_> = tables
        .iter()
        .filter_map(|table| {
            let fields = export_map::never(table);
            (!fields.is_empty()).then(|| json!({"table":table,"fields":fields}))
        })
        .collect();
    let mut plan = json!({"scope":if personal {"personal"} else {"workspace"},"tables":tables,"skipped":skipped,"removed":removed});
    for (key, value) in [("name", name), ("by", by)] {
        if let Some(value) = value {
            plan[key] = value.clone();
        }
    }
    plan
}
fn table_in(personal: bool, table: &str) -> AppResult<&'static str> {
    tables_for(personal)
        .into_iter()
        .find(|t| *t == table)
        .ok_or_else(|| bad(format!("{table} is not in {} export", if personal { "a personal" } else { "a workspace" })))
}
// TS: hub/convex/exports.ts:80 admin. Called afresh for every page and link request.
fn admin(ctx: &Ctx, r: &Read, workspace: &str) -> AppResult<Doc> {
    let me = require_member(ctx, r, workspace)?;
    if str_of(&me, "kind") != "human" {
        return Err(AppError::app("forbidden", "Only a person can export a workspace"));
    }
    if !is_admin(&me) {
        return Err(AppError::app("forbidden", "Only an owner or admin can export the workspace"));
    }
    Ok(me)
}
fn only(rows: Vec<Doc>) -> Value {
    json!({"rows":rows,"files":[],"attachments":[],"warnings":[],"cursor":null})
}
fn workspace_reply(me: Doc, value: Value) -> Reply {
    check(&viewer_for(&me), me, &in_workspace)
        .map(|m| m.map(|_| value))
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))
}
fn personal_reply(user: Doc, value: Value) -> Reply {
    let id = str_of(&user, "_id").to_owned();
    check(&history::owner(&id), user, &|v: &krnl_core::access::Viewer, d: &Doc| str_of(d, "_id") == v.user_id)
        .map(|u| u.map(|_| value))
        .ok_or_else(|| AppError::app("unauthenticated", "Sign in first"))
}
// TS: hub/convex/exports.ts:112 serve. Both access checks happen during the walk, before the page limit.
struct Source<'a> {
    hops: Vec<Hop>,
    root: Doc,
    scope: String,
    current: RefCell<Option<Exporter<'a>>>,
    personal: bool,
    stage_messages: bool,
}
fn serve<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    table: &str,
    cursor: Option<&str>,
    src: Source<'a>,
) -> AppResult<Value> {
    let Source { hops, root, scope, current, personal, stage_messages } = src;
    let stage_threads = table == "messages" && stage_messages;
    let mut warnings = Vec::new();
    let page = export_walk::page_of(
        r,
        hops.clone(),
        root,
        export_walk::decode(cursor, &scope)?,
        |depth, row| {
            if personal && depth == 0 {
                if truthy(row.get("removed")) {
                    return Ok(false);
                }
                *current.borrow_mut() = Some(Exporter::new(ctx, r, row.clone())?);
                return Ok(true);
            }
            let x = current.borrow();
            let x =
                x.as_ref().ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export has no current membership")))?;
            x.sees(hops[depth].table, row)
        },
        |step: &Step| {
            let x = current.borrow();
            let x =
                x.as_ref().ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export has no current membership")))?;
            if !(if personal { x.mine(table, &step.row)? } else { x.sees(table, &step.row)? }) {
                return Ok(None);
            }
            let mut sent = without(
                if stage_threads { step.row.clone() } else { x.shape(table, &step.row)? },
                export_map::never(table),
            );
            if stage_threads {
                sent.remove("parentId");
            }
            let chars = export_walk::chars(&sent)?;
            if chars > ROW_MAX {
                warnings.push(format!(
                    "{table} {}: too large to export ({} KB)",
                    str_of(&step.row, "_id"),
                    chars.div_ceil(1024)
                ));
                return Ok(None);
            }
            Ok(Some((sent, chars)))
        },
    )?;
    let mut files: Vec<Value> = Vec::new();
    let mut attachments = Vec::new();
    let mut message_staging = Vec::new();
    if stage_threads && !page.rows.is_empty() {
        let x = current.borrow();
        let x = x.as_ref().ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export has no current membership")))?;
        for (step, _) in &page.rows {
            message_staging.push(x.stage_message(&step.row, !personal)?);
        }
    }
    if !personal && !stage_threads {
        let x = current.borrow();
        let x = x.as_ref().ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export has no current membership")))?;
        for (step, _) in &page.rows {
            for file in x.files(table, &step.row)? {
                if let Some(existing) = files.iter_mut().find(|f| f.get("path") == file.get("path")) {
                    let text = format!(
                        "{}{}",
                        existing.get("text").and_then(Value::as_str).unwrap_or_default(),
                        file.get("text").and_then(Value::as_str).unwrap_or_default()
                    );
                    existing["text"] = json!(text);
                } else {
                    files.push(file);
                }
            }
            if let Some(a) = attachment(table, &step.row) {
                attachments.push(a);
            }
        }
    }
    // The files a chat message carries (the core's own) go in the export with the message.
    if !personal && table == "messages" {
        for (step, _) in &page.rows {
            attachments.extend(super::export_rows::message_files(&step.row));
        }
    }
    let cursor = page.cursor.as_ref().map(|p| export_walk::encode(&scope, p));
    let mut response = json!({
        "rows": page.rows.into_iter().map(|(_, value)| value).collect::<Vec<_>>(),
        "files": files, "attachments": attachments, "warnings": warnings, "cursor": cursor,
    });
    if stage_threads {
        response["messageStaging"] = json!(message_staging);
    }
    Ok(response)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}
// TS: hub/convex/exports.ts:161 plan.
fn plan(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = admin(ctx, r, &workspace_id)?;
    let workspace =
        r.get(Table::Workspaces, &workspace_id)?.ok_or_else(|| AppError::app("not_found", "No such workspace"))?;
    let value = plan_of(false, workspace.get("name"), me.get("name"));
    workspace_reply(me, value)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageArgs {
    workspace_id: String,
    table: String,
    #[serde(deserialize_with = "required")]
    cursor: Option<String>,
    #[serde(default)]
    stage_messages: bool,
}
// TS: hub/convex/exports.ts:173 page. Table check precedes workspace lookup, and root pages ignore cursors.
fn page(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let PageArgs { workspace_id, table, cursor, stage_messages } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = admin(ctx, r, &workspace_id)?;
    let table = table_in(false, &table)?;
    let workspace =
        r.get(Table::Workspaces, &workspace_id)?.ok_or_else(|| AppError::app("not_found", "No such workspace"))?;
    if table == "workspaces" {
        return workspace_reply(me, only(vec![without(workspace, export_map::never(table))]));
    }
    let hops = export_map::hops_from("workspaces", table)?
        .ok_or_else(|| bad(format!("{table} cannot be reached from a workspace")))?;
    let x = Exporter::new(ctx, r, me.clone())?;
    let value = serve(
        ctx,
        r,
        table,
        cursor.as_deref(),
        Source {
            hops,
            root: workspace,
            scope: format!("workspace:{workspace_id}:{}:{table}", str_of(&me, "_id")),
            current: RefCell::new(Some(x)),
            personal: false,
            stage_messages,
        },
    )?;
    workspace_reply(me, value)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LinksArgs {
    workspace_id: String,
    storage_ids: Vec<String>,
}
// TS: hub/convex/exports.ts:205 fileLinks. Its catch is deliberately per-file, including a fatal read error,
// as the original `.catch(() => null)` is. Argument and admin failures never reach that catch.
fn file_links(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let LinksArgs { workspace_id, storage_ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &storage_ids {
        id_arg(id, Table::Storage, "storageIds")?;
    }
    let me = admin(ctx, r, &workspace_id)?;
    if storage_ids.len() > 25 {
        return Err(bad("Ask for at most 25 files at a time"));
    }
    let out = storage_ids
        .iter()
        .map(|id| match read_file_for(ctx, r, &me, id) {
            Ok(file) => file.into_inner(),
            Err(_) => json!({"storageId":id,"url":null}),
        })
        .collect::<Vec<_>>();
    workspace_reply(me, Value::Array(out))
}
/// A personal export reaches every workspace the account is in: a sign-in limited to one workspace
/// (remote_auth.rs `workspace_scope`) may export only that workspace (`workspacePage`), never the account.
fn not_scoped(ctx: &Ctx) -> AppResult<()> {
    if crate::access::workspace_scope(ctx).is_some() {
        return Err(AppError::app(
            "forbidden",
            "This sign-in is limited to one workspace: export that workspace instead of the whole account",
        ));
    }
    Ok(())
}
// TS: hub/convex/exports.ts:226 personalPlan.
fn personal_plan(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    not_scoped(ctx)?;
    let user = require_personal_data(ctx, r)?;
    let value = plan_of(true, user.get("name"), user.get("name"));
    personal_reply(user, value)
}
// TS: hub/convex/exports.ts:236 memberships. The hundred visible rows, after removed members are refused.
fn memberships(r: &Read, user: &Doc) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::Members, "by_userId_and_workspaceId")?.eq("userId", str_of(user, "_id"));
    Ok(take(r.walk(&range, Order::Asc, None)?, 100, |m| !truthy(m.get("removed"))))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonalArgs {
    table: String,
    #[serde(deserialize_with = "required")]
    cursor: Option<String>,
    #[serde(default)]
    stage_messages: bool,
}
// TS: hub/convex/exports.ts:246 personalPage.
fn personal_page(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let PersonalArgs { table, cursor, stage_messages } = args(a)?;
    not_scoped(ctx)?;
    let user = require_personal_data(ctx, r)?;
    let table = table_in(true, &table)?;
    if let Some(t) = export_map::native(table).filter(|t| history::HISTORY_EXPORT.contains(t)) {
        let page = history::export_history_page(r, &user, t, cursor.as_deref())?;
        let mut value = only(vec![]);
        value["rows"] = page["rows"].clone();
        value["cursor"] = page["cursor"].clone();
        return personal_reply(user, value);
    }
    if let Some(t) = OWN.into_iter().find(|t| t.name() == table) {
        let rows = super::about_me::rows(r, &user, t)?;
        return personal_reply(user, only(rows));
    }
    let never = export_map::never(table);
    if table == "users" {
        return personal_reply(user.clone(), only(vec![without(user, never)]));
    }
    if table == "members" {
        return personal_reply(
            user.clone(),
            only(memberships(r, &user)?.into_iter().map(|m| without(m, never)).collect()),
        );
    }
    if table == "workspaces" {
        let mut rows = Vec::new();
        for m in memberships(r, &user)? {
            if let Some(w) = r.get(Table::Workspaces, str_of(&m, "workspaceId"))? {
                rows.push(without(w, never));
            }
        }
        return personal_reply(user, only(rows));
    }
    let below = export_map::hops_from("workspaces", table)?
        .ok_or_else(|| bad(format!("{table} cannot be reached from a workspace")))?;
    let mut hops = vec![Hop {
        table: "members",
        index: "by_userId_and_workspaceId",
        eq: vec![("userId", "_id")],
        extra: Some("workspaceId"),
        membership: true,
    }];
    hops.extend(below);
    let scope = format!("personal:{}:{table}", str_of(&user, "_id"));
    let value = serve(
        ctx,
        r,
        table,
        cursor.as_deref(),
        Source { hops, root: user.clone(), scope, current: RefCell::new(None), personal: true, stage_messages },
    )?;
    personal_reply(user, value)
}
#[cfg(test)]
mod tests;
