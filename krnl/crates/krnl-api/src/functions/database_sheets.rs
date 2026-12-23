//! Importing a public Google Sheet into a database (hub/convex/databaseSheets.ts): the app's
//! `databaseSheets:load`, which lists a sheet's tabs or reads one as CSV for the import screen, and the
//! agent tool `db_import_sheet` (`call`, which the agent dispatcher and a person's own MCP connection send
//! here), which imports it.
//!
//! The sheet is fetched outside any transaction (google_sheets.rs). Before it, `authorize` checks the
//! caller may edit the database and takes one of their 20 sheet requests a minute, a budget every way
//! in shares; after it, `apply` checks the caller and their access again as it writes.

use std::collections::HashMap;

use krnl_core::collate::locale_compare;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::agent_api::args::Args;
use super::agent_api::{agent_for, remote_member, unseen};
use super::args::{args, id_arg, optional};
use super::database_computed::properties;
use super::database_csv::{csv_values, inferred_property, read_csv};
use super::database_form_limits::{limit, SHEET_FETCH};
use super::database_relations::{random_uuid, resolve_relations};
use super::database_runtime::{database_rows_for, RowSelector};
use super::database_shared::{automatic, field, stable_serialize, string};
use super::database_values::validate_cell;
use super::databases::{add_for, database_for, properties_for, AddRows};
use super::google_sheets::{sheet_csv, sheet_tabs, SheetCsv};
use super::js::{js_len, js_number, truthy};
use super::keys::sha256;
use super::mcp_oauth::{agent_grant_live, mcp_resource};
use super::prosemirror::take_rows;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{require_member, Level, REVOKED_CONNECTION};
use crate::rpc::{ActionCtx, Ctx};
use crate::scheduler;

pub const FUNCTIONS: Functions = &[("databaseSheets:load", Run::Action(load))];

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}

/// Who is importing into which database (TS `callerArgs`): a person through their own MCP connection,
/// an agent by its key, or else the person signed in to the app.
struct Caller<'a> {
    database: &'a str,
    token_hash: Option<&'a str>,
    agent: Option<&'a str>,
    mcp_token_hash: Option<&'a str>,
    grant_token_hash: Option<&'a str>,
}

// TS: databaseSheets.ts:27 string
fn text<'a>(value: Option<&'a Value>, label: &str, max: usize) -> AppResult<&'a str> {
    match value {
        Some(Value::String(s)) if !s.is_empty() && js_len(s) <= max => Ok(s),
        _ => Err(bad(format!("Invalid {label}"))),
    }
}

// TS: databaseSheets.ts:31 context. Run in each mutation: before the fetch and after it.
fn context(ctx: &Ctx, w: &Write, req: &Caller) -> AppResult<(Doc, Doc)> {
    let token_hash = req.token_hash.filter(|t| !t.is_empty());
    let mcp_token_hash = req.mcp_token_hash.filter(|t| !t.is_empty());
    if mcp_token_hash.is_some() && (token_hash.is_some() || req.agent.is_some_and(|a| !a.is_empty())) {
        return Err(fail("forbidden", "Use one caller credential"));
    }
    if let Some(grant) = req.grant_token_hash {
        let live = match token_hash {
            Some(key) => agent_grant_live(ctx.app, w, grant, key)?,
            None => false,
        };
        if !live {
            return Err(fail("forbidden", REVOKED_CONNECTION));
        }
    }
    let found = if is_id_of(req.database, Table::Databases) { w.get(Table::Databases, req.database)? } else { None };
    let Some(found) = found else { return Err(fail("not_found", "No such database")) };
    let me = match (mcp_token_hash, token_hash) {
        (Some(hash), _) => remote_member(w, hash, "db_import_sheet", &Args::new(), true, &mcp_resource(ctx.app)?)?,
        (None, Some(key)) => agent_for(ctx, w, key, req.agent.unwrap_or_default(), false)?.1,
        (None, None) => require_member(ctx, w, str_of(&found, "workspaceId"))?,
    };
    let id = str_of(&found, "_id");
    let database = database_for(ctx, w, &me, id, Level::Edit).map_err(|e| unseen(ctx, w, &me, id, e))?;
    Ok((me, database))
}

// TS: databaseSheets.ts:44 authorize
fn authorize(ctx: &Ctx, w: &Write, req: &Caller) -> AppResult<()> {
    let (me, _) = context(ctx, w, req)?;
    if let Err(retry_after) = limit(w, &SHEET_FETCH, str_of(&me, "_id"), 1.0, now_ms())? {
        let seconds = (retry_after / 1000.0).ceil().max(1.0);
        return Err(fail("rate_limited", format!("Too many sheet requests; try again in {seconds}s")));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LoadArgs {
    database_id: String,
    link: String,
    #[serde(default, deserialize_with = "optional")]
    tab: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    tabs_only: Option<bool>,
}

/// A sheet's tabs, or one tab as CSV, for the person importing it. Fetching runs outside a transaction;
/// rowsAdd still checks normal edit access per batch. TS: databaseSheets.ts:74 load
fn load(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: LoadArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let caller = Caller {
        database: &a.database_id,
        token_hash: None,
        agent: None,
        mcp_token_hash: None,
        grant_token_hash: None,
    };
    ctx.mutation(|c, w| authorize(c, w, &caller))?;
    if a.tabs_only == Some(true) {
        return sheet_tabs(&ctx.app.outbound, &a.link);
    }
    let SheetCsv { id, gid, csv } = sheet_csv(&ctx.app.outbound, &a.link, a.tab.as_deref())?;
    Ok(json!({ "id": id, "gid": gid, "csv": csv }))
}

/// One `db_import_sheet` call, as the agent dispatcher sends it, or a person's own MCP connection with
/// only `mcp_token_hash` (server/handler.ts:350).
pub(crate) struct Request<'a> {
    pub token_hash: &'a str,
    pub agent: &'a str,
    pub args: &'a Value,
    pub grant_token_hash: Option<&'a str>,
    pub mcp_token_hash: Option<&'a str>,
}

/// TS: databaseSheets.ts:89 call
pub(crate) fn call(ctx: &ActionCtx, req: &Request) -> AppResult<Value> {
    if req.token_hash.is_empty() && req.mcp_token_hash.is_none_or(str::is_empty) {
        return Err(fail("unauthorized", "A caller credential is required"));
    }
    // The dispatcher hands on `args ?? {}` (agentDispatch.ts:82).
    let a = match req.args {
        Value::Null => Map::new(),
        Value::Object(a) => a.clone(),
        _ => return Err(bad("args must be an object")),
    };
    let caller = Caller {
        database: text(a.get("database"), "database", 200)?,
        token_hash: Some(req.token_hash),
        agent: Some(req.agent),
        mcp_token_hash: req.mcp_token_hash,
        grant_token_hash: req.grant_token_hash,
    };
    let link = text(a.get("sheet_link"), "sheet link", 2000)?;
    let tab = a.get("tab").map(|t| text(Some(t), "tab", 200)).transpose()?;
    ctx.mutation(|c, w| authorize(c, w, &caller))?;
    let sheet = sheet_csv(&ctx.app.outbound, link, tab)?;
    ctx.mutation(|c, w| apply(c, w, &caller, &a, &sheet))
}

/// `/^(\d{1,5}):([a-f0-9]{64})$/`: a page cursor's offset and the sheet's hash.
fn cursor_parts(cursor: &str) -> Option<(usize, &str)> {
    let (offset, hash) = cursor.split_once(':')?;
    let digits = (1..=5).contains(&offset.len()) && offset.bytes().all(|b| b.is_ascii_digit());
    let hex = hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9'));
    (digits && hex).then(|| (offset.parse().unwrap_or_default(), hash))
}

/// An insertion-ordered Map of rows by key, as `planned` is.
#[derive(Default)]
struct Planned {
    order: Vec<(String, Map<String, Value>)>,
    at: HashMap<String, usize>,
}

/// One page of the sheet, previewed or written. TS: databaseSheets.ts:118 apply
fn apply(ctx: &Ctx, w: &Write, req: &Caller, a: &Args, sheet: &SheetCsv) -> AppResult<Value> {
    // Re-resolve credentials and permissions after the network request, including confirmations.
    let (me, database) = context(ctx, w, req)?;
    let database = Value::Object(database);
    let database_id = string(field(&database, "_id")).to_owned();
    for name in ["create_properties", "dry_run"] {
        if a.get(name).is_some_and(|v| !v.is_boolean()) {
            return Err(bad(format!("{name} must be a boolean")));
        }
    }
    let source_hash = sha256(&sheet.csv);
    let page = match a.get("cursor") {
        None => None,
        Some(v) => Some(cursor_parts(text(Some(v), "cursor", 200)?).ok_or_else(|| bad("Invalid import cursor"))?),
    };
    if page.is_some_and(|(_, hash)| hash != source_hash) {
        return Err(fail("conflict", "The sheet changed between batches. Start a new import."));
    }
    // Five digits at most: always a safe integer, never negative.
    let offset = page.map_or(0, |(offset, _)| offset);
    if offset % 500 != 0 {
        return Err(bad("Invalid import cursor"));
    }
    let csv = read_csv(&sheet.csv).map_err(bad)?;
    if offset >= csv.records.len() && offset != 0 {
        return Err(bad("Import cursor is past the last row"));
    }
    let mut schema: Vec<Value> = properties(&database).to_vec();
    let mut fresh: Vec<Value> = Vec::new();
    let mut unknown_columns: Vec<String> = Vec::new();
    // Each column's property, by its place in `schema`.
    let mut mapping: Vec<Option<usize>> = Vec::new();
    for (i, name) in csv.headers.iter().enumerate() {
        let lower = name.to_lowercase();
        if let Some(at) = schema.iter().position(|p| string(field(p, "name")).to_lowercase() == lower) {
            if automatic(field(&schema[at], "type")) {
                return Err(bad(format!("{name} is an automatic property and cannot be imported")));
            }
            mapping.push(Some(at));
        } else {
            unknown_columns.push(name.clone());
            if a.get("create_properties") == Some(&Value::Bool(true)) {
                let id = format!("p_sheet_{}", &sha256(&format!("{database_id}:{lower}"))[..24]);
                if schema.iter().any(|p| field(p, "id") == id.as_str()) {
                    return Err(fail("conflict", "An imported property ID conflicts with the schema"));
                }
                let cells: Vec<&str> = csv.records.iter().map(|r| r.get(i).map_or("", String::as_str)).collect();
                let property = inferred_property(name, &cells, &id);
                schema.push(property.clone());
                fresh.push(property);
                mapping.push(Some(schema.len() - 1));
            } else {
                mapping.push(None);
            }
        }
    }
    if mapping.iter().all(Option::is_none) {
        return Err(bad(format!(
            "No columns match the database. Unknown columns: {}. Use create_properties to add them.",
            unknown_columns.join(", ")
        )));
    }
    // `p.id === a.key_property || p.name.toLowerCase() === string(a.key_property).toLowerCase()`, in that
    // order for each property, so the key is checked as text only once an id has not matched.
    let key = match a.get("key_property") {
        None => None,
        Some(wanted) => {
            let mut found = None;
            for (i, p) in schema.iter().enumerate() {
                if field(p, "id") == wanted
                    || string(field(p, "name")).to_lowercase()
                        == text(Some(wanted), "key property", 200)?.to_lowercase()
                {
                    found = Some(i);
                    break;
                }
            }
            found
        }
    };
    let imported = |k: usize| {
        let p = &schema[k];
        let ty = field(p, "type");
        !automatic(ty)
            && !["files", "person", "multi_select", "relation"].contains(&string(ty))
            && mapping.iter().flatten().any(|&m| field(&schema[m], "id") == field(p, "id"))
    };
    if a.contains_key("key_property") && !key.is_some_and(imported) {
        return Err(bad("Choose an imported key property"));
    }
    let key_id = key.map(|k| string(field(&schema[k], "id")).to_owned());
    let range = Index::get(Table::Members, "by_workspaceId_and_kind")?.eq("workspaceId", str_of(&me, "workspaceId"));
    let members = take_rows(w.walk(&range, Order::Asc, None)?, 1000);
    let all = Value::Array(schema.clone());
    let mapped: Vec<Option<&Value>> = mapping.iter().map(|m| m.map(|m| &schema[m])).collect();
    let mut rows: Vec<Map<String, Value>> = Vec::new();
    for record in csv.records.iter().skip(offset).take(500) {
        let mut values = csv_values(record, &mapped, &[]).map_err(bad)?;
        for p in mapped.iter().flatten().filter(|p| field(p, "type") == "person") {
            if let Some(Value::Array(names)) = values.get_mut(string(field(p, "id"))) {
                for name in names.iter_mut() {
                    let wanted = string(name).to_owned();
                    let member = members.iter().find(|m| {
                        !truthy(m.get("removed"))
                            && (str_of(m, "_id") == wanted || str_of(m, "name").to_lowercase() == wanted.to_lowercase())
                    });
                    if let Some(m) = member {
                        *name = m["_id"].clone();
                    }
                }
            }
        }
        let mut resolved = resolve_relations(ctx, w, &me, &schema, &values, &Map::new())?;
        // TS: hub/convex/lib/databaseValues.ts:229. Object.entries preserves the order csvValues set.
        for property in mapped.iter().flatten() {
            let id = string(field(property, "id"));
            if let Some(value) = resolved.get_mut(id) {
                *value = validate_cell(property, value)?;
            }
        }
        rows.push(resolved);
    }
    if let Some(k) = &key_id {
        if rows.iter().any(|row| row.get(k).is_none_or(Value::is_null)) {
            return Err(bad("Every row needs a key"));
        }
    }
    let found = match &key_id {
        Some(k) if !rows.is_empty() && properties(&database).iter().any(|p| field(p, "id") == k.as_str()) => {
            let values: Vec<Value> = rows.iter().map(|row| row.get(k).cloned().unwrap_or_default()).collect();
            let selector =
                RowSelector { row_ids: None, key_property: Some(k), key_values: Some(&values), with_archived: false };
            database_rows_for(w, &database_id, field(&database, "properties"), &selector)?
        }
        _ => Vec::new(),
    };
    let mut by_key: HashMap<String, Map<String, Value>> = HashMap::new();
    if let Some(k) = &key_id {
        for row in &found {
            let at = stable_serialize(&field(row, "values")[k.as_str()]);
            if by_key.contains_key(&at) {
                return Err(fail("conflict", "Key matches several rows"));
            }
            by_key.insert(at, field(row, "values").as_object().cloned().unwrap_or_default());
        }
    }
    // Coalesce repeated keys just as addFor does, and count only actual value changes.
    let mut planned = Planned::default();
    for (i, values) in rows.iter().enumerate() {
        let at = match &key_id {
            Some(k) => stable_serialize(values.get(k).unwrap_or(&Value::Null)),
            None => i.to_string(),
        };
        match planned.at.get(&at) {
            Some(&j) => planned.order[j].1.extend(values.clone()),
            None => {
                planned.at.insert(at.clone(), planned.order.len());
                planned.order.push((at, values.clone()));
            }
        }
    }
    let changed: Vec<Value> = planned
        .order
        .into_iter()
        .filter(|(at, values)| match by_key.get(at) {
            None => true,
            Some(old) => values
                .iter()
                .any(|(id, value)| stable_serialize(old.get(id).unwrap_or(&Value::Null)) != stable_serialize(value)),
        })
        .map(|(_, values)| Value::Object(values))
        .collect();
    let count = changed.len();
    let cursor = if offset + rows.len() < csv.records.len() {
        json!(format!("{}:{source_hash}", offset + 500))
    } else {
        Value::Null
    };
    let mut seen: Vec<Value> = found
        .iter()
        .map(|r| {
            let mut o = Map::new();
            for (from, to) in [("_id", "id"), ("values", "values"), ("editedAt", "editedAt")] {
                if let Some(v) = r.get(from) {
                    o.insert(to.into(), v.clone());
                }
            }
            Value::Object(o)
        })
        .collect();
    seen.sort_by(|x, y| locale_compare(string(field(x, "id")), string(field(y, "id"))));
    let mut signed = json!({
        "kind": "sheet",
        "source": { "id": sheet.id, "gid": sheet.gid, "hash": source_hash },
        "schema": field(&database, "properties"),
        "fresh": fresh,
        "rows": rows,
        "offset": offset,
        "found": seen,
    });
    if let Some(k) = &key_id {
        signed["key"] = json!(k);
    }
    if let Some(batch) = a.get("batch_id") {
        signed["batchId"] = batch.clone();
    }
    // This also binds absent keys/new rows and the active default template to the preview.
    for name in ["rowCount", "nextSequence", "defaultTemplateId"] {
        if let Some(v) = database.get(name) {
            signed[name] = v.clone();
        }
    }
    let signature = sha256(&stable_serialize(&signed));
    let mut batch_id = match a.get("batch_id") {
        None => random_uuid(),
        Some(v) => text(Some(v), "batch ID", 200)?.to_owned(),
    };
    let mut approval: Option<Doc> = None;
    if let Some(v) = a.get("confirmation") {
        let id = text(Some(v), "confirmation", 200)?;
        let stored =
            if is_id_of(id, Table::DatabaseConfirmations) { w.get(Table::DatabaseConfirmations, id)? } else { None };
        let Some(ap) = stored.filter(|ap| {
            ap.get("by") == me.get("_id")
                && ap.get("databaseId") == database.get("_id")
                && ap.get("signature") == Some(&json!(signature))
                && ap.get("expiresAt").and_then(Value::as_f64).is_some_and(|t| t >= now_ms())
        }) else {
            return Err(fail("conflict", "The sheet or database changed. Preview this exact import again."));
        };
        batch_id = str_of(&ap, "batchId").to_owned();
        approval = Some(ap);
    }
    let created: Vec<&Value> = fresh.iter().map(|p| field(p, "name")).collect();
    let mut summary = json!({
        "count": count,
        "totalMatched": csv.records.len(),
        "processed": rows.len(),
        "cursor": cursor,
        "unknownColumns": unknown_columns,
        "createdProperties": created,
        "batchId": batch_id,
        "tab": sheet.gid,
    });
    if a.get("dry_run") == Some(&Value::Bool(true)) || (count > 50 && approval.is_none()) {
        let expires_at = js_number(now_ms() + 15.0 * 60_000.0);
        let confirmation = w.insert(
            Table::DatabaseConfirmations,
            fields(json!({
                "workspaceId": me["workspaceId"],
                "databaseId": database_id,
                "by": me["_id"],
                "signature": signature,
                "targets": [],
                "totalMatched": csv.records.len(),
                "cursor": cursor,
                "batchId": batch_id,
                "expiresAt": expires_at,
            })),
        )?;
        scheduler::run_after(w, 15.0 * 60_000.0, "databaseAgent:expire", json!({ "confirmation": confirmation }))?;
        summary["dryRun"] = json!(true);
        summary["confirmation"] = json!(confirmation);
        summary["expiresAt"] = expires_at;
        return Ok(summary);
    }
    if !fresh.is_empty() {
        properties_for(ctx, w, &me, &database_id, all)?;
    }
    let result = if changed.is_empty() {
        json!({ "added": 0, "updated": 0, "ids": [] })
    } else {
        let add =
            AddRows { key_property: key_id.as_deref(), batch_id: Some(batch_id), template: Some(""), actor_id: None };
        add_for(ctx, w, &me, &database_id, &Value::Array(changed), add)?
    };
    if let Some(ap) = &approval {
        w.delete(Table::DatabaseConfirmations, str_of(ap, "_id"))?;
    }
    let mut out = fields(summary);
    out.extend(fields(result));
    out.insert("dryRun".into(), json!(false));
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests;
