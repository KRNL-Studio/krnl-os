//! Databases: making one, its rows, views, property changes and conversions, cell history and undo.
//! TS: hub/convex/databases.ts. The view evaluator, computed values and relations it calls are in database_query.rs,
//! database_computed.rs and database_relations.rs; the parts of hub/convex/databaseSubitems.ts and
//! databaseTemplates.ts it needs are in database_subitems.rs and database_templates.rs.
//!
//! A row's cells are a JSON object here, whose keys serde_json keeps sorted. Where today's code walks a row's cells
//! in the order a caller gave them (the history of one edit of several cells), the core walks them in key order.

use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Cursor, Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, optional};
use super::database_computed::{
    assert_computed_visible, compute_rows, computed_references, computed_relations, each_row_page, list, properties,
    reads_clock, refresh_computed, refresh_database_computed, refresh_inserted_computed, schedule_time_refresh,
    store_computed, store_computed_rows, sync_stored_computed, validate_computed,
};
use super::database_query::database_view;
use super::database_relations::{
    clear_incoming, history_relation_target, prepare_relations, preset_relations, project_database, random_uuid,
    relation_properties, relation_rows, remove_relations, resolve_relation_filters, resolve_relations,
    restricted_relations, sync_relations, visible_history_values, visible_relation_query,
};
use super::database_runtime::{
    archive_created_rows, database_option_usage, database_rows_for, finish_property_conversion, replace_documents,
    RowSelector,
};
use super::database_shared::{
    automatic, computed, display_value, field, js_string, number_text, parse_cell, stable_serialize, stringify,
    DATABASE_DESCRIPTION_MAX, DATABASE_NAME_MAX, ICON_MAX, PROPERTY_TYPES,
};
use super::database_subitems::{hierarchy_update, set_parent_for};
use super::database_templates::{
    copy_file_values, copy_template_page, prune_presets, resolve_template_values, template_for,
};
use super::database_values::{
    clean_config, search_text, validate_cell, validate_config, validate_properties, validate_values,
};
use super::js::{js_len, js_number, js_slice, js_trim, to_iso_string, truthy};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{
    access, active_deletion, assert_can_at, in_workspace, live_project, member_of, require_member, viewer_for,
    visible_folder, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};
use crate::App;

pub const FUNCTIONS: Functions = &[
    ("databases:list", Run::Query(list_query)),
    ("databases:create", Run::Mutation(create)),
    ("databases:get", Run::Query(get)),
    ("databases:view", Run::Query(view)),
    ("databases:prepareView", Run::Mutation(prepare_view)),
    ("databases:row", Run::Query(row)),
    ("databases:ensurePage", Run::Mutation(ensure_page)),
    ("databases:rowsAdd", Run::Mutation(rows_add)),
    ("databases:rowsUpdate", Run::Mutation(rows_update)),
    ("databases:appendFiles", Run::Mutation(append_files)),
    ("databases:saveView", Run::Mutation(save_view)),
    ("databases:optionUsage", Run::Query(option_usage)),
    ("databases:properties", Run::Mutation(save_properties)),
    ("databases:convertProperty", Run::Mutation(convert_property)),
    ("databases:cancelConversion", Run::Mutation(cancel_conversion)),
    ("databases:history", Run::Query(history)),
    ("databases:undo", Run::Mutation(undo)),
    ("databases:changedRows", Run::Query(changed_rows)),
    ("databases:update", Run::Mutation(update)),
    ("databases:deleteView", Run::Mutation(delete_view)),
    ("databases:open", Run::Query(open)),
];

pub const JOBS: Jobs = &[
    ("databases:discardConversion", Job::Mutation(discard_conversion)),
    ("databases:refreshTimeFormulas", Job::Mutation(refresh_time_formulas)),
];

fn fail(code: &'static str, message: &str) -> AppError {
    AppError::app(code, message)
}

/// The refusal a write gets while a conversion holds the database. TS: databases.ts:358 and its copies.
const CONVERTING: &str = "A property is being converted. Try again when it finishes.";

/// `const choiceTypes`. TS: databases.ts:757
const CHOICE_TYPES: &[&str] = &["select", "status", "multi_select"];

/// A database has at most this many views, everyone's personal ones included. TS: databases.ts:76
pub const MAX_VIEWS: usize = 50;

/// Changes read to count a batch's rows; past it the count shows "N+". TS: databases.ts:1088
const BATCH_COUNT_BUDGET: usize = 5000;

/// The walk's viewer for reads the caller has already checked.
fn anyone() -> Viewer {
    Viewer { user_id: String::new(), memberships: Default::default() }
}

/// An object's own fields, as `{ ...v }` spreads them: nothing for null, a number or a boolean, each character
/// of a string and each item of an array under its index.
fn spread(v: &Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m.clone(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), json!(c.to_string()))).collect(),
        _ => Map::new(),
    }
}

/// A row's `values`, or none.
fn values_of(row: &Value) -> Map<String, Value> {
    field(row, "values").as_object().cloned().unwrap_or_default()
}

/// `JSON.stringify(a) === JSON.stringify(b)`
fn same_json(a: &Value, b: &Value) -> bool {
    stringify(a, false) == stringify(b, false)
}

/// Where a database is filed, as access reads it.
fn place_of(database: &Value) -> Place {
    Place {
        project_id: database.get("projectId").and_then(Value::as_str).map(str::to_owned),
        folder_id: database.get("folderId").and_then(Value::as_str).map(str::to_owned),
        row_id: database.get("_id").and_then(Value::as_str).map(str::to_owned),
    }
}

fn id_of(d: &Value) -> String {
    js_string(Some(field(d, "_id")))
}

pub(crate) fn title_property(database: &Value) -> Value {
    properties(database).iter().find(|p| field(p, "type") == "title").cloned().unwrap_or(Value::Null)
}

fn patch(w: &Write, table: Table, id: &str, v: Value) -> AppResult<Doc> {
    Ok(w.patch(table, id, fields(v))?)
}

/// `rowCount` as a number.
fn row_count(database: &Value) -> f64 {
    field(database, "rowCount").as_f64().unwrap_or(0.0)
}

/// Whether a view shows to this member: shared ones to all, a personal one to its maker. TS: databases.ts:73
pub(crate) fn visible_view(view: &Value, me: &Doc) -> bool {
    field(view, "visibility") != "personal" || view.get("createdBy") == me.get("_id")
}

const VIEW_ALIASES: &str = "viewAliasTokensV2";

/// All of a database's views: there are never more than MAX_VIEWS, so none is cut off. TS: databases.ts:78
pub(crate) fn views_of(r: &Read, database_id: &str) -> AppResult<Vec<Value>> {
    Ok(stored_views(r, database_id)?.into_iter().map(public_view).collect())
}

fn stored_views(r: &Read, database_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DatabaseViews, "by_databaseId")?.eq("databaseId", json!(database_id));
    Ok(r.walk(&range, Order::Asc, None)?
        .visible_take(&anyone(), &|_: &Viewer, _: &Doc| true, MAX_VIEWS)
        .into_iter()
        .map(Visible::into_inner)
        .collect())
}

fn public_view(mut view: Doc) -> Value {
    view.remove(VIEW_ALIASES);
    Value::Object(view)
}

/// A linked block can outlive a visibility change. An old ID only resolves to a view
/// the reader may see, and its digest on the shared row does not disclose a personal ID.
pub(crate) fn referenced_view(r: &Read, database_id: &str, view_id: &str, me: &Doc) -> AppResult<Option<Value>> {
    if let Some(view) = r.get(Table::DatabaseViews, view_id)? {
        return Ok((str_of(&view, "databaseId") == database_id).then(|| public_view(view)));
    }
    if r.sync_capture_device_v2()?.is_none() {
        return Ok(None);
    }
    let alias = json!(super::keys::sha256(view_id));
    Ok(stored_views(r, database_id)?.into_iter().find_map(|view| {
        let has_alias =
            view.get(VIEW_ALIASES).and_then(Value::as_array).is_some_and(|aliases| aliases.contains(&alias));
        if !has_alias {
            return None;
        }
        let view = public_view(view);
        visible_view(&view, me).then_some(view)
    }))
}

/// A database the member may reach (`need`), or "No such database". TS: databases.ts:80 databaseFor
pub(crate) fn database_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Doc> {
    let database = r.get(Table::Databases, id)?;
    // One whose project is being deleted for good is going too (KOB-35).
    let database = match database {
        Some(d)
            if !truthy(d.get("archived"))
                && me.get("removed") != Some(&Value::Bool(true))
                && d.get("workspaceId") == me.get("workspaceId") =>
        {
            d
        }
        _ => return Err(fail("not_found", "No such database")),
    };
    if let Some(project_id) = database.get("projectId").and_then(Value::as_str) {
        if live_project(r, project_id)?.is_none() {
            return Err(fail("not_found", "No such database"));
        }
    }
    assert_can_at(ctx, r, me, &Place::of(&database), Feature::Docs, need, "database")?;
    Ok(database)
}

/// The database a call is about and its member. TS: databases.ts:94 signed
fn signed(ctx: &Ctx, r: &Read, id: &str, need: Level) -> AppResult<(Doc, Value)> {
    let Some(database) = r.get(Table::Databases, id)? else { return Err(fail("not_found", "No such database")) };
    let me = require_member(ctx, r, str_of(&database, "workspaceId"))?;
    let database = database_for(ctx, r, &me, id, need)?;
    Ok((me, Value::Object(database)))
}

/// A reply about a database the member was just let see.
fn shown(me: &Doc, database: &Value, reply: Value) -> Reply {
    let viewer = viewer_for(me);
    check(&viewer, database.as_object().cloned().unwrap_or_default(), &in_workspace)
        .map(|d| d.map(|_| reply))
        .ok_or_else(|| fail("not_found", "No such database"))
}

/// The databases of a project (or the workspace's own) the member may see. TS: databases.ts:100 listFor
pub(crate) fn list_for(ctx: &Ctx, r: &Read, me: &Doc, project_id: Option<&str>) -> AppResult<Vec<Visible<Doc>>> {
    let ac = access(ctx, r, me);
    let viewer = viewer_for(me);
    let range = Index::get(Table::Databases, "by_workspaceId_and_projectId")?
        .eq("workspaceId", json!(str_of(me, "workspaceId")))
        .eq("projectId", project_id.map_or(Value::Null, |p| json!(p)));
    let rows = r.walk(&range, Order::Asc, None)?.visible_take(&viewer, &in_workspace, 1000);
    let mut out = Vec::new();
    for database in rows {
        if !truthy(database.get().get("archived")) && ac.can(&Place::of(database.get()), Feature::Docs, Level::View)? {
            let (shown, _) = project_database(ctx, r, me, Value::Object(database.get().clone()))?;
            out.push(database.map(|_| fields(shown)));
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
}

/// TS: databases.ts:110 list
fn list_query(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { workspace_id, project_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let Some(me) = member_of(ctx, r, &workspace_id)? else { return Ok(Visible::empty().map(|_: ()| json!([]))) };
    let rows = list_for(ctx, r, &me, project_id.as_deref())?;
    Ok(Visible::from_rows(rows.into_iter().map(|d| d.map(Value::Object)).collect()).flatten().map(Value::Array))
}

/// A property as the `databaseProperty` validator takes one (schema.ts:6): an id, a name, a known type and
/// any settings, and nothing else.
fn property_arg(p: &Value) -> AppResult<()> {
    let Some(o) = p.as_object() else {
        return Err(AppError::BadArgs(format!("a property must be an object, not {p}")));
    };
    for k in o.keys() {
        if !["id", "name", "type", "settings"].contains(&k.as_str()) {
            return Err(AppError::BadArgs(format!("a property has no field {k}")));
        }
    }
    if !o.get("id").is_some_and(Value::is_string) || !o.get("name").is_some_and(Value::is_string) {
        return Err(AppError::BadArgs("a property needs a string id and name".into()));
    }
    if !o.get("type").and_then(Value::as_str).is_some_and(|t| PROPERTY_TYPES.contains(&t)) {
        return Err(AppError::BadArgs(format!("a property has no such type: {}", field(p, "type"))));
    }
    Ok(())
}

pub(crate) fn properties_arg(properties: &Value) -> AppResult<()> {
    let Some(items) = properties.as_array() else {
        return Err(AppError::BadArgs(format!("properties must be an array, not {properties}")));
    };
    items.iter().try_for_each(property_arg)
}

/// What a new database is made with. TS: databases.ts:118 createFor's `a`
pub(crate) struct NewDatabase {
    pub name: String,
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub properties: Option<Value>,
}

/// TS: databases.ts:118 createFor
pub(crate) fn create_for(ctx: &Ctx, w: &Write, me: &Doc, a: NewDatabase) -> AppResult<String> {
    let workspace_id = str_of(me, "workspaceId").to_owned();
    if let Some(project_id) = &a.project_id {
        let project = w.get(Table::Projects, project_id)?;
        if project.is_none_or(|p| str_of(&p, "workspaceId") != workspace_id) {
            return Err(fail("bad_request", "No such project"));
        }
    }
    if let Some(folder_id) = &a.folder_id {
        if a.project_id.is_none() {
            return Err(fail("bad_request", "Folders belong to projects"));
        }
        visible_folder(&access(ctx, w, me), folder_id, a.project_id.as_deref())?;
    }
    let place = Place { project_id: a.project_id.clone(), folder_id: a.folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &place, Feature::Docs, Level::Edit, "database")?;
    let properties = a.properties.unwrap_or_else(|| json!([{ "id": "title", "name": "Name", "type": "title" }]));
    validate_properties(&properties, None)?;
    let items = properties.as_array().cloned().unwrap_or_default();
    let name = js_slice(js_trim(&a.name), 200);
    let mut row = json!({
        "workspaceId": workspace_id,
        "name": if name.is_empty() { "Untitled database" } else { name },
        "description": "",
        "properties": items.iter().filter(|p| field(p, "type") != "relation").collect::<Vec<_>>(),
        "rowCount": 0,
        "nextSequence": 1,
        "createdBy": me["_id"],
        "archived": false,
    });
    if let Some(p) = &a.project_id {
        row["projectId"] = json!(p);
    }
    if let Some(f) = &a.folder_id {
        row["folderId"] = json!(f);
    }
    let database_id = w.insert(Table::Databases, fields(row))?;
    w.insert(
        Table::DatabaseViews,
        fields(json!({ "databaseId": database_id, "workspaceId": workspace_id, "name": "Table", "type": "table",
                       "config": {}, "order": 0 })),
    )?;
    if items.iter().any(|p| field(p, "type") == "relation" || computed(field(p, "type"))) {
        properties_for(ctx, w, me, &database_id, properties)?;
    }
    Ok(database_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    properties: Option<Value>,
}

/// TS: databases.ts:158 create
fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, project_id, folder_id, name, properties } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    if let Some(p) = &properties {
        properties_arg(p)?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    Ok(json!(create_for(ctx, w, &me, NewDatabase { name, project_id, folder_id, properties })?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseArgs {
    database_id: String,
}

/// Views shown to the member, in their order.
fn visible_views(r: &Read, database_id: &str, me: &Doc) -> AppResult<Vec<Value>> {
    let mut views: Vec<Value> = views_of(r, database_id)?.into_iter().filter(|v| visible_view(v, me)).collect();
    // Array.prototype.sort is stable, as sort_by is.
    views.sort_by(|a, b| {
        let (a, b) = (field(a, "order").as_f64().unwrap_or(f64::NAN), field(b, "order").as_f64().unwrap_or(f64::NAN));
        a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(views)
}

/// TS: databases.ts:169 get
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let DatabaseArgs { database_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    let perms = access(ctx, r, &me).at(&place_of(&database))?;
    let (visible_database, hidden) = project_database(ctx, r, &me, database.clone())?;
    let mut views = visible_views(r, &database_id, &me)?;
    for view in &mut views {
        if let Some(config) = view.get_mut("config") {
            *config = visible_relation_query(config.take(), &hidden);
        }
    }
    let reply = json!({
        "database": visible_database,
        "memberId": me["_id"],
        "views": views,
        "canEdit": perms.get(Feature::Docs) >= Level::Edit,
        "canComment": perms.get(Feature::Docs) >= Level::Comment,
    });
    shown(&me, &database, reply)
}

/// A view's rows, with their computed values and relation labels. TS: databases.ts:185 queryFor
pub(crate) fn query_for(ctx: &Ctx, r: &Read, me: &Doc, database_id: &str, request: Value) -> AppResult<Value> {
    let database = Value::Object(database_for(ctx, r, me, database_id, Level::View)?);
    let props = field(&database, "properties").clone();
    validate_config(&props, &request)?;
    let mut request = visible_relation_query(request, &restricted_relations(ctx, r, me, properties(&database))?);
    if truthy(request.get("filters")) {
        let filters = resolve_relation_filters(ctx, r, me, properties(&database), &request["filters"])?;
        request = with(&request, "filters", filters);
    }
    assert_computed_visible(ctx, r, me, &database, &computed_references(properties(&database), &request), true)?;
    let labels = sort_labels(r, me, properties(&database), &request)?;
    request = with(&request, "labels", labels);
    let mut result = database_view(r, database_id, &props, &request)?;
    let rows = list(result.get("rows")).to_vec();
    let mut rows = compute_rows(r, Some((ctx, me)), &database, &rows)?;
    relation_rows(ctx, r, me, &database, &mut rows)?;
    result["rows"] = Value::Array(rows);
    Ok(result)
}

/// `{ ...v, [key]: value }`
fn with(v: &Value, key: &str, value: Value) -> Value {
    let mut out = spread(v);
    out.insert(key.into(), value);
    Value::Object(out)
}

/// The names that choice and person sorts order by: option names, and member names in this workspace.
/// TS: databases.ts:198 sortLabels
fn sort_labels(r: &Read, me: &Doc, properties: &[Value], request: &Value) -> AppResult<Value> {
    let mut labels = Map::new();
    let mut names: Option<Value> = None;
    for sort in list(request.get("sorts")) {
        let Some(property) = properties.iter().find(|p| field(p, "id") == field(sort, "propertyId")) else { continue };
        let ty = field(property, "type").as_str().unwrap_or_default();
        let id = js_string(Some(field(property, "id")));
        if CHOICE_TYPES.contains(&ty) {
            let options: Map<String, Value> = list(property.pointer("/settings/options"))
                .iter()
                .filter_map(|o| o.get("name").map(|n| (js_string(Some(field(o, "id"))), n.clone())))
                .collect();
            labels.insert(id.clone(), Value::Object(options));
        }
        if ["person", "created_by", "edited_by"].contains(&ty) {
            if names.is_none() {
                let viewer = viewer_for(me);
                let members = r
                    .scan(Table::Members, &[("workspaceId", json!(str_of(me, "workspaceId")))], Order::Asc, None)?
                    .visible_take(&viewer, &in_workspace, 1000);
                names = Some(Value::Object(
                    members
                        .into_iter()
                        .filter_map(|m| {
                            let m = m.into_inner();
                            m.get("name").cloned().map(|n| (str_of(&m, "_id").to_owned(), n))
                        })
                        .collect(),
                ));
            }
            labels.insert(id, names.clone().unwrap_or_default());
        }
    }
    Ok(Value::Object(labels))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ViewArgs {
    database_id: String,
    request: Value,
}

/// TS: databases.ts:220 view
fn view(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ViewArgs { database_id, request } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    let result = query_for(ctx, r, &me, &database_id, request)?;
    shown(&me, &database, result)
}

/// TS: databases.ts:225 prepareView
fn prepare_view(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ViewArgs { database_id, request } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, w, &database_id, Level::View)?;
    validate_config(field(&database, "properties"), &request)?;
    if truthy(request.get("filters")) {
        resolve_relation_filters(ctx, w, &me, properties(&database), &request["filters"])?;
    }
    super::database_computed::prepare_local_computed(ctx, w, &me, &database, &request)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RowArgs {
    database_id: String,
    row_id: String,
}

/// TS: databases.ts:236 row
fn row(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let RowArgs { database_id, row_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    id_arg(&row_id, Table::DatabaseRows, "rowId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    let found = r.get(Table::DatabaseRows, &row_id)?.map(Value::Object);
    let reply = match found {
        Some(row)
            if field(&row, "databaseId") == database_id.as_str()
                && !truthy(row.get("archived"))
                && active_deletion(r, &row_id)?.is_none() =>
        {
            let mut rows = compute_rows(r, Some((ctx, &me)), &database, &[row])?;
            relation_rows(ctx, r, &me, &database, &mut rows)?;
            rows.into_iter().next().unwrap_or(Value::Null)
        }
        _ => Value::Null,
    };
    shown(&me, &database, reply)
}

/// The cells a row's automatic properties hold, from the row's own fields. TS: databases.ts:248 automaticValues
pub(crate) fn automatic_values(database: &Value, row: &Value, values: &Map<String, Value>) -> Map<String, Value> {
    let mut out = values.clone();
    for p in properties(database) {
        let ty = field(p, "type");
        if !automatic(ty) || computed(ty) {
            continue;
        }
        let value = match ty.as_str().unwrap_or_default() {
            "created_time" => row.get("_creationTime").cloned(),
            "created_by" => row.get("createdBy").cloned(),
            "edited_time" => row.get("editedAt").cloned(),
            "edited_by" => row.get("editedBy").cloned(),
            "unique_id" => {
                let prefix = p.pointer("/settings/prefix").filter(|v| !v.is_null());
                let prefix = prefix.map(|v| js_string(Some(v))).unwrap_or_default();
                let sequence = row.get("sequence").and_then(Value::as_f64).map_or("undefined".into(), number_text);
                Some(json!(format!("{prefix}{sequence}")))
            }
            _ => None,
        };
        let id = js_string(Some(field(p, "id")));
        match value {
            Some(v) => out.insert(id, v),
            // A field the row lacks is undefined, which a stored object leaves out.
            None => out.remove(&id),
        };
    }
    out
}

/// Refuses a person cell naming someone outside the workspace, and a files cell naming a file that is not an
/// attachment of the row's page. TS: databases.ts:266 references
pub(crate) fn references(
    r: &Read,
    me: &Doc,
    properties: &[Value],
    values: &Map<String, Value>,
    page_id: Option<&str>,
) -> AppResult<()> {
    for p in properties {
        let id = js_string(Some(field(p, "id")));
        let Some(Value::Array(cell)) = values.get(&id) else { continue };
        if field(p, "type") == "person" {
            for member in cell {
                let m = match member.as_str().filter(|m| is_id_of(m, Table::Members)) {
                    Some(m) => r.get(Table::Members, m)?,
                    None => None,
                };
                if !m.is_some_and(|m| !truthy(m.get("removed")) && m.get("workspaceId") == me.get("workspaceId")) {
                    return Err(fail("bad_request", "Person is outside this workspace"));
                }
            }
        }
        if field(p, "type") == "files" {
            for file in cell {
                let attachment = match file.as_str().filter(|f| is_id_of(f, Table::Storage)) {
                    Some(storage_id) => crate::access::unique(r, Table::DocMedia, &[("storageId", json!(storage_id))])?,
                    None => None,
                };
                let attached = attachment
                    .is_some_and(|a| !truthy(a.get("removedAt")) && a.get("docId").and_then(Value::as_str) == page_id);
                if !attached {
                    return Err(fail("bad_request", "Attach files to this row page first"));
                }
            }
        }
    }
    Ok(())
}

/// Work done on a row after it was created: a comment, a file on its page, or a page edit. The page's creation and
/// template content are not work. Creation undo must leave such rows alone. TS: databases.ts:298 hasLaterRowWork
pub(crate) fn has_later_row_work(r: &Read, row: &Value) -> AppResult<bool> {
    let row_id = id_of(row);
    let comments = Index::get(Table::DatabaseComments, "by_rowId")?.eq("rowId", json!(row_id));
    if first(r, &comments, Order::Asc, |_| true)?.is_some() {
        return Ok(true);
    }
    let Some(page_id) = row.get("pageId").and_then(Value::as_str) else { return Ok(false) };
    let files = Index::get(Table::DocMedia, "by_docId")?.eq("docId", json!(page_id));
    if first(r, &files, Order::Asc, |_| true)?.is_some() {
        return Ok(true);
    }
    let revisions = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", json!(page_id));
    let edit = first(r, &revisions, Order::Asc, |d| {
        !matches!(d.get("reason").and_then(Value::as_str), Some("created" | "database template"))
    })?;
    Ok(edit.is_some())
}

/// The first row of a range `keep` accepts, for a caller that has checked the database's ACL.
fn first(r: &Read, range: &IndexRange, order: Order, keep: impl Fn(&Doc) -> bool) -> AppResult<Option<Doc>> {
    Ok(r.walk(range, order, None)?
        .visible_take(&anyone(), &|_: &Viewer, d: &Doc| keep(d), 1)
        .into_iter()
        .next()
        .map(Visible::into_inner))
}

/// `.paginate({ numItems, cursor })` over an index range, as the engine pages one (runtime.ts:902 queryPage): up to
/// `n` rows, then the page, whether it is the last, and the cursor to the next one. With `filter` (a query's
/// `.filter`), only the rows it accepts count, and the engine reads the index in batches as it does: a page that
/// fills is the last only when no row at all, accepted or not, follows it in the batch that filled it.
pub(crate) fn paginate(
    r: &Read,
    range: &IndexRange,
    order: Order,
    cursor: Option<&str>,
    n: usize,
    filter: Option<&dyn Fn(&Doc) -> bool>,
) -> AppResult<(Vec<Doc>, bool, String)> {
    if cursor == Some("_end_cursor") {
        return Ok((Vec::new(), true, "_end_cursor".into()));
    }
    let mut after = match cursor {
        None | Some("") => None,
        Some(c) => Some(Cursor::decode(c).ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}")))?),
    };
    let all = |_: &Viewer, _: &Doc| true;
    let mut page = Vec::new();
    loop {
        let batch = n.saturating_sub(page.len()).max(1) * if filter.is_some() { 4 } else { 1 } + 1;
        let (docs, _) = r.walk(range, order, after.as_ref())?.visible_page(&anyone(), &all, batch);
        let docs: Vec<Doc> = docs.into_iter().map(Visible::into_inner).collect();
        for (i, d) in docs.iter().enumerate() {
            if filter.is_none_or(|keep| keep(d)) {
                page.push(d.clone());
            }
            if page.len() >= n {
                // More may follow: the cursor points at the last row read.
                let more = i < docs.len() - 1 || docs.len() == batch;
                let cursor = if more { range.index().cursor(d).encode() } else { "_end_cursor".into() };
                return Ok((page, !more, cursor));
            }
        }
        match docs.last() {
            Some(last) if docs.len() == batch => after = Some(range.index().cursor(last)),
            _ => return Ok((page, true, "_end_cursor".into())),
        }
    }
}

/// One cell's change, for its history and undo. TS: databases.ts:320 change
#[allow(clippy::too_many_arguments)]
fn change(
    w: &Write,
    me: &Doc,
    database_id: &str,
    row_id: &str,
    property_id: &str,
    before: Option<&Value>,
    after: Option<&Value>,
    batch_id: &str,
    undo_database_id: &str,
    undo: bool,
    relation_database_id: Option<&str>,
) -> AppResult<()> {
    let mut doc = json!({
        "workspaceId": me["workspaceId"],
        "databaseId": database_id,
        "rowId": row_id,
        "propertyId": property_id,
        "before": before.cloned().unwrap_or(Value::Null),
        "after": after.cloned().unwrap_or(Value::Null),
        "by": me["_id"],
        "at": js_number(now_ms()),
        "batchId": batch_id,
        "undoDatabaseId": undo_database_id,
    });
    if undo {
        doc["undo"] = json!(true);
    }
    if let Some(id) = relation_database_id {
        doc["relationDatabaseId"] = json!(id);
    }
    w.insert(Table::DatabaseChanges, fields(doc))?;
    Ok(())
}

/// What a row edit may change besides its cells.
#[derive(Clone, Copy, Default)]
pub(crate) struct RowEdit {
    pub order: Option<f64>,
    pub archived: Option<bool>,
    pub archive_children: Option<bool>,
}

/// Changes a row's cells, order or archived state, with the history of each. TS: databases.ts:346 updateFor
#[allow(clippy::too_many_arguments)]
pub(crate) fn update_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    row_id: &str,
    values: &Value,
    batch_id: &str,
    edit: RowEdit,
) -> AppResult<String> {
    let database_id = id_of(database);
    database_for(ctx, w, me, &database_id, Level::Edit)?;
    if truthy(database.get("conversion")) {
        return Err(fail("conflict", CONVERTING));
    }
    let RowEdit { mut order, archived, archive_children } = edit;
    let row = w.get(Table::DatabaseRows, row_id)?.map(Value::Object);
    let row = match row {
        Some(row)
            if field(&row, "databaseId") == database_id.as_str()
                && !(truthy(row.get("archived")) && archived != Some(false))
                && active_deletion(w, row_id)?.is_none() =>
        {
            row
        }
        _ => return Err(fail("not_found", "No such row")),
    };
    let props = properties(database);
    let before = values_of(&row);
    let resolved = resolve_relations(ctx, w, me, props, &spread(values), &before)?;
    let mut input = validate_values(field(database, "properties"), &Value::Object(resolved))?
        .as_object()
        .cloned()
        .unwrap_or_default();
    // The order the cells' changes are recorded in: the edited cells, then (as `input[p.id] = []` appends a new
    // key) the relations an archive clears, in the schema's order.
    let mut cells: Vec<String> = input.keys().cloned().collect();
    if archived == Some(true) {
        for p in props.iter().filter(|p| field(p, "type") == "relation") {
            let id = js_string(Some(field(p, "id")));
            if !cells.contains(&id) {
                cells.push(id.clone());
            }
            input.insert(id, json!([]));
        }
    }
    let page_id = row.get("pageId").and_then(Value::as_str).map(str::to_owned);
    references(w, me, props, &input, page_id.as_deref())?;
    if order.is_some_and(|o| !o.is_finite()) {
        return Err(fail("bad_request", "Invalid row order"));
    }
    if order == Some(0.0) {
        order = Some(0.0);
    }
    hierarchy_update(ctx, w, me, database, &row, order, archived, archive_children, batch_id)?;
    let current = Value::Object(database_for(ctx, w, me, &database_id, Level::Edit)?);
    let now = js_number(now_ms());
    let mut merged = before.clone();
    merged.extend(input.clone());
    let mut edited = row.clone();
    edited["editedAt"] = now.clone();
    edited["editedBy"] = me["_id"].clone();
    let next = automatic_values(database, &edited, &merged);
    for id in &cells {
        let after = &input[id];
        if !same_json(before.get(id).unwrap_or(&Value::Null), after) {
            change(
                w,
                me,
                &database_id,
                row_id,
                id,
                before.get(id),
                Some(after),
                batch_id,
                &database_id,
                false,
                history_relation_target(properties(database), id),
            )?;
        }
    }
    if let Some(order) = order {
        if Some(order) != field(&row, "order").as_f64() {
            let (was, now) = (row.get("order").cloned(), js_number(order));
            change(
                w,
                me,
                &database_id,
                row_id,
                "__order",
                was.as_ref(),
                Some(&now),
                batch_id,
                &database_id,
                false,
                None,
            )?;
        }
    }
    if let Some(archived) = archived {
        if row.get("archived") != Some(&Value::Bool(archived)) {
            let was = row.get("archived").cloned();
            change(
                w,
                me,
                &database_id,
                row_id,
                "__archived",
                was.as_ref(),
                Some(&json!(archived)),
                batch_id,
                &database_id,
                false,
                None,
            )?;
            let count = row_count(&current) + if archived { -1.0 } else { 1.0 };
            patch(w, Table::Databases, &database_id, json!({ "rowCount": js_number(count) }))?;
        }
    }
    let next = Value::Object(next);
    let mut set = json!({
        "values": next,
        "editedBy": me["_id"],
        "editedAt": now,
        "searchText": search_text(field(database, "properties"), &next)?,
    });
    if let Some(order) = order {
        set["order"] = js_number(order);
    }
    if let Some(archived) = archived {
        set["archived"] = json!(archived);
    }
    patch(w, Table::DatabaseRows, row_id, set)?;
    let after = values_of(&json!({ "values": next }));
    sync_relations(w, me, database, row_id, &before, &after, batch_id)?;
    if archived == Some(true) {
        clear_incoming(w, me, row_id, batch_id, &json!(database_id))?;
    }
    refresh_computed(w, &[row_id.to_owned()])?;
    if let Some(page_id) = page_id {
        let title = title_property(database);
        let title_id = js_string(Some(field(&title, "id")));
        let mut doc = json!({});
        if input.contains_key(&title_id) {
            doc["title"] = json!(display_value(after.get(&title_id), None));
        }
        if let Some(archived) = archived {
            doc["archived"] = json!(archived);
        }
        super::docs::patch_doc_title(w, &page_id, fields(doc))?;
    }
    Ok(row_id.to_owned())
}

/// The row's page, made empty the first time it is opened. TS: databases.ts:403 ensurePageFor
pub(crate) fn ensure_page_for(ctx: &Ctx, w: &Write, me: &Doc, database_id: &str, row_id: &str) -> AppResult<String> {
    let database = Value::Object(database_for(ctx, w, me, database_id, Level::View)?);
    let row = w.get(Table::DatabaseRows, row_id)?.map(Value::Object);
    let row = match row {
        Some(row) if !truthy(row.get("archived")) && field(&row, "databaseId") == database_id => row,
        _ => return Err(fail("not_found", "No such row")),
    };
    if let Some(page_id) = row.get("pageId").and_then(Value::as_str) {
        return Ok(page_id.to_owned());
    }
    let title = title_property(&database);
    let shown = display_value(values_of(&row).get(&js_string(Some(field(&title, "id")))), None);
    let mut doc = json!({
        "workspaceId": me["workspaceId"],
        "databaseRowId": row_id,
        "title": if shown.is_empty() { "Untitled".to_owned() } else { shown },
        "markdown": "",
        "createdBy": me["_id"],
        "updatedBy": me["_id"],
        "updatedAt": js_number(now_ms()),
        "archived": false,
    });
    for k in ["projectId", "folderId"] {
        if let Some(v) = database.get(k).filter(|v| !v.is_null()) {
            doc[k] = v.clone();
        }
    }
    let page_id = w.insert(Table::Docs, fields(doc))?;
    patch(w, Table::DatabaseRows, row_id, json!({ "pageId": page_id }))?;
    let empty = krnl_docs::document::blocks_node(&json!([]))?.to_json_string();
    super::prosemirror::initialize_document(
        ctx,
        w,
        &page_id,
        str_of(me, "_id"),
        &empty,
        "created",
        krnl_docs::revisions::RevisionKind::Created,
    )?;
    Ok(page_id)
}

/// TS: databases.ts:432 ensurePage
fn ensure_page(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RowArgs { database_id, row_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    id_arg(&row_id, Table::DatabaseRows, "rowId")?;
    let (me, _) = signed(ctx, w, &database_id, Level::View)?;
    Ok(json!(ensure_page_for(ctx, w, &me, &database_id, &row_id)?))
}

/// What `addFor` is asked to add.
#[derive(Default)]
pub(crate) struct AddRows<'a> {
    pub key_property: Option<&'a str>,
    pub batch_id: Option<String>,
    pub template: Option<&'a str>,
    /// Who the rows say made them, when not the member (a form's submitter). TS: databases.ts:445 actorId
    pub actor_id: Option<String>,
}

/// Adds rows, or with a key property updates the rows whose key matches, in one batch. TS: databases.ts:437 addFor
pub(crate) fn add_for(ctx: &Ctx, w: &Write, me: &Doc, database_id: &str, rows: &Value, a: AddRows) -> AppResult<Value> {
    let batch_id = a.batch_id.unwrap_or_else(random_uuid);
    let actor_id = a.actor_id.map_or_else(|| me["_id"].clone(), Value::String);
    let database = Value::Object(database_for(ctx, w, me, database_id, Level::Edit)?);
    if truthy(database.get("conversion")) {
        return Err(fail("conflict", CONVERTING));
    }
    let Some(rows) = rows.as_array().filter(|r| !r.is_empty() && r.len() <= 500 && js_len(&batch_id) <= 200) else {
        return Err(fail("bad_request", "Add 1–500 rows"));
    };
    let props = properties(&database);
    let props_value = field(&database, "properties").clone();
    // An empty key property is no key, as today's truthiness checks read it.
    let key_property = a.key_property.filter(|k| !k.is_empty());
    let key = key_property.and_then(|k| props.iter().find(|p| field(p, "id") == k));
    if key_property.is_some()
        && key.is_none_or(|key| {
            let ty = field(key, "type");
            automatic(ty) || ["files", "person", "multi_select", "relation"].contains(&ty.as_str().unwrap_or_default())
        })
    {
        return Err(fail("bad_request", "Invalid key property"));
    }
    // TS: databases.ts:458-464
    let preset = template_for(ctx, w, me, &database, a.template)?;
    let preset_values =
        preset.as_ref().and_then(|p| p.get("values")).filter(|v| !v.is_null()).cloned().unwrap_or(json!({}));
    let expanded = resolve_template_values(&preset_values, me, now_ms());
    let defaults =
        validate_values(&props_value, &Value::Object(preset_relations(ctx, w, me, props, &spread(&expanded))?))?;
    let defaults = defaults.as_object().cloned().unwrap_or_default();
    let mut inputs: Vec<Map<String, Value>> = Vec::new();
    for input in rows {
        let resolved = resolve_relations(ctx, w, me, props, &spread(input), &Map::new())?;
        inputs.push(validate_values(&props_value, &Value::Object(resolved))?.as_object().cloned().unwrap_or_default());
    }
    if let Some(k) = key_property {
        if inputs.iter().any(|input| input.get(k).is_none_or(Value::is_null)) {
            return Err(fail("bad_request", "Every row needs a key"));
        }
    }
    let found = match key_property {
        Some(k) => {
            let values: Vec<Value> = inputs.iter().map(|v| v.get(k).cloned().unwrap_or(Value::Null)).collect();
            let selector =
                RowSelector { row_ids: None, key_property: Some(k), key_values: Some(&values), with_archived: false };
            database_rows_for(w, database_id, &props_value, &selector)?
        }
        None => Vec::new(),
    };
    let key_of = |values: &Map<String, Value>| {
        key_property.map(|k| stable_serialize(values.get(k).unwrap_or(&Value::Null))).unwrap_or_default()
    };
    // Rows by key, including rows already staged in this batch.
    let mut by_key: HashMap<String, String> = HashMap::new();
    let mut rows_by_id: HashMap<String, Value> = HashMap::new();
    for row in found {
        let k = key_of(&values_of(&row));
        if by_key.contains_key(&k) {
            return Err(fail("conflict", "Key matches several rows"));
        }
        by_key.insert(k, id_of(&row));
        rows_by_id.insert(id_of(&row), row);
    }
    let title = title_property(&database);
    let title_id = js_string(Some(field(&title, "id")));
    // The rows to write, in the order each was first staged.
    let mut staged: Vec<String> = Vec::new();
    let mut fresh: Vec<String> = Vec::new();
    let mut changes: Vec<Value> = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    let mut originals: HashMap<String, Map<String, Value>> = HashMap::new();
    let shared = w.sync_capture_device_v2()?.is_some();
    let batch_time = now_ms();
    let now = js_number(batch_time);
    let row_count = row_count(&database);
    let next_sequence = field(&database, "nextSequence").as_f64().unwrap_or(0.0);
    let preset_page = preset.as_ref().and_then(|p| p.get("pageId")).and_then(Value::as_str).map(str::to_owned);
    for (i, raw) in inputs.into_iter().enumerate() {
        let mut input = raw;
        let k = key_of(&input);
        let existing = key_property.and_then(|_| by_key.get(&k).cloned());
        let mut row = match existing {
            Some(id) => rows_by_id[&id].clone(),
            None => {
                let mut with_defaults = defaults.clone();
                with_defaults.extend(input);
                input = with_defaults;
                if row_count + fresh.len() as f64 >= 50_000.0 {
                    return Err(fail("bad_request", "Database row limit reached"));
                }
                if input.get(&title_id).is_none_or(Value::is_null) {
                    input.insert(title_id.clone(), json!("Untitled"));
                }
                validate_cell(&title, &input[&title_id])?;
                let sequence = next_sequence + fresh.len() as f64;
                let mut row = json!({
                    "workspaceId": me["workspaceId"],
                    "databaseId": database_id,
                    "values": {},
                    "order": js_number(sequence * 1024.0),
                    "sequence": js_number(sequence),
                    "createdBy": actor_id,
                    "editedBy": actor_id,
                    "editedAt": now,
                    "archived": false,
                    "searchText": "",
                });
                // Shared rows need a native origin. Allocate it inside this write so a later
                // validation failure rolls back the row and its captured mutation together.
                let id = if shared {
                    let id = w.insert(Table::DatabaseRows, fields(row))?;
                    row = Value::Object(w.get(Table::DatabaseRows, &id)?.expect("just inserted a row"));
                    id
                } else {
                    let id = krnl_core::new_id(Table::DatabaseRows);
                    row["_id"] = json!(id);
                    // TS: hub/convex/databases.ts:502
                    row["_creationTime"] = js_number(batch_time + i as f64 / 1000.0);
                    id
                };
                fresh.push(id.clone());
                changes.push(json!({
                    "workspaceId": me["workspaceId"], "databaseId": database_id, "rowId": id, "propertyId": "__created",
                    "kind": "created", "before": null, "after": true, "by": actor_id, "at": now, "batchId": batch_id,
                    "undoDatabaseId": database_id,
                }));
                row
            }
        };
        let id = id_of(&row);
        let is_fresh = fresh.contains(&id);
        originals.entry(id.clone()).or_insert_with(|| values_of(&row));
        let page =
            if is_fresh { preset_page.clone() } else { row.get("pageId").and_then(Value::as_str).map(str::to_owned) };
        references(w, me, props, &input, page.as_deref())?;
        let had = values_of(&row);
        for (pid, after) in &input {
            if !is_fresh && stable_serialize(had.get(pid).unwrap_or(&Value::Null)) != stable_serialize(after) {
                let mut change = json!({
                    "workspaceId": me["workspaceId"], "databaseId": database_id, "rowId": id, "propertyId": pid,
                    "before": had.get(pid).cloned().unwrap_or(Value::Null), "after": after, "by": actor_id, "at": now,
                    "batchId": batch_id, "undoDatabaseId": database_id,
                });
                if let Some(target) = history_relation_target(props, pid) {
                    change["relationDatabaseId"] = json!(target);
                }
                changes.push(change);
            }
        }
        let mut merged = had.clone();
        merged.extend(input.clone());
        row["editedBy"] = actor_id.clone();
        row["editedAt"] = now.clone();
        let full = Value::Object(automatic_values(&database, &row, &merged));
        row["searchText"] = json!(search_text(&props_value, &full)?);
        row["values"] = full;
        if !staged.contains(&id) {
            staged.push(id.clone());
        }
        if key_property.is_some() {
            by_key.insert(k, id.clone());
        }
        if let Some(page_id) = row.get("pageId").and_then(Value::as_str).filter(|_| input.contains_key(&title_id)) {
            let shown = display_value(values_of(&row).get(&title_id), None);
            super::docs::patch_doc_title(w, page_id, fields(json!({ "title": shown })))?;
        }
        rows_by_id.insert(id.clone(), row);
        ids.push(id);
    }
    // TS: hub/convex/databases.ts:554-557. Standalone rows keep their staged creation times.
    if !shared {
        for id in &fresh {
            let row = rows_by_id[id].as_object().expect("a staged row");
            let created = row["_creationTime"].as_f64().expect("a staged creation time");
            w.insert_moved(Table::DatabaseRows, id, created, row.clone())?;
        }
    }
    let replacements: Vec<Doc> = staged
        .iter()
        .filter(|id| shared || !fresh.contains(id))
        .map(|id| rows_by_id[id].as_object().cloned().unwrap_or_default())
        .collect();
    replace_documents(w, Table::DatabaseRows, &replacements)?;
    for id in &staged {
        let row = &rows_by_id[id];
        let empty = Map::new();
        let before = originals.get(id).unwrap_or(&empty);
        sync_relations(w, me, &database, id, before, &values_of(row), &batch_id)?;
    }
    patch(
        w,
        Table::Databases,
        database_id,
        json!({ "rowCount": js_number(row_count + fresh.len() as f64),
                "nextSequence": js_number(next_sequence + fresh.len() as f64) }),
    )?;
    // TS: databases.ts:570-577
    if let Some(source) = &preset_page {
        for id in &fresh {
            let copied = copy_template_page(ctx, w, me, database_id, id, source)?;
            let row = w.get(Table::DatabaseRows, id)?.expect("new row");
            let values = copy_file_values(props, &row["values"], &copied);
            patch(w, Table::DatabaseRows, id, json!({ "values": values }))?;
        }
    }
    for c in changes {
        w.insert(Table::DatabaseChanges, fields(c))?;
    }
    if preset_page.is_none() && !props.iter().any(|p| field(p, "type") == "relation") {
        let mut inserted = Vec::new();
        for id in &fresh {
            if let Some(row) = w.get(Table::DatabaseRows, id)? {
                inserted.push(Value::Object(row));
            }
        }
        refresh_inserted_computed(w, &database, &inserted)?;
        let existing: Vec<String> = staged.iter().filter(|id| !fresh.contains(id)).cloned().collect();
        if !existing.is_empty() {
            refresh_computed(w, &existing)?;
        }
    } else {
        refresh_computed(w, &staged)?;
    }
    let added = fresh.len();
    Ok(json!({
        "ids": ids,
        "batchId": batch_id,
        "added": added,
        "updated": rows.len() - added,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RowsAddArgs {
    database_id: String,
    rows: Vec<Value>,
    #[serde(default, deserialize_with = "optional")]
    key_property: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    template: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    batch_id: Option<String>,
}

/// TS: databases.ts:593 rowsAdd
fn rows_add(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RowsAddArgs { database_id, rows, key_property, template, batch_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, _) = signed(ctx, w, &database_id, Level::Edit)?;
    let a = AddRows { key_property: key_property.as_deref(), batch_id, template: template.as_deref(), actor_id: None };
    add_for(ctx, w, &me, &database_id, &Value::Array(rows), a)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditArg {
    row_id: String,
    values: Value,
    #[serde(default, deserialize_with = "optional")]
    order: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    archived: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    archive_children: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RowsUpdateArgs {
    database_id: String,
    edits: Vec<EditArg>,
    #[serde(default, deserialize_with = "optional")]
    batch_id: Option<String>,
}

/// TS: databases.ts:613 rowsUpdate
fn rows_update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RowsUpdateArgs { database_id, edits, batch_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    for edit in &edits {
        id_arg(&edit.row_id, Table::DatabaseRows, "rowId")?;
    }
    let (me, _) = signed(ctx, w, &database_id, Level::Edit)?;
    if edits.len() > 500 {
        return Err(fail("bad_request", "Update at most 500 rows"));
    }
    let batch_id = batch_id.unwrap_or_else(random_uuid);
    for edit in edits {
        let database = Value::Object(database_for(ctx, w, &me, &database_id, Level::Edit)?);
        let how = RowEdit { order: edit.order, archived: edit.archived, archive_children: edit.archive_children };
        update_for(ctx, w, &me, &database, &edit.row_id, &edit.values, &batch_id, how)?;
    }
    // TS: hub/convex/databases.ts:1410 batchRecorded
    let range = Index::get(Table::DatabaseChanges, "by_undoDatabaseId_and_batchId")?
        .eq("undoDatabaseId", json!(database_id))
        .eq("batchId", json!(batch_id));
    let changed = first(w, &range, Order::Asc, |change| {
        ["pending", "derived", "undo"].iter().all(|flag| change.get(*flag) != Some(&Value::Bool(true)))
            && !change.contains_key("undoneBy")
    })?
    .is_some();
    Ok(json!({ "batchId": batch_id, "changed": changed }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppendFilesArgs {
    database_id: String,
    row_id: String,
    property_id: String,
    storage_ids: Vec<String>,
    #[serde(default, deserialize_with = "optional")]
    batch_id: Option<String>,
}

/// Adds uploaded files to a files property. The current list is read inside this mutation, so uploads that finish
/// at the same time each keep their own addition, where a client-side list would drop one. TS: databases.ts:651
fn append_files(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: AppendFilesArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.row_id, Table::DatabaseRows, "rowId")?;
    let (me, database) = signed(ctx, w, &a.database_id, Level::Edit)?;
    append_files_for(ctx, w, &me, &database, &a.row_id, &a.property_id, &a.storage_ids, a.batch_id)
}

/// Needs edit access, which the caller has checked. Each file must be an attachment of the row's page.
/// TS: databases.ts:666 appendFilesFor
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_files_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    row_id: &str,
    property_id: &str,
    storage_ids: &[String],
    batch_id: Option<String>,
) -> AppResult<Value> {
    let property = properties(database).iter().find(|p| field(p, "id") == property_id);
    if !property.is_some_and(|p| field(p, "type") == "files") {
        return Err(fail("bad_request", "Choose a files property"));
    }
    if storage_ids.is_empty() || storage_ids.len() > 200 || storage_ids.iter().any(String::is_empty) {
        return Err(fail("bad_request", "Add 1–200 files"));
    }
    let row = w.get(Table::DatabaseRows, row_id)?.map(Value::Object);
    let row = match row {
        Some(row) if field(&row, "databaseId") == field(database, "_id") && !truthy(row.get("archived")) => row,
        _ => return Err(fail("not_found", "No such row")),
    };
    let current: Vec<Value> = list(values_of(&row).get(property_id)).to_vec();
    let mut added: Vec<Value> = Vec::new();
    for (i, id) in storage_ids.iter().enumerate() {
        let id = json!(id);
        if !current.contains(&id) && storage_ids.iter().position(|s| *s == id) == Some(i) {
            added.push(id);
        }
    }
    let batch_id = batch_id.unwrap_or_else(random_uuid);
    if !added.is_empty() {
        let mut files = current;
        files.extend(added);
        let mut values = Map::new();
        values.insert(property_id.to_owned(), Value::Array(files));
        update_for(ctx, w, me, database, row_id, &Value::Object(values), &batch_id, RowEdit::default())?;
    }
    Ok(json!({ "batchId": batch_id }))
}

const VIEW_TYPES: &[&str] = &["table", "board", "list", "gallery", "calendar", "timeline"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveViewArgs {
    database_id: String,
    #[serde(default, deserialize_with = "optional")]
    view_id: Option<String>,
    name: String,
    r#type: String,
    config: Value,
    #[serde(default, deserialize_with = "optional")]
    visibility: Option<String>,
}

/// A view to make or change. TS: databases.ts:707 saveViewFor's `a`
pub(crate) struct ViewInput {
    pub view_id: Option<String>,
    pub name: String,
    pub r#type: String,
    pub config: Value,
    pub visibility: Option<String>,
}

/// TS: databases.ts:691 saveView
fn save_view(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SaveViewArgs { database_id, view_id, name, r#type, config, visibility } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    if let Some(v) = &view_id {
        id_arg(v, Table::DatabaseViews, "viewId")?;
    }
    if !VIEW_TYPES.contains(&r#type.as_str()) {
        return Err(AppError::BadArgs(format!("type must be a view type, not {type:?}")));
    }
    if visibility.as_deref().is_some_and(|v| v != "shared" && v != "personal") {
        return Err(AppError::BadArgs("visibility must be shared or personal".into()));
    }
    let (me, database) = signed(ctx, w, &database_id, Level::View)?;
    let id = save_view_for(ctx, w, &me, &database, ViewInput { view_id, name, r#type, config, visibility })?;
    Ok(json!(id))
}

/// Makes or changes a view. Anyone who can see the database keeps personal views; shared ones need edit access.
/// TS: databases.ts:707 saveViewFor
pub(crate) fn save_view_for(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, a: ViewInput) -> AppResult<String> {
    let database_id = id_of(database);
    let props = field(database, "properties").clone();
    validate_config(&props, &a.config)?;
    let mut config = a.config;
    if truthy(config.get("filters")) {
        let filters = resolve_relation_filters(ctx, w, me, properties(database), &config["filters"])?;
        config = with(&config, "filters", filters);
    }
    let views = views_of(w, &database_id)?;
    let place = place_of(database);
    let references = computed_references(properties(database), &config);
    if let Some(view_id) = a.view_id {
        let Some(existing) = views.iter().find(|v| field(v, "_id") == view_id.as_str() && visible_view(v, me)) else {
            return Err(fail("not_found", "No such view"));
        };
        let visibility = a
            .visibility
            .or_else(|| existing.get("visibility").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| "shared".into());
        if field(existing, "visibility") != "personal" || visibility != "personal" {
            assert_can_at(ctx, w, me, &place, Feature::Docs, Level::Edit, "shared view")?;
        }
        assert_computed_visible(ctx, w, me, database, &references, false)?;
        store_computed(w, database, &references)?;
        let update = json!({
            "name": js_slice(&a.name, 100),
            "type": a.r#type,
            "config": config,
            "visibility": visibility,
            "createdBy": existing.get("createdBy").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| me["_id"].clone()),
        });
        let view_id = if (field(existing, "visibility") == "personal") != (visibility == "personal")
            && w.sync_capture_device_v2()?.is_some()
        {
            let mut replacement = w.get(Table::DatabaseViews, &view_id)?.expect("database view was read above");
            let mut aliases =
                replacement.remove(VIEW_ALIASES).and_then(|saved| saved.as_array().cloned()).unwrap_or_default();
            aliases.push(json!(super::keys::sha256(&view_id)));
            replacement.insert(VIEW_ALIASES.into(), Value::Array(aliases));
            replacement.remove("_id");
            replacement.remove("_creationTime");
            replacement.extend(fields(update));
            if visibility == "personal" {
                replacement.insert("createdBy".into(), me["_id"].clone());
            }
            let replacement = w.insert(Table::DatabaseViews, replacement)?;
            w.delete(Table::DatabaseViews, &view_id)?;
            replacement
        } else {
            patch(w, Table::DatabaseViews, &view_id, update)?;
            view_id
        };
        sync_stored_computed(w, &database_id)?;
        return Ok(view_id);
    }
    let visibility = a.visibility.unwrap_or_else(|| "shared".into());
    if visibility == "shared" {
        assert_can_at(ctx, w, me, &place, Feature::Docs, Level::Edit, "shared view")?;
    }
    if views.len() >= MAX_VIEWS {
        return Err(fail("bad_request", &format!("Use at most {MAX_VIEWS} views")));
    }
    assert_computed_visible(ctx, w, me, database, &references, false)?;
    store_computed(w, database, &references)?;
    let name = js_slice(&a.name, 100);
    Ok(w.insert(
        Table::DatabaseViews,
        fields(json!({
            "databaseId": database_id,
            "workspaceId": database["workspaceId"],
            "name": if name.is_empty() { a.r#type.as_str() } else { name },
            "type": a.r#type,
            "config": config,
            "visibility": visibility,
            "createdBy": me["_id"],
            "order": views.len(),
        })),
    )?)
}

/// The option ids that a schema change removes, by property. TS: databases.ts:759 removedOptions
fn removed_options(before: &[Value], after: &[Value]) -> Vec<(String, HashSet<String>)> {
    let ids = |p: &Value| -> Vec<Value> {
        list(p.pointer("/settings/options")).iter().map(|o| field(o, "id").clone()).collect()
    };
    let mut removed = Vec::new();
    for p in after {
        let Some(old) = before.iter().find(|q| field(q, "id") == field(p, "id")) else { continue };
        if field(old, "type") != field(p, "type")
            || !CHOICE_TYPES.contains(&field(p, "type").as_str().unwrap_or_default())
        {
            continue;
        }
        let kept = ids(p);
        let gone: HashSet<String> =
            ids(old).into_iter().filter(|id| !kept.contains(id)).map(|id| js_string(Some(&id))).collect();
        if !gone.is_empty() {
            removed.retain(|(id, _): &(String, HashSet<String>)| *id != js_string(Some(field(p, "id"))));
            removed.push((js_string(Some(field(p, "id"))), gone));
        }
    }
    removed
}

/// Automatic properties that existing rows do not carry yet: new ones, and Unique ID after its prefix changed.
/// TS: databases.ts:771 automaticToFill
fn automatic_to_fill(before: &[Value], after: &[Value]) -> Vec<String> {
    let prefix = |p: &Value| p.pointer("/settings/prefix").filter(|v| !v.is_null()).map(|v| js_string(Some(v)));
    let mut out: Vec<String> = Vec::new();
    for p in after.iter().filter(|p| automatic(field(p, "type")) && !computed(field(p, "type"))) {
        let old = before.iter().find(|q| field(q, "id") == field(p, "id"));
        let fill = match old {
            None => true,
            Some(old) => {
                field(p, "type") == "unique_id" && prefix(old).unwrap_or_default() != prefix(p).unwrap_or_default()
            }
        };
        let id = js_string(Some(field(p, "id")));
        if fill && !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// Brings every row in line with a schema change inside this mutation, a page of 100 rows at a time, as stored
/// formulas are refreshed. Removed option ids leave their cells, and a multi-select keeps its other options.
/// Automatic values that are new, or whose Unique ID prefix changed, come from row metadata. Rows that already
/// match are not written. TS: databases.ts:788 migrateRows
fn migrate_rows(
    w: &Write,
    database: &Value,
    removed: &[(String, HashSet<String>)],
    filled: &[String],
    deleted: &[String],
) -> AppResult<()> {
    let props = field(database, "properties").clone();
    each_row_page(w, &id_of(database), |rows| {
        let mut changed: Vec<Doc> = Vec::new();
        for row in rows {
            let mut values = values_of(&row);
            // A deleted property takes its values with it, so they leave search and export too.
            for id in deleted {
                values.remove(id);
            }
            for (id, gone) in removed {
                let cell = values.get(id).cloned();
                match cell {
                    Some(Value::Array(items)) => {
                        let kept = items.into_iter().filter(|o| !gone.contains(&js_string(Some(o)))).collect();
                        values.insert(id.clone(), Value::Array(kept));
                    }
                    Some(Value::String(s)) if gone.contains(&s) => {
                        values.insert(id.clone(), Value::Null);
                    }
                    _ => {}
                }
            }
            if !filled.is_empty() {
                let fresh = automatic_values(database, &row, &values);
                for id in filled {
                    match fresh.get(id) {
                        Some(v) => values.insert(id.clone(), v.clone()),
                        None => values.remove(id),
                    };
                }
            }
            let values = Value::Object(values);
            if stable_serialize(&values) != stable_serialize(field(&row, "values")) {
                let mut next = row.as_object().cloned().unwrap_or_default();
                next.insert("searchText".into(), json!(search_text(&props, &values)?));
                next.insert("values".into(), values);
                changed.push(next);
            }
        }
        replace_documents(w, Table::DatabaseRows, &changed)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OptionUsageArgs {
    database_id: String,
    property_id: String,
}

/// How many rows hold each option of a select, status or multi-select property, for the property editor.
/// TS: databases.ts:824 optionUsage
fn option_usage(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let OptionUsageArgs { database_id, property_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::Edit)?;
    let property = properties(&database).iter().find(|p| field(p, "id") == property_id.as_str());
    let Some(property) = property.filter(|p| CHOICE_TYPES.contains(&field(p, "type").as_str().unwrap_or_default()))
    else {
        return Err(fail("bad_request", "Choose a select, status or multi-select property"));
    };
    let usage = database_option_usage(r, &database_id, &property_id, field(property, "type") == "multi_select")?;
    shown(&me, &database, Value::Object(usage))
}

/// Saves a database's properties: their names, settings, order, new ones and removed ones, but not a change of
/// type, which converts through `convert_property`. TS: databases.ts:835 propertiesFor
pub(crate) fn properties_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database_id: &str,
    mut properties: Value,
) -> AppResult<()> {
    let database = Value::Object(database_for(ctx, w, me, database_id, Level::Edit)?);
    let before = super::database_computed::properties(&database).to_vec();
    let hidden = restricted_relations(ctx, w, me, &before)?;
    if let Some(next) = properties.as_array_mut() {
        let shown = relation_properties(&before, &hidden);
        for p in next {
            let id = field(p, "id").as_str().unwrap_or_default();
            if !hidden.contains(id)
                || field(p, "type") != "relation"
                || p.pointer("/settings/relation/databaseId") != Some(&json!(""))
            {
                continue;
            }
            if let Some(old) = before.iter().find(|prop| prop["id"] == id) {
                if shown.iter().find(|prop| prop["id"] == id).is_some_and(|prop| prop["name"] == p["name"]) {
                    p["name"] = old["name"].clone();
                }
                p["settings"]["relation"] = old["settings"]["relation"].clone();
            }
        }
    }
    validate_properties(&properties, Some(field(&database, "properties")))?;
    let next = list(Some(&properties)).to_vec();
    let kept = |p: &Value, same_type: bool| {
        next.iter().any(|n| field(n, "id") == field(p, "id") && (!same_type || field(n, "type") == "title"))
    };
    if before.iter().any(|p| field(p, "type") == "title" && !kept(p, true)) {
        return Err(fail("bad_request", "Keep the title property"));
    }
    if truthy(database.get("conversion")) {
        return Err(fail("conflict", "A property is being converted"));
    }
    if before
        .iter()
        .any(|p| next.iter().any(|n| field(n, "id") == field(p, "id") && field(n, "type") != field(p, "type")))
    {
        return Err(fail("bad_request", "Convert existing properties through the conversion path"));
    }
    let properties = remove_relations(ctx, w, me, &database, &properties)?;
    let properties = prepare_relations(ctx, w, me, &database, &properties)?;
    // validateComputed binds each name a formula uses to its property's id, in the properties themselves.
    let mut checked = database.clone();
    checked["properties"] = properties;
    validate_computed(ctx, w, me, &mut checked)?;
    let properties = checked["properties"].clone();
    let after = list(Some(&properties)).to_vec();
    sync_views(w, database_id, &properties)?;
    prune_presets(w, me, database_id, &properties)?;
    let removed = removed_options(&before, &after);
    let filled = automatic_to_fill(&before, &after);
    let mut deleted: Vec<String> = before
        .iter()
        .filter(|p| !after.iter().any(|n| field(n, "id") == field(p, "id")))
        .map(|p| js_string(Some(field(p, "id"))))
        .collect();
    patch(
        w,
        Table::Databases,
        database_id,
        json!({ "properties": properties, "computedRelations": computed_relations(&after)? }),
    )?;
    if w.sync_capture_device_v2()?.is_some() {
        let local = before
            .iter()
            .filter(|p| computed(field(p, "type")))
            .filter_map(|p| field(p, "id").as_str())
            .filter(|id| deleted.iter().any(|gone| gone == id))
            .collect::<Vec<_>>();
        if !local.is_empty() {
            w.project_locally(|w| Ok(super::database_runtime::clear_database_computed(w, database_id, &local)?))?;
            deleted.retain(|id| !local.contains(&id.as_str()));
        }
    }
    if !removed.is_empty() || !filled.is_empty() || !deleted.is_empty() {
        let mut migrated = database.clone();
        migrated["properties"] = properties.clone();
        migrate_rows(w, &migrated, &removed, &filled, &deleted)?;
    }
    sync_stored_computed(w, database_id)?;
    // A save that changes nothing (Save on an unchanged formula) is how a person asks for its values again.
    let resaved = stable_serialize(field(&database, "properties")) == stable_serialize(&properties);
    if resaved || computed_inputs_changed(&before, &after) {
        refresh_database_computed(w, database_id)?;
    }
    Ok(())
}

/// Whether a schema save can change a formula or rollup result, so its rows need computing again. Pinning, hiding,
/// colours and number formats cannot, and saving them must not walk every row. TS: databases.ts:873
fn computed_inputs_changed(before: &[Value], after: &[Value]) -> bool {
    if !before.iter().chain(after).any(|p| computed(field(p, "type"))) {
        return false;
    }
    let reads = |p: &Value| {
        if computed(field(p, "type")) || field(p, "type") == "relation" {
            return stable_serialize(p);
        }
        let mut o = json!({ "id": field(p, "id"), "name": field(p, "name"), "type": field(p, "type") });
        if let Some(options) = p.pointer("/settings/options").and_then(Value::as_array) {
            o["options"] = options.iter().map(|o| json!([field(o, "id"), field(o, "name")])).collect();
        }
        stable_serialize(&o)
    };
    // Array.prototype.sort orders strings by their UTF-16 units.
    let sorted = |ps: &[Value]| {
        let mut out: Vec<String> = ps.iter().map(reads).collect();
        out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        out
    };
    sorted(before) != sorted(after)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PropertiesArgs {
    database_id: String,
    properties: Value,
}

/// TS: databases.ts:881 properties
fn save_properties(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let PropertiesArgs { database_id, properties } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    properties_arg(&properties)?;
    let (me, _) = signed(ctx, w, &database_id, Level::Edit)?;
    properties_for(ctx, w, &me, &database_id, properties)?;
    Ok(Value::Null)
}

/// TS: databases.ts:887 syncViews
fn sync_views(w: &Write, database_id: &str, properties: &Value) -> AppResult<()> {
    for view in views_of(w, database_id)? {
        let config = clean_config(properties, field(&view, "config"))?;
        patch(w, Table::DatabaseViews, &id_of(&view), json!({ "config": config }))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConvertArgs {
    database_id: String,
    property: Value,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
    batch_id: String,
}

/// TS: databases.ts:892 convertProperty
fn convert_property(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ConvertArgs { database_id, property, cursor, batch_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    property_arg(&property)?;
    let (me, database) = signed(ctx, w, &database_id, Level::Edit)?;
    convert_property_for(ctx, w, &me, &database, property, cursor, &batch_id)
}

/// Converts the next hundred rows of a property to its new type. The database stays locked to other property changes
/// until the last page, or until the conversion is cancelled. Needs edit access, which the caller has checked.
/// TS: databases.ts:907 convertPropertyFor
pub(crate) fn convert_property_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    property: Value,
    cursor: Option<String>,
    batch_id: &str,
) -> AppResult<Value> {
    let database_id = id_of(database);
    let props = properties(database);
    let at = props.iter().position(|p| field(p, "id") == field(&property, "id"));
    let Some(at) = at.filter(|i| {
        let old = field(&props[*i], "type");
        old != "title" && old != "relation" && field(&property, "type") != "relation"
    }) else {
        return Err(fail("bad_request", "Cannot convert this property"));
    };
    let old = props[at].clone();
    let old_id = js_string(Some(field(&old, "id")));
    let mut next: Vec<Value> = props.to_vec();
    next[at] = property;
    validate_properties(&Value::Array(next.clone()), Some(field(database, "properties")))?;
    // validateComputed binds a formula's names in the property itself, which the conversion then carries.
    let mut checked = database.clone();
    checked["properties"] = Value::Array(next);
    validate_computed(ctx, w, me, &mut checked)?;
    let next_properties = checked["properties"].clone();
    let property = next_properties[at].clone();
    if let Some(conversion) = database.get("conversion").filter(|c| truthy(Some(c))) {
        let cursor_now = cursor.as_ref().map_or(Value::Null, |c| json!(c));
        if field(conversion, "batchId") != batch_id
            || *field(conversion, "cursor") != cursor_now
            || stable_serialize(field(conversion, "target")) != stable_serialize(&property)
        {
            return Err(fail("conflict", "Another conversion is in progress"));
        }
    } else if cursor.as_deref().is_some_and(|c| !c.is_empty()) {
        return Err(fail("conflict", "Conversion has not started"));
    }
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(database_id));
    let (page, is_done, continue_cursor) = paginate(w, &range, Order::Asc, cursor.as_deref(), 100, None)?;
    let page: Vec<Value> = page.into_iter().map(Value::Object).collect();
    let converted =
        if computed(field(&old, "type")) { compute_rows(w, Some((ctx, me)), database, &page)? } else { page.clone() };
    let mut cleared = 0;
    let mut changes: Vec<Value> = Vec::new();
    let mut rows: Vec<Doc> = Vec::new();
    let single = json!({ "properties": [property] });
    for row in &converted {
        let before = values_of(row).get(&old_id).cloned().unwrap_or(Value::Null);
        let mut after = Value::Null;
        if computed(field(&property, "type")) {
            after = Value::Null;
        } else if automatic(field(&property, "type")) {
            after = automatic_values(&single, row, &Map::new()).get(&old_id).cloned().unwrap_or(Value::Null);
        } else if !before.is_null() {
            let parsed = parse_cell(&display_value(Some(&before), Some(&old)), &property, &json!({}))
                .map_err(super::database_computed::thrown)
                .and_then(|v| validate_cell(&property, &v));
            match parsed {
                Ok(v) => after = v,
                Err(_) => cleared += 1,
            }
            // A converted person or file must pass the checks an ordinary write makes, or it is cleared.
            if !after.is_null() {
                let mut one = Map::new();
                one.insert(old_id.clone(), after.clone());
                let page_id = row.get("pageId").and_then(Value::as_str);
                match references(w, me, std::slice::from_ref(&property), &one, page_id) {
                    Ok(()) => {}
                    // Only a validation failure clears a value; any other fault must not drop data silently.
                    Err(AppError::App { .. }) => {
                        after = Value::Null;
                        cleared += 1;
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        let mut values = values_of(row);
        values.insert(old_id.clone(), after.clone());
        let original = page.iter().find(|o| field(o, "_id") == field(row, "_id")).cloned().unwrap_or(Value::Null);
        let mut staged = original.as_object().cloned().unwrap_or_default();
        staged.insert(
            "pendingConversion".into(),
            json!({
                "propertyId": old_id,
                "batchId": batch_id,
                "value": after,
                "searchText": search_text(&next_properties, &Value::Object(values))?,
            }),
        );
        rows.push(staged);
        changes.push(json!({
            "workspaceId": me["workspaceId"], "databaseId": database_id, "rowId": row["_id"], "propertyId": old_id,
            "before": before, "after": after, "by": me["_id"], "at": js_number(now_ms()), "batchId": batch_id,
            "pending": true,
        }));
    }
    replace_documents(w, Table::DatabaseRows, &rows)?;
    for c in changes {
        w.insert(Table::DatabaseChanges, fields(c))?;
    }
    if is_done {
        finish_property_conversion(w, &database_id, batch_id, &old_id, str_of(me, "_id"), &next_properties)?;
        sync_views(w, &database_id, &next_properties)?;
        prune_presets(w, me, &database_id, &next_properties)?;
        let after = list(Some(&next_properties)).to_vec();
        patch(
            w,
            Table::Databases,
            &database_id,
            json!({ "properties": next_properties, "computedRelations": computed_relations(&after)?, "conversion": null }),
        )?;
        if computed(field(&property, "type")) {
            let id = js_string(Some(field(&property, "id")));
            super::database_runtime::clear_database_computed(w, &database_id, &[id.as_str()])?;
        }
        sync_stored_computed(w, &database_id)?;
        refresh_database_computed(w, &database_id)?;
    } else {
        patch(
            w,
            Table::Databases,
            &database_id,
            json!({ "conversion": { "propertyId": old_id, "target": property, "batchId": batch_id,
                                     "cursor": continue_cursor } }),
        )?;
    }
    Ok(json!({ "cursor": if is_done { Value::Null } else { json!(continue_cursor) }, "cleared": cleared }))
}

/// Stops a paused or failing conversion. The property keeps its old type and every value, and the database unlocks
/// at once. The values staged for the conversion are cleared in the background. TS: databases.ts:1012
fn cancel_conversion(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DatabaseArgs { database_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (_, database) = signed(ctx, w, &database_id, Level::Edit)?;
    cancel_conversion_for(w, &database)?;
    Ok(Value::Null)
}

/// TS: databases.ts:1021 cancelConversionFor
pub(crate) fn cancel_conversion_for(w: &Write, database: &Value) -> AppResult<()> {
    let Some(conversion) = database.get("conversion").filter(|c| truthy(Some(c))) else { return Ok(()) };
    let database_id = id_of(database);
    patch(w, Table::Databases, &database_id, json!({ "conversion": null }))?;
    crate::scheduler::run_after(
        w,
        0.0,
        "databases:discardConversion",
        json!({ "databaseId": database_id, "batchId": field(conversion, "batchId") }),
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscardArgs {
    database_id: String,
    batch_id: String,
    #[serde(default, deserialize_with = "optional")]
    rows: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

/// Clears what a cancelled conversion staged, a page at a time: first its pending changes, then its rows.
/// TS: databases.ts:1030 discardConversion
fn discard_conversion(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let DiscardArgs { database_id, batch_id, rows, cursor } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let next = |rows: bool, cursor: &str| {
        crate::scheduler::run_after(
            w,
            0.0,
            "databases:discardConversion",
            json!({ "databaseId": database_id, "batchId": batch_id, "rows": rows, "cursor": cursor }),
        )
        .map(|_| ())
    };
    if !rows.unwrap_or(false) {
        let range = Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
            .eq("databaseId", json!(database_id))
            .eq("batchId", json!(batch_id));
        let (changes, done, continue_cursor) = paginate(w, &range, Order::Asc, cursor.as_deref(), 200, None)?;
        for change in changes {
            if truthy(change.get("pending")) {
                w.delete(Table::DatabaseChanges, str_of(&change, "_id"))?;
            }
        }
        if done {
            crate::scheduler::run_after(
                w,
                0.0,
                "databases:discardConversion",
                json!({ "databaseId": database_id, "batchId": batch_id, "rows": true }),
            )?;
        } else {
            next(false, &continue_cursor)?;
        }
        return Ok(Value::Null);
    }
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(database_id));
    let (page, done, continue_cursor) = paginate(w, &range, Order::Asc, cursor.as_deref(), 200, None)?;
    let staged: Vec<Doc> = page
        .into_iter()
        .filter(|row| {
            row.get("pendingConversion").and_then(|p| p.get("batchId")).and_then(Value::as_str) == Some(&batch_id)
        })
        .map(|mut row| {
            row.remove("pendingConversion");
            row
        })
        .collect();
    replace_documents(w, Table::DatabaseRows, &staged)?;
    if !done {
        next(true, &continue_cursor)?;
    }
    Ok(Value::Null)
}

fn retire_clock_refresh(w: &Write, id: &str) -> AppResult<()> {
    w.project_locally(|w| {
        w.conn().execute("update databaseRefreshLocal set due = null, after = null where databaseId = ?1", [id])?;
        w.conn().execute("delete from databaseRefreshCursorLocal where databaseId = ?1", [id])?;
        patch(w, Table::Databases, id, json!({ "timeRefreshAt": null }))?;
        Ok(())
    })?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RefreshArgs {
    database_id: String,
    at: f64,
    #[serde(default, deserialize_with = "optional")]
    generation: Option<i64>,
    #[serde(default, deserialize_with = "optional")]
    after: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    after_id: Option<String>,
}

fn clock_cursor_id(r: &Read, database: &str, generation: i64) -> anyhow::Result<Option<String>> {
    use krnl_store::rusqlite::OptionalExtension;
    Ok(r.conn()
        .query_row(
            "select rowId from databaseRefreshCursorLocal where databaseId = ?1 and generation = ?2",
            (database, generation),
            |row| row.get(0),
        )
        .optional()?)
}

/// Recover a committed clock marker if its job was lost or stopped. The move-in
/// cron calls this at startup and after the scheduler has processed due work.
pub(super) fn recover_clock_jobs(w: &Write) -> AppResult<bool> {
    let missing = {
        let mut scan = w
            .conn()
            .prepare_cached(
                "select m.databaseId, m.generation, m.due, m.after, c.rowId
             from databaseRefreshLocal m left join databaseRefreshCursorLocal c
               on c.databaseId = m.databaseId and c.generation = m.generation
             where m.due is not null and not exists (
                 select 1 from _scheduled_functions j
                 where j.doc ->> '$.name' = 'databases:refreshTimeFormulas'
                   and j.doc ->> '$.state.kind' in ('pending','inProgress')
                   and j.doc ->> '$.args[0].databaseId' = m.databaseId
                   and j.doc ->> '$.args[0].generation' = m.generation
                   and j.doc ->> '$.args[0].at' = m.due
                   and (j.doc ->> '$.args[0].after') is m.after
                   and (j.doc ->> '$.args[0].afterId') is c.rowId
             )
             order by m.databaseId limit 201",
            )
            .map_err(anyhow::Error::from)?;
        let rows = scan
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, Option<f64>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(anyhow::Error::from)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(anyhow::Error::from)?
    };
    for (database, generation, at, after, id) in missing.iter().take(200) {
        let mut args = json!({"databaseId":database,"generation":generation,"at":js_number(*at)});
        if let Some(after) = after {
            args["after"] = js_number(*after);
        }
        if let Some(id) = id {
            args["afterId"] = json!(id);
        }
        crate::scheduler::run_at(w, at.max(now_ms()), "databases:refreshTimeFormulas", args)?;
    }
    Ok(missing.len() > 200)
}

/// One round of computing again the stored values that read the clock, 200 rows at a time. A round that a newer one
/// replaced stops, and the last page books the next round while the database still needs it.
/// TS: databases.ts:1062 refreshTimeFormulas
fn refresh_time_formulas(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let a: RefreshArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let Some(database) = w.get(Table::Databases, &a.database_id)?.map(Value::Object) else { return Ok(Value::Null) };
    let marker = super::database_computed::sync_projection::refresh_marker(w, &a.database_id)?;
    let generation = match (a.generation, marker) {
        (Some(generation), Some(marker))
            if marker.generation == generation && marker.due == Some(a.at) && marker.after == a.after =>
        {
            generation
        }
        // Admit a standalone continuation once. All queued legacy jobs are fenced by migration.
        (None, None)
            if w.sync_capture_device_v2()?.is_none()
                && database.get("timeRefreshAt").and_then(Value::as_f64) == Some(a.at) =>
        {
            w.conn()
                .execute("insert into databaseRefreshLocal values (?1, 1, ?2, ?3)", (&a.database_id, a.at, a.after))
                .map_err(anyhow::Error::from)?;
            1
        }
        _ => return Ok(Value::Null),
    };
    let saved_id = clock_cursor_id(w, &a.database_id, generation)?;
    if saved_id.as_ref() != a.after_id.as_ref() {
        return Ok(Value::Null);
    }
    if truthy(database.get("archived")) || !reads_clock(w, &database)? {
        retire_clock_refresh(w, &a.database_id)?;
        return Ok(Value::Null);
    }
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(a.database_id));
    // An upgraded continuation with no row key replays its timestamp from the first row.
    // An unversioned standalone call still uses an exclusive timestamp boundary.
    let legacy_after = a.generation.is_none().then_some(a.after.unwrap_or(-1.0));
    let later = |_: &Viewer, row: &Doc| {
        legacy_after.is_none_or(|after| row["_creationTime"].as_f64().is_some_and(|created| created > after))
    };
    let start = a.after.map(|after| {
        let mut at = Doc::new();
        at.insert("databaseId".into(), json!(a.database_id));
        at.insert("_creationTime".into(), json!(after));
        at.insert("_id".into(), json!(a.after_id.unwrap_or_default()));
        range.index().cursor(&at)
    });
    let rows: Vec<Value> = w
        .walk(&range, Order::Asc, start.as_ref())?
        .visible_take(&anyone(), &later, 200)
        .into_iter()
        .map(|d| Value::Object(Visible::into_inner(d)))
        .collect();
    store_computed_rows(w, &database, &rows)?;
    if rows.len() == 200 {
        let row_id = field(&rows[199], "_id").as_str().expect("clock row ID");
        let last = field(&rows[199], "_creationTime").clone();
        w.project_locally(|w| {
            w.conn().execute(
                "update databaseRefreshLocal set after = ?2 where databaseId = ?1",
                (&a.database_id, last.as_f64()),
            )?;
            w.conn().execute(
                "insert into databaseRefreshCursorLocal values (?1, ?2, ?3)
                 on conflict(databaseId) do update set generation = excluded.generation, rowId = excluded.rowId",
                (&a.database_id, generation, row_id),
            )?;
            crate::scheduler::run_after(
                w,
                0.0,
                "databases:refreshTimeFormulas",
                json!({ "databaseId": a.database_id, "at": js_number(a.at), "after": last,
                    "afterId": row_id, "generation": generation }),
            )?;
            Ok(())
        })?;
    } else {
        retire_clock_refresh(w, &a.database_id)?;
        schedule_time_refresh(w, &database)?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryArgs {
    database_id: String,
    row_id: String,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

/// Whether Undo acts on a change: not one already undone, derived from another change, still pending, or written by
/// an undo. TS: databases.ts:1106 revertable
fn revertable(c: &Doc) -> bool {
    !truthy(c.get("undoneBy")) && !truthy(c.get("pending")) && !truthy(c.get("derived")) && !truthy(c.get("undo"))
}

/// A row's history, newest first, a page at a time, with how many rows each batch would still revert.
/// TS: databases.ts:1100 history
fn history(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let HistoryArgs { database_id, row_id, cursor } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    id_arg(&row_id, Table::DatabaseRows, "rowId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    let found = r.get(Table::DatabaseRows, &row_id)?;
    if found.is_none_or(|row| str_of(&row, "databaseId") != database_id) {
        return Err(fail("not_found", "No such row"));
    }
    let range = Index::get(Table::DatabaseChanges, "by_rowId")?.eq("rowId", json!(row_id));
    let (page, is_done, continue_cursor) = paginate(
        r,
        &range,
        Order::Desc,
        cursor.as_deref(),
        100,
        Some(&|c: &Doc| c.get("pending") != Some(&Value::Bool(true))),
    )?;
    // How many rows each batch would still revert, so the row page can say what "Undo" does. Only the changes Undo
    // acts on count: not ones already undone, derived from another change, still pending, or written by an undo. A
    // sample is counted; `batchMore` says the batch is larger.
    let mut batches: HashMap<String, (usize, bool)> = HashMap::new();
    let viewer = anyone();
    for c in &page {
        let batch_id = str_of(c, "batchId").to_owned();
        if batches.contains_key(&batch_id) {
            continue;
        }
        let sample = |index: &str, field: &str| -> AppResult<(Vec<Doc>, bool)> {
            let range =
                Index::get(Table::DatabaseChanges, index)?.eq(field, json!(database_id)).eq("batchId", json!(batch_id));
            let walk = r.walk(&range, Order::Asc, None)?;
            let (rows, truncated) = super::scan::take_visible(
                walk,
                &viewer,
                500,
                &|_: &Viewer, c: &Doc| revertable(c),
                Some(BATCH_COUNT_BUDGET),
            );
            Ok((rows.into_iter().map(Visible::into_inner).collect(), truncated))
        };
        // Older changes have no undoDatabaseId; undo reads those by databaseId, and so does this count.
        let mut found = sample("by_undoDatabaseId_and_batchId", "undoDatabaseId")?;
        if found.0.is_empty() && !found.1 {
            found = sample("by_databaseId_and_batchId", "databaseId")?;
        }
        let rows: HashSet<&str> = found.0.iter().map(|c| str_of(c, "rowId")).collect();
        batches.insert(batch_id, (rows.len(), found.1));
    }
    let mut out = Vec::new();
    for c in page {
        let author = match c.get("by").and_then(Value::as_str).filter(|m| is_id_of(m, Table::Members)) {
            Some(m) => r.get(Table::Members, m)?.and_then(|m| m.get("name").cloned()),
            None => None,
        };
        let (rows, more) = batches.get(str_of(&c, "batchId")).copied().unwrap_or((1, false));
        let mut c = visible_history_values(ctx, r, &me, c)?;
        c.insert("author".into(), author.filter(|a| !a.is_null()).unwrap_or_else(|| json!("Someone")));
        c.insert("batchRows".into(), json!(rows.max(1)));
        c.insert("batchMore".into(), json!(more));
        out.push(Value::Object(c));
    }
    shown(&me, &database, super::paging::paginated(out, is_done, continue_cursor))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UndoArgs {
    database_id: String,
    batch_id: String,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
    undo_id: String,
}

/// Puts back what a batch changed, a page at a time, where nothing later has changed it since.
/// TS: databases.ts:1141 undo
fn undo(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UndoArgs { database_id, batch_id, cursor, undo_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, w, &database_id, Level::Edit)?;
    // A conversion writes the values it staged when it finishes, so a value put back now would be lost again.
    if truthy(database.get("conversion")) {
        return Err(fail("conflict", CONVERTING));
    }
    let props = properties(&database);
    let mut restored = 0usize;
    if cursor.is_none() && !props.iter().any(|p| field(p, "type") == "relation") {
        let (count, complete) = archive_created_rows(w, &database_id, &batch_id, &undo_id, str_of(&me, "_id"), props)?;
        restored = count;
        if restored > 0 {
            let count = row_count(&database) - restored as f64;
            patch(w, Table::Databases, &database_id, json!({ "rowCount": js_number(count) }))?;
        }
        if complete {
            return Ok(json!({ "cursor": null, "restored": restored, "conflicts": 0 }));
        }
    }
    let by_undo = Index::get(Table::DatabaseChanges, "by_undoDatabaseId_and_batchId")?
        .eq("undoDatabaseId", json!(database_id))
        .eq("batchId", json!(batch_id));
    let current_batch = first(w, &by_undo, Order::Asc, |_| true)?;
    let selected = if current_batch.is_some() {
        by_undo
    } else {
        Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
            .eq("databaseId", json!(database_id))
            .eq("batchId", json!(batch_id))
    };
    let (page, is_done, continue_cursor) = paginate(w, &selected, Order::Desc, cursor.as_deref(), 500, None)?;
    let mut conflicts = 0usize;
    let by_row = |row_id: &str| Index::get(Table::DatabaseChanges, "by_rowId").map(|i| i.eq("rowId", json!(row_id)));
    let created_after = |d: &Doc, at: f64| d.get("_creationTime").and_then(Value::as_f64).is_some_and(|c| c > at);
    let batch_is = |d: &Doc, b: &str| d.get("batchId").and_then(Value::as_str) == Some(b);
    let me_id = me["_id"].clone();
    for c in page {
        if truthy(c.get("undoneBy")) || truthy(c.get("pending")) || truthy(c.get("derived")) {
            continue;
        }
        let c_database_id = str_of(&c, "databaseId").to_owned();
        let changed_database = if c_database_id == database_id {
            Some(database.clone())
        } else {
            match Some(c_database_id.as_str()).filter(|d| is_id_of(d, Table::Databases)) {
                Some(d) => w.get(Table::Databases, d)?.map(Value::Object),
                None => None,
            }
        };
        let Some(changed_database) = changed_database else { continue };
        let property_id = str_of(&c, "propertyId").to_owned();
        let c_at = c.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
        let c_before = c.get("before").cloned().unwrap_or(Value::Null);
        let row_id = str_of(&c, "rowId").to_owned();
        if !property_id.starts_with("__") {
            let property = properties(&changed_database).iter().find(|p| field(p, "id") == property_id.as_str());
            let valid = property.is_some_and(|p| validate_cell(p, &c_before).is_ok());
            if !valid && (!c_before.is_null() || property.is_some_and(|p| field(p, "type") == "title")) {
                conflicts += 1;
                continue;
            }
            // A later edit to this cell that still stands makes the value a different edit, even when it has
            // returned to the value this undo expects (0 -> 1 -> 2 -> 1). Undone and undo records do not count.
            let later_edit = first(w, &by_row(&row_id)?, Order::Asc, |d| {
                created_after(d, c_at)
                    && d.get("propertyId").and_then(Value::as_str) == Some(property_id.as_str())
                    && !batch_is(d, &batch_id)
                    && !batch_is(d, &undo_id)
                    && d.get("undo") != Some(&Value::Bool(true))
                    && d.get("pending") != Some(&Value::Bool(true))
                    && d.get("derived") != Some(&Value::Bool(true))
                    && d.get("undoneBy").is_none()
            })?;
            if later_edit.is_some() {
                conflicts += 1;
                continue;
            }
        }
        let creation = first(w, &by_row(&row_id)?, Order::Asc, |d| {
            batch_is(d, &batch_id) && d.get("propertyId").and_then(Value::as_str) == Some("__created")
        })?;
        if let Some(creation) = creation {
            let at = creation.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
            let later = first(w, &by_row(&row_id)?, Order::Asc, |d| {
                created_after(d, at) && !batch_is(d, &batch_id) && !batch_is(d, &undo_id)
            })?;
            if later.is_some() {
                conflicts += 1;
                continue;
            }
        }
        let found = match Some(row_id.as_str()).filter(|r| is_id_of(r, Table::DatabaseRows)) {
            Some(id) => w.get(Table::DatabaseRows, id)?.map(Value::Object),
            None => None,
        };
        let Some(row) = found else { continue };
        let archived = truthy(row.get("archived"));
        if property_id == "__created" && !archived && has_later_row_work(w, &row)? {
            conflicts += 1;
            continue;
        }
        let current = match property_id.as_str() {
            "__parent" => row.get("parentId").cloned().unwrap_or(Value::Null),
            "__order" => row.get("order").cloned().unwrap_or(Value::Null),
            "__archived" => row.get("archived").cloned().unwrap_or(Value::Null),
            "__created" => json!(true),
            _ => values_of(&row).get(&property_id).cloned().unwrap_or(Value::Null),
        };
        if !same_json(&current, c.get("after").unwrap_or(&Value::Null)) {
            conflicts += 1;
            continue;
        }
        match property_id.as_str() {
            "__created" => {
                if !archived {
                    hierarchy_update(ctx, w, &me, &database, &row, None, Some(true), Some(false), &undo_id)?;
                    patch(w, Table::DatabaseRows, &row_id, json!({ "archived": true }))?;
                    let d = Value::Object(w.get(Table::Databases, &database_id)?.unwrap_or_default());
                    patch(w, Table::Databases, &database_id, json!({ "rowCount": js_number(row_count(&d) - 1.0) }))?;
                }
            }
            "__parent" => {
                let parent = c_before.as_str().map(str::to_owned);
                set_parent_for(ctx, w, &me, &database_id, &row_id, parent.as_deref(), &undo_id)?;
            }
            "__order" => {
                hierarchy_update(ctx, w, &me, &database, &row, c_before.as_f64(), None, None, &undo_id)?;
                patch(w, Table::DatabaseRows, &row_id, json!({ "order": c_before }))?;
            }
            "__archived" => {
                patch(w, Table::DatabaseRows, &row_id, json!({ "archived": c_before }))?;
                let d = Value::Object(w.get(Table::Databases, &database_id)?.unwrap_or_default());
                let count = row_count(&d) + if truthy(Some(&c_before)) { -1.0 } else { 1.0 };
                patch(w, Table::Databases, &database_id, json!({ "rowCount": js_number(count) }))?;
            }
            _ => {
                let mut values = values_of(&row);
                values.insert(property_id.clone(), c_before.clone());
                let values = Value::Object(values);
                patch(
                    w,
                    Table::DatabaseRows,
                    &row_id,
                    json!({ "searchText": search_text(field(&changed_database, "properties"), &values)?, "values": values,
                            "editedBy": me_id, "editedAt": js_number(now_ms()) }),
                )?;
            }
        }
        if property_id == "__created" && !archived {
            let mut values = values_of(&row);
            for p in properties(&changed_database).iter().filter(|p| field(p, "type") == "relation") {
                values.insert(js_string(Some(field(p, "id"))), json!([]));
            }
            patch(w, Table::DatabaseRows, &row_id, json!({ "values": values }))?;
            clear_incoming(w, &me, &row_id, &undo_id, &json!(database_id))?;
        }
        let restored_row = Value::Object(w.get(Table::DatabaseRows, &row_id)?.unwrap_or_default());
        sync_relations(w, &me, &changed_database, &row_id, &values_of(&row), &values_of(&restored_row), &undo_id)?;
        let restored_at = js_number(now_ms());
        let mut edited = restored_row.clone();
        edited["editedBy"] = me_id.clone();
        edited["editedAt"] = restored_at.clone();
        let restored_values = automatic_values(&changed_database, &edited, &values_of(&restored_row));
        patch(
            w,
            Table::DatabaseRows,
            &row_id,
            json!({ "values": restored_values, "editedBy": me_id, "editedAt": restored_at }),
        )?;
        if let Some(page_id) = row.get("pageId").and_then(Value::as_str) {
            let title = title_property(&changed_database);
            let title_id = js_string(Some(field(&title, "id")));
            super::docs::patch_doc_title(
                w,
                page_id,
                fields(json!({ "title": display_value(restored_values.get(&title_id), None),
                        "archived": restored_row.get("archived").cloned().unwrap_or(Value::Null) })),
            )?;
        }
        let after = c.get("after").cloned();
        change(
            w,
            &me,
            &c_database_id,
            &row_id,
            &property_id,
            after.as_ref(),
            Some(&c_before),
            &undo_id,
            &database_id,
            true,
            c.get("relationDatabaseId")
                .and_then(Value::as_str)
                .or_else(|| history_relation_target(properties(&changed_database), &property_id)),
        )?;
        patch(w, Table::DatabaseChanges, str_of(&c, "_id"), json!({ "undoneBy": undo_id }))?;
        refresh_computed(w, std::slice::from_ref(&row_id))?;
        restored += 1;
    }
    Ok(json!({
        "cursor": if is_done { Value::Null } else { json!(continue_cursor) },
        "restored": restored,
        "conflicts": conflicts,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangedRowsArgs {
    database_id: String,
    row_ids: Vec<String>,
    request: Value,
}

/// The rows that changed, as the open view shows them, with the database's row count and conversion.
/// TS: databases.ts:1301 changedRows
fn changed_rows(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ChangedRowsArgs { database_id, row_ids, request } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    for id in &row_ids {
        id_arg(id, Table::DatabaseRows, "rowIds")?;
    }
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    if row_ids.len() > 500 {
        return Err(fail("bad_request", "Too many changed rows"));
    }
    let mut request = spread(&request);
    request.insert("cursor".into(), Value::Null);
    request.insert("limit".into(), json!(row_ids.len().max(1)));
    request.insert("rowIds".into(), json!(row_ids));
    let mut result = query_for(ctx, r, &me, &database_id, Value::Object(request))?;
    let mut state = json!({ "rowCount": database["rowCount"] });
    if let Some(conversion) = database.get("conversion") {
        state["conversion"] = conversion.clone();
    }
    result["databaseState"] = state;
    shown(&me, &database, result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    database_id: String,
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    icon: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    description: Option<String>,
}

/// TS: databases.ts:1316 update
fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UpdateArgs { database_id, name, icon, description } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, w, &database_id, Level::View)?;
    update_database(ctx, w, &me, &database, name, icon, description)?;
    Ok(Value::Null)
}

/// Rename a database, or set its icon or description, as the app and the agent API both do it: with edit access to
/// docs where it is. TS: databases.ts:1332 updateDatabase
pub(crate) fn update_database(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    name: Option<String>,
    icon: Option<String>,
    description: Option<String>,
) -> AppResult<()> {
    assert_can_at(ctx, w, me, &place_of(database), Feature::Docs, Level::Edit, "database")?;
    let mut set = json!({});
    if let Some(name) = name {
        let name = js_trim(&name);
        if js_len(name) > DATABASE_NAME_MAX {
            return Err(fail("bad_request", &format!("A database name is at most {DATABASE_NAME_MAX} characters")));
        }
        set["name"] = json!(if name.is_empty() { "Untitled database" } else { name });
    }
    if let Some(icon) = icon {
        if js_len(&icon) > ICON_MAX {
            return Err(fail("bad_request", &format!("A database icon is at most {ICON_MAX} characters")));
        }
        set["icon"] = json!(icon);
    }
    if let Some(description) = description {
        if js_len(&description) > DATABASE_DESCRIPTION_MAX {
            return Err(fail(
                "bad_request",
                &format!("A database description is at most {DATABASE_DESCRIPTION_MAX} characters"),
            ));
        }
        set["description"] = json!(description);
    }
    patch(w, Table::Databases, &id_of(database), set)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteViewArgs {
    database_id: String,
    view_id: String,
}

/// TS: databases.ts:1355 deleteView
fn delete_view(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DeleteViewArgs { database_id, view_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    id_arg(&view_id, Table::DatabaseViews, "viewId")?;
    let (me, database) = signed(ctx, w, &database_id, Level::View)?;
    delete_view_for(ctx, w, &me, &database, &view_id)?;
    Ok(Value::Null)
}

/// TS: databases.ts:1364 deleteViewFor
pub(crate) fn delete_view_for(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, view_id: &str) -> AppResult<()> {
    let database_id = id_of(database);
    let views = views_of(w, &database_id)?;
    let Some(view) = views.iter().find(|v| field(v, "_id") == view_id && visible_view(v, me)) else {
        return Err(fail("not_found", "No such view"));
    };
    if field(view, "visibility") != "personal" {
        assert_can_at(ctx, w, me, &place_of(database), Feature::Docs, Level::Edit, "shared view")?;
        if views.iter().filter(|v| field(v, "visibility") != "personal").count() < 2 {
            return Err(fail("bad_request", "Keep at least one shared view"));
        }
    }
    w.delete(Table::DatabaseViews, view_id)?;
    sync_stored_computed(w, &database_id)
}

/// A calendar's days from an anchor day: the weeks of its month, or its week, each starting on a Monday.
/// TS: hub/shared/databaseViews.ts:4 calendarDays (the first and last day)
fn calendar_days(anchor: &str, mode: &str) -> Option<(String, String)> {
    let date: jiff::civil::Date = anchor.parse().ok()?;
    let date = if mode == "month" { date.first_of_month() } else { date };
    let start = date.checked_sub(jiff::Span::new().days(date.weekday().to_monday_zero_offset() as i64)).ok()?;
    let end = start.checked_add(jiff::Span::new().days(if mode == "month" { 41 } else { 6 })).ok()?;
    Some((start.to_string(), end.to_string()))
}

/// The request a view of this type and config opens with. TS: hub/shared/databaseViewRequest.ts:5 requestForView
pub(crate) fn request_for_view(properties: &[Value], ty: &str, config: &Value, anchor: &str) -> Value {
    let date_property = config.pointer("/settings/dateProperty");
    let property = properties
        .iter()
        .find(|p| date_property.is_some_and(|d| field(p, "id") == d) && field(p, "type") == "date")
        .or_else(|| properties.iter().find(|p| field(p, "type") == "date"));
    let mut request = Map::new();
    for k in ["filters", "sorts", "groupBy", "totals"] {
        if let Some(v) = config.get(k) {
            request.insert(k.into(), v.clone());
        }
    }
    request.insert("nested".into(), json!(ty == "table" || ty == "list"));
    if let Some(property) = property.filter(|_| ty == "calendar" || ty == "timeline") {
        let days = if ty == "timeline" {
            let year: f64 = anchor.get(..4).and_then(|y| y.parse().ok()).unwrap_or(f64::NAN);
            Some((format!("{}-01-01", number_text(year - 1.0)), format!("{}-12-31", number_text(year + 2.0))))
        } else {
            let mode = config.pointer("/settings/calendarMode").filter(|m| !m.is_null());
            calendar_days(anchor, mode.map_or("month".into(), |m| js_string(Some(m))).as_str())
        };
        let (start, end) = days.unwrap_or_default();
        let mut range = json!({ "propertyId": property["id"], "start": start, "end": end });
        if ty == "timeline" {
            if let Some(end) = config.pointer("/settings/endDateProperty") {
                range["endPropertyId"] = end.clone();
            }
        }
        request.insert("dateRange".into(), range);
    }
    Value::Object(request)
}

/// A database as it opens: its views, the first one's request and its first page. TS: databases.ts:1392 open
fn open(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let DatabaseArgs { database_id } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &database_id, Level::View)?;
    let (visible_database, hidden) = project_database(ctx, r, &me, database.clone())?;
    let mut views = visible_views(r, &database_id, &me)?;
    for view in &mut views {
        if let Some(config) = view.get_mut("config") {
            *config = visible_relation_query(config.take(), &hidden);
        }
    }
    let first_view = views.first();
    let config = first_view.and_then(|v| v.get("config")).filter(|c| !c.is_null()).cloned().unwrap_or(json!({}));
    let ty = first_view.and_then(|v| v.get("type")).and_then(Value::as_str).unwrap_or("table");
    let today = to_iso_string(now_ms()).map(|t| t[..10].to_owned()).unwrap_or_default();
    let request = request_for_view(properties(&database), ty, &config, &today);
    let initial = query_for(ctx, r, &me, &database_id, request.clone())?;
    let perms = access(ctx, r, &me).at(&place_of(&database))?;
    let reply = json!({
        "database": visible_database,
        "memberId": me["_id"],
        "views": views,
        "request": request,
        "initial": initial,
        "canEdit": perms.get(Feature::Docs) >= Level::Edit,
        "canComment": perms.get(Feature::Docs) >= Level::Comment,
    });
    shown(&me, &database, reply)
}

#[cfg(test)]
#[test]
fn clock_rounds_are_device_local_generation_fenced_and_restartable() {
    use std::sync::Arc;

    use super::database_computed::{schedule_time_refresh_at, sync_projection::refresh_marker};
    use krnl_core::new_id;
    use krnl_store::Store;

    let scratch = std::env::temp_dir().join(new_id(Table::Workspaces));
    std::fs::create_dir(&scratch).unwrap();
    let a = Store::open(&scratch.join("a.db"), &[44; 32]).unwrap();
    let path = scratch.join("b.db");
    let b = Store::open(&path, &[45; 32]).unwrap();
    let clock = json!({ "id": "clock", "name": "Clock", "type": "formula",
        "settings": { "formula": { "expression": "dateAdd(now(), 1, \"days\")", "resultType": "date", "bindings": {} } } });
    let (database, row) = a
        .write(|w| {
            let workspace = w.insert(Table::Workspaces, fields(json!({"name":"Local"})))?;
            let database = w.insert(
                Table::Databases,
                fields(json!({"workspaceId": workspace, "name": "Clock", "storedComputed": ["clock"], "properties": [clock]})),
            )?;
            let row = w.insert(
                Table::DatabaseRows,
                fields(json!({
                    "workspaceId":workspace, "databaseId":database, "values":{}
                })),
            )?;
            w.enable_sync_capture_v2([44; 32])?;
            Ok((database, row))
        })
        .unwrap();
    let old = a.ops_since(0, 100).unwrap().0;
    b.write(|w| {
        w.apply(&old)?;
        w.enable_sync_capture_v2([45; 32])
    })
    .unwrap();
    let schedule = |store: &Store, now| {
        store
            .write(|w| {
                let row = Value::Object(w.get(Table::Databases, &database)?.unwrap());
                schedule_time_refresh_at(w, &row, now)?;
                Ok(refresh_marker(w, &database)?.unwrap())
            })
            .unwrap()
    };
    let distant = 4_000_000_000_000.0;
    let first = schedule(&a, distant);
    b.write(|w| {
        w.project_locally(|w| {
            w.patch(Table::Databases, &database, fields(json!({"timeRefreshAt":first.due})))?;
            Ok(())
        })
    })
    .unwrap();
    let now = now_ms();
    let second = schedule(&b, now);
    assert_ne!(first.due, second.due);
    assert_eq!(a.ops_since(0, 100).unwrap().0, old);
    drop(b);
    let b = Store::open(&path, &[45; 32]).unwrap();
    assert_eq!(schedule(&b, now + 100.0), second);
    let count = b.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap();
    assert_eq!(count, 1);
    let owner = crate::Identity { token_identifier: "test|local".into(), name: "Owner".into(), email: String::new() };
    let app = Arc::new(App::new(b, owner, None));
    app.store
        .write(|w| {
            refresh_time_formulas(
                &app,
                w,
                json!({"databaseId":database,"at":second.due,"generation":second.generation - 1}),
            )?;
            refresh_time_formulas(
                &app,
                w,
                json!({"databaseId":database,"at":second.due,"generation":second.generation,"after":99}),
            )?;
            assert_eq!(refresh_marker(w, &database)?, Some(second));
            Ok(())
        })
        .unwrap();
    assert_eq!(app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 1);
    crate::scheduler::run_due(&app, second.due.unwrap()).unwrap();
    app.store
        .read(|r| {
            let current = refresh_marker(r, &database)?.unwrap();
            assert_eq!(current.generation, second.generation + 1);
            assert!(current.due.is_some());
            assert_eq!(current.after, None);
            let row = r.get(Table::DatabaseRows, &row)?.unwrap();
            assert!(!row["values"]["clock"].is_null());
            assert!(r.sync_outbox_v2(0, 10)?.is_empty());
            Ok(())
        })
        .unwrap();
    assert_eq!(app.store.ops_since(0, 100).unwrap().0, old);
    assert!(a.read(|r| r.sync_outbox_v2(0, 10)).unwrap().is_empty());
    drop((a, app));
    std::fs::remove_dir_all(scratch).unwrap();
}

#[cfg(test)]
#[test]
fn clock_recovery_replays_legacy_ties_and_resumes_the_saved_row_key() {
    use super::world::World;
    use krnl_store::Store;

    let world = World::new("clock-recovery-ties");
    let database = world.put(
        Table::Databases,
        json!({
            "workspaceId":world.ws,"name":"Calendar","storedComputed":["clock"],
            "properties":[{"id":"clock","name":"Clock","type":"formula",
                "settings":{"formula":{"expression":"now()","resultType":"date","bindings":{}}}}]
        }),
    );
    let (time, rows) = (100.0, (0..201).map(|_| krnl_core::new_id(Table::DatabaseRows)).collect::<Vec<_>>());
    world
        .app
        .store
        .write(|w| {
            for id in &rows {
                w.insert_moved(
                    Table::DatabaseRows,
                    id,
                    time,
                    fields(json!({
                        "workspaceId":world.ws,"databaseId":database,"values":{}
                    })),
                )?;
            }
            // An upgraded marker can have the timestamp without the old last row.
            w.conn().execute("insert into databaseRefreshLocal values (?1, 1, 1, ?2)", (&database, time))?;
            assert!(!recover_clock_jobs(w)?);
            assert!(!recover_clock_jobs(w)?);
            assert_eq!(w.count(Table::ScheduledFunctions, &[("name", json!("databases:refreshTimeFormulas"))])?, 1);
            refresh_time_formulas(&world.app, w, json!({"databaseId":database,"at":1,"generation":1,"after":time}))?;
            assert!(clock_cursor_id(w, &database, 1)?.is_some());
            Ok(())
        })
        .unwrap();
    let path = world.app.store.path().to_owned();
    let identity = world.owner.clone();
    drop(world);
    let app = crate::App::new(Store::open(&path, &[6; 32]).unwrap(), identity, None);
    app.store
        .write(|w| {
            let id = clock_cursor_id(w, &database, 1)?.expect("persisted row cursor");
            refresh_time_formulas(
                &app,
                w,
                json!({"databaseId":database,"at":1,"generation":1,"after":time,"afterId":id}),
            )?;
            for id in &rows {
                let row = w.get(Table::DatabaseRows, id)?.unwrap();
                assert!(!row["values"]["clock"].is_null(), "{id} was skipped");
            }
            Ok(())
        })
        .unwrap();
}

#[cfg(test)]
mod tests;
