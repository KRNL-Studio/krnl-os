//! Database views inside pages. TS: hub/convex/databaseLinked.ts.
//! Linked block validation and description remain in prosemirror.rs and docs_node.rs.

use std::cell::RefCell;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::database_computed::{assert_computed_visible, computed_references, properties};
use super::database_relations::{project_database, visible_relation_query};
use super::database_values::{clean_config, validate_config};
use super::databases::{query_for, request_for_view, views_of, visible_view};
use super::js::{to_iso_string, truthy};
use super::prosemirror::{document_access, DocumentCaller};
use super::scan::take_visible;
use super::{now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, member_of, viewer_for, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions =
    &[("databaseLinked:picker", Run::Query(picker)), ("databaseLinked:open", Run::Query(open))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PickerArgs {
    workspace_id: String,
}

// TS: hub/convex/databaseLinked.ts:16 picker
fn picker(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: PickerArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else {
        return Ok(Visible::empty().map(|_: ()| json!([])));
    };
    let ac = access(ctx, r, &me);
    let error = RefCell::new(None);
    let range = Index::get(Table::Databases, "by_workspaceId")?.eq("workspaceId", a.workspace_id.as_str());
    let walk = r.walk(&range, Order::Asc, None)?.take_while(|_| error.borrow().is_none());
    let (databases, _) = take_visible(
        walk,
        &viewer_for(&me),
        1000,
        &|_: &Viewer, database: &Doc| {
            if truthy(database.get("archived")) {
                return false;
            }
            match ac.can(&Place::of(database), Feature::Docs, Level::View) {
                Ok(allowed) => allowed,
                Err(e) => {
                    *error.borrow_mut() = Some(e);
                    false
                }
            }
        },
        None,
    );
    if let Some(e) = error.into_inner() {
        return Err(e);
    }
    let mut results = Vec::new();
    for database in databases {
        let views = views_of(r, str_of(database.get(), "_id"))?;
        let (shown, hidden) = project_database(ctx, r, &me, Value::Object(database.get().clone()))?;
        let views: Vec<Value> = views
            .into_iter()
            .filter(|view| visible_view(view, &me))
            .map(|mut view| {
                if let Some(config) = view.get_mut("config") {
                    *config = visible_relation_query(config.take(), &hidden);
                }
                view
            })
            .collect();
        results.push(database.map(|_| json!({ "database": shown, "views": views })));
    }
    Ok(Visible::from_rows(results).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenArgs {
    doc_id: String,
    database_id: String,
    view_id: String,
    #[serde(deserialize_with = "Value::deserialize")]
    config: Value,
}

// TS: hub/convex/databaseLinked.ts:36 open
fn open(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: OpenArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.view_id, Table::DatabaseViews, "viewId")?;
    let allowed = document_access(ctx, r, &a.doc_id, false, &DocumentCaller::default(), None)?;
    let (me, doc) = (allowed.me, allowed.doc);
    let shown = |value| {
        check(&viewer_for(&me), doc.clone(), &in_workspace)
            .map(|d| d.map(|_| value))
            .ok_or_else(|| AppError::app("not_found", "No such doc"))
    };
    let database = r.get(Table::Databases, &a.database_id)?;
    let ac = access(ctx, r, &me);
    let Some(database) =
        database.filter(|d| !truthy(d.get("archived")) && d.get("workspaceId") == doc.get("workspaceId"))
    else {
        return shown(json!({ "status": "no_access" }));
    };
    if !ac.can(&Place::of(&database), Feature::Docs, Level::View)? {
        return shown(json!({ "status": "no_access" }));
    }
    let view = r.get(Table::DatabaseViews, &a.view_id)?;
    let Some(view) = view.filter(|v| v.get("databaseId") == database.get("_id")) else {
        return shown(json!({ "status": "missing_view" }));
    };
    let mut view = Value::Object(view);
    if !visible_view(&view, &me) {
        return shown(json!({ "status": "no_access" }));
    }
    let database = Value::Object(database);
    let (visible_database, hidden) = project_database(ctx, r, &me, database.clone())?;
    let props = &database["properties"];
    // A requested computed filter or sort still goes through its existing refusal.
    let mut hidden_relations = hidden;
    hidden_relations
        .retain(|id| properties(&database).iter().any(|p| p["type"] == "relation" && p["id"] == id.as_str()));
    let config = match clean_config(props, &a.config)
        .map(|c| visible_relation_query(c, &hidden_relations))
        .and_then(|c| validate_config(props, &c).map(|_| c))
    {
        Ok(config) => config,
        Err(_) => return shown(json!({ "status": "invalid_config" })),
    };
    let today = to_iso_string(now_ms()).map(|t| t[..10].to_owned()).unwrap_or_default();
    let request = request_for_view(properties(&database), view["type"].as_str().unwrap_or_default(), &config, &today);
    let ids = computed_references(properties(&database), &request);
    assert_computed_visible(ctx, r, &me, &database, &ids, false)?;
    let initial =
        if ids.iter().all(|id| database["storedComputed"].as_array().is_some_and(|stored| stored.contains(id))) {
            Some(query_for(ctx, r, &me, &a.database_id, request.clone())?)
        } else {
            None
        };
    let perms = ac.at(&Place::of(database.as_object().expect("database row")))?;
    view["config"] = config;
    let mut result = json!({
        "status": "ready", "database": visible_database, "memberId": me.get("_id"),
        "views": [view], "request": request,
        "canEdit": perms.docs >= Level::Edit, "canComment": perms.docs >= Level::Comment,
    });
    if let Some(initial) = initial {
        result["initial"] = initial;
    }
    shown(result)
}

#[cfg(test)]
mod tests;
