//! Computed database values: rollups and formulas, over a row's own cells and, through relations, other rows'.
//! A page of rows is computed when it is read; the values a saved view filters, sorts or groups by are also stored
//! on the rows, and computed again when a row they read changes. TS: hub/convex/lib/databaseComputed.ts.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Read, Write};
use serde_json::{json, Map, Value};

use super::args::{args, id_arg};
use super::database_formula::{
    evaluate_formula, formula_dependencies, formula_input, formula_result, parse_formula, FormulaContext, Node,
};
use super::database_runtime::{
    announce_database_rows, announce_relation_sources, clear_database_computed, database_dependents, database_rows_for,
    replace_documents, walk_after, RowSelector,
};
use super::database_shared::{computed, display_value, field, instant_ms, js_string, result_type, stable_serialize};
use super::database_values::error_text;
use super::js::{js_number, to_iso_string, truthy};
use super::now_ms;
use super::{Job, Jobs};
use crate::access::{access, Access, Feature, Level, Place};
use crate::rpc::Ctx;
use crate::App;

/// TS: hub/convex/databases.ts:1062 refreshTimeFormulas, which this module schedules. It moves to databases.rs
/// with the rest of that module.
pub const JOBS: Jobs = &[("databases:refreshTimeFormulas", Job::Mutation(refresh_time_formulas))];

/// What JavaScript code throws as `new Error(message)`: a 500 in the hub.
pub(super) fn thrown(message: impl Into<String>) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.into()))
}

fn fail(code: &'static str, message: &str) -> AppError {
    AppError::app(code, message)
}

/// A database's properties.
pub(super) fn properties(database: &Value) -> &[Value] {
    field(database, "properties").as_array().map_or(&[], Vec::as_slice)
}

/// `Array.isArray(v) ? v : []`
pub(super) fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// A row's cell.
pub(super) fn cell<'a>(row: &'a Value, property_id: &Value) -> Option<&'a Value> {
    row.get("values").and_then(|v| v.get(property_id.as_str()?))
}

/// `ctx.db.normalizeId(table, id)`: the id when it is one of that table's.
pub(super) fn normalize(table: Table, id: &Value) -> Option<&str> {
    id.as_str().filter(|id| is_id_of(id, table))
}

/// `ctx.db.get(table, normalizeId(table, id))`.
pub(super) fn get_by(r: &Read, table: Table, id: &Value) -> AppResult<Option<Value>> {
    Ok(match normalize(table, id) {
        Some(id) => r.get(table, id)?.map(Value::Object),
        None => None,
    })
}

/// `p.settings?.relation?.databaseId`, the target of a relation property.
pub(super) fn relation_target(p: &Value) -> &Value {
    p.pointer("/settings/relation/databaseId").unwrap_or(&Value::Null)
}

/// `access(ctx, me).can(database, 'docs', need)`
pub(super) fn can(a: &Access, database: &Value, need: Level) -> AppResult<bool> {
    let place = Place {
        project_id: database.get("projectId").and_then(Value::as_str).map(str::to_owned),
        folder_id: database.get("folderId").and_then(Value::as_str).map(str::to_owned),
    };
    a.can(&place, Feature::Docs, need)
}

/// A formula's dependencies: the properties it names and the related values it reads.
struct Dependencies {
    properties: Vec<String>,
    related: Vec<(String, String)>,
}

fn dependencies(expression: &str) -> Result<Dependencies, String> {
    let deps = formula_dependencies(&parse_formula(expression)?)?;
    Ok(Dependencies {
        properties: list(deps.get("properties")).iter().map(|v| js_string(Some(v))).collect(),
        related: list(deps.get("related"))
            .iter()
            .map(|d| (js_string(Some(field(d, "relation"))), js_string(Some(field(d, "property")))))
            .collect(),
    })
}

/// `formulaDependencies(parseFormula(expression))` where today's code lets what it throws escape.
fn dependencies_or_throw(expression: &str) -> AppResult<Dependencies> {
    dependencies(expression).map_err(thrown)
}

/// `config.bindings?.[name]`
fn binding<'a>(config: &'a Value, map: &str, key: &str) -> Option<&'a Value> {
    config.get(map).and_then(|m| m.get(key))
}

/// `p.name === name || p.id === config.bindings?.[name]`
fn names(p: &Value, name: &str, bound: Option<&Value>) -> bool {
    field(p, "name").as_str() == Some(name) || bound.is_some_and(|b| field(p, "id") == b)
}

/// The relations a database's rollups and formulas read through, so a change of a linked row refreshes them.
/// TS: databaseComputed.ts:36 computedRelations
pub fn computed_relations(properties: &[Value]) -> AppResult<Vec<Value>> {
    let mut ids: Vec<Value> = Vec::new();
    let mut add = |id: Value| {
        if !ids.contains(&id) {
            ids.push(id);
        }
    };
    for p in properties {
        let ty = field(p, "type");
        if ty == "rollup" && truthy(p.pointer("/settings/rollup")) {
            add(p.pointer("/settings/rollup/relationId").cloned().unwrap_or(Value::Null));
        }
        if ty == "formula" && truthy(p.pointer("/settings/formula")) {
            let config = &p["settings"]["formula"];
            for name in dependencies_or_throw(&js_string(Some(field(config, "expression"))))?.properties {
                let bound = binding(config, "bindings", &name);
                if let Some(relation) =
                    properties.iter().find(|q| names(q, &name, bound) && field(q, "type") == "relation")
                {
                    add(field(relation, "id").clone());
                }
            }
        }
    }
    Ok(ids)
}

/// The computed properties a view request filters, sorts, groups or totals by. TS: databaseComputed.ts:50
pub fn computed_references(properties: &[Value], request: &Value) -> Vec<Value> {
    let mut ids: Vec<Value> = list(request.get("sorts")).iter().map(|s| field(s, "propertyId").clone()).collect();
    fn filter(f: &Value, ids: &mut Vec<Value>) {
        if let Some(filters) = f.get("filters") {
            for child in list(Some(filters)) {
                filter(child, ids);
            }
        } else {
            ids.push(field(f, "propertyId").clone());
        }
    }
    if truthy(request.get("filters")) {
        filter(&request["filters"], &mut ids);
    }
    if truthy(request.get("groupBy")) {
        ids.push(request["groupBy"].clone());
    }
    if let Some(totals) = request.get("totals").and_then(Value::as_object) {
        ids.extend(totals.keys().map(|k| json!(k)));
    }
    properties
        .iter()
        .filter(|p| computed(field(p, "type")) && ids.contains(field(p, "id")))
        .map(|p| field(p, "id").clone())
        .collect()
}

/// One rollup's value over the linked rows' values. TS: databaseComputed.ts:62 rollupValue
pub fn rollup_value(property: &Value, values: &[Value], count: usize) -> Result<Value, String> {
    let operation = property.pointer("/settings/rollup/operation").and_then(Value::as_str);
    let present: Vec<&Value> = values
        .iter()
        .filter(|v| !v.is_null() && v.as_str() != Some("") && v.as_array().is_none_or(|a| !a.is_empty()))
        .collect();
    match operation {
        Some("count") => return Ok(json!(count)),
        Some("count_values") => return Ok(json!(present.len())),
        Some("percent_checked") => {
            return Ok(if values.is_empty() {
                json!(0)
            } else {
                js_number(values.iter().filter(|v| **v == Value::Bool(true)).count() as f64 / values.len() as f64)
            })
        }
        Some(op @ ("earliest" | "latest")) => {
            let mut dates: Vec<Option<Value>> = Vec::with_capacity(present.len());
            for v in &present {
                dates.push(match v {
                    Value::Object(o) => o.get("start").cloned(),
                    Value::Number(n) => {
                        Some(json!(to_iso_string(n.as_f64().unwrap()).ok_or("Invalid time value".to_owned())?))
                    }
                    v => Some(json!(js_string(Some(v)))),
                });
            }
            if dates.is_empty() {
                return Ok(Value::Null);
            }
            // dates.sort((a, b) => instantMs(a) - instantMs(b)): a comparison that is NaN counts as equal, and
            // JavaScript's sort puts every undefined last without comparing it.
            let key = |d: &Option<Value>| instant_ms(&js_string(d.as_ref()));
            let undefined = dates.iter().filter(|d| d.is_none()).count();
            dates.retain(Option::is_some);
            dates.sort_by(|a, b| (key(a) - key(b)).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal));
            dates.extend(std::iter::repeat_n(None, undefined));
            let chosen = if op == "earliest" { dates.swap_remove(0) } else { dates.pop().unwrap() };
            let mut out = Map::new();
            if let Some(start) = chosen {
                out.insert("start".into(), start);
            }
            return Ok(Value::Object(out));
        }
        _ => {}
    }
    let numbers: Vec<f64> = present.iter().filter_map(|v| v.as_f64()).collect();
    if numbers.len() != present.len() {
        return Err("Rollup needs numeric values".into());
    }
    if operation == Some("sum") {
        return Ok(js_number(numbers.iter().fold(0.0, |a, b| a + b)));
    }
    if numbers.is_empty() {
        return Ok(Value::Null);
    }
    match operation {
        Some("average") => Ok(js_number(numbers.iter().fold(0.0, |a, b| a + b) / numbers.len() as f64)),
        Some("min") => Ok(js_number(numbers.iter().copied().fold(f64::INFINITY, f64::min))),
        Some("max") => Ok(js_number(numbers.iter().copied().fold(f64::NEG_INFINITY, f64::max))),
        _ => Err("Unknown rollup operation".into()),
    }
}

// Bounds on preloading related rows for one computed page: relation hops and rows fetched in total.
const PRELOAD_HOPS: usize = 3;
const PRELOAD_ROWS: usize = 20_000;

/// Why a computed value could not be had: a message for the cell, or a failure of the store itself, which ends
/// the call as it ends the hub's transaction.
enum Fault {
    Message(String),
    Fatal(AppError),
}

impl From<AppError> for Fault {
    fn from(e: AppError) -> Fault {
        match e {
            // fail(): a ConvexError, whose message is its data as JSON.
            e @ AppError::App { .. } => Fault::Message(error_text(&e)),
            e => Fault::Fatal(e),
        }
    }
}

fn message(m: impl Into<String>) -> Fault {
    Fault::Message(m.into())
}

type Computed<T> = Result<T, Fault>;

/// One call's computation: the databases and rows it has read, and the values it has worked out.
/// TS: databaseComputed.ts:99 class Computation
struct Computation<'a> {
    r: &'a Read<'a>,
    /// Who reads, or None for the system, which sees every database of the workspace.
    me: Option<(&'a Doc, Access<'a>)>,
    databases: RefCell<HashMap<String, Value>>,
    rows: RefCell<HashMap<String, Value>>,
    results: RefCell<HashMap<String, Value>>,
    visiting: RefCell<HashSet<String>>,
    steps: Cell<u64>,
    expressions: RefCell<HashMap<String, Rc<Node>>>,
    now: f64,
    /// A store failure met inside a formula's evaluation, which can only pass a message back.
    fatal: RefCell<Option<AppError>>,
}

impl<'a> Computation<'a> {
    fn new(r: &'a Read<'a>, me: Option<(&'a Ctx<'a>, &'a Doc)>) -> Computation<'a> {
        Computation {
            r,
            me: me.map(|(ctx, m)| (m, access(ctx, r, m))),
            databases: RefCell::default(),
            rows: RefCell::default(),
            results: RefCell::default(),
            visiting: RefCell::default(),
            steps: Cell::new(0),
            expressions: RefCell::default(),
            now: now_ms(),
            fatal: RefCell::default(),
        }
    }

    fn database(&self, id: &Value) -> Computed<Value> {
        let key = js_string(Some(id));
        if let Some(db) = self.databases.borrow().get(&key) {
            return Ok(db.clone());
        }
        let db = get_by(self.r, Table::Databases, id)?;
        let restricted = match (&db, &self.me) {
            (None, _) => true,
            (Some(db), _) if truthy(db.get("archived")) => true,
            (Some(db), Some((me, a))) => {
                field(db, "workspaceId") != me.get("workspaceId").unwrap_or(&Value::Null) || !can(a, db, Level::View)?
            }
            _ => false,
        };
        if restricted {
            return Err(message("Related database is restricted"));
        }
        let db = db.unwrap();
        self.databases.borrow_mut().insert(key, db.clone());
        Ok(db)
    }

    /// Loads the rows that formulas and rollups can reach through relations, one hop at a time: each hop fetches
    /// every linked row of the previous hop in batches of 500. Traversal stops after PRELOAD_HOPS or PRELOAD_ROWS;
    /// a row beyond either limit is still read on demand by `related`.
    fn preload(&self, database: &Value, rows: &[Value]) {
        self.databases.borrow_mut().insert(js_string(Some(field(database, "_id"))), database.clone());
        for r in rows {
            self.rows.borrow_mut().insert(js_string(Some(field(r, "_id"))), r.clone());
        }
        let mut frontier: Vec<(Value, Vec<Value>)> = vec![(database.clone(), rows.to_vec())];
        let mut loaded = 0;
        let mut hop = 0;
        while hop < PRELOAD_HOPS && !frontier.is_empty() && loaded < PRELOAD_ROWS {
            let mut next = Vec::new();
            for (db, level) in &frontier {
                for p in properties(db).iter().filter(|p| field(p, "type") == "relation") {
                    // An error is reported only by a property that uses this relation.
                    let Ok(target) = self.database(relation_target(p)) else { continue };
                    let mut ids: Vec<Value> = Vec::new();
                    for id in level.iter().flat_map(|r| list(cell(r, field(p, "id")))) {
                        if !ids.contains(id) && !id.as_str().is_some_and(|id| self.rows.borrow().contains_key(id)) {
                            ids.push(id.clone());
                        }
                    }
                    let mut linked_rows = Vec::new();
                    let mut offset = 0;
                    while offset < ids.len() && loaded < PRELOAD_ROWS {
                        let slice = &ids[offset..ids.len().min(offset + 500)];
                        let selector = RowSelector {
                            row_ids: Some(slice),
                            key_property: None,
                            key_values: None,
                            with_archived: false,
                        };
                        let Ok(linked) = database_rows_for(
                            self.r,
                            string_of(&target, "_id"),
                            field(&target, "properties"),
                            &selector,
                        ) else {
                            break;
                        };
                        for r in &linked {
                            self.rows.borrow_mut().insert(js_string(Some(field(r, "_id"))), r.clone());
                        }
                        loaded += linked.len();
                        linked_rows.extend(linked);
                        offset += 500;
                    }
                    if !linked_rows.is_empty() {
                        next.push((target, linked_rows));
                    }
                }
            }
            frontier = next;
            hop += 1;
        }
    }

    /// The relations of a row as a page shows them: each linked row's title and link, and how many are hidden.
    fn labels(&self, database: &Value, row: &Value) -> Value {
        let mut relations = Map::new();
        for p in properties(database).iter().filter(|p| field(p, "type") == "relation") {
            let databases = self.databases.borrow();
            let target = databases.get(&js_string(Some(relation_target(p))));
            let title = target.and_then(|t| properties(t).iter().find(|p| field(p, "type") == "title"));
            let refs = list(cell(row, field(p, "id")));
            let rows = self.rows.borrow();
            let shown: Vec<Value> = refs
                .iter()
                .filter_map(|id| {
                    let (target, title) = (target?, title?);
                    let linked = rows.get(id.as_str()?)?;
                    if truthy(linked.get("archived")) || field(linked, "databaseId") != field(target, "_id") {
                        return None;
                    }
                    let text = display_value(cell(linked, field(title, "id")), None);
                    Some(json!({
                        "id": id,
                        "title": if text.is_empty() { "Untitled".to_owned() } else { text },
                        "href": row_href(target, id),
                    }))
                })
                .collect();
            relations.insert(
                js_string(Some(field(p, "id"))),
                json!({ "rows": shown, "hidden": refs.len() - shown.len(), "available": target.is_some() }),
            );
        }
        Value::Object(relations)
    }

    /// A linked row, read when the preload did not reach it.
    fn linked(&self, id: &Value) -> Computed<Option<Value>> {
        let Some(key) = id.as_str() else { return Ok(None) };
        if !self.rows.borrow().contains_key(key) {
            if let Some(linked) = get_by(self.r, Table::DatabaseRows, id)? {
                self.rows.borrow_mut().insert(key.to_owned(), linked);
            }
        }
        Ok(self.rows.borrow().get(key).cloned())
    }

    fn related(
        &self,
        database: &Value,
        row: &Value,
        relation_name: &str,
        property_name: &str,
        depth: usize,
    ) -> Computed<Vec<Value>> {
        let relation = properties(database)
            .iter()
            .find(|p| {
                (field(p, "name").as_str() == Some(relation_name) || field(p, "id").as_str() == Some(relation_name))
                    && field(p, "type") == "relation"
            })
            .ok_or_else(|| message("Related values need a relation property"))?;
        let target = self.database(relation_target(relation))?;
        let property = properties(&target)
            .iter()
            .find(|p| {
                field(p, "name").as_str() == Some(property_name) || field(p, "id").as_str() == Some(property_name)
            })
            .ok_or_else(|| message("Related property is missing"))?;
        let mut values = Vec::new();
        for id in list(cell(row, field(relation, "id"))) {
            if let Some(linked) = self.linked(id)? {
                if !truthy(linked.get("archived")) && field(&linked, "databaseId") == field(&target, "_id") {
                    let value = self.value(&target, &linked, property, depth + 1)?;
                    values.push(formula_input(property, Some(&value)));
                }
            }
        }
        Ok(values)
    }

    /// A fault as a formula's evaluation can carry it: a store failure is kept aside and found again after.
    fn carry<T>(&self, r: Computed<T>) -> Result<T, String> {
        r.map_err(|f| match f {
            Fault::Message(m) => m,
            Fault::Fatal(e) => {
                let text = e.to_string();
                self.fatal.borrow_mut().get_or_insert(e);
                text
            }
        })
    }

    fn value(&self, database: &Value, row: &Value, property: &Value, depth: usize) -> Computed<Value> {
        self.steps.set(self.steps.get() + 1);
        if self.steps.get() > 1_000_000 || depth > 24 {
            return Err(message("Computed dependency limit reached"));
        }
        if !computed(field(property, "type")) {
            return Ok(cell(row, field(property, "id")).cloned().unwrap_or(Value::Null));
        }
        let key = format!("{}:{}", js_string(Some(field(row, "_id"))), js_string(Some(field(property, "id"))));
        if let Some(v) = self.results.borrow().get(&key) {
            return Ok(v.clone());
        }
        if !self.visiting.borrow_mut().insert(key.clone()) {
            return Err(message("Circular computed dependency"));
        }
        let result = self.compute(database, row, property, depth);
        self.visiting.borrow_mut().remove(&key);
        let result = result?;
        self.results.borrow_mut().insert(key, result.clone());
        Ok(result)
    }

    fn compute(&self, database: &Value, row: &Value, property: &Value, depth: usize) -> Computed<Value> {
        if field(property, "type") == "formula" {
            let config = property.pointer("/settings/formula").filter(|c| truthy(Some(c)));
            let config = config.ok_or_else(|| message("Formula is missing"))?;
            let expression = js_string(Some(field(config, "expression")));
            let cached = self.expressions.borrow().get(&expression).cloned();
            let root = match cached {
                Some(root) => root,
                None => {
                    let root = Rc::new(parse_formula(&expression).map_err(Fault::Message)?);
                    self.expressions.borrow_mut().insert(expression, root.clone());
                    root
                }
            };
            let prop = |name: &str| -> Result<Value, String> {
                let bound = binding(config, "bindings", name);
                let p = properties(database).iter().find(|p| names(p, name, bound));
                let p = p.ok_or_else(|| format!("Unknown property {name}"))?;
                let value = self.carry(self.value(database, row, p, depth + 1))?;
                Ok(formula_input(p, Some(&value)))
            };
            let related = |relation: &str, name: &str| -> Result<Vec<Value>, String> {
                let relation_ref =
                    binding(config, "bindings", relation).map_or(relation.to_owned(), |v| js_string(Some(v)));
                let property_ref = binding(config, "relatedBindings", &format!("{relation}:{name}"))
                    .map_or(name.to_owned(), |v| js_string(Some(v)));
                self.carry(self.related(database, row, &relation_ref, &property_ref, depth + 1))
            };
            let evaluated = evaluate_formula(
                &root,
                &FormulaContext { prop: &prop, related: &related, now: Some(self.now), steps: None },
            );
            if let Some(e) = self.fatal.borrow_mut().take() {
                return Err(Fault::Fatal(e));
            }
            return evaluated
                .and_then(|v| formula_result(&v, field(config, "resultType").as_str().unwrap_or_default()))
                .map_err(Fault::Message);
        }
        let config = property.pointer("/settings/rollup").filter(|c| truthy(Some(c)));
        let relation = config.and_then(|c| {
            properties(database)
                .iter()
                .find(|p| field(p, "id") == field(c, "relationId") && field(p, "type") == "relation")
        });
        let (Some(config), Some(relation)) = (config, relation) else {
            return Err(message("Rollup relation is missing"));
        };
        let target = self.database(relation_target(relation))?;
        let target_property = properties(&target).iter().find(|p| field(p, "id") == field(config, "propertyId"));
        if field(config, "operation") != "count" && target_property.is_none() {
            return Err(message("Rollup property is missing"));
        }
        let mut values = Vec::new();
        for id in list(cell(row, field(relation, "id"))) {
            if let Some(linked) = self.linked(id)? {
                if !truthy(linked.get("archived")) && field(&linked, "databaseId") == field(&target, "_id") {
                    values.push(match target_property {
                        Some(tp) => self.value(&target, &linked, tp, depth + 1)?,
                        None => Value::Null,
                    });
                }
            }
        }
        rollup_value(property, &values, values.len()).map_err(Fault::Message)
    }
}

fn string_of<'v>(v: &'v Value, key: &str) -> &'v str {
    field(v, key).as_str().unwrap_or_default()
}

/// A linked row's page. TS: the `href` in databaseComputed.ts labels and databaseRelations.ts relationRows.
pub(super) fn row_href(target: &Value, row_id: &Value) -> String {
    let project = match target.get("projectId") {
        Some(p) if truthy(Some(p)) => format!("/p/{}", js_string(Some(p))),
        _ => String::new(),
    };
    format!(
        "/w/{}{project}/databases/{}/rows/{}",
        js_string(target.get("workspaceId")),
        js_string(Some(field(target, "_id"))),
        js_string(Some(row_id))
    )
}

/// A page of rows with their computed values, the errors of those that could not be computed, and their relations'
/// labels. With no reader (`me` None) it runs as the system, which sees every database of every workspace.
/// TS: databaseComputed.ts:269 computeRows
pub fn compute_rows<'a>(
    r: &'a Read<'a>,
    me: Option<(&'a Ctx<'a>, &'a Doc)>,
    database: &Value,
    rows: &[Value],
) -> AppResult<Vec<Value>> {
    if !properties(database).iter().any(|p| computed(field(p, "type"))) {
        return Ok(rows.to_vec());
    }
    let engine = Computation::new(r, me);
    engine.preload(database, rows);
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut values = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut errors = Map::new();
        for property in properties(database).iter().filter(|p| computed(field(p, "type"))) {
            let id = js_string(Some(field(property, "id")));
            match engine.value(database, row, property, 0) {
                Ok(v) => {
                    values.insert(id, v);
                }
                Err(Fault::Message(m)) => {
                    values.insert(id.clone(), Value::Null);
                    errors.insert(id, json!(m));
                }
                Err(Fault::Fatal(e)) => return Err(e),
            }
        }
        let mut next = row.as_object().cloned().unwrap_or_default();
        next.insert("values".into(), Value::Object(values));
        next.insert("computedErrors".into(), Value::Object(errors));
        next.insert("relations".into(), engine.labels(database, row));
        out.push(Value::Object(next));
    }
    Ok(out)
}

/// Checks a database's rollups and formulas against what they read, and binds each name a formula uses to the
/// property's id, in `database` itself, so a renamed property keeps working. TS: databaseComputed.ts:294
pub fn validate_computed(ctx: &Ctx, r: &Read, me: &Doc, database: &mut Value) -> AppResult<()> {
    let a = access(ctx, r, me);
    let props = properties(database).to_vec();
    for property in props.iter().filter(|p| field(p, "type") == "rollup") {
        let config = property
            .pointer("/settings/rollup")
            .ok_or_else(|| thrown("Cannot read properties of undefined (reading 'rollup')"))?;
        let relation = props
            .iter()
            .find(|p| field(p, "id") == field(config, "relationId"))
            .ok_or_else(|| thrown("Cannot read properties of undefined (reading 'settings')"))?;
        let target = get_by(r, Table::Databases, relation_target(relation))?;
        let target = match target {
            Some(t) if field(&t, "workspaceId") == field(database, "workspaceId") && can(&a, &t, Level::View)? => t,
            _ => return Err(fail("forbidden", "Related database unavailable")),
        };
        let input = properties(&target).iter().find(|p| field(p, "id") == field(config, "propertyId"));
        let operation = field(config, "operation").as_str().unwrap_or_default();
        if operation == "count" {
            continue;
        }
        let input = input.ok_or_else(|| fail("bad_request", "Choose a related property"))?;
        let ty = result_type(input);
        if ["sum", "average", "min", "max"].contains(&operation) && ty != "number" {
            return Err(fail("bad_request", "This rollup needs a numeric property"));
        }
        if ["earliest", "latest"].contains(&operation)
            && !["date", "created_time", "edited_time"].contains(&ty.as_str().unwrap_or_default())
        {
            return Err(fail("bad_request", "This rollup needs a date property"));
        }
        if operation == "percent_checked" && ty != "checkbox" {
            return Err(fail("bad_request", "Percent checked needs a checkbox"));
        }
    }
    // Each formula's names, bound to the ids of the properties they name.
    let count = properties(database).len();
    for i in 0..count {
        if field(&database["properties"][i], "type") != "formula" {
            continue;
        }
        let config = formula_config(&database["properties"][i])?;
        let dependencies = dependencies_or_throw(&js_string(Some(field(config, "expression"))))?;
        let mut bindings = config.get("bindings").and_then(Value::as_object).cloned().unwrap_or_default();
        for name in &dependencies.properties {
            let bound = bindings.get(name).cloned();
            let input = properties(database).iter().find(|p| names(p, name, bound.as_ref()));
            let input = input.ok_or_else(|| fail("bad_request", "Formula property is missing"))?;
            let id = field(input, "id").clone();
            bindings.insert(name.clone(), id);
        }
        formula_config_mut(&mut database["properties"][i])?.insert("bindings".into(), Value::Object(bindings));
    }
    // A formula may not read itself, through other formulas.
    let props = properties(database).to_vec();
    let mut visiting: HashSet<String> = HashSet::new();
    let mut done: HashSet<String> = HashSet::new();
    fn visit(
        property: &Value,
        props: &[Value],
        visiting: &mut HashSet<String>,
        done: &mut HashSet<String>,
    ) -> AppResult<()> {
        let id = js_string(Some(field(property, "id")));
        if done.contains(&id) || field(property, "type") != "formula" {
            return Ok(());
        }
        if visiting.contains(&id) {
            return Err(fail("bad_request", "Circular formula dependency"));
        }
        visiting.insert(id.clone());
        let config = formula_config(property)?;
        for name in dependencies_or_throw(&js_string(Some(field(config, "expression"))))?.properties {
            let bound = binding(config, "bindings", &name);
            if let Some(dependency) = props.iter().find(|p| names(p, &name, bound)) {
                visit(dependency, props, visiting, done)?;
            }
        }
        visiting.remove(&id);
        done.insert(id);
        Ok(())
    }
    for property in &props {
        visit(property, &props, &mut visiting, &mut done)?;
    }
    // Each related value a formula reads, bound to the related property's id.
    for i in 0..count {
        if field(&database["properties"][i], "type") != "formula" {
            continue;
        }
        let formula = database["properties"][i].clone();
        let config = formula_config(&formula)?;
        let mut related_bindings = config.get("relatedBindings").and_then(Value::as_object).cloned();
        for (relation_name, property_name) in
            dependencies_or_throw(&js_string(Some(field(config, "expression"))))?.related
        {
            let bound = binding(config, "bindings", &relation_name);
            let relation = props.iter().find(|p| names(p, &relation_name, bound) && field(p, "type") == "relation");
            let relation = relation.ok_or_else(|| fail("bad_request", "Related formula values need a relation"))?;
            let target = match get_by(r, Table::Databases, relation_target(relation))? {
                Some(t) if can(&a, &t, Level::View)? => t,
                _ => return Err(fail("forbidden", "Related database unavailable")),
            };
            let key = format!("{relation_name}:{property_name}");
            let bound = related_bindings.as_ref().and_then(|m| m.get(&key)).cloned();
            let input = properties(&target).iter().find(|p| names(p, &property_name, bound.as_ref()));
            let input = input.ok_or_else(|| fail("bad_request", "Related formula property is missing"))?;
            related_bindings.get_or_insert_with(Map::new).insert(key, field(input, "id").clone());
        }
        if let Some(m) = related_bindings {
            if config.get("relatedBindings").and_then(Value::as_object) != Some(&m) {
                formula_config_mut(&mut database["properties"][i])?.insert("relatedBindings".into(), Value::Object(m));
            }
        }
    }
    Ok(())
}

/// `property.settings!.formula!`
fn formula_config(property: &Value) -> AppResult<&Value> {
    property
        .pointer("/settings/formula")
        .filter(|c| c.is_object())
        .ok_or_else(|| thrown("Cannot read properties of undefined (reading 'expression')"))
}

fn formula_config_mut(property: &mut Value) -> AppResult<&mut Map<String, Value>> {
    property
        .pointer_mut("/settings/formula")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| thrown("Cannot read properties of undefined (reading 'expression')"))
}

/// How often stored values of formulas that read now() are computed again, so filters and sorts follow the clock.
pub const TIME_REFRESH_MS: f64 = 15.0 * 60_000.0;

/// `/\bnow\s*\(/.test(expression)`: JavaScript's `\b` is between an ASCII word character and anything else, and its
/// `\s` takes in U+FEFF and leaves out U+0085.
fn calls_now(expression: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    expression.match_indices("now").any(|(at, _)| {
        expression[..at].chars().next_back().is_none_or(|c| !word(c))
            && expression[at + 3..].trim_start_matches(space).starts_with('(')
    })
}

/// Whether a stored value can go stale with time alone: a formula in the database calls now(), or a stored rollup
/// or formula reads one through a relation (a few hops at most). TS: databaseComputed.ts:365 readsClock
pub fn reads_clock(r: &Read, database: &Value) -> AppResult<bool> {
    // Walks inputs as assertComputedVisible does, without the access checks: this runs as the system.
    fn visit(r: &Read, seen: &mut HashSet<String>, db: &Value, property: &Value) -> AppResult<bool> {
        let key = format!("{}:{}", js_string(Some(field(db, "_id"))), js_string(Some(field(property, "id"))));
        if seen.contains(&key) || seen.len() > 50 {
            return Ok(false);
        }
        seen.insert(key);
        let related = |seen: &mut HashSet<String>, relation_id: &Value, property_ref: Option<&Value>| {
            let relation = properties(db).iter().find(|p| field(p, "id") == relation_id);
            let target = get_by(r, Table::Databases, relation.map_or(&Value::Null, relation_target))?;
            let Some(target) = target else { return Ok(false) };
            if truthy(target.get("archived")) || field(&target, "workspaceId") != field(db, "workspaceId") {
                return Ok(false);
            }
            let input = properties(&target).iter().find(|p| {
                property_ref.is_some_and(|reference| field(p, "id") == reference || field(p, "name") == reference)
            });
            match input {
                Some(input) if computed(field(input, "type")) => visit(r, seen, &target, input),
                _ => Ok(false),
            }
        };
        if field(property, "type") == "rollup" {
            let config = property.pointer("/settings/rollup").unwrap_or(&Value::Null);
            return related(seen, field(config, "relationId"), config.get("propertyId"));
        }
        if field(property, "type") != "formula" {
            return Ok(false);
        }
        let config = formula_config(property)?;
        let expression = js_string(Some(field(config, "expression")));
        if calls_now(&expression) {
            return Ok(true);
        }
        let deps = dependencies_or_throw(&expression)?;
        for name in &deps.properties {
            let bound = binding(config, "bindings", name);
            let input = properties(db).iter().find(|p| names(p, name, bound));
            if let Some(input) = input {
                if computed(field(input, "type")) && visit(r, seen, db, input)? {
                    return Ok(true);
                }
            }
        }
        for (relation_name, property_name) in &deps.related {
            let bound = binding(config, "bindings", relation_name);
            let Some(relation) = properties(db).iter().find(|p| names(p, relation_name, bound)) else { continue };
            let reference = binding(config, "relatedBindings", &format!("{relation_name}:{property_name}"))
                .cloned()
                .unwrap_or_else(|| json!(property_name));
            if related(seen, field(relation, "id"), Some(&reference))? {
                return Ok(true);
            }
        }
        Ok(false)
    }
    let mut seen = HashSet::new();
    for id in list(database.get("storedComputed")) {
        if let Some(property) = properties(database).iter().find(|p| field(p, "id") == id) {
            if visit(r, &mut seen, database, property)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Starts the refresh rounds for a database whose stored values read the clock, unless a round is already due.
/// TS: databaseComputed.ts:405 scheduleTimeRefresh
pub fn schedule_time_refresh(w: &Write, database: &Value) -> AppResult<()> {
    if !reads_clock(w, database)? {
        return Ok(());
    }
    // A round that is more than one period overdue has stopped, so a new one starts.
    let due = database.get("timeRefreshAt").and_then(Value::as_f64);
    if due.is_some_and(|at| at != 0.0 && at > now_ms() - TIME_REFRESH_MS) {
        return Ok(());
    }
    let at = now_ms() + TIME_REFRESH_MS;
    let id = string_of(database, "_id");
    let mut fields = Doc::new();
    fields.insert("timeRefreshAt".into(), js_number(at));
    w.patch(Table::Databases, id, fields)?;
    crate::scheduler::run_at(w, at, "databases:refreshTimeFormulas", json!({ "databaseId": id, "at": js_number(at) }))?;
    Ok(())
}

/// Computes one page of rows again and writes the stored values that changed. TS: databaseComputed.ts:414
pub fn store_computed_rows(w: &Write, database: &Value, rows: &[Value]) -> AppResult<()> {
    store_rows(w, database, rows)
}

fn store_rows(w: &Write, database: &Value, rows: &[Value]) -> AppResult<()> {
    let ids = list(database.get("storedComputed"));
    if ids.is_empty() {
        return Ok(());
    }
    let results = compute_rows(w, None, database, rows)?;
    let mut changes: Vec<Doc> = Vec::new();
    for (result, original) in results.iter().zip(rows) {
        let mut values = original.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut errors = original.get("computedErrors").and_then(Value::as_object).cloned().unwrap_or_default();
        for id in ids {
            let id = js_string(Some(id));
            values.insert(id.clone(), result.pointer(&pointer(&["values", &id])).cloned().unwrap_or(Value::Null));
            match result.pointer(&pointer(&["computedErrors", &id])) {
                Some(e) if truthy(Some(e)) => {
                    errors.insert(id, e.clone());
                }
                _ => {
                    errors.remove(&id);
                }
            }
        }
        let (values, errors) = (Value::Object(values), Value::Object(errors));
        let same = stable_serialize(&values) == stable_serialize(field(original, "values"))
            && stable_serialize(&errors)
                == stable_serialize(original.get("computedErrors").unwrap_or(&Value::Object(Map::new())));
        if !same {
            let mut changed = original.as_object().cloned().unwrap_or_default();
            changed.insert("values".into(), values);
            changed.insert("computedErrors".into(), errors);
            changes.push(changed);
        }
    }
    if !changes.is_empty() {
        replace_documents(w, Table::DatabaseRows, &changes)?;
    }
    Ok(())
}

/// A JSON pointer to nested keys, escaped.
fn pointer(keys: &[&str]) -> String {
    keys.iter().map(|k| format!("/{}", k.replace('~', "~0").replace('/', "~1"))).collect()
}

/// A database's rows, 100 at a time in creation order, each page read when it is reached, so a page sees what
/// the pages before it wrote.
pub(super) fn each_row_page(
    w: &Write,
    database_id: &str,
    mut each: impl FnMut(Vec<Value>) -> AppResult<()>,
) -> AppResult<()> {
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(database_id));
    let mut after: Option<Doc> = None;
    loop {
        let page = walk_after(w, &range, after.as_ref(), 100)?;
        let Some(last) = page.last().cloned() else { break };
        each(page.into_iter().map(Value::Object).collect())?;
        after = Some(last);
    }
    Ok(())
}

/// Starts storing these computed properties' values on every row, with those already stored.
/// TS: databaseComputed.ts:441 storeComputed
pub fn store_computed(w: &Write, database: &Value, requested: &[Value]) -> AppResult<()> {
    let stored = list(database.get("storedComputed"));
    let mut ids: Vec<Value> = Vec::new();
    for id in stored.iter().chain(requested) {
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    ids.retain(|id| properties(database).iter().any(|p| field(p, "id") == id && computed(field(p, "type"))));
    if ids.is_empty() || ids.iter().all(|id| stored.contains(id)) {
        return schedule_time_refresh(w, database);
    }
    let id = string_of(database, "_id").to_owned();
    let mut fields = Doc::new();
    fields.insert("storedComputed".into(), json!(ids));
    w.patch(Table::Databases, &id, fields)?;
    let mut database = database.clone();
    database["storedComputed"] = json!(ids);
    schedule_time_refresh(w, &database)?;
    each_row_page(w, &id, |rows| store_rows(w, &database, &rows))
}

/// New rows without relations cannot have incoming edges. Materialise only their own stored values; existing or
/// upserted targets still go through their dependents. TS: databaseComputed.ts:467
pub fn refresh_inserted_computed(w: &Write, database: &Value, rows: &[Value]) -> AppResult<()> {
    if list(database.get("storedComputed")).is_empty() {
        return Ok(());
    }
    for page in rows.chunks(100) {
        store_rows(w, database, page)?;
    }
    Ok(())
}

/// After rows changed: tells the readers of every row that shows them, and stores again the values that read
/// them. TS: databaseComputed.ts:473 refreshComputed
pub fn refresh_computed(w: &Write, row_ids: &[String]) -> AppResult<()> {
    announce_relation_sources(w, row_ids)?;
    let mut by_database: Vec<(String, Vec<Value>)> = Vec::new();
    for row in database_dependents(w, row_ids)? {
        let id = js_string(Some(field(&row, "databaseId")));
        match by_database.iter_mut().find(|(d, _)| *d == id) {
            Some((_, rows)) => rows.push(row),
            None => by_database.push((id, vec![row])),
        }
    }
    for (id, rows) in by_database {
        let Some(database) = get_by(w, Table::Databases, &json!(id))? else { continue };
        if properties(&database).iter().any(|p| computed(field(p, "type"))) {
            announce_database_rows(w, &rows)?;
        }
        if !list(database.get("storedComputed")).is_empty() {
            for page in rows.chunks(100) {
                store_rows(w, &database, page)?;
            }
        }
    }
    Ok(())
}

/// Refuses a computed filter or sort that reads a database the member may not see, and, unless asked not to, one
/// whose values are not stored yet. TS: databaseComputed.ts:491 assertComputedVisible
pub fn assert_computed_visible(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    database: &Value,
    ids: &[Value],
    require_stored: bool,
) -> AppResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let a = access(ctx, r, me);
    struct Walk<'w> {
        r: &'w Read<'w>,
        a: &'w Access<'w>,
        me: &'w Doc,
        visited: HashSet<String>,
    }
    impl Walk<'_> {
        fn related(&mut self, db: &Value, relation_id: &Value, property_ref: Option<&Value>) -> AppResult<()> {
            let relation = properties(db).iter().find(|p| field(p, "id") == relation_id);
            let target = get_by(self.r, Table::Databases, relation.map_or(&Value::Null, relation_target))?;
            let target = match target {
                Some(t)
                    if !truthy(t.get("archived"))
                        && field(&t, "workspaceId") == self.me.get("workspaceId").unwrap_or(&Value::Null)
                        && can(self.a, &t, Level::View)? =>
                {
                    t
                }
                _ => return Err(fail("forbidden", "Computed filter uses a restricted database")),
            };
            let input = properties(&target).iter().find(|p| {
                property_ref.is_some_and(|reference| field(p, "id") == reference || field(p, "name") == reference)
            });
            if let Some(input) = input.filter(|i| computed(field(i, "type"))).cloned() {
                self.visit(&target, &input)?;
            }
            Ok(())
        }

        fn visit(&mut self, db: &Value, property: &Value) -> AppResult<()> {
            let key = format!("{}:{}", js_string(Some(field(db, "_id"))), js_string(Some(field(property, "id"))));
            if !self.visited.insert(key) {
                return Ok(());
            }
            if field(property, "type") == "rollup" {
                let config = property
                    .pointer("/settings/rollup")
                    .ok_or_else(|| thrown("Cannot read properties of undefined (reading 'relationId')"))?;
                self.related(db, field(config, "relationId"), config.get("propertyId"))?;
            }
            if field(property, "type") == "formula" {
                let config = formula_config(property)?;
                let deps = dependencies_or_throw(&js_string(Some(field(config, "expression"))))?;
                for name in &deps.properties {
                    let bound = binding(config, "bindings", name);
                    let input = properties(db).iter().find(|p| names(p, name, bound)).cloned();
                    if let Some(input) = input.filter(|i| computed(field(i, "type"))) {
                        self.visit(db, &input)?;
                    }
                }
                for (relation_name, property_name) in &deps.related {
                    let bound = binding(config, "bindings", relation_name);
                    let Some(relation) = properties(db).iter().find(|p| names(p, relation_name, bound)) else {
                        continue;
                    };
                    let reference = binding(config, "relatedBindings", &format!("{relation_name}:{property_name}"))
                        .cloned()
                        .unwrap_or_else(|| json!(property_name));
                    self.related(db, &field(relation, "id").clone(), Some(&reference))?;
                }
            }
            Ok(())
        }
    }
    let mut walk = Walk { r, a: &a, me, visited: HashSet::new() };
    for id in ids {
        if let Some(property) = properties(database).iter().find(|p| field(p, "id") == id) {
            walk.visit(database, property)?;
        }
    }
    let stored = list(database.get("storedComputed"));
    if require_stored && ids.iter().any(|id| !stored.contains(id)) {
        return Err(fail("bad_request", "Save a view with this computed filter or sort first"));
    }
    Ok(())
}

/// Leases whose time has not run out, on computed properties the database still has.
fn live_leases(database: &Value, now: f64) -> Vec<Value> {
    list(database.get("computedLeases"))
        .iter()
        .filter(|lease| {
            field(lease, "expiresAt").as_f64().is_some_and(|at| at > now)
                && properties(database)
                    .iter()
                    .any(|p| field(p, "id") == field(lease, "propertyId") && computed(field(p, "type")))
        })
        .cloned()
        .collect()
}

// Local and session settings need stored values without becoming shared view settings. Leases are bounded by the
// property count, refreshed on use and pruned when views change. TS: databaseComputed.ts:543 prepareLocalComputed
pub fn prepare_local_computed(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, request: &Value) -> AppResult<()> {
    let ids = computed_references(properties(database), request);
    assert_computed_visible(ctx, w, me, database, &ids, false)?;
    if ids.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let expires_at = now + 24.0 * 60.0 * 60.0 * 1000.0;
    // A Map from property id to when its lease ends, in the order each was first set.
    let mut leases: Vec<(Value, Value)> = Vec::new();
    let mut set = |id: Value, at: Value| match leases.iter_mut().find(|(k, _)| *k == id) {
        Some((_, v)) => *v = at,
        None => leases.push((id, at)),
    };
    for lease in live_leases(database, now) {
        set(field(&lease, "propertyId").clone(), field(&lease, "expiresAt").clone());
    }
    for id in &ids {
        set(id.clone(), js_number(expires_at));
    }
    let leases: Vec<Value> = leases.into_iter().map(|(id, at)| json!({ "propertyId": id, "expiresAt": at })).collect();
    let mut fields = Doc::new();
    fields.insert("computedLeases".into(), json!(leases));
    w.patch(Table::Databases, string_of(database, "_id"), fields)?;
    store_computed(w, database, &ids)
}

/// Stores again every row's computed values in a database, and those of the rows that read them.
/// TS: databaseComputed.ts:571 refreshDatabaseComputed
pub fn refresh_database_computed(w: &Write, database_id: &str) -> AppResult<()> {
    each_row_page(w, database_id, |rows| {
        let ids: Vec<String> = rows.iter().map(|r| js_string(Some(field(r, "_id")))).collect();
        refresh_computed(w, &ids)
    })
}

/// Stores the computed values a saved view or a live lease needs, and stops storing the others.
/// TS: databaseComputed.ts:587 syncStoredComputed
pub fn sync_stored_computed(w: &Write, database_id: &str) -> AppResult<()> {
    let Some(database) = w.get(Table::Databases, database_id)?.map(Value::Object) else { return Ok(()) };
    let range = Index::get(Table::DatabaseViews, "by_databaseId")?.eq("databaseId", json!(database_id));
    let views = walk_after(w, &range, None, 50)?;
    let leases = live_leases(&database, now_ms());
    let mut ids: Vec<Value> = Vec::new();
    let references = views
        .iter()
        .flat_map(|view| computed_references(properties(&database), view.get("config").unwrap_or(&Value::Null)));
    for id in references.chain(leases.iter().map(|lease| field(lease, "propertyId").clone())) {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if leases.len() != list(database.get("computedLeases")).len() {
        let mut fields = Doc::new();
        fields.insert("computedLeases".into(), json!(leases));
        w.patch(Table::Databases, database_id, fields)?;
    }
    store_computed(w, &database, &ids)?;
    let removed: Vec<String> = list(database.get("storedComputed"))
        .iter()
        .filter(|id| !ids.contains(id))
        .map(|id| js_string(Some(id)))
        .collect();
    if !removed.is_empty() {
        clear_database_computed(w, database_id, &removed.iter().map(String::as_str).collect::<Vec<_>>())?;
        let mut fields = Doc::new();
        fields.insert("storedComputed".into(), json!(ids));
        w.patch(Table::Databases, database_id, fields)?;
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RefreshArgs {
    database_id: String,
    at: f64,
    #[serde(default, deserialize_with = "super::args::optional")]
    after: Option<f64>,
}

/// One round of computing again the stored values that read the clock, 200 rows at a time; the last page sets the
/// next round. TS: hub/convex/databases.ts:1062 refreshTimeFormulas
fn refresh_time_formulas(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let a: RefreshArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let Some(database) = w.get(Table::Databases, &a.database_id)?.map(Value::Object) else { return Ok(Value::Null) };
    if database.get("timeRefreshAt").and_then(Value::as_f64) != Some(a.at) {
        return Ok(Value::Null);
    }
    if truthy(database.get("archived")) || !reads_clock(w, &database)? {
        let mut fields = Doc::new();
        fields.insert("timeRefreshAt".into(), Value::Null);
        w.patch(Table::Databases, &a.database_id, fields)?;
        return Ok(Value::Null);
    }
    // .gt('_creationTime', after ?? -1).take(200), in creation order.
    let after = a.after.unwrap_or(-1.0);
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(a.database_id));
    let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    let later = |_: &krnl_core::access::Viewer, d: &Doc| {
        d.get("_creationTime").and_then(Value::as_f64).is_some_and(|c| c > after)
    };
    // The walk starts at `after`, so a later page does not walk the earlier ones again; rows made at that very time
    // are left out by `later`, as .gt does.
    let start = a.after.map(|after| {
        let mut at = Doc::new();
        at.insert("databaseId".into(), json!(a.database_id));
        at.insert("_creationTime".into(), json!(after));
        at.insert("_id".into(), json!(""));
        range.index().cursor(&at)
    });
    let rows: Vec<Value> = w
        .walk(&range, krnl_store::Order::Asc, start.as_ref())?
        .visible_take(&anyone, &later, 200)
        .into_iter()
        .map(|d| Value::Object(krnl_core::access::Visible::into_inner(d)))
        .collect();
    store_computed_rows(w, &database, &rows)?;
    if rows.len() == 200 {
        let last = field(&rows[199], "_creationTime").clone();
        crate::scheduler::run_after(
            w,
            0.0,
            "databases:refreshTimeFormulas",
            json!({ "databaseId": a.database_id, "at": js_number(a.at), "after": last }),
        )?;
    } else {
        let mut database = database;
        database.as_object_mut().unwrap().remove("timeRefreshAt");
        schedule_time_refresh(w, &database)?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rollup(operation: &str) -> Value {
        json!({ "id": "r", "name": "R", "type": "rollup", "settings": { "rollup": { "relationId": "rel", "operation": operation } } })
    }

    /// A later page of the clock refresh starts after the last row the page before stored, as
    /// .gt('_creationTime', after) does. TS: hub/convex/databases.ts:1062 refreshTimeFormulas
    #[test]
    fn a_clock_refresh_page_starts_after_the_last_one() {
        let dir = std::env::temp_dir().join(format!("krnl-time-refresh-{}", krnl_core::new_id(Table::Users)));
        std::fs::create_dir_all(&dir).unwrap();
        let store = krnl_store::Store::open(&dir.join("krnl.db"), &[7u8; 32]).unwrap();
        let me = crate::Identity { token_identifier: "test|me".into(), name: "Me".into(), email: String::new() };
        let app = App::new(store, me, None);
        let clock = json!({ "id": "clock", "name": "Clock", "type": "formula",
            "settings": { "formula": { "expression": "dateAdd(now(), 1, \"days\")", "resultType": "date", "bindings": {} } } });
        let (db, rows) = app
            .store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, super::super::fields(json!({ "name": "S" })))?;
                let db = w.insert(
                    Table::Databases,
                    super::super::fields(json!({ "workspaceId": ws, "name": "Clocks", "storedComputed": ["clock"],
                        "timeRefreshAt": 5, "properties": [{ "id": "title", "name": "Name", "type": "title" }, clock] })),
                )?;
                let mut rows = Vec::new();
                for title in ["one", "two", "three"] {
                    rows.push(w.insert(
                        Table::DatabaseRows,
                        super::super::fields(json!({ "workspaceId": ws, "databaseId": db, "values": { "title": title } })),
                    )?);
                }
                Ok((db, rows))
            })
            .unwrap();
        let second = app.store.read(|r| r.get(Table::DatabaseRows, &rows[1])).unwrap().unwrap();
        let after = second["_creationTime"].clone();
        app.store
            .write(|w| {
                refresh_time_formulas(&app, w, json!({ "databaseId": db, "at": 5, "after": after }))
                    .map_err(|e| anyhow::anyhow!("{e:?}"))
            })
            .unwrap();
        let stored: Vec<bool> = rows
            .iter()
            .map(|id| {
                let row = app.store.read(|r| r.get(Table::DatabaseRows, id)).unwrap().unwrap();
                row["values"].get("clock").is_some()
            })
            .collect();
        assert_eq!(stored, [false, false, true]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// TS: hub/convex/databaseComputed.test.ts:7
    #[test]
    fn rollups_handle_all_operations_missing_values_and_empty_relations() {
        let expected = [3.0, 2.0, 6.0, 3.0, 2.0, 4.0];
        for (operation, want) in ["count", "count_values", "sum", "average", "min", "max"].into_iter().zip(expected) {
            assert_eq!(
                rollup_value(&rollup(operation), &[json!(2), Value::Null, json!(4)], 3).unwrap().as_f64(),
                Some(want),
                "{operation}"
            );
        }
        let p = rollup("percent_checked");
        let share = rollup_value(&p, &[json!(true), json!(false), json!(true)], 3).unwrap().as_f64().unwrap();
        assert!((share - 2.0 / 3.0).abs() < 0.005);
        assert_eq!(rollup_value(&p, &[], 0).unwrap().as_f64(), Some(0.0));
        for operation in ["earliest", "latest"] {
            let dates = [json!({ "start": "2026-10-02" }), json!({ "start": "2026-10-01" })];
            let want = if operation == "earliest" { "2026-10-01" } else { "2026-10-02" };
            assert_eq!(rollup_value(&rollup(operation), &dates, 2).unwrap(), json!({ "start": want }));
        }
    }
}
