//! Copies of database rows, their pages and attached files. TS: hub/convex/databaseRowCopies.ts:1-59.

use super::args::{args, id_arg};
use super::database_computed::properties;
use super::database_relations::random_uuid;
use super::database_shared::{automatic, field};
use super::database_subitems::set_parent_for;
use super::database_templates::copy_template_page;
use super::databases::{add_for, database_for, AddRows};
use super::many::each_once;
use super::{fields, str_of, Functions, Run};
use crate::access::{require_member, Level};
use crate::rpc::Ctx;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};
pub const FUNCTIONS: Functions = &[("databaseRowCopies:duplicate", Run::Mutation(duplicate))];
// TS: hub/convex/databaseRowCopies.ts:17 (duplicateRowsFor)
pub(crate) fn duplicate_rows_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database_id: &str,
    row_ids: &[String],
) -> AppResult<Value> {
    let database = Value::Object(database_for(ctx, w, me, database_id, Level::Edit)?);
    let batch_id = random_uuid();
    let mut ids = Vec::new();
    let mut result = each_once(row_ids, "rows", |id| {
        let Some(row) = w
            .get(Table::DatabaseRows, id)?
            .filter(|r| str_of(r, "databaseId") == database_id && !super::js::truthy(r.get("archived")))
        else {
            return Ok(Some("it has gone, or it is archived".into()));
        };
        // A refusal part way (no such parent, too many attachments on its page, a full quota while its
        // files copy) comes after the copy was added. Each copy is its own savepoint, so a skipped row
        // leaves no half-made copy behind, as each_once promises.
        let copy = w
            .sync_atomic(|| Ok(copy_row(ctx, w, me, &database, database_id, &batch_id, &row)?))
            .map_err(crate::rpc::app_error)?;
        ids.push(copy);
        Ok(None)
    })?;
    result["ids"] = json!(ids);
    result["batchId"] = json!(batch_id);
    Ok(result)
}

/// One copy of `row`: its values, its parent and its page with the page's files. The copy's id.
fn copy_row(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    database_id: &str,
    batch_id: &str,
    row: &Doc,
) -> AppResult<String> {
    let mut values = Map::new();
    let mut files = Map::new();
    for p in properties(database) {
        let key = field(p, "id").as_str().unwrap_or_default();
        if automatic(field(p, "type")) {
            continue;
        }
        if let Some(value) = row.get("values").and_then(|v| v.get(key)) {
            if field(p, "type") == "files" {
                files.insert(key.into(), value.clone());
            } else {
                values.insert(key.into(), value.clone());
            }
        }
    }
    let added = add_for(
        ctx,
        w,
        me,
        database_id,
        &json!([values]),
        AddRows { key_property: None, batch_id: Some(batch_id.to_owned()), template: Some(""), actor_id: None },
    )?;
    let copy = added["ids"][0].as_str().expect("one added row");
    if let Some(parent) = row.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        set_parent_for(ctx, w, me, database_id, copy, Some(parent), batch_id)?;
    }
    if let Some(page) = row.get("pageId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        let copied = copy_template_page(ctx, w, me, database_id, copy, page)?;
        let mut kept = Map::new();
        for (p, list) in files {
            let list: Vec<_> = list
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|f| f.as_str().and_then(|f| copied.get(f)))
                .cloned()
                .collect();
            kept.insert(p, json!(list));
        }
        let now = w.get(Table::DatabaseRows, copy)?.expect("copy");
        let mut values = now.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        values.extend(kept);
        w.patch(Table::DatabaseRows, copy, fields(json!({"values": values})))?;
    }
    Ok(copy.to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DuplicateArgs {
    database_id: String,
    row_ids: Vec<String>,
}

// TS: hub/convex/databaseRowCopies.ts:51 (duplicate)
fn duplicate(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: DuplicateArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    for id in &a.row_ids {
        id_arg(id, Table::DatabaseRows, "rowIds")?;
    }
    let database =
        w.get(Table::Databases, &a.database_id)?.ok_or_else(|| AppError::app("not_found", "No such database"))?;
    let me = require_member(ctx, w, str_of(&database, "workspaceId"))?;
    duplicate_rows_for(ctx, w, &me, &a.database_id, &a.row_ids)
}

#[cfg(test)]
mod tests;
