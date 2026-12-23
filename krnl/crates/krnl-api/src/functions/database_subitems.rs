//! Sub-items: a row's parent, the ancestors and order path its descendants carry, and what archiving a parent does
//! to them. TS: hub/convex/databaseSubitems.ts. The two helpers databases.rs calls are here; the module's own
//! mutations setParent and add use the same helpers.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, required};
use super::database_computed::{properties, refresh_computed};
use super::database_relations::random_uuid;
use super::database_runtime::{database_descendants, move_kept_descendants};
use super::database_shared::{field, js_string};
use super::databases::{add_for, database_for, update_for, AddRows, RowEdit};
use super::js::{js_number, truthy};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{require_member, Level};
use crate::rpc::Ctx;

fn fail(code: &'static str, message: &str) -> AppError {
    AppError::app(code, message)
}

fn ids(v: Option<&Value>) -> Vec<Value> {
    v.and_then(Value::as_array).cloned().unwrap_or_default()
}

// TS: hub/convex/databaseSubitems.ts:9 recordParent
#[allow(clippy::too_many_arguments)]
fn record_parent(
    w: &Write,
    me: &Doc,
    database_id: &str,
    row_id: &str,
    before: Option<&Value>,
    after: Option<&str>,
    batch_id: &str,
) -> AppResult<()> {
    w.insert(
        Table::DatabaseChanges,
        fields(json!({
            "workspaceId": me.get("workspaceId"),
            "databaseId": database_id,
            "rowId": row_id,
            "propertyId": "__parent",
            "before": before.cloned().unwrap_or(Value::Null),
            "after": after.map_or(Value::Null, |a| json!(a)),
            "by": me.get("_id"),
            "at": js_number(now_ms()),
            "batchId": batch_id,
            "undoDatabaseId": database_id,
        })),
    )?;
    Ok(())
}

/// Moves a row under another of its database's rows, or with none to the top, with its descendants.
// TS: hub/convex/databaseSubitems.ts:31 setParentFor
pub(crate) fn set_parent_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database_id: &str,
    row_id: &str,
    parent_id: Option<&str>,
    batch_id: &str,
) -> AppResult<()> {
    let database = Value::Object(database_for(ctx, w, me, database_id, Level::Edit)?);
    // A move sets the row's edited time and by, which a conversion may have staged already, as an edit does.
    if truthy(database.get("conversion")) {
        return Err(fail("conflict", "A property is being converted. Try again when it finishes."));
    }
    let row = w.get(Table::DatabaseRows, row_id)?.map(Value::Object);
    let Some(row) = row.filter(|r| !truthy(r.get("archived")) && field(r, "databaseId") == database_id) else {
        return Err(fail("not_found", "No such row"));
    };
    let parent = match parent_id {
        Some(id) => w.get(Table::DatabaseRows, id)?.map(Value::Object),
        None => None,
    };
    if parent_id.is_some()
        && !parent.as_ref().is_some_and(|p| !truthy(p.get("archived")) && field(p, "databaseId") == database_id)
    {
        return Err(fail("not_found", "No such parent"));
    }
    let mut ancestors: Vec<Value> = Vec::new();
    if let Some(parent) = &parent {
        ancestors = ids(parent.get("ancestors"));
        ancestors.push(field(parent, "_id").clone());
    }
    if ancestors.contains(&json!(row_id)) {
        return Err(fail("bad_request", "A row cannot be its own ancestor"));
    }
    move_kept_descendants(w, &database, &row)?;
    let descendants = database_descendants(w, database_id, row_id)?;
    let previous = ids(row.get("ancestors")).len();
    let deep = |r: &Value| ancestors.len() + ids(r.get("ancestors")).len() >= 5 + previous;
    if ancestors.len() >= 5 || descendants.iter().any(deep) {
        return Err(fail("bad_request", "Sub-items can be at most five levels deep"));
    }
    let mut hierarchy_order: Vec<Value> = match &parent {
        Some(parent) => match parent.get("hierarchyOrder").filter(|v| !v.is_null()) {
            Some(path) => ids(Some(path)),
            None => vec![parent.get("order").cloned().unwrap_or(Value::Null)],
        },
        None => Vec::new(),
    };
    hierarchy_order.push(row.get("order").cloned().unwrap_or(Value::Null));
    let now = js_number(now_ms());
    let mut values = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
    for p in properties(&database) {
        let id = js_string(Some(field(p, "id")));
        if field(p, "type") == "edited_time" {
            values.insert(id.clone(), now.clone());
        }
        if field(p, "type") == "edited_by" {
            values.insert(id, me.get("_id").cloned().unwrap_or(Value::Null));
        }
    }
    record_parent(w, me, database_id, row_id, row.get("parentId"), parent_id, batch_id)?;
    w.patch(
        Table::DatabaseRows,
        row_id,
        fields(json!({
            "parentId": parent_id,
            "ancestors": ancestors,
            "hierarchyOrder": hierarchy_order,
            "values": values,
            "editedAt": now,
            "editedBy": me.get("_id"),
        })),
    )?;
    for child in &descendants {
        let mut child_ancestors = ancestors.clone();
        child_ancestors.extend(ids(child.get("ancestors")).into_iter().skip(previous));
        let child_path = match child.get("hierarchyOrder").filter(|v| !v.is_null()) {
            Some(path) => ids(Some(path)),
            None => vec![child.get("order").cloned().unwrap_or(Value::Null)],
        };
        let mut child_order = hierarchy_order.clone();
        child_order.extend(child_path.into_iter().skip(previous + 1));
        w.patch(
            Table::DatabaseRows,
            &js_string(child.get("_id")),
            fields(json!({ "ancestors": child_ancestors, "hierarchyOrder": child_order })),
        )?;
    }
    // Their derived expansion indicators change even when neither parent's cells do.
    let mut told: Vec<String> = Vec::new();
    for id in [row.get("parentId").and_then(Value::as_str), parent_id].into_iter().flatten() {
        if told.iter().any(|t| t == id) {
            continue;
        }
        told.push(id.to_owned());
        // ctx.db.patch(id, {}): nothing changes, but its readers are told it was written.
        let Some(doc) = w.get(Table::DatabaseRows, id)? else {
            return Err(AppError::Internal(anyhow::anyhow!("databaseRows {id} is gone")));
        };
        w.announce(Table::DatabaseRows, &doc)?;
    }
    // Edited time and edited by changed, so stored formulas and rollups that read them must follow.
    refresh_computed(w, &[row_id.to_owned()])
}

/// What a row's new order or archiving does to its descendants: their order paths follow it, and archiving a parent
/// archives its sub-items or moves them up a level.
// TS: hub/convex/databaseSubitems.ts:79 hierarchyUpdate
#[allow(clippy::too_many_arguments)]
pub(crate) fn hierarchy_update(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    row: &Value,
    order: Option<f64>,
    archived: Option<bool>,
    archive_children: Option<bool>,
    batch_id: &str,
) -> AppResult<()> {
    let database_id = js_string(Some(field(database, "_id")));
    let row_id = js_string(Some(field(row, "_id")));
    if order.is_some() || (archived == Some(true) && !truthy(row.get("archived"))) {
        move_kept_descendants(w, database, row)?;
    }
    let path_of = |r: &Value| match r.get("hierarchyOrder").filter(|v| !v.is_null()) {
        Some(path) => ids(Some(path)),
        None => vec![r.get("order").cloned().unwrap_or(Value::Null)],
    };
    if let Some(order) = order {
        let mut path = path_of(row);
        if let Some(last) = path.last_mut() {
            *last = js_number(order);
        }
        w.patch(Table::DatabaseRows, &row_id, fields(json!({ "hierarchyOrder": path })))?;
        let prefix = ids(row.get("ancestors")).len();
        for child in database_descendants(w, &database_id, &row_id)? {
            let mut child_path = path_of(&child);
            // `childPath[prefix] = order`, which pads a shorter path with holes that JSON writes as null.
            while child_path.len() <= prefix {
                child_path.push(Value::Null);
            }
            child_path[prefix] = js_number(order);
            w.patch(
                Table::DatabaseRows,
                &js_string(child.get("_id")),
                fields(json!({ "hierarchyOrder": child_path })),
            )?;
        }
    }
    if archived == Some(true) && !truthy(row.get("archived")) {
        let mut descendants: Vec<Value> = database_descendants(w, &database_id, &row_id)?
            .into_iter()
            .filter(|r| !truthy(r.get("archived")))
            .collect();
        if !descendants.is_empty() && archive_children.is_none() {
            return Err(fail("bad_request", "Choose whether to archive the sub-items"));
        }
        if archive_children == Some(true) {
            // Leaves first keeps each archive independent and updates the canonical count.
            descendants.sort_by_key(|r| std::cmp::Reverse(ids(r.get("ancestors")).len()));
            for child in descendants {
                let current = Value::Object(database_for(ctx, w, me, &database_id, Level::Edit)?);
                let edit = RowEdit { order: None, archived: Some(true), archive_children: Some(true) };
                update_for(ctx, w, me, &current, &js_string(child.get("_id")), &json!({}), batch_id, edit)?;
            }
        } else {
            let parent = row.get("parentId").and_then(Value::as_str);
            for child in descendants.iter().filter(|r| r.get("parentId") == row.get("_id")) {
                set_parent_for(ctx, w, me, &database_id, &js_string(child.get("_id")), parent, batch_id)?;
            }
        }
    }
    Ok(())
}

pub const FUNCTIONS: Functions =
    &[("databaseSubitems:setParent", Run::Mutation(set_parent)), ("databaseSubitems:add", Run::Mutation(add))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParentArgs {
    database_id: String,
    row_id: String,
    #[serde(deserialize_with = "required")]
    parent_id: Option<String>,
}

// TS: hub/convex/databaseSubitems.ts:125 setParent
fn set_parent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ParentArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    if let Some(id) = &a.parent_id {
        id_arg(id, Table::DatabaseRows, "parentId")?;
    }
    let database = w.get(Table::Databases, &a.database_id)?.ok_or_else(|| fail("not_found", "No such database"))?;
    let me = require_member(ctx, w, str_of(&database, "workspaceId"))?;
    let batch_id = random_uuid();
    set_parent_for(ctx, w, &me, &a.database_id, &a.row_id, a.parent_id.as_deref(), &batch_id)?;
    Ok(json!({ "batchId": batch_id }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddArgs {
    database_id: String,
    row_id: String,
}

// TS: hub/convex/databaseSubitems.ts:137 add
fn add(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: AddArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    let database = w.get(Table::Databases, &a.database_id)?.ok_or_else(|| fail("not_found", "No such database"))?;
    let me = require_member(ctx, w, str_of(&database, "workspaceId"))?;
    database_for(ctx, w, &me, &a.database_id, Level::Edit)?;
    let result = add_for(ctx, w, &me, &a.database_id, &json!([{}]), AddRows::default())?;
    set_parent_for(
        ctx,
        w,
        &me,
        &a.database_id,
        result["ids"][0].as_str().unwrap_or_default(),
        Some(&a.row_id),
        field(&result, "batchId").as_str().unwrap_or_default(),
    )?;
    Ok(result)
}

#[cfg(test)]
mod tests;
