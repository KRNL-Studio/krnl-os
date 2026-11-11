//! The agent database wrappers. TS: hub/convex/agentApi.ts:1209-1224.
use super::{
    args::Args,
    names::{folder_for, project_for},
    writes::plain,
    Verified,
};
use crate::{
    access::access,
    functions::{database_agent::database_action, knowledge::agent::knowledge_text, str_of},
    rpc::Ctx,
};
use krnl_core::{access::Visible, AppResult};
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
macro_rules! reads {
    ($($name:ident),*)=>{$(
        // TS: hub/convex/agentApi.ts:1221 (databaseAction dispatch)
        pub(super) fn $name(ctx:&Ctx,r:&Read,me:&Doc,a:&Args)->AppResult<Visible<Value>> {Ok(plain(database_action(ctx,r,None,me,stringify!($name),a)?))}
    )*};
}
macro_rules! writes {
    ($($name:ident),*)=>{$(
        // TS: hub/convex/agentApi.ts:1221 (databaseAction dispatch)
        pub(super) fn $name(ctx:&Ctx,w:&Write,me:&Doc,a:&Args,_:&Verified)->AppResult<Visible<Value>> {Ok(plain(database_action(ctx,w,Some(w),me,stringify!($name),a)?))}
    )*};
}
reads!(db_templates, db_schema, db_query, db_row_page);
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
    db_view_save,
    db_view_delete,
    db_template_save,
    db_template_duplicate,
    db_template_delete,
    db_templates_set
);

// TS: hub/convex/agentApi.ts:1221,3147 (db_query on the mutation path)
pub(super) fn db_query_write(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    Ok(plain(database_action(ctx, w, Some(w), me, "db_query", a)?))
}
// TS: hub/convex/agentApi.ts:1221,3147 (db_row_page on the mutation path)
pub(super) fn db_row_page_write(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    Ok(plain(database_action(ctx, w, Some(w), me, "db_row_page", a)?))
}
