//! Formula previews. TS: hub/convex/databaseFormulas.ts.

use krnl_core::access::check;
use krnl_core::{AppError, Table};
use krnl_store::Read;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::database_computed::{cell, compute_rows, list, properties};
use super::database_formula::{formula_dependencies, parse_formula};
use super::database_query::database_view;
use super::database_shared::{display_value, field};
use super::databases::database_for;
use super::{str_of, Functions, Run};
use crate::access::{in_workspace, require_member, viewer_for, Level};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("databaseFormulas:preview", Run::Query(preview))];

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ResultType {
    Number,
    Text,
    Date,
    Checkbox,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewArgs {
    database_id: String,
    property_id: String,
    name: String,
    expression: String,
    result_type: ResultType,
}

// TS: hub/convex/databaseFormulas.ts:10 preview
fn preview(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: PreviewArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let db = r.get(Table::Databases, &a.database_id)?;
    let db = db.ok_or_else(|| AppError::app("not_found", "No such database"))?;
    let me = require_member(ctx, r, str_of(&db, "workspaceId"))?;
    let database = database_for(ctx, r, &me, &a.database_id, Level::View)?;
    let shown = |reply| {
        check(&viewer_for(&me), database.clone(), &in_workspace)
            .map(|d| d.map(|_| reply))
            .ok_or_else(|| AppError::app("not_found", "No such database"))
    };
    if let Err(error) = parse_formula(&a.expression).and_then(|root| formula_dependencies(&root)) {
        return shown(json!({ "error": error, "rows": [] }));
    }
    let mut temporary = Value::Object(database.clone());
    let original = properties(&temporary).iter().find(|p| field(p, "id") == &a.property_id);
    let mut formula =
        original.and_then(|p| p.pointer("/settings/formula")).and_then(Value::as_object).cloned().unwrap_or_default();
    formula.insert("expression".into(), json!(a.expression));
    formula.insert("resultType".into(), json!(a.result_type));
    let property = json!({
        "id": a.property_id, "name": a.name, "type": "formula", "settings": { "formula": formula }
    });
    let mut props: Vec<Value> =
        properties(&temporary).iter().filter(|p| field(p, "id") != &a.property_id).cloned().collect();
    props.push(property);
    temporary["properties"] = json!(props);
    let page = database_view(
        r,
        None,
        &a.database_id,
        database.get("properties").unwrap_or(&Value::Null),
        &json!({ "limit": 5 }),
    )?;
    let rows = compute_rows(r, Some((ctx, &me)), &temporary, list(page.get("rows")))?;
    let title = database
        .get("properties")
        .and_then(Value::as_array)
        .and_then(|p| p.iter().find(|p| field(p, "type") == "title"));
    let rows: Vec<Value> = rows
        .iter()
        .map(|row| {
            let mut result = json!({
                "id": field(row, "_id"),
                "title": display_value(title.and_then(|p| cell(row, field(p, "id"))), None),
            });
            if let Some(value) = row.get("values").and_then(|v| v.get(&a.property_id)) {
                result["value"] = value.clone();
            }
            if let Some(error) = row.get("computedErrors").and_then(|v| v.get(&a.property_id)) {
                result["error"] = error.clone();
            }
            result
        })
        .collect();
    shown(json!({ "rows": rows }))
}

#[cfg(test)]
mod tests;
