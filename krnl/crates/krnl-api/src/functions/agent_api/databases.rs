//! The agent database wrappers and a row's comments. TS: hub/convex/agentApi.ts:1209-1224, 2192-2215.
use super::{
    args::{need, need_max, str, Args, TEXT_MAX},
    names::{folder_for, project_for},
    writes::plain,
    Verified,
};
use crate::{
    access::{access, Feature, Level, Place},
    functions::{
        database_agent::database_action,
        database_pages::{comment_on_row, remove_row_comment, row_comments, row_for},
        knowledge::agent::knowledge_text,
        str_of,
    },
    rpc::Ctx,
};
use krnl_core::{access::Visible, id::is_id_of, AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

// TS: hub/convex/agentApi.ts:1210 (db_list)
pub(super) fn db_list(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let mut a = a.clone();
    if let Some(p) = project {
        a.insert("projectId".into(), json!(str_of(&p, "_id")));
    } else {
        a.remove("projectId");
    }
    Ok(plain(database_action(ctx, r, None, me, "db_list", &a)?))
}
// TS: hub/convex/agentApi.ts:1215 (db_create)
pub(super) fn db_create(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, knowledge_text(a, "project", 200, false)?)?;
    let folder = folder_for(&access(ctx, w, me), project.as_ref(), knowledge_text(a, "folder", 200, false)?)?;
    let mut a = a.clone();
    for (key, value) in [("projectId", project), ("folderId", folder)] {
        if let Some(d) = value {
            a.insert(key.into(), json!(str_of(&d, "_id")));
        } else {
            a.remove(key);
        }
    }
    Ok(plain(database_action(ctx, w, Some(w), me, "db_create", &a)?))
}
/// A refusal for a table the caller may not see says what one that is not there does, so an AI can be told which
/// table it named wrongly without learning that another is hidden from it.
pub(crate) fn unseen(ctx: &Ctx, r: &Read, me: &Doc, id: &str, refused: AppError) -> AppError {
    let seen = || {
        let Some(database) = r.get(Table::Databases, id)? else { return Ok(false) };
        access(ctx, r, me).can(&Place::of(&database), Feature::Docs, Level::View)
    };
    match (&refused, seen()) {
        (AppError::App { code: "forbidden", .. }, Ok(false)) => AppError::app("not_found", "No such database"),
        _ => refused,
    }
}
fn on_table(ctx: &Ctx, r: &Read, w: Option<&Write>, me: &Doc, action: &str, a: &Args) -> AppResult<Visible<Value>> {
    let id = a.get("database").and_then(Value::as_str).unwrap_or_default();
    database_action(ctx, r, w, me, action, a).map(plain).map_err(|e| unseen(ctx, r, me, id, e))
}
macro_rules! reads {
    ($($name:ident),*)=>{$(
        // TS: hub/convex/agentApi.ts:1221 (databaseAction dispatch)
        pub(super) fn $name(ctx:&Ctx,r:&Read,me:&Doc,a:&Args)->AppResult<Visible<Value>> {on_table(ctx,r,None,me,stringify!($name),a)}
    )*};
}
macro_rules! writes {
    ($($name:ident),*)=>{$(
        // TS: hub/convex/agentApi.ts:1221 (databaseAction dispatch)
        pub(super) fn $name(ctx:&Ctx,w:&Write,me:&Doc,a:&Args,_:&Verified)->AppResult<Visible<Value>> {on_table(ctx,w,Some(w),me,stringify!($name),a)}
    )*};
}
reads!(db_templates, db_forms, db_schema, db_query, db_row_page);
writes!(
    db_update,
    db_rows_add,
    db_rows_duplicate,
    db_rows_update,
    db_row_move,
    db_property_add,
    db_property_update,
    db_properties_update,
    db_property_remove,
    db_properties_order,
    db_property_convert,
    db_property_convert_cancel,
    db_row_files,
    db_form_save,
    db_form_delete,
    db_view_save,
    db_view_delete,
    db_template_save,
    db_template_duplicate,
    db_template_delete,
    db_templates_set
);

// TS: hub/convex/agentApi.ts:1221,3147 (db_query on the mutation path)
pub(super) fn db_query_write(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    on_table(ctx, w, Some(w), me, "db_query", a)
}
// TS: hub/convex/agentApi.ts:1221,3147 (db_row_page on the mutation path)
pub(super) fn db_row_page_write(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    on_table(ctx, w, Some(w), me, "db_row_page", a)
}

// TS: hub/convex/agentApi.ts:536 (databaseRef)
/// The database a call names by id; one in another workspace is refused by `row_for`.
fn database_ref(a: &Args) -> AppResult<&str> {
    let id = need(a, "database")?;
    if is_id_of(id, Table::Databases) {
        Ok(id)
    } else {
        Err(AppError::app("not_found", "No such database"))
    }
}
// TS: hub/convex/agentApi.ts:537 (rowRef)
fn row_ref(a: &Args) -> AppResult<&str> {
    let id = need(a, "row")?;
    if is_id_of(id, Table::DatabaseRows) {
        Ok(id)
    } else {
        Err(AppError::app("not_found", "No such row"))
    }
}
// TS: hub/convex/agentApi.ts:2192 (db_row_comments)
pub(super) fn db_row_comments(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let (database_id, row_id) = (database_ref(a)?, row_ref(a)?);
    let (row, database) =
        row_for(ctx, r, me, database_id, row_id, Level::View).map_err(|e| unseen(ctx, r, me, database_id, e))?;
    let page = row_comments(ctx, r, me, &database, str_of(&row, "_id"), str(a, "cursor", TEXT_MAX)?)?;
    Ok(page.map(|p| {
        let comments: Vec<Value> = p["page"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| {
                json!({ "id": c["_id"], "author": c["author"], "text": c["body"], "at": c["_creationTime"],
                        "canRemove": c["canRemove"] })
            })
            .collect();
        let next = if p["isDone"] == json!(true) { Value::Null } else { p["continueCursor"].clone() };
        json!({ "comments": comments, "nextCursor": next })
    }))
}
// TS: hub/convex/agentApi.ts:2202 (db_row_comment)
pub(super) fn db_row_comment(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (database_id, row_id) = (database_ref(a)?, row_ref(a)?);
    let (row, _) =
        row_for(ctx, w, me, database_id, row_id, Level::Comment).map_err(|e| unseen(ctx, w, me, database_id, e))?;
    let text = need_max(a, "text", 10_000)?;
    Ok(plain(json!({ "id": comment_on_row(w, me, &row, text)? })))
}
// TS: hub/convex/agentApi.ts:2208 (db_row_comment_delete)
pub(super) fn db_row_comment_delete(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let id = need(a, "id")?;
    let c = if is_id_of(id, Table::DatabaseComments) { w.get(Table::DatabaseComments, id)? } else { None };
    let c = match c {
        Some(c) if c.get("workspaceId") == me.get("workspaceId") => c,
        _ => return Err(AppError::app("not_found", "No such comment")),
    };
    remove_row_comment(ctx, w, me, &c)?;
    Ok(plain(json!({ "ok": true })))
}
