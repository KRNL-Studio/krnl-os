//! Relations between database rows: resolving the titles or ids a person gives, keeping two-way relations paired,
//! the edges that find a row's incoming links, and the labels a page shows. Called once the database's ACL is
//! checked. TS: hub/convex/lib/databaseRelations.ts.

use std::collections::{HashMap, HashSet};

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Read, Write};
use rand::RngCore;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, optional};
use super::database_computed::{
    assert_computed_visible, can, cell, computed_relations, each_row_page, get_by, list, normalize, properties,
    refresh_computed, relation_target, row_href, sync_stored_computed, validate_computed,
};
use super::database_query::database_view;
use super::database_runtime::{database_rows_for, walk_after, RowSelector};
use super::database_shared::display_value;
use super::database_shared::{field, join_known, js_string, JOIN_MAX};
use super::database_values::{clean_config, validate_properties};
use super::databases::database_for;
use super::js::{js_number, js_slice, truthy};
use super::{now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, live_project, require_member, viewer_for, Level};
use crate::rpc::{Ctx, Reply};
use krnl_core::access::{check, Viewer, Visible};
use krnl_store::Order;
use serde::Deserialize;

fn fail(code: &'static str, message: &str) -> AppError {
    AppError::app(code, message)
}

/// `crypto.randomUUID()`
pub(super) fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let h = hex::encode(bytes);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// `p.settings?.relation?.<key>`
fn relation_setting<'a>(p: &'a Value, key: &str) -> Option<&'a Value> {
    p.pointer("/settings/relation").and_then(|r| r.get(key))
}

/// The database a relation links to, when the member may see it (or, with `edit`, edit it).
/// TS: databaseRelations.ts:11 targetFor
fn target_for(ctx: &Ctx, r: &Read, me: &Doc, p: &Value, edit: bool) -> AppResult<Value> {
    read_relation_target(r, me, &access(ctx, r, me), relation_target(p), edit)
}

// TS: hub/convex/lib/databaseRelations.ts:11 relationTarget
pub(super) fn read_relation_target(
    r: &Read,
    me: &Doc,
    a: &crate::access::Access,
    reference: &Value,
    edit: bool,
) -> AppResult<Value> {
    let target = match normalize(Table::Databases, reference) {
        Some(id) => r.database_for_access(str_of(me, "workspaceId"), id)?.map(Value::Object),
        None => None,
    };
    match target {
        Some(t)
            if !truthy(me.get("removed"))
                && !truthy(t.get("archived"))
                && field(&t, "workspaceId") == me.get("workspaceId").unwrap_or(&Value::Null)
                && match t.get("projectId").and_then(Value::as_str) {
                    Some(id) => live_project(r, id)?.is_some(),
                    None => true,
                }
                && can(a, &t, if edit { Level::Edit } else { Level::View })? =>
        {
            Ok(t)
        }
        _ => Err(fail("forbidden", "Relation database unavailable")),
    }
}

// TS: hub/convex/lib/databaseRelations.ts:27-60 (restrictedRelations, relationProperties, visibleRelationQuery)
pub(super) fn restricted_relations(ctx: &Ctx, r: &Read, me: &Doc, properties: &[Value]) -> AppResult<HashSet<String>> {
    let mut hidden = HashSet::new();
    for p in properties.iter().filter(|p| field(p, "type") == "relation") {
        if swallow(target_for(ctx, r, me, p, false))?.is_err() {
            hidden.insert(js_string(Some(field(p, "id"))));
        }
    }
    Ok(hidden)
}

// TS: hub/convex/lib/databaseRelations.ts:28 projectDatabase
pub(super) fn project_database(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    mut database: Value,
) -> AppResult<(Value, HashSet<String>)> {
    let props = properties(&database);
    let mut hidden = restricted_relations(ctx, r, me, props)?;
    for p in props.iter().filter(|p| matches!(field(p, "type").as_str(), Some("formula" | "rollup"))) {
        let id = field(p, "id");
        if swallow(assert_computed_visible(ctx, r, me, &database, std::slice::from_ref(id), false))?.is_err() {
            hidden.insert(js_string(Some(id)));
        }
    }
    database["properties"] = json!(relation_properties(props, &hidden));
    Ok((database, hidden))
}

// TS: hub/convex/lib/databaseRelations.ts:36 historyRelationTarget, visibleHistoryValues
pub(super) fn history_relation_target<'p>(properties: &'p [Value], property_id: &str) -> Option<&'p str> {
    properties
        .iter()
        .find(|p| field(p, "id") == property_id && field(p, "type") == "relation")
        .and_then(|p| relation_target(p).as_str())
}

pub(super) fn visible_history_values(ctx: &Ctx, r: &Read, me: &Doc, mut change: Doc) -> AppResult<Doc> {
    let a = access(ctx, r, me);
    let target = change.remove("relationDatabaseId");
    if let Some(undo) = change.get("undoDatabaseId").filter(|v| truthy(Some(v)) && Some(*v) != change.get("databaseId"))
    {
        if swallow(read_relation_target(r, me, &a, undo, false))?.is_err() {
            change.remove("undoDatabaseId");
        }
    }
    let visible = if let Some(target) = target.filter(|v| truthy(Some(v))) {
        swallow(read_relation_target(r, me, &a, &target, false))?.is_ok()
    } else {
        let mut visible = true;
        for reference in ["before", "after"].iter().flat_map(|key| list(change.get(*key))) {
            let Some(id) = normalize(Table::DatabaseRows, reference) else { continue };
            let Some(row) = r.get_untracked(Table::DatabaseRows, id)? else {
                visible = false;
                break;
            };
            if swallow(read_relation_target(r, me, &a, row.get("databaseId").unwrap_or(&Value::Null), false))?.is_err()
            {
                visible = false;
                break;
            }
        }
        visible
    };
    if !visible {
        change.insert("before".into(), Value::Null);
        change.insert("after".into(), Value::Null);
    }
    Ok(change)
}

pub(super) fn relation_properties(properties: &[Value], hidden: &HashSet<String>) -> Vec<Value> {
    let names: HashSet<_> = properties
        .iter()
        .filter(|p| field(p, "type") != "relation" || !hidden.contains(field(p, "id").as_str().unwrap_or_default()))
        .filter_map(|p| field(p, "name").as_str())
        .map(str::to_lowercase)
        .collect();
    let mut number = 1;
    properties
        .iter()
        .cloned()
        .map(|mut p| {
            if hidden.contains(field(&p, "id").as_str().unwrap_or_default()) {
                if field(&p, "type") == "formula" {
                    if let Some(result_type) = p.pointer("/settings/formula/resultType").filter(|v| truthy(Some(v))) {
                        p["settings"]["formula"] = json!({ "expression": "", "resultType": result_type });
                    }
                    return p;
                }
                if field(&p, "type") == "rollup" {
                    if let Some(settings) = p["settings"].as_object_mut() {
                        settings.remove("rollup");
                    }
                    return p;
                }
                let name = loop {
                    let name = if number == 1 {
                        "Restricted relation".into()
                    } else {
                        format!("Restricted relation {number}")
                    };
                    number += 1;
                    if !names.contains(&name.to_lowercase()) {
                        break name;
                    }
                };
                p["name"] = json!(name);
                p["settings"]["relation"] = json!({"databaseId":""});
            }
            p
        })
        .collect()
}

pub(super) fn visible_relation_query(mut config: Value, hidden: &HashSet<String>) -> Value {
    if hidden.is_empty() {
        return config;
    }
    fn hidden_filter(mut f: Value, hidden: &HashSet<String>) -> Option<Value> {
        if let Some(children) = f.get_mut("filters").and_then(Value::as_array_mut) {
            *children = std::mem::take(children).into_iter().filter_map(|child| hidden_filter(child, hidden)).collect();
            return (!children.is_empty()).then_some(f);
        }
        (!hidden.contains(field(&f, "propertyId").as_str().unwrap_or_default())).then_some(f)
    }
    if let Some(out) = config.as_object_mut() {
        if let Some(filtered) = out.remove("filters").and_then(|f| hidden_filter(f, hidden)) {
            out.insert("filters".into(), filtered);
        }
        if let Some(sorts) = out.get_mut("sorts").and_then(Value::as_array_mut) {
            sorts.retain(|s| !hidden.contains(field(s, "propertyId").as_str().unwrap_or_default()));
        }
        if out.get("groupBy").and_then(Value::as_str).is_some_and(|id| hidden.contains(id)) {
            out.remove("groupBy");
        }
        redact_relation_values(out, "totals", hidden);
    }
    config
}

pub(super) fn redact_relation_values(doc: &mut Doc, field: &str, hidden: &HashSet<String>) {
    if let Some(values) = doc.get_mut(field).and_then(Value::as_object_mut) {
        values.retain(|id, _| !hidden.contains(id));
    }
}

fn title_of(database: &Value) -> Option<&Value> {
    properties(database).iter().find(|p| field(p, "type") == "title")
}

/// Rows of `target` looked up by their titles, and how one reference finds its rows: by id first, else by title.
struct Lookup {
    rows: Vec<Value>,
}

impl Lookup {
    fn new(r: &Read, target: &Value, title_id: &str, refs: &[String]) -> AppResult<Lookup> {
        let values: Vec<Value> = refs.iter().map(|s| json!(s)).collect();
        let selector = RowSelector {
            row_ids: None,
            key_property: Some(title_id),
            key_values: Some(&values),
            with_archived: false,
        };
        let id = field(target, "_id").as_str().unwrap_or_default();
        Ok(Lookup { rows: database_rows_for(r, id, field(target, "properties"), &selector)? })
    }

    fn find(&self, r: &Read, target: &Value, title_id: &str, reference: &str) -> AppResult<Vec<Value>> {
        if let Some(row) = get_by(r, Table::DatabaseRows, &json!(reference))? {
            if !truthy(row.get("archived")) && field(&row, "databaseId") == field(target, "_id") {
                return Ok(vec![field(&row, "_id").clone()]);
            }
        }
        Ok(self
            .rows
            .iter()
            .filter(|row| cell(row, &json!(title_id)).and_then(Value::as_str) == Some(reference))
            .map(|row| field(row, "_id").clone())
            .collect())
    }

    fn find_all(&self, r: &Read, target: &Value, title_id: &str, refs: &[String]) -> AppResult<Vec<Vec<Value>>> {
        refs.iter().map(|reference| self.find(r, target, title_id, reference)).collect()
    }
}

/// Each relation cell in `input` as row ids: a person may give titles or ids, which must each name exactly one live
/// row of the related database. A cell that only takes links away needs no access to the other database.
/// TS: databaseRelations.ts:24 resolveRelations
pub fn resolve_relations(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    properties: &[Value],
    input: &Map<String, Value>,
    before: &Map<String, Value>,
) -> AppResult<Map<String, Value>> {
    let mut out = input.clone();
    for p in properties.iter().filter(|p| field(p, "type") == "relation") {
        let pid = js_string(Some(field(p, "id")));
        let raw = match out.get(&pid) {
            None | Some(Value::Null) => continue,
            Some(raw) => raw.clone(),
        };
        let raw: Vec<String> = match &raw {
            Value::Array(a) if a.len() <= 200 && a.iter().all(Value::is_string) => {
                a.iter().map(|v| v.as_str().unwrap().to_owned()).collect()
            }
            _ => return Err(fail("bad_request", "Relation needs up to 200 row titles or ids")),
        };
        // Removing an existing link remains possible after target access is revoked.
        let had = list(before.get(&pid));
        if raw.iter().all(|v| had.iter().any(|h| h.as_str() == Some(v))) {
            continue;
        }
        let target = target_for(ctx, r, me, p, false)?;
        let title = title_of(&target)
            .ok_or_else(|| super::database_computed::thrown("Cannot read properties of undefined (reading 'id')"))?;
        let title_id = js_string(Some(field(title, "id")));
        let mut refs = raw;
        let mut lookup = Lookup::new(r, &target, &title_id, &refs)?;
        let mut found = lookup.find_all(r, &target, &title_id, &refs)?;
        if found.iter().any(Vec::is_empty) && refs.len() > 1 {
            // A title with commas ("Smith, John") comes from a CSV or a paste in pieces. Runs of pieces that spell
            // a title are joined back, longest first.
            let mut runs: Vec<String> = Vec::new();
            for i in 0..refs.len() {
                for n in 2..=JOIN_MAX {
                    if i + n > refs.len() {
                        break;
                    }
                    let run = refs[i..i + n].join(", ");
                    if !runs.contains(&run) {
                        runs.push(run);
                    }
                }
            }
            runs.truncate(500);
            lookup = Lookup::new(r, &target, &title_id, &runs)?;
            let titles: Vec<&Value> =
                lookup.rows.iter().map(|row| cell(row, &json!(title_id)).unwrap_or(&Value::Null)).collect();
            let joined = join_known(&refs, |name| titles.iter().any(|t| t.as_str() == Some(name)), ", ");
            if joined.len() < refs.len() {
                refs = joined;
                lookup = Lookup::new(r, &target, &title_id, &refs)?;
                found = lookup.find_all(r, &target, &title_id, &refs)?;
            }
        }
        let mut ids: Vec<Value> = Vec::new();
        for rows in found {
            if rows.len() != 1 {
                return Err(fail(
                    "bad_request",
                    if rows.is_empty() { "No such related row" } else { "Relation title is ambiguous; use a row id" },
                ));
            }
            if !ids.contains(&rows[0]) {
                ids.push(rows[0].clone());
            }
        }
        out.insert(pid, Value::Array(ids));
    }
    Ok(out)
}

/// Relation presets (template values and form defaults) as they stand now. A linked row that was deleted or
/// archived, or a database the writer can no longer see, drops out instead of failing the row.
/// TS: databaseRelations.ts:82 presetRelations
pub fn preset_relations(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    properties: &[Value],
    input: &Map<String, Value>,
) -> AppResult<Map<String, Value>> {
    let mut out = input.clone();
    for p in properties.iter().filter(|p| field(p, "type") == "relation") {
        let pid = js_string(Some(field(p, "id")));
        let Some(Value::Array(refs)) = input.get(&pid) else { continue };
        let kept = (|| -> AppResult<Vec<Value>> {
            target_for(ctx, r, me, p, false)?;
            let mut kept: Vec<Value> = Vec::new();
            for reference in refs.iter().filter(|v| v.is_string()) {
                let one = Map::from_iter([(pid.clone(), json!([reference]))]);
                // The linked row is gone.
                let Ok(resolved) = swallow(resolve_relations(ctx, r, me, std::slice::from_ref(p), &one, &Map::new()))?
                else {
                    continue;
                };
                for id in list(resolved.get(&pid)) {
                    if !kept.contains(id) {
                        kept.push(id.clone());
                    }
                }
            }
            Ok(kept)
        })();
        match swallow(kept)? {
            Ok(kept) => {
                out.insert(pid, Value::Array(kept));
            }
            Err(()) => {
                out.remove(&pid);
            }
        }
    }
    Ok(out)
}

/// What today's `try { } catch { }` keeps: everything it throws is caught, except a path the core has not ported,
/// which must not pass for a refusal.
fn swallow<T>(r: AppResult<T>) -> AppResult<Result<T, ()>> {
    match r {
        Ok(v) => Ok(Ok(v)),
        Err(e @ AppError::Unported(_)) => Err(e),
        Err(_) => Ok(Err(())),
    }
}

/// New relation properties of a database, before they are saved: a two-way one gets its paired property in the
/// other database (or this one, for a relation to itself). A relation's target never changes.
/// TS: databaseRelations.ts:104 prepareRelations
pub fn prepare_relations(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, properties: &Value) -> AppResult<Value> {
    let mut next = properties.as_array().cloned().unwrap_or_default();
    let mut added: Vec<Value> = Vec::new();
    for item in next.iter_mut() {
        if field(&*item, "type") != "relation" {
            continue;
        }
        let old = super::database_computed::properties(database).iter().find(|o| field(o, "id") == field(&*item, "id"));
        if let Some(old) = old {
            if old.pointer("/settings/relation") != item.pointer("/settings/relation") {
                return Err(fail("bad_request", "Remove and recreate a relation to change its target"));
            }
            continue;
        }
        let p: &Value = item;
        let two_way = relation_setting(p, "twoWay") != Some(&Value::Bool(false));
        let target = target_for(ctx, w, me, p, two_way)?;
        if truthy(relation_setting(p, "pairedPropertyId")) {
            return Err(fail("bad_request", "Paired properties are managed automatically"));
        }
        if !two_way {
            continue;
        }
        let paired_id = format!("p_{}", random_uuid().replace('-', ""));
        let name = format!("{} ({})", js_string(database.get("name")), js_string(p.get("name")));
        let paired = json!({
            "id": paired_id,
            "name": js_slice(&name, 90),
            "type": "relation",
            "settings": { "relation": { "databaseId": field(database, "_id"), "twoWay": true, "pairedPropertyId": field(p, "id") } },
        });
        let mut settings = item.get("settings").and_then(Value::as_object).cloned().unwrap_or_default();
        settings.insert(
            "relation".into(),
            json!({ "databaseId": field(&target, "_id"), "twoWay": true, "pairedPropertyId": paired_id }),
        );
        item.as_object_mut()
            .ok_or_else(|| super::database_computed::thrown("Property is not an object"))?
            .insert("settings".into(), Value::Object(settings));
        if field(&target, "_id") == field(database, "_id") {
            added.push(paired);
        } else {
            let mut target_properties = super::database_computed::properties(&target).to_vec();
            target_properties.push(paired);
            let target_properties = Value::Array(target_properties);
            validate_properties(&target_properties, Some(field(&target, "properties")))?;
            let mut fields = Doc::new();
            fields.insert("properties".into(), target_properties);
            w.patch(Table::Databases, field(&target, "_id").as_str().unwrap_or_default(), fields)?;
        }
    }
    next.extend(added);
    let next = Value::Array(next);
    validate_properties(&next, Some(field(database, "properties")))?;
    Ok(next)
}

/// Marks a row as edited by `me` now, in its automatic cells too. TS: databaseRelations.ts:140 relationTouch
fn relation_touch(database: &Value, mut values: Map<String, Value>, me: &Doc) -> Doc {
    let edited_at = js_number(now_ms());
    let me_id = me.get("_id").cloned().unwrap_or(Value::Null);
    for p in super::database_computed::properties(database) {
        let pid = js_string(Some(field(p, "id")));
        if field(p, "type") == "edited_time" {
            values.insert(pid.clone(), edited_at.clone());
        }
        if field(p, "type") == "edited_by" {
            values.insert(pid, me_id.clone());
        }
    }
    let mut fields = Doc::new();
    fields.insert("values".into(), Value::Object(values));
    fields.insert("editedAt".into(), edited_at);
    fields.insert("editedBy".into(), me_id);
    fields
}

/// One cell change in the row's history. TS: databaseRelations.ts:149 record
#[allow(clippy::too_many_arguments)]
fn record(
    w: &Write,
    me: &Doc,
    row: &Value,
    property_id: &Value,
    before: Option<&Value>,
    after: Value,
    batch_id: &str,
    undo_database_id: Option<&Value>,
    derived: bool,
    relation_database_id: Option<&str>,
) -> AppResult<()> {
    let mut change = json!({
        "workspaceId": me.get("workspaceId"),
        "databaseId": field(row, "databaseId"),
        "rowId": field(row, "_id"),
        "propertyId": property_id,
        "before": before.cloned().unwrap_or(Value::Null),
        "after": after,
        "by": me.get("_id"),
        "at": js_number(now_ms()),
        "batchId": batch_id,
        "undoDatabaseId": undo_database_id.unwrap_or_else(|| field(row, "databaseId")),
        "derived": derived,
    });
    if let Some(id) = relation_database_id {
        change["relationDatabaseId"] = json!(id);
    }
    w.insert(Table::DatabaseChanges, change.as_object().cloned().unwrap_or_default())?;
    Ok(())
}

/// Native keeps one device-local edge for each tuple. TS: databaseRelations.ts:174 edge.
fn edge(
    w: &Write,
    source_id: &str,
    property_id: &Value,
    target_id: &str,
    database_id: &Value,
    add: bool,
) -> AppResult<()> {
    use krnl_store::rusqlite::OptionalExtension;
    let existing: Option<String> = w
        .conn()
        .query_row(
            "select id from databaseRelationEdges indexed by databaseRelationEdges_local_key
         where ix_sourceId_t = 4 and ix_sourceId_v = ?1 and ix_propertyId_t = 4 and ix_propertyId_v = ?2
           and ix_targetId_t = 4 and ix_targetId_v = ?3",
            (source_id, property_id.as_str(), target_id),
            |row| row.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    if add && existing.is_none() {
        let fields = json!({ "sourceId": source_id, "propertyId": property_id, "targetId": target_id, "databaseId": database_id });
        w.project_locally(|w| w.insert(Table::DatabaseRelationEdges, fields.as_object().unwrap().clone()))?;
    } else if let (false, Some(existing)) = (add, existing) {
        remove_edge(w, &existing)?;
    }
    Ok(())
}

fn remove_edge(w: &Write, id: &str) -> AppResult<()> {
    w.project_locally(|w| w.delete(Table::DatabaseRelationEdges, id))?;
    Ok(())
}

/// Rebuild the local index from materialized cells and return their old and new
/// neighbours for computed refresh. An unresolved typed target can still index
/// its source, so arrival and deletion both wake the dependent row.
pub(crate) fn rebuild_relation_edges(w: &Write, ids: &[String]) -> AppResult<Vec<String>> {
    use std::collections::BTreeSet;

    let mut neighbours: BTreeSet<String> = ids.iter().cloned().collect();
    let mut rebuild: BTreeSet<String> = neighbours.clone();
    for id in ids {
        rebuild.extend(reconcile_paired_relations(w, id)?);
        if w.get(Table::DatabaseRows, id)?.is_none() && deleted_relation_target(w, id)? {
            let incoming = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", id.as_str());
            for edge in walk_after(w, &incoming, None, usize::MAX)? {
                let source = edge["sourceId"].as_str().unwrap_or_default();
                let property = edge["propertyId"].as_str().unwrap_or_default();
                set_pair_presence(w, source, property, id, false)?;
                rebuild.insert(source.to_owned());
            }
        }
    }
    for id in &rebuild {
        neighbours.insert(id.to_owned());
        let incoming = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", json!(id));
        neighbours.extend(
            walk_after(w, &incoming, None, usize::MAX)?
                .into_iter()
                .filter_map(|edge| edge["sourceId"].as_str().map(str::to_owned)),
        );
        let outgoing =
            Index::get(Table::DatabaseRelationEdges, "by_sourceId_and_propertyId")?.eq("sourceId", json!(id));
        let indexed = walk_after(w, &outgoing, None, usize::MAX)?;
        let mut desired = BTreeSet::new();
        let row = w.get(Table::DatabaseRows, id)?.map(Value::Object);
        let database = if let Some(row) = &row { get_by(w, Table::Databases, field(row, "databaseId"))? } else { None };
        if let (Some(row), Some(database)) = (&row, &database) {
            for property in
                super::database_computed::properties(database).iter().filter(|p| field(p, "type") == "relation")
            {
                let property_id = field(property, "id");
                let Some(name) = property_id.as_str() else { continue };
                for target in list(cell(row, property_id)) {
                    if let Some(target) = normalize(Table::DatabaseRows, target) {
                        if let Some(dest) = w.get(Table::DatabaseRows, target)? {
                            if dest.get("workspaceId").is_some_and(|ws| Some(ws) != row.get("workspaceId"))
                                || dest.get("databaseId") != relation_setting(property, "databaseId")
                            {
                                continue;
                            }
                        } else if deleted_relation_target(w, target)? {
                            set_pair_presence(w, id, name, target, false)?;
                            continue;
                        }
                        neighbours.insert(target.to_owned());
                        desired.insert((name.to_owned(), target.to_owned()));
                    }
                }
            }
        }
        for indexed in indexed {
            let property = indexed["propertyId"].as_str().unwrap_or_default();
            let target = indexed["targetId"].as_str().unwrap_or_default();
            neighbours.insert(target.to_owned());
            if !desired.remove(&(property.to_owned(), target.to_owned())) {
                remove_edge(w, indexed["_id"].as_str().unwrap_or_default())?;
            }
        }
        if let Some(database) = &database {
            for (property, target) in desired {
                edge(w, id, &json!(property), &target, field(database, "_id"), true)?;
            }
        }
    }
    neighbours.remove("");
    Ok(neighbours.into_iter().collect())
}

fn deleted_relation_target(w: &Write, target: &str) -> AppResult<bool> {
    let row = krnl_core::sync_types::TypedRowId::new(Table::DatabaseRows, target.to_owned())?;
    Ok(matches!(w.sync_row_state_v2(&row)?, krnl_store::sync_rebuild::SyncRowStateV2::Tombstoned(_)))
}

/// A two-way edge follows the newest accepted cell involved. Both reciprocal
/// cells are maintained as a local view, without authoring an extra user edit.
fn reconcile_paired_relations(w: &Write, source: &str) -> AppResult<Vec<String>> {
    use std::collections::BTreeSet;

    let row_id = krnl_core::sync_types::TypedRowId::new(Table::DatabaseRows, source.to_owned())?;
    if !matches!(w.sync_row_state_v2(&row_id)?, krnl_store::sync_rebuild::SyncRowStateV2::Live(_)) {
        return Ok(Vec::new());
    }
    let Some(row) = w.get(Table::DatabaseRows, source)?.map(Value::Object) else { return Ok(Vec::new()) };
    let Some(database) = get_by(w, Table::Databases, field(&row, "databaseId"))? else { return Ok(Vec::new()) };
    let from = Index::get(Table::DatabaseRelationEdges, "by_sourceId_and_propertyId")?.eq("sourceId", json!(source));
    let to = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", json!(source));
    let outgoing = walk_after(w, &from, None, usize::MAX)?;
    let incoming = walk_after(w, &to, None, usize::MAX)?;
    let mut changed = BTreeSet::new();
    for property in super::database_computed::properties(&database).iter().filter(|p| field(p, "type") == "relation") {
        let identifier = field(property, "id");
        let Some(name) = identifier.as_str() else { continue };
        let Some(reverse) = relation_setting(property, "pairedPropertyId").filter(|p| p.is_string()) else { continue };
        let Some(target_database) = relation_setting(property, "databaseId") else { continue };
        let Some(target_db) = get_by(w, Table::Databases, target_database)? else { continue };
        if field(&target_db, "workspaceId") != field(&database, "workspaceId") {
            continue;
        }
        let reciprocal = super::database_computed::properties(&target_db).iter().any(|p| {
            field(p, "type") == "relation"
                && field(p, "id") == reverse
                && relation_setting(p, "pairedPropertyId") == Some(identifier)
                && relation_setting(p, "databaseId") == Some(field(&database, "_id"))
        });
        if !reciprocal {
            continue;
        }
        let left = paired_cell(w, source, name)?;
        let candidates: BTreeSet<String> = list(left.1.as_ref())
            .iter()
            .chain(list(cell(&row, identifier)))
            .chain(
                outgoing.iter().filter(|e| e.get("propertyId") == Some(identifier)).filter_map(|e| e.get("targetId")),
            )
            .chain(incoming.iter().filter(|e| e.get("propertyId") == Some(reverse)).filter_map(|e| e.get("sourceId")))
            .filter_map(|v| normalize(Table::DatabaseRows, v).map(str::to_owned))
            .collect();
        for target in candidates {
            let Some(dst) = w.get(Table::DatabaseRows, &target)?.map(Value::Object) else { continue };
            if field(&dst, "databaseId") != target_database || field(&dst, "workspaceId") != field(&row, "workspaceId")
            {
                continue;
            }
            let right_name = reverse.as_str().expect("paired property name");
            let right = paired_cell(w, &target, right_name)?;
            let left_has = list(left.1.as_ref()).iter().any(|v| v.as_str() == Some(target.as_str()));
            let right_has = list(right.1.as_ref()).iter().any(|v| v.as_str() == Some(source));
            let present = match left.0.cmp(&right.0) {
                std::cmp::Ordering::Greater => left_has,
                std::cmp::Ordering::Less => right_has,
                std::cmp::Ordering::Equal => left_has || right_has,
            };
            // A full accepted cell is the endpoint's deterministic capacity
            // boundary. A reciprocal write cannot displace one of its slots.
            let present = present
                && (left_has || list(left.1.as_ref()).len() < 200)
                && (right_has || list(right.1.as_ref()).len() < 200)
                && pair_has_room(w, source, name, &target)?
                && pair_has_room(w, &target, right_name, source)?;
            if set_pair_presence(w, source, name, &target, present)? {
                changed.insert(source.to_owned());
            }
            if set_pair_presence(w, &target, right_name, source, present)? {
                changed.insert(target);
            }
        }
    }
    Ok(changed.into_iter().collect())
}

type RelationClock = (krnl_core::sync_types::WriteKind, krnl_core::Hlc, Vec<u8>);

fn paired_cell(w: &Write, id: &str, property: &str) -> AppResult<(Option<RelationClock>, Option<Value>)> {
    use krnl_core::sync_types::{Change, Field, TypedRowId};

    let row = TypedRowId::new(Table::DatabaseRows, id.to_owned())?;
    let history = w.eligible_operations_v2(&row)?;
    if history.is_empty() {
        return Ok((None, w.get(row.table(), row.id())?.and_then(|r| r.get("values")?.get(property).cloned())));
    }
    let operation = history.into_iter().filter(|entry| {
        matches!(&entry.operation.change,
            Change::Set { field: Field::Cell(field), .. } | Change::Clear { field: Field::Cell(field) } if field == property)
    }).max_by(|a, b| (a.operation.kind, a.operation.hlc, &a.identity).cmp(&(b.operation.kind, b.operation.hlc, &b.identity)));
    let Some(operation) = operation else { return Ok((None, None)) };
    let value = match operation.operation.change {
        Change::Set { value, .. } => Some(value),
        _ => None,
    };
    Ok((Some((operation.operation.kind, operation.operation.hlc, operation.identity)), value))
}

fn pair_has_room(w: &Write, row: &str, property: &str, target: &str) -> AppResult<bool> {
    Ok(w.get(Table::DatabaseRows, row)?.is_some_and(|row| {
        let current = list(row.get("values").and_then(|v| v.get(property)));
        current.len() < 200 || current.iter().any(|entry| entry.as_str() == Some(target))
    }))
}

fn set_pair_presence(w: &Write, id: &str, property: &str, target: &str, present: bool) -> AppResult<bool> {
    let Some(row) = w.get(Table::DatabaseRows, id)? else { return Ok(false) };
    let mut cells = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut old = list(cells.get(property)).to_vec();
    let contains = old.iter().any(|v| v.as_str() == Some(target));
    if present == contains {
        return Ok(false);
    }
    if present {
        old.push(json!(target));
        old.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
    } else {
        old.retain(|v| v.as_str() != Some(target));
    }
    cells.insert(property.into(), Value::Array(old));
    w.project_locally(|w| w.patch(Table::DatabaseRows, id, Map::from_iter([("values".into(), Value::Object(cells))])))?;
    Ok(true)
}

/// After a row's relation cells changed: its edges, and the paired cells of the rows it now links to or no longer
/// does. Derived reciprocal writes inherit the permission of the source relation edit.
/// TS: databaseRelations.ts:191 syncRelations
pub fn sync_relations(
    w: &Write,
    me: &Doc,
    database: &Value,
    row_id: &str,
    before: &Map<String, Value>,
    after: &Map<String, Value>,
    batch_id: &str,
) -> AppResult<()> {
    for p in super::database_computed::properties(database).iter().filter(|p| field(p, "type") == "relation") {
        let pid = js_string(Some(field(p, "id")));
        let prev = list(before.get(&pid));
        let next = list(after.get(&pid));
        let mut refs: Vec<&Value> = Vec::new();
        for v in prev.iter().chain(next) {
            if !refs.contains(&v) {
                refs.push(v);
            }
        }
        for reference in refs {
            let add = next.contains(reference);
            if add == prev.contains(reference) {
                continue;
            }
            let Some(target_id) = normalize(Table::DatabaseRows, reference) else { continue };
            edge(w, row_id, field(p, "id"), target_id, field(database, "_id"), add)?;
            let Some(paired) = relation_setting(p, "pairedPropertyId").filter(|v| truthy(Some(v))) else { continue };
            let paired_key = js_string(Some(paired));
            let row = w.get(Table::DatabaseRows, target_id)?.map(Value::Object);
            let row = match row {
                Some(row) if Some(field(&row, "databaseId")) == relation_setting(p, "databaseId") => row,
                _ => return Err(fail("bad_request", "Related row unavailable")),
            };
            let target = get_by(w, Table::Databases, field(&row, "databaseId"))?;
            let pairs = target.as_ref().is_some_and(|t| {
                super::database_computed::properties(t).iter().any(|q| {
                    field(q, "id") == paired && relation_setting(q, "pairedPropertyId") == Some(field(p, "id"))
                })
            });
            if !pairs {
                return Err(fail("bad_request", "Relation pair unavailable"));
            }
            let target = target.unwrap();
            let links = list(cell(&row, paired)).to_vec();
            let updated: Vec<Value> = if add {
                let mut u = Vec::new();
                for v in links.iter().chain([&json!(row_id)]) {
                    if !u.contains(v) {
                        u.push(v.clone());
                    }
                }
                u
            } else {
                links.iter().filter(|id| id.as_str() != Some(row_id)).cloned().collect()
            };
            if updated.len() > 200 {
                return Err(fail("bad_request", "Related row link limit reached"));
            }
            if links != updated {
                record(
                    w,
                    me,
                    &row,
                    paired,
                    cell(&row, paired),
                    json!(updated),
                    batch_id,
                    Some(field(database, "_id")),
                    true,
                    history_relation_target(properties(&target), &paired_key),
                )?;
                let mut values = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
                values.insert(paired_key, json!(updated));
                w.patch(Table::DatabaseRows, target_id, relation_touch(&target, values, me))?;
            }
            edge(w, target_id, paired, row_id, field(&row, "databaseId"), add)?;
            refresh_computed(w, &[target_id.to_owned()])?;
        }
    }
    Ok(())
}

/// Legacy imports may still hold incoming edges for an otherwise live relation cell.
fn move_kept_incoming(w: &Write, row_id: &str) -> AppResult<()> {
    let Some(target) = w.get(Table::DatabaseRows, row_id)? else { return Ok(()) };
    let workspace = super::str_of(&target, "workspaceId");
    if workspace.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "select rowid, id, created, doc from importedRows where tbl = 'databaseRelationEdges'
         and workspaceId = ?1 and {} = ?2 and rowid > ?3 order by rowid limit 100",
        krnl_store::kept_field("targetId"),
    );
    let mut stmt = w.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let mut after = i64::MIN;
    loop {
        let rows = stmt
            .query_map(krnl_store::rusqlite::params![workspace, row_id, after], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, f64>(2)?, r.get::<_, String>(3)?))
            })
            .map_err(anyhow::Error::from)?
            .collect::<krnl_store::rusqlite::Result<Vec<_>>>()
            .map_err(anyhow::Error::from)?;
        if rows.is_empty() {
            break;
        }
        for (rowid, id, created, body) in rows {
            after = rowid;
            let Ok(edge) = serde_json::from_str::<Doc>(&body) else { continue };
            let Some(source) = w.get(Table::DatabaseRows, super::str_of(&edge, "sourceId"))? else { continue };
            let database_id = super::str_of(&source, "databaseId");
            if super::str_of(&source, "workspaceId") != workspace || super::str_of(&edge, "databaseId") != database_id {
                continue;
            }
            let Some(database) = get_by(w, Table::Databases, &json!(database_id))? else { continue };
            let property = super::str_of(&edge, "propertyId");
            if field(&database, "workspaceId") != workspace
                || !super::database_computed::properties(&database).iter().any(|p| {
                    field(p, "id") == property
                        && field(p, "type") == "relation"
                        && relation_setting(p, "databaseId") == target.get("databaseId")
                })
            {
                continue;
            }
            if super::database_move_in::move_one(w, Table::DatabaseRelationEdges, &id, created, &body)? {
                w.conn()
                    .execute("delete from importedRows where id = ?1 and tbl = 'databaseRelationEdges'", [&id])
                    .map_err(anyhow::Error::from)?;
            }
        }
    }
    Ok(())
}

/// Before a row goes: takes it out of every relation cell that links to it, recorded in the same batch.
/// TS: databaseRelations.ts:239 clearIncoming
pub fn clear_incoming(w: &Write, me: &Doc, row_id: &str, batch_id: &str, undo_database_id: &Value) -> AppResult<()> {
    move_kept_incoming(w, row_id)?;
    let range = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", json!(row_id));
    loop {
        let page = walk_after(w, &range, None, 100)?;
        if page.is_empty() {
            break;
        }
        for e in page {
            let edge_id = e.get("_id").and_then(Value::as_str).unwrap_or_default().to_owned();
            let source = get_by(w, Table::DatabaseRows, field(&Value::Object(e.clone()), "sourceId"))?;
            let database = match &source {
                Some(s) => get_by(w, Table::Databases, field(s, "databaseId"))?,
                None => None,
            };
            // Every edge read is removed, here or by syncRelations; one left behind would be read again on every pass.
            let (Some(source), Some(database)) = (source, database) else {
                remove_edge(w, &edge_id)?;
                continue;
            };
            let property_id = e.get("propertyId").cloned().unwrap_or(Value::Null);
            let pkey = js_string(Some(&property_id));
            let before = source.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
            // A stale edge, whose cell no longer names this row (one that moved in from an export, say),
            // has nothing to clear. The core's own writes never leave one.
            if !list(before.get(&pkey)).iter().any(|id| id.as_str() == Some(row_id)) {
                remove_edge(w, &edge_id)?;
                continue;
            }
            let mut values = before.clone();
            let kept: Vec<Value> =
                list(before.get(&pkey)).iter().filter(|id| id.as_str() != Some(row_id)).cloned().collect();
            values.insert(pkey.clone(), Value::Array(kept.clone()));
            record(
                w,
                me,
                &source,
                &property_id,
                before.get(&pkey),
                Value::Array(kept),
                batch_id,
                Some(undo_database_id),
                false,
                history_relation_target(properties(&database), &pkey),
            )?;
            let touched = relation_touch(&database, values, me);
            let source_id = field(&source, "_id").as_str().unwrap_or_default().to_owned();
            w.patch(Table::DatabaseRows, &source_id, touched.clone())?;
            let after = touched.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
            sync_relations(w, me, &database, &source_id, &before, &after, batch_id)?;
            refresh_computed(w, &[source_id])?;
            // syncRelations removes it only for a relation the schema still has.
            if w.get(Table::DatabaseRelationEdges, &edge_id)?.is_some() {
                remove_edge(w, &edge_id)?;
            }
        }
    }
    Ok(())
}

/// Each relation's labels on a page of rows: the linked rows the member may see, with their titles and links, and
/// how many are hidden. Rows that already have them are left as they are. TS: databaseRelations.ts:357 relationRows
pub fn relation_rows(ctx: &Ctx, r: &Read, me: &Doc, database: &Value, rows: &mut [Value]) -> AppResult<()> {
    for p in super::database_computed::properties(database).iter().filter(|p| field(p, "type") == "relation") {
        let pid = js_string(Some(field(p, "id")));
        if rows.is_empty() {
            continue;
        }
        let target = swallow(target_for(ctx, r, me, p, false))?.ok();
        if target.is_some() && rows.iter().all(|row| row["relations"][&pid]["available"] == true) {
            continue;
        }
        let title = target.as_ref().and_then(title_of);
        let mut refs: Vec<Value> = Vec::new();
        for id in rows.iter().flat_map(|row| list(cell(row, field(p, "id")))) {
            if !refs.contains(id) {
                refs.push(id.clone());
            }
        }
        let mut visible: HashMap<String, Value> = HashMap::new();
        if let (Some(target), Some(title)) = (&target, title) {
            for slice in refs.chunks(500) {
                let selector =
                    RowSelector { row_ids: Some(slice), key_property: None, key_values: None, with_archived: false };
                let id = field(target, "_id").as_str().unwrap_or_default();
                for row in database_rows_for(r, id, field(target, "properties"), &selector)? {
                    // String(row.values[title.id] ?? 'Untitled')
                    let text = match cell(&row, field(title, "id")) {
                        None | Some(Value::Null) => "Untitled".to_owned(),
                        v => js_string(v),
                    };
                    let row_id = field(&row, "_id").clone();
                    visible.insert(
                        js_string(Some(&row_id)),
                        json!({ "id": row_id, "title": text, "href": row_href(target, &row_id) }),
                    );
                }
            }
        }
        for row in rows.iter_mut() {
            let refs = list(cell(row, field(p, "id")));
            let linked: Vec<Value> =
                refs.iter().filter_map(|id| id.as_str().and_then(|id| visible.get(id)).cloned()).collect();
            let label = json!({ "rows": linked, "hidden": refs.len() - linked.len(), "available": target.is_some() });
            let Some(row) = row.as_object_mut() else { continue };
            let relations = row.entry("relations").or_insert_with(|| Value::Object(Map::new()));
            if !relations.is_object() {
                *relations = Value::Object(Map::new());
            }
            relations.as_object_mut().unwrap().insert(pid.clone(), label);
            if target.is_none() {
                if let Some(values) = row.get_mut("values").and_then(Value::as_object_mut) {
                    values.remove(&pid);
                }
                row.insert("searchText".into(), json!(""));
            }
        }
    }
    Ok(())
}

/// When relation properties are deleted: empties their cells on every row, with their edges and paired cells, and
/// takes the paired property out of the other database. Returns the properties left. TS: databaseRelations.ts:314
pub fn remove_relations(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, properties: &Value) -> AppResult<Value> {
    let mut properties = properties.as_array().cloned().unwrap_or_default();
    let removed: Vec<Value> = super::database_computed::properties(database)
        .iter()
        .filter(|p| field(p, "type") == "relation" && !properties.iter().any(|q| field(q, "id") == field(p, "id")))
        .cloned()
        .collect();
    let database_id = field(database, "_id").as_str().unwrap_or_default().to_owned();
    for property in removed {
        let pid = js_string(Some(field(&property, "id")));
        let mut only = database.clone();
        only["properties"] = json!([property]);
        each_row_page(w, &database_id, |page| {
            for row in page {
                let before = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
                let mut values = before.clone();
                values.insert(pid.clone(), json!([]));
                let row_id = field(&row, "_id").as_str().unwrap_or_default().to_owned();
                let mut fields = Doc::new();
                fields.insert("values".into(), Value::Object(values.clone()));
                w.patch(Table::DatabaseRows, &row_id, fields)?;
                sync_relations(w, me, &only, &row_id, &before, &values, &random_uuid())?;
            }
            Ok(())
        })?;
        let paired = relation_setting(&property, "pairedPropertyId").filter(|v| truthy(Some(v)));
        let target = get_by(w, Table::Databases, relation_target(&property))?;
        if let (Some(paired), Some(target)) = (paired, target) {
            if field(&target, "_id") == field(database, "_id") {
                properties.retain(|p| field(p, "id") != paired);
            } else {
                remove_paired_property(ctx, w, me, &target, paired)?;
            }
        }
    }
    Ok(Value::Array(properties))
}

/// Removes the reciprocal property from the other database in the same transaction as the deletion. Its views lose
/// the property, as they do when the owner deletes a property directly. A formula or rollup that still reads it
/// rejects the whole deletion, so no database is left unable to open. TS: databaseRelations.ts:357
fn remove_paired_property(ctx: &Ctx, w: &Write, me: &Doc, target: &Value, paired: &Value) -> AppResult<()> {
    let mut left = target.clone();
    let kept: Vec<Value> =
        super::database_computed::properties(target).iter().filter(|p| field(p, "id") != paired).cloned().collect();
    left["properties"] = Value::Array(kept);
    // It binds formula names in these properties, which are the ones saved below.
    validate_computed(ctx, w, me, &mut left)?;
    let properties = left["properties"].clone();
    let target_id = field(target, "_id").as_str().unwrap_or_default().to_owned();
    let range = Index::get(Table::DatabaseViews, "by_databaseId")?.eq("databaseId", json!(target_id));
    for view in walk_after(w, &range, None, 50)? {
        let config = clean_config(&properties, view.get("config").unwrap_or(&Value::Null))?;
        let mut fields = Doc::new();
        fields.insert("config".into(), config);
        w.patch(Table::DatabaseViews, view.get("_id").and_then(Value::as_str).unwrap_or_default(), fields)?;
    }
    let relations = computed_relations(properties.as_array().map_or(&[], Vec::as_slice))?;
    let mut fields = Doc::new();
    fields.insert("properties".into(), properties);
    fields.insert("computedRelations".into(), Value::Array(relations));
    w.patch(Table::Databases, &target_id, fields)?;
    sync_stored_computed(w, &target_id)
}

/// A relation filter given as titles, as the row ids it means, with the checks a relation write makes.
/// TS: databaseRelations.ts:371 resolveRelationFilters
pub fn resolve_relation_filters(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    properties: &[Value],
    filter: &Value,
) -> AppResult<Value> {
    if let Some(children) = filter.get("filters") {
        let mut filters = Vec::new();
        for child in list(Some(children)) {
            filters.push(resolve_relation_filters(ctx, r, me, properties, child)?);
        }
        let mut out = filter.as_object().cloned().unwrap_or_default();
        out.insert("filters".into(), Value::Array(filters));
        return Ok(Value::Object(out));
    }
    let Some(property) = properties.iter().find(|p| field(p, "id") == field(filter, "propertyId")) else {
        return Ok(filter.clone());
    };
    if field(property, "type") != "relation" {
        return Ok(filter.clone());
    }
    let pid = js_string(Some(field(property, "id")));
    let op = field(filter, "op").as_str().unwrap_or_default();
    let value = field(filter, "value");
    // Titles resolve to row ids with the same permission and ambiguity checks as relation writes.
    let resolved = if ["contains", "not_contains"].contains(&op) && value.is_string() {
        let one = Map::from_iter([(pid.clone(), json!([value]))]);
        let values = resolve_relations(ctx, r, me, std::slice::from_ref(property), &one, &Map::new())?;
        // (values[property.id] as string[])[0]: none is undefined, which drops `value`.
        list(values.get(&pid)).first().cloned()
    } else if ["equals", "not_equals"].contains(&op) && value.is_array() {
        let all = Map::from_iter([(pid.clone(), value.clone())]);
        let values = resolve_relations(ctx, r, me, std::slice::from_ref(property), &all, &Map::new())?;
        values.get(&pid).cloned()
    } else {
        return Ok(filter.clone());
    };
    let mut out = filter.as_object().cloned().unwrap_or_default();
    match resolved {
        Some(v) => out.insert("value".into(), v),
        None => out.remove("value"),
    };
    Ok(Value::Object(out))
}

/// The database a relation query is about, its member, and that member as the reply's viewer.
/// TS: databaseRelations.ts:12-14 and :32-34
fn signed(ctx: &Ctx, r: &Read, database_id: &str) -> AppResult<(Doc, Doc, Viewer)> {
    id_arg(database_id, Table::Databases, "databaseId")?;
    let Some(db) = r.get(Table::Databases, database_id)? else { return Err(fail("not_found", "No such database")) };
    let me = require_member(ctx, r, str_of(&db, "workspaceId"))?;
    let database = database_for(ctx, r, &me, database_id, Level::View)?;
    let viewer = viewer_for(&me);
    Ok((database, me, viewer))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TargetsArgs {
    database_id: String,
}

/// The databases a relation property of this one may link to: every live one in the workspace the member may see.
/// TS: databaseRelations.ts:8 targets
fn targets(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let TargetsArgs { database_id } = args(a)?;
    let (_, me, viewer) = signed(ctx, r, &database_id)?;
    let ac = access(ctx, r, &me);
    let workspace_id = str_of(&me, "workspaceId");
    let candidates = r.scan(Table::Databases, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?;
    let mut out = Vec::new();
    for target in candidates.visible_take(&viewer, &in_workspace, 1000) {
        let t = target.get();
        if !truthy(t.get("archived")) && can(&ac, &Value::Object(t.clone()), Level::View)? {
            let props = list(t.get("properties"));
            let props = relation_properties(props, &restricted_relations(ctx, r, &me, props)?);
            out.push(target.map(|t| {
                // A field the database lacks is left out, as JSON leaves out undefined.
                let mut o = Map::new();
                for (to, from) in [("id", "_id"), ("name", "name")] {
                    if let Some(v) = t.get(from) {
                        o.insert(to.into(), v.clone());
                    }
                }
                o.insert("properties".into(), json!(props));
                Value::Object(o)
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PickArgs {
    database_id: String,
    #[serde(default, deserialize_with = "optional")]
    search: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

/// A page of a database's rows by title, for a relation picker. TS: databaseRelations.ts:27 pick
fn pick(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let PickArgs { database_id, search, cursor } = args(a)?;
    let (database, _, viewer) = signed(ctx, r, &database_id)?;
    let mut request = Map::new();
    if let Some(search) = search {
        request.insert("search".into(), json!(search));
    }
    if let Some(cursor) = cursor {
        request.insert("cursor".into(), json!(cursor));
    }
    request.insert("limit".into(), json!(50));
    let props = database.get("properties").cloned().unwrap_or(Value::Null);
    let result = database_view(r, &database_id, &props, &Value::Object(request))?;
    let title = properties(&Value::Object(database.clone())).iter().find(|p| field(p, "type") == "title").cloned();
    let title_id = title.as_ref().map(|t| js_string(Some(field(t, "id")))).unwrap_or_else(|| "undefined".into());
    let rows: Vec<Value> = list(result.get("rows"))
        .iter()
        .map(|row| {
            let shown = display_value(row.get("values").and_then(|v| v.get(&title_id)), None);
            json!({ "id": row["_id"], "title": if shown.is_empty() { "Untitled".to_owned() } else { shown } })
        })
        .collect();
    let reply = json!({ "rows": rows, "cursor": result.get("cursor").cloned().unwrap_or(Value::Null) });
    // The rows are the database's, which the member was just let see.
    check(&viewer, database, &in_workspace)
        .map(|d| d.map(|_| reply))
        .ok_or_else(|| fail("not_found", "No such database"))
}

pub const FUNCTIONS: Functions =
    &[("databaseRelations:targets", Run::Query(targets)), ("databaseRelations:pick", Run::Query(pick))];

/// Today's lib/databaseComputed.ts and lib/databaseRelations.ts, case by case, on the documents today's backend made
/// (krnl/tools/database-oracle/relations.mts writes relation_cases.json).
#[cfg(test)]
mod oracle {
    use std::collections::{HashMap, HashSet};
    use std::sync::Arc;

    use krnl_core::{table_number_of, AppError, Table};
    use krnl_store::{Store, Write};
    use serde_json::{json, Map, Value};

    use super::super::database_computed::*;
    use super::super::database_runtime::database_dependents;
    use super::*;
    use crate::rpc::Ctx;
    use crate::{App, Identity};

    struct Oracle {
        app: Arc<App>,
        dir: std::path::PathBuf,
        tokens: HashMap<String, String>,
    }

    impl Drop for Oracle {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn table(name: &str) -> Option<Table> {
        Table::ALL.into_iter().find(|t| t.name() == name)
    }

    /// Every row of every table, by id, with its table.
    fn dump(w: &Write) -> HashMap<String, (String, Value)> {
        let mut out = HashMap::new();
        for t in Table::ALL.into_iter().filter(|t| !t.name().starts_with('_')) {
            let mut stmt = w.conn().prepare(&format!("select id from {}", t.name())).unwrap();
            let ids: Vec<String> = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            for id in ids {
                let doc = w.get(t, &id).unwrap().unwrap();
                out.insert(id, (t.name().to_owned(), Value::Object(doc)));
            }
        }
        out
    }

    fn error_json(e: &AppError) -> Value {
        match e {
            AppError::App { code, message } => json!({ "code": code, "message": message }),
            e => json!({ "message": e.to_string() }),
        }
    }

    /// What is random by design or the clock's: ids made after the documents the cases start from, uuids, paired
    /// property ids and times. Numbers are compared as JavaScript has them, all doubles.
    struct Norm {
        known: HashSet<String>,
        ran_at: f64,
    }

    impl Norm {
        fn value(&self, v: &Value) -> Value {
            match v {
                Value::Number(n) => {
                    let n = n.as_f64().unwrap();
                    if n >= self.ran_at - 86_400_000.0 && n < 1e13 {
                        json!("<time>")
                    } else {
                        json!(n)
                    }
                }
                Value::String(s) => {
                    if table_number_of(s).is_some() && !self.known.contains(s) {
                        return json!("<new>");
                    }
                    if s.len() == 36 && s.chars().filter(|c| *c == '-').count() == 4 {
                        return json!("<uuid>");
                    }
                    if s.len() == 34 && s.starts_with("p_") && s[2..].chars().all(|c| c.is_ascii_hexdigit()) {
                        return json!("<paired>");
                    }
                    if s.len() == 24 && s.ends_with('Z') && s.as_bytes()[10] == b'T' {
                        let ms = super::super::js::date_parse(s);
                        if ms >= self.ran_at - 86_400_000.0 {
                            return json!("<time>");
                        }
                    }
                    v.clone()
                }
                Value::Array(a) => Value::Array(a.iter().map(|v| self.value(v)).collect()),
                Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), self.value(v))).collect()),
                _ => v.clone(),
            }
        }

        /// Documents as a sorted list of their normalised JSON, for comparing sets.
        fn set(&self, docs: impl Iterator<Item = Value>) -> Vec<String> {
            let mut out: Vec<String> = docs.map(|d| self.value(&d).to_string()).collect();
            out.sort();
            out
        }
    }

    fn load(name: &str, cases: &Value) -> Oracle {
        let dir = std::env::temp_dir().join(format!(
            "krnl-relation-oracle-{}-{name}-{}",
            std::process::id(),
            krnl_core::new_id(Table::Users)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_for_test(&dir.join("krnl.db"), &[9u8; 32]).unwrap();
        store
            .write(|w| {
                for d in cases["documents"].as_array().unwrap() {
                    let Some(t) = table(d["table"].as_str().unwrap()) else { continue };
                    let doc = d["doc"].as_object().unwrap();
                    let body: Map<String, Value> =
                        doc.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect();
                    w.conn().execute(
                        &format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", t.name()),
                        krnl_store::rusqlite::params![
                            doc["_id"].as_str().unwrap(),
                            doc["_creationTime"].as_f64().unwrap(),
                            Value::Object(body).to_string()
                        ],
                    )?;
                }
                // Each person signs in as they did on today's backend.
                for (user_id, token) in cases["identities"].as_object().unwrap() {
                    krnl_store::sign_in::bind(w, token.as_str().unwrap(), user_id, krnl_store::sign_in::Via::Import)?;
                }
                Ok(())
            })
            .unwrap();
        let tokens = cases["identities"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(id, token)| (id.clone(), token.as_str().unwrap().to_owned()))
            .collect();
        let owner = Identity { token_identifier: "test|Owner".into(), name: "Owner".into(), email: String::new() };
        Oracle { app: Arc::new(App::new(store, owner, None)), dir, tokens }
    }

    fn props(v: &Value) -> Vec<Value> {
        v.as_array().cloned().unwrap_or_default()
    }

    fn object(v: &Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    fn strings(v: &Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect()
    }

    /// One case, as the Rust port answers it.
    fn run(o: &Oracle, w: &Write, c: &Value) -> AppResult<Value> {
        let args = c["args"].as_array().unwrap();
        let a = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
        // The member a case runs as, and a call context for its person.
        let me = a(0).as_object().cloned();
        let identity = me.as_ref().map(|m| Identity {
            token_identifier: o
                .tokens
                .get(m.get("userId").and_then(Value::as_str).unwrap_or_default())
                .cloned()
                .unwrap_or_default(),
            name: String::new(),
            email: String::new(),
        });
        let anyone = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&o.app, identity.as_ref().unwrap_or(&anyone));
        let m = || me.clone().expect("the case names a member");
        let fname = c["fn"].as_str().unwrap();
        Ok(match fname {
            "computedRelations" => json!(computed_relations(&props(&a(0)))?),
            "computedReferences" => json!(computed_references(&props(&a(0)), &a(1))),
            "rollupValue" => {
                rollup_value(&a(0), a(1).as_array().unwrap(), a(2).as_u64().unwrap() as usize).map_err(thrown)?
            }
            "computeRows" => {
                let member = m_opt(&me);
                let rows = props(&a(2));
                json!(compute_rows(w, member.as_ref().map(|m| (&ctx, m)), &a(1), &rows)?)
            }
            "relationRows" => {
                let mut rows = props(&a(2));
                relation_rows(&ctx, w, &m(), &a(1), &mut rows)?;
                json!(rows)
            }
            "resolveRelations" => {
                Value::Object(resolve_relations(&ctx, w, &m(), &props(&a(1)), &object(&a(2)), &object(&a(3)))?)
            }
            "presetRelations" => Value::Object(preset_relations(&ctx, w, &m(), &props(&a(1)), &object(&a(2)))?),
            "resolveRelationFilters" => resolve_relation_filters(&ctx, w, &m(), &props(&a(1)), &a(2))?,
            "readsClock" => json!(reads_clock(w, &a(0))?),
            "assertComputedVisible" => {
                assert_computed_visible(&ctx, w, &m(), &a(1), &props(&a(2)), a(3).as_bool().unwrap())?;
                Value::Null
            }
            "validateComputed" => {
                let mut database = a(1);
                validate_computed(&ctx, w, &m(), &mut database)?;
                database
            }
            "databaseDependents" => {
                let mut rows = database_dependents(w, &strings(&a(0)))?;
                rows.sort_by(|x, y| x["_id"].as_str().cmp(&y["_id"].as_str()));
                json!(rows)
            }
            // A row's write that is not a helper's, so the next case starts from the same row.
            "patch" => {
                w.patch(Table::DatabaseRows, a(0).as_str().unwrap(), object(&a(1)))?;
                Value::Null
            }
            "targets" => targets(&ctx, w, a(1))?.into_inner(),
            "pick" => pick(&ctx, w, a(1))?.into_inner(),
            "storeComputed" => {
                store_computed(w, &a(0), &props(&a(1)))?;
                Value::Null
            }
            "refreshComputed" => {
                refresh_computed(w, &strings(&a(0)))?;
                Value::Null
            }
            "syncRelations" => {
                let row_id = a(2).as_str().unwrap().to_owned();
                let mut fields = krnl_store::Doc::new();
                fields.insert("values".into(), a(4));
                w.patch(Table::DatabaseRows, &row_id, fields)?;
                sync_relations(w, &m(), &a(1), &row_id, &object(&a(3)), &object(&a(4)), a(5).as_str().unwrap())?;
                Value::Null
            }
            "clearIncoming" => {
                clear_incoming(w, &m(), a(1).as_str().unwrap(), a(2).as_str().unwrap(), &a(3))?;
                Value::Null
            }
            "prepareLocalComputed" => {
                prepare_local_computed(&ctx, w, &m(), &a(1), &a(2))?;
                Value::Null
            }
            "syncStoredComputed" => {
                sync_stored_computed(w, a(0).as_str().unwrap())?;
                Value::Null
            }
            "refreshDatabaseComputed" => {
                refresh_database_computed(w, a(0).as_str().unwrap())?;
                Value::Null
            }
            "prepareRelations" => prepare_relations(&ctx, w, &m(), &a(1), &a(2))?,
            "removeRelations" => remove_relations(&ctx, w, &m(), &a(1), &a(2))?,
            "refreshInsertedComputed" => {
                refresh_inserted_computed(w, &a(0), &props(&a(1)))?;
                Value::Null
            }
            other => panic!("no case runner for {other}"),
        })
    }

    fn m_opt(me: &Option<Map<String, Value>>) -> Option<Map<String, Value>> {
        me.clone()
    }

    #[test]
    fn computed_values_and_relations_match_typescript() {
        let cases: Value = serde_json::from_str(include_str!("relation_cases.json")).unwrap();
        let o = load("all", &cases);
        let known: HashSet<String> = cases["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["doc"]["_id"].as_str().unwrap().to_owned())
            .collect();
        let norm = Norm { known, ran_at: cases["ranAt"].as_f64().unwrap() };
        // Today's documents as each case left them, to name what a case removed.
        let mut theirs: HashMap<String, Value> = cases["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| (d["doc"]["_id"].as_str().unwrap().to_owned(), d["doc"].clone()))
            .collect();
        let mut failures = Vec::new();
        for (i, c) in cases["cases"].as_array().unwrap().iter().enumerate() {
            let label = format!("#{i} {}", c["fn"].as_str().unwrap());
            let mut answer = None;
            let mut changes = None;
            let _ = o.app.store.write(|w| {
                let before = dump(w);
                let got = run(&o, w, c);
                let failed = got.is_err();
                answer = Some(got.map_err(|e| error_json(&e)));
                if failed {
                    anyhow::bail!("roll back");
                }
                let after = dump(w);
                let mut changed = Vec::new();
                let mut added = Vec::new();
                for (id, (_, doc)) in &after {
                    match before.get(id) {
                        None => added.push(doc.clone()),
                        Some((_, b)) if b != doc => changed.push(doc.clone()),
                        _ => {}
                    }
                }
                let removed: Vec<Value> =
                    before.iter().filter(|(id, _)| !after.contains_key(*id)).map(|(_, (_, d))| d.clone()).collect();
                changes = Some((changed, added, removed));
                Ok(())
            });
            let answer = answer.unwrap();
            let expected = match c.get("error") {
                Some(e) => Err(e.clone()),
                None => Ok(c["ok"].clone()),
            };
            let expected_n = expected.as_ref().map(|v| norm.value(v)).map_err(|e| e.clone());
            let answer_n = answer.as_ref().map(|v| norm.value(v)).map_err(|e| e.clone());
            if expected_n != answer_n {
                failures.push(format!("{label}: expected {expected_n:?}\n  got {answer_n:?}"));
            }
            if let Some(diff) = c.get("changed") {
                let (changed, added, removed) = changes.unwrap_or_default();
                let core = |d: &&Value| table(d["table"].as_str().unwrap()).is_some();
                let their_changed = diff["changed"].as_array().unwrap().iter().filter(core).map(|d| d["doc"].clone());
                let their_added = diff["added"].as_array().unwrap().iter().filter(core).map(|d| d["doc"].clone());
                let their_removed: Vec<Value> = diff["removed"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|id| theirs.get(id.as_str().unwrap()).cloned())
                    .collect();
                for (what, ours, theirs) in [
                    ("changed", norm.set(changed.into_iter()), norm.set(their_changed)),
                    ("added", norm.set(added.into_iter()), norm.set(their_added)),
                    ("removed", norm.set(removed.into_iter()), norm.set(their_removed.into_iter())),
                ] {
                    if ours != theirs {
                        failures.push(format!("{label}: {what} differs\n  expected {theirs:#?}\n  got {ours:#?}"));
                    }
                }
                for d in diff["changed"].as_array().unwrap().iter().chain(diff["added"].as_array().unwrap()) {
                    theirs.insert(d["doc"]["_id"].as_str().unwrap().to_owned(), d["doc"].clone());
                }
                for id in diff["removed"].as_array().unwrap() {
                    theirs.remove(id.as_str().unwrap());
                }
            }
        }
        assert!(
            failures.is_empty(),
            "{} of {} cases differ:\n{}",
            failures.len(),
            cases["cases"].as_array().unwrap().len(),
            failures.join("\n")
        );
    }
}

#[cfg(test)]
#[test]
fn merged_relation_cells_materialize_one_local_edge_and_clear_it() {
    use crate::functions::{fields, world::World};

    let f = World::new("sync-relation-projection");
    let store = &f.app.store;
    let (source, target) = store
        .write(|w| {
            let db = w.insert(Table::Databases, fields(json!({"workspaceId":f.ws,"name":"Relations"})))?;
            w.patch(
                Table::Databases,
                &db,
                fields(json!({"properties":[
                    {"id":"relation","type":"relation","settings":{"relation":{"databaseId":db}}}
                ]})),
            )?;
            let target = w.insert(Table::DatabaseRows, fields(json!({"workspaceId":f.ws,"databaseId":db})))?;
            let source = w.insert(
                Table::DatabaseRows,
                fields(json!({
                    "workspaceId":f.ws,"databaseId":db,"values":{"relation":[target, target]}
                })),
            )?;
            Ok((source, target))
        })
        .unwrap();
    let before = store.ops_since(0, 100).unwrap();
    store
        .write(|w| {
            let adjacent = rebuild_relation_edges(w, std::slice::from_ref(&source))?;
            assert!(adjacent.contains(&target));
            rebuild_relation_edges(w, std::slice::from_ref(&source))?;
            assert_eq!(w.count(Table::DatabaseRelationEdges, &[("targetId", json!(target))])?, 1);
            Ok(())
        })
        .unwrap();
    assert_eq!(store.ops_since(0, 100).unwrap(), before);
    store
        .write(|w| {
            w.patch(Table::DatabaseRows, &source, fields(json!({"values":{"relation":[]}})))?;
            let adjacent = rebuild_relation_edges(w, std::slice::from_ref(&source))?;
            assert!(adjacent.contains(&target));
            assert_eq!(w.count(Table::DatabaseRelationEdges, &[("targetId", json!(target))])?, 0);
            Ok(())
        })
        .unwrap();
}

#[cfg(test)]
#[test]
fn paired_relation_projection_applies_the_latest_accepted_cell_to_both_directions() {
    use crate::functions::{fields, world::World};

    let f = World::new("sync-paired-relation");
    let store = &f.app.store;
    let (source, target) = store
        .write(|w| {
            w.enable_sync_capture_v2([5; 32])?;
            let db = w.insert(Table::Databases, fields(json!({"workspaceId":f.ws,"name":"Pairs"})))?;
            w.patch(Table::Databases, &db, fields(json!({"properties":[
            {"id":"forward","type":"relation","settings":{"relation":{"databaseId":db,"pairedPropertyId":"back"}}},
            {"id":"back","type":"relation","settings":{"relation":{"databaseId":db,"pairedPropertyId":"forward"}}}
        ]})))?;
            let target =
                w.insert(Table::DatabaseRows, fields(json!({"workspaceId":f.ws,"databaseId":db,"values":{}})))?;
            let source = w.insert(
                Table::DatabaseRows,
                fields(json!({
                    "workspaceId":f.ws,"databaseId":db,"values":{"forward":[target]}
                })),
            )?;
            Ok((source, target))
        })
        .unwrap();
    let rebuild = |id: &str| {
        let before = store.ops_since(0, 10_000).unwrap();
        store
            .write(|w| {
                rebuild_relation_edges(w, &[id.to_owned()])?;
                Ok(())
            })
            .unwrap();
        assert_eq!(store.ops_since(0, 10_000).unwrap(), before);
    };
    let get = |id: &str, property: &str| {
        store.read(|r| Ok(r.get(Table::DatabaseRows, id)?.unwrap()["values"][property].clone())).unwrap()
    };
    rebuild(&source);
    assert_eq!(get(&target, "back"), json!([source]));
    store.write(|w| w.patch(Table::DatabaseRows, &target, fields(json!({"values":{"back":[]}})))).unwrap();
    rebuild(&target);
    assert_eq!(get(&source, "forward"), json!([]));
    assert_eq!(store.read(|r| r.count(Table::DatabaseRelationEdges, &[])).unwrap(), 0);
}

#[cfg(test)]
#[test]
fn tombstoned_target_is_removed_from_the_surviving_cell_and_reverse_index() {
    use crate::functions::{fields, world::World};
    let world = World::new("relation-target-tombstone");
    world
        .app
        .store
        .write(|w| {
            w.enable_sync_capture_v2([11; 32])?;
            let db = w.insert(Table::Databases, fields(json!({"workspaceId":world.ws})))?;
            w.patch(
                Table::Databases,
                &db,
                fields(json!({"properties":[
                    {"id":"rel","type":"relation","settings":{"relation":{"databaseId":db}}}
                ]})),
            )?;
            let mk_row = |values| {
                w.insert(Table::DatabaseRows, fields(json!({"workspaceId":world.ws,"databaseId":db,"values":values})))
            };
            let target = mk_row(json!({}))?;
            let source = mk_row(json!({"rel":[target]}))?;
            rebuild_relation_edges(w, std::slice::from_ref(&source))?;
            assert_eq!(w.count(Table::DatabaseRelationEdges, &[("targetId", json!(target))])?, 1);
            w.delete(Table::DatabaseRows, &target)?;
            rebuild_relation_edges(w, std::slice::from_ref(&target))?;
            assert_eq!(w.get(Table::DatabaseRows, &source)?.unwrap()["values"]["rel"], json!([]));
            assert_eq!(w.count(Table::DatabaseRelationEdges, &[("targetId", json!(target))])?, 0);
            Ok(())
        })
        .unwrap();
}

#[cfg(test)]
#[test]
fn reciprocal_replay_respects_a_full_accepted_cell_in_either_order() {
    use crate::functions::{fields, world::World};
    for backwards in [false, true] {
        let world = World::new("relation-capacity");
        world
            .app
            .store
            .write(|w| {
                w.enable_sync_capture_v2([13; 32])?;
                let db = w.insert(Table::Databases, fields(json!({"workspaceId":world.ws})))?;
                w.patch(Table::Databases, &db, fields(json!({"properties":[
                {"id":"forward","type":"relation","settings":{"relation":{"databaseId":db,"pairedPropertyId":"back"}}},
                {"id":"back","type":"relation","settings":{"relation":{"databaseId":db,"pairedPropertyId":"forward"}}}
            ]})))?;
                let row = |values| {
                    w.insert(
                        Table::DatabaseRows,
                        fields(json!({
                            "workspaceId":world.ws,"databaseId":db,"values":values
                        })),
                    )
                };
                let kept = (0..200).map(|_| row(json!({}))).collect::<anyhow::Result<Vec<_>>>()?;
                let source = row(json!({"forward":kept}))?;
                let losing = row(json!({"back":[source]}))?;
                let order = if backwards { [&losing, &source] } else { [&source, &losing] };
                for id in order {
                    rebuild_relation_edges(w, std::slice::from_ref(id))?;
                }
                let forward = &w.get(Table::DatabaseRows, &source)?.unwrap()["values"]["forward"];
                assert_eq!(forward.as_array().unwrap().len(), 200);
                assert!(!forward.as_array().unwrap().contains(&json!(losing)));
                assert_eq!(w.get(Table::DatabaseRows, &losing)?.unwrap()["values"]["back"], json!([]));
                Ok(())
            })
            .unwrap();
    }
}
