//! Database row archives. TS: hub/convex/databaseExport.ts.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, Table};
use krnl_docs::document::{document_blocks, document_markdown};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::args::string_to_number;
use super::args::{args, id_arg, optional};
use super::database_relations::{relation_properties, restricted_relations, visible_relation_query};
use super::database_shared::{computed, field, js_string};
use super::databases::{database_for, paginate, views_of, visible_view};
use super::js::{js_number, truthy};
use super::paging::paginated;
use super::prosemirror::live_document;
use super::scan::take_visible;
use super::{str_of, Functions, Run};
use crate::access::{in_workspace, require_member, take, viewer_for, Level};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("databaseExport:archivePage", Run::Query(archive_page)),
    ("databaseExport:archiveDetails", Run::Query(archive_details)),
];

const ARCHIVE_PAGE: usize = 100;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageArgs {
    database_id: String,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

// TS: hub/convex/databaseExport.ts:17 archivePage
fn archive_page(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: PageArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let db = r.get(Table::Databases, &a.database_id)?.ok_or_else(|| AppError::app("not_found", "No such database"))?;
    let me = require_member(ctx, r, str_of(&db, "workspaceId"))?;
    let database = database_for(ctx, r, &me, &a.database_id, Level::View)?;
    let props = database.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let hidden = restricted_relations(ctx, r, &me, props)?;
    if truthy(database.get("conversion")) {
        return Err(AppError::app("conflict", "Finish the property conversion before exporting"));
    }
    let after = a.cursor.as_deref().map(string_to_number);
    if after.is_some_and(|n| !n.is_finite()) {
        return Err(AppError::app("bad_request", "This export cursor is not valid. Start the export again."));
    }
    let mut range = Index::get(Table::DatabaseRows, "by_databaseId_and_sequence")?.eq("databaseId", &*a.database_id);
    if let Some(after) = after {
        range = range.gt("sequence", js_number(after));
    }
    let found = take(r.walk(&range, Order::Asc, None)?, ARCHIVE_PAGE + 1, |_| true);
    let page = &found[..found.len().min(ARCHIVE_PAGE)];
    let viewer = viewer_for(&me);
    let mut rows = Vec::with_capacity(page.len());
    for row in page {
        let doc = match row.get("pageId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(id) => r.get(Table::Docs, id)?,
            None => None,
        };
        if doc.as_ref().is_some_and(|doc| {
            doc.get("databaseRowId") != row.get("_id") || doc.get("workspaceId") != database.get("workspaceId")
        }) {
            return Err(AppError::app("not_found", "Invalid row page"));
        }
        let live = doc.as_ref().map(|doc| live_document(r, str_of(doc, "_id"))).transpose()?;
        let attachments = if let Some(doc) = &doc {
            let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", str_of(doc, "_id"));
            take_visible(
                r.walk(&range, Order::Asc, None)?,
                &viewer,
                1001,
                &|_: &Viewer, f: &Doc| !truthy(f.get("removedAt")),
                None,
            )
            .0
            .into_iter()
            .map(Visible::into_inner)
            .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let range = Index::get(Table::DatabaseComments, "by_rowId")?.eq("rowId", str_of(row, "_id"));
        let comments = take(r.walk(&range, Order::Asc, None)?, 1001, |_| true);
        let mut out = row.clone();
        let values = row
            .get("values")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(id, _)| {
                !hidden.contains(*id)
                    && props.iter().any(|p| field(p, "id") == id.as_str() && !computed(field(p, "type")))
            })
            .map(|(id, v)| (id.clone(), v.clone()))
            .collect::<serde_json::Map<_, _>>();
        out.insert("values".into(), Value::Object(values));
        out.remove("computedErrors");
        let body = match (&live, &doc) {
            (Some(live), Some(doc)) => json!({
                "metadata": doc, "revision": doc.get("revision").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0)),
                "baseVersion": live.version, "blocks": document_blocks(&live.doc)?,
                "markdown": document_markdown(&live.doc)?, "attachments": &attachments[..attachments.len().min(1000)],
                "attachmentsComplete": attachments.len() <= 1000
            }),
            _ => Value::Null,
        };
        out.insert("page".into(), body);
        out.insert("comments".into(), json!(&comments[..comments.len().min(1000)]));
        out.insert("commentsComplete".into(), json!(comments.len() <= 1000));
        rows.push(Value::Object(out));
    }
    let cursor = if found.len() > ARCHIVE_PAGE {
        page.last().map(|row| json!(js_string(row.get("sequence")))).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let mut out = json!({"rows": rows, "cursor": cursor});
    if a.cursor.is_none() {
        let views: Vec<_> = views_of(r, &a.database_id)?
            .into_iter()
            .filter(|v| visible_view(v, &me))
            .map(|mut v| {
                if let Some(config) = v.get_mut("config") {
                    *config = visible_relation_query(config.take(), &hidden);
                }
                v
            })
            .collect();
        out["database"] = json!(database);
        out["database"]["properties"] = json!(relation_properties(props, &hidden));
        out["views"] = json!(views);
    }
    check(&viewer, database, &in_workspace)
        .map(|d| d.map(|_| out))
        .ok_or_else(|| AppError::app("not_found", "No such database"))
}

#[derive(Deserialize)]
#[serde(try_from = "String")]
enum Resource {
    Comments,
    Attachments,
}

impl TryFrom<String> for Resource {
    type Error = &'static str;

    // TS: hub/convex/databaseExport.ts:93 resource validator
    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "comments" => Ok(Self::Comments),
            "attachments" => Ok(Self::Attachments),
            _ => Err("resource must be comments or attachments"),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetailsArgs {
    database_id: String,
    row_id: String,
    resource: Resource,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

// TS: hub/convex/databaseExport.ts:89 archiveDetails
fn archive_details(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DetailsArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    let db = r.get(Table::Databases, &a.database_id)?.ok_or_else(|| AppError::app("not_found", "No such database"))?;
    let me = require_member(ctx, r, str_of(&db, "workspaceId"))?;
    database_for(ctx, r, &me, str_of(&db, "_id"), Level::View)?;
    let row = r
        .get(Table::DatabaseRows, &a.row_id)?
        .filter(|row| row.get("databaseId") == db.get("_id"))
        .ok_or_else(|| AppError::app("not_found", "No such row"))?;
    let result = match a.resource {
        Resource::Comments => {
            let range = Index::get(Table::DatabaseComments, "by_rowId")?.eq("rowId", str_of(&row, "_id"));
            let (rows, done, next) = paginate(r, &range, Order::Asc, a.cursor.as_deref(), 100, None)?;
            paginated(rows.into_iter().map(Value::Object).collect(), done, next)
        }
        Resource::Attachments => {
            let doc = match row.get("pageId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                Some(id) => r.get(Table::Docs, id)?,
                None => None,
            };
            match doc {
                None => json!({"page": [], "isDone": true, "continueCursor": ""}),
                Some(doc) => {
                    if doc.get("databaseRowId") != row.get("_id") || doc.get("workspaceId") != db.get("workspaceId") {
                        return Err(AppError::app("not_found", "Invalid row page"));
                    }
                    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", str_of(&doc, "_id"));
                    let (rows, done, next) = paginate(
                        r,
                        &range,
                        Order::Asc,
                        a.cursor.as_deref(),
                        100,
                        Some(&|f: &Doc| !f.contains_key("removedAt")),
                    )?;
                    paginated(rows.into_iter().map(Value::Object).collect(), done, next)
                }
            }
        }
    };
    check(&viewer_for(&me), db, &in_workspace)
        .map(|d| d.map(|_| result))
        .ok_or_else(|| AppError::app("not_found", "No such database"))
}

#[cfg(test)]
mod tests;
