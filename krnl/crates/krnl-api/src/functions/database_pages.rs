//! Comments on a database row, as its page shows them. TS: hub/convex/databasePages.ts.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::databases::database_for;
use super::js::{js_len, js_trim, truthy};
use super::paging::{page_desc, paginated, PageOpts};
use super::{fields, str_of, Functions, Run};
use crate::access::{access, in_workspace, is_admin, require_member, viewer_for, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("databasePages:comments", Run::Query(comments)),
    ("databasePages:comment", Run::Mutation(comment)),
    ("databasePages:removeComment", Run::Mutation(remove_comment)),
];

/// The most comments one page holds.
const PAGE: usize = 50;
/// The longest comment, in UTF-16 units as `length` counts.
const COMMENT_MAX: usize = 10_000;

fn not_found(message: &str) -> AppError {
    AppError::app("not_found", message.to_owned())
}

// TS: hub/convex/databasePages.ts:10 rowAccess
/// The caller, the row and its database, for a call that names the database and row.
fn row_access(ctx: &Ctx, r: &Read, database_id: &str, row_id: &str, need: Level) -> AppResult<(Doc, Doc, Doc)> {
    let Some(database) = r.get(Table::Databases, database_id)? else { return Err(not_found("No such database")) };
    let me = require_member(ctx, r, str_of(&database, "workspaceId"))?;
    let (row, database) = row_for(ctx, r, &me, database_id, row_id, need)?;
    Ok((me, row, database))
}

// TS: hub/convex/databasePages.ts:16 rowFor
/// A row `me` may reach at `need`, with its database.
pub(crate) fn row_for(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    database_id: &str,
    row_id: &str,
    need: Level,
) -> AppResult<(Doc, Doc)> {
    let database = database_for(ctx, r, me, database_id, need)?;
    match r.get(Table::DatabaseRows, row_id)? {
        Some(row) if !truthy(row.get("archived")) && str_of(&row, "databaseId") == database_id => Ok((row, database)),
        _ => Err(not_found("No such row")),
    }
}

// TS: hub/convex/databasePages.ts:29 rowComments
/// A row's comments, newest first, 50 a page, as the app and the agent API both read them.
pub(crate) fn row_comments(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    database: &Doc,
    row_id: &str,
    cursor: Option<&str>,
) -> AppResult<Visible<Value>> {
    let can_edit = access(ctx, r, me).at(&Place::of(database))?.docs >= Level::Edit;
    let opts: PageOpts = serde_json::from_value(json!({ "numItems": PAGE, "cursor": cursor }))
        .map_err(|e| AppError::Internal(e.into()))?;
    let on_row = |v: &Viewer, c: &Doc| in_workspace(v, c) && str_of(c, "rowId") == row_id;
    let (rows, done, next) =
        page_desc(r, &viewer_for(me), Table::DatabaseComments, &[("rowId", json!(row_id))], &opts, &on_row)?;
    let mut page = Vec::with_capacity(rows.len());
    for c in rows {
        let author = r
            .get(Table::Members, str_of(c.get(), "by"))?
            .and_then(|m| m.get("name").cloned())
            .filter(|n| !n.is_null())
            .unwrap_or_else(|| json!("Former member"));
        let can_remove = c.get().get("by") == me.get("_id") || can_edit || is_admin(me);
        page.push(c.map(|mut c| {
            c.insert("author".into(), author);
            c.insert("canRemove".into(), json!(can_remove));
            Value::Object(c)
        }));
    }
    Ok(Visible::from_rows(page).flatten().map(|page| paginated(page, done, next)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentsArgs {
    database_id: String,
    row_id: String,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

// TS: hub/convex/databasePages.ts:47 comments
fn comments(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: CommentsArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    let (me, _, database) = row_access(ctx, r, &a.database_id, &a.row_id, Level::View)?;
    row_comments(ctx, r, &me, &database, &a.row_id, a.cursor.as_deref())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentArgs {
    database_id: String,
    row_id: String,
    body: String,
}

// TS: hub/convex/databasePages.ts:55 comment
fn comment(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CommentArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    let (me, row, _) = row_access(ctx, w, &a.database_id, &a.row_id, Level::Comment)?;
    Ok(json!(comment_on_row(w, &me, &row, &a.body)?))
}

// TS: hub/convex/databasePages.ts:64 commentOnRow
/// Comment on a row `me` may comment on, as the app and the agent API both do it.
pub(crate) fn comment_on_row(w: &Write, me: &Doc, row: &Doc, body: &str) -> AppResult<String> {
    if js_trim(body).is_empty() || js_len(body) > COMMENT_MAX {
        return Err(AppError::app("bad_request", "Write a comment of 10,000 characters or less"));
    }
    Ok(w.insert(
        Table::DatabaseComments,
        fields(json!({
            "workspaceId": me["workspaceId"],
            "databaseId": row["databaseId"],
            "rowId": row["_id"],
            "body": js_trim(body),
            "by": me["_id"],
        })),
    )?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    comment_id: String,
}

// TS: hub/convex/databasePages.ts:74 removeComment
fn remove_comment(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RemoveArgs = args(a)?;
    id_arg(&a.comment_id, Table::DatabaseComments, "commentId")?;
    let c = w.get(Table::DatabaseComments, &a.comment_id)?.ok_or_else(|| not_found("No such comment"))?;
    let database = w.get(Table::Databases, str_of(&c, "databaseId"))?.ok_or_else(|| not_found("No such comment"))?;
    remove_row_comment(ctx, w, &require_member(ctx, w, str_of(&database, "workspaceId"))?, &c)?;
    Ok(Value::Null)
}

// TS: hub/convex/databasePages.ts:88 removeRowComment
/// Remove a comment on a row, as the app and the agent API both do it: its author, or someone with
/// edit access to docs where it is.
pub(crate) fn remove_row_comment(ctx: &Ctx, w: &Write, me: &Doc, c: &Doc) -> AppResult<()> {
    let (_, database) = row_for(ctx, w, me, str_of(c, "databaseId"), str_of(c, "rowId"), Level::Comment)?;
    if c.get("by") != me.get("_id") && !is_admin(me) && access(ctx, w, me).at(&Place::of(&database))?.docs < Level::Edit
    {
        return Err(AppError::app("forbidden", "You can only remove your own comment"));
    }
    w.delete(Table::DatabaseComments, str_of(c, "_id"))?;
    Ok(())
}

#[cfg(test)]
mod tests;
