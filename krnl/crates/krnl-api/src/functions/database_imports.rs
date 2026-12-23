//! Literal server import port of hub/convex/databaseImports.ts. Work is an action; each chunk's
//! process is its own transaction, so a later failure keeps earlier committed writing chunks.
use std::borrow::Cow;

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, optional};
use super::database_csv::csv_values;
use super::database_relations::resolve_relations;
use super::database_shared::{automatic, field, string};
use super::database_values::{validate_cell, validate_values};
use super::databases::{add_for, database_for, properties_arg, properties_for, AddRows};
use super::js::{js_len, js_number, js_slice, js_trim, truthy};
use super::prosemirror::take_rows;
use super::scan::take_visible;
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{in_workspace, require_member, viewer_for, Level};
use crate::rpc::{ActionCtx, Ctx, Reply};
use crate::{scheduler, App};

pub(super) const FUNCTIONS: Functions = &[
    ("databaseImports:start", Run::Mutation(start)),
    ("databaseImports:addChunk", Run::Mutation(add_chunk)),
    ("databaseImports:run", Run::Mutation(run)),
    ("databaseImports:get", Run::Query(get)),
    ("databaseImports:latest", Run::Query(latest)),
    ("databaseImports:cancel", Run::Mutation(cancel)),
];
pub(super) const JOBS: Jobs = &[
    ("databaseImports:work", Job::Action(work)),
    ("databaseImports:process", Job::Mutation(process)),
    ("databaseImports:stop", Job::Mutation(stop)),
    ("databaseImports:cleanChunks", Job::Mutation(clean_chunks)),
];
const IMPORT_MAX_ROWS: f64 = 50_000.0;
const IMPORT_CHUNK_ROWS: usize = 500;
// TS: hub/shared/databaseImport.ts:4
const IMPORT_HEADER_LIMIT: usize = 200;
const CHUNK_CHARS: usize = 2_000_000;
const CLEANUP_CHUNKS: usize = 16;
const ERRORS_KEPT: usize = 100;
const STALE_MS: f64 = 30.0 * 60_000.0;
const STALE_UPLOAD_MS: f64 = 5.0 * 60_000.0;
const WORKER_MS: f64 = 40_000.0;
fn fail(code: &'static str, text: impl Into<String>) -> AppError {
    AppError::app(code, text)
}
fn number(d: &Doc, key: &str) -> f64 {
    d.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN)
}
fn active(job: &Doc) -> bool {
    matches!(str_of(job, "status"), "uploading" | "checking" | "writing")
}
// TS: hub/convex/databaseImports.ts:39 (messageOf)
fn message_of(error: &AppError) -> String {
    message_text(&error.to_string())
}
fn message_text(text: &str) -> String {
    js_slice(if text.is_empty() { "Something went wrong" } else { text }, 300).to_owned()
}
// TS: hub/convex/databaseImports.ts:51 (mineFor)
fn mine_for(ctx: &Ctx, r: &Read, id: &str) -> AppResult<(Doc, Doc)> {
    let job = r.get(Table::DatabaseImports, id)?.ok_or_else(|| fail("not_found", "No such import"))?;
    let me = require_member(ctx, r, str_of(&job, "workspaceId"))?;
    if job.get("createdBy") != me.get("_id") {
        return Err(fail("not_found", "No such import"));
    }
    Ok((job, me))
}
// TS: hub/convex/databaseImports.ts:60 (mappingOf)
fn mapping_of<'a>(properties: &'a [Value], columns: &[Option<String>]) -> Vec<Option<&'a Value>> {
    columns
        .iter()
        .map(|id| {
            id.as_deref().filter(|id| !id.is_empty()).and_then(|id| properties.iter().find(|p| field(p, "id") == id))
        })
        .collect()
}
// TS: hub/shared/databaseImport.ts:7 (importHeaderLabel)
fn import_header_label(header: &str) -> String {
    let mut label = String::new();
    let mut length = 0;
    for ch in header.chars() {
        if ch == '\0' {
            continue;
        }
        length += ch.len_utf16();
        if length > IMPORT_HEADER_LIMIT {
            break;
        }
        label.push(ch);
    }
    label
}
// TS: hub/convex/databaseImports.ts:64 (matchesReference)
fn matches_reference(property: &Value, key: Option<&Value>) -> bool {
    key.is_some_and(|key| field(key, "id") == field(property, "id"))
        || matches!(string(field(property, "type")), "person" | "relation" | "select" | "status" | "multi_select")
}

// TS: hub/convex/databaseImports.ts:69 (rowFor)
#[allow(clippy::too_many_arguments, reason = "literal rowFor arguments shared by both passes")]
fn row_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    properties: &Value,
    mapping: &[Option<&Value>],
    members: &[Value],
    record: &[String],
    key: Option<&Value>,
) -> Result<Value, String> {
    let cleaned = if record.iter().any(|cell| cell.contains('\0')) {
        Cow::Owned(record.iter().map(|cell| cell.replace('\0', "")).collect::<Vec<_>>())
    } else {
        Cow::Borrowed(record)
    };
    let values = csv_values(&cleaned, mapping, members).map_err(|s| message_text(&s))?;
    for (i, property) in mapping.iter().enumerate().filter_map(|(i, p)| p.map(|p| (i, p))) {
        let kind = string(field(property, "type"));
        if !matches_reference(property, key) {
            continue;
        }
        let cell = record.get(i).map_or("", String::as_str);
        let name = string(field(property, "name"));
        if !cell.contains('\0') {
            continue;
        }
        let id = string(field(property, "id"));
        // A reference with a null character cannot be an ID or be looked up as a title in the hosted store.
        if kind != "relation"
            && csv_values(&record[i..=i], &[Some(property)], members)
                .is_ok_and(|original| original.get(id) == values.get(id))
        {
            continue;
        }
        return Err(format!("{name}: A null character changes the imported value."));
    }
    // csvValues inserts in column order; serde_json maps sort their keys. Keep the TS first refusal.
    for mapped in mapping.iter().flatten().filter(|p| !automatic(field(p, "type"))) {
        let id = string(field(mapped, "id"));
        let value = values.get(id).unwrap_or(&Value::Null);
        let property =
            properties.as_array().into_iter().flatten().find(|p| field(p, "id") == id).ok_or("Unknown property")?;
        validate_cell(property, value).map_err(|e| {
            let message = message_of(&e);
            let name = string(field(property, "name"));
            if message.starts_with(name) {
                message
            } else {
                format!("{name}: {message}")
            }
        })?;
    }
    if let Some(key) = key {
        if values.get(string(field(key, "id"))).is_none_or(Value::is_null) {
            return Err(format!("{} is empty, and it is the key column", string(field(key, "name"))));
        }
    }
    let resolved = resolve_relations(
        ctx,
        w,
        me,
        properties.as_array().map(Vec::as_slice).unwrap_or_default(),
        &values,
        &Map::new(),
    )
    .map_err(|e| message_of(&e))?;
    validate_values(properties, &Value::Object(resolved)).map_err(|e| message_of(&e))
}
// TS: hub/convex/databaseImports.ts:115 (membersOf)
fn members_of(r: &Read, me: &Doc) -> AppResult<Vec<Value>> {
    let range = Index::get(Table::Members, "by_workspaceId_and_kind")?.eq("workspaceId", str_of(me, "workspaceId"));
    let rows = take_visible(
        r.walk(&range, Order::Asc, None)?,
        &viewer_for(me),
        1000,
        &|_: &_, d: &Doc| !truthy(d.get("removed")),
        None,
    )
    .0;
    Ok(rows.into_iter().map(|m| json!({"id": m.get().get("_id"), "name": m.get().get("name")})).collect())
}
// TS: hub/convex/databaseImports.ts:124 (dropChunks)
fn drop_chunks(w: &Write, id: &str) -> AppResult<()> {
    let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id);
    let chunks = take_rows(w.walk(&range, Order::Asc, None)?, CLEANUP_CHUNKS);
    for chunk in &chunks {
        w.delete(Table::DatabaseImportChunks, str_of(chunk, "_id"))?;
    }
    if chunks.len() == CLEANUP_CHUNKS {
        scheduler::run_after(w, 0.0, "databaseImports:cleanChunks", json!({"importId": id}))?;
    }
    Ok(())
}

// TS: hub/convex/databaseImports.ts:134 (cleanChunks)
fn clean_chunks(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    drop_chunks(w, &import_args(a)?)?;
    Ok(Value::Null)
}

fn indian_count(n: f64) -> String {
    let digits = format!("{n:.0}");
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        let remaining = digits.len() - i;
        if i > 0 && (remaining == 3 || (remaining > 3 && (remaining - 3).is_multiple_of(2))) {
            out.push(',');
        }
        out.push(c);
    }
    out
}
// TS: hub/convex/databaseImports.ts:144 (stopJob)
fn stop_job(w: &Write, job: &Doc, message: &str) -> AppResult<()> {
    if !active(job) {
        return Ok(());
    }
    let count = number(job, "added") + number(job, "updated");
    let message = if str_of(job, "status") == "writing" && count > 0.0 {
        format!("{message} {} rows were already added; Undo removes them.", indian_count(count))
    } else {
        message.to_owned()
    };
    w.patch(
        Table::DatabaseImports,
        str_of(job, "_id"),
        fields(json!({"status":"failed", "sourceNeeded":null, "workerId":null, "message":message, "finishedAt":js_number(now_ms())})),
    )?;
    drop_chunks(w, str_of(job, "_id"))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartArgs {
    database_id: String,
    batch_id: String,
    total: f64,
    columns: Vec<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    headers: Option<Vec<String>>,
    new_properties: Value,
    #[serde(default, deserialize_with = "optional")]
    key_property: Option<String>,
}
// TS: hub/convex/databaseImports.ts:155 (start)
fn start(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: StartArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    properties_arg(&a.new_properties)?;
    let found = w.get(Table::Databases, &a.database_id)?.ok_or_else(|| fail("not_found", "No such database"))?;
    let me = require_member(ctx, w, str_of(&found, "workspaceId"))?;
    let database = database_for(ctx, w, &me, &a.database_id, Level::Edit)?;
    if !a.total.is_finite() || a.total.fract() != 0.0 || !(1.0..=IMPORT_MAX_ROWS).contains(&a.total) {
        return Err(fail("bad_request", "Import 1 to 50,000 rows at a time"));
    }
    if a.batch_id.is_empty()
        || js_len(&a.batch_id) > 200
        || a.columns.len() > 100
        || a.headers.as_ref().is_some_and(|headers| {
            headers.len() != a.columns.len() || headers.iter().any(|header| js_len(header) > IMPORT_HEADER_LIMIT)
        })
    {
        return Err(fail("bad_request", "Invalid import"));
    }
    let now = now_ms();
    let range = Index::get(Table::DatabaseImports, "by_databaseId")?.eq("databaseId", a.database_id.as_str());
    let lately =
        take_visible(w.walk(&range, Order::Desc, None)?, &viewer_for(&me), 50, &|_: &_, d: &Doc| active(d), Some(50)).0;
    for job in lately {
        let job = job.into_inner();
        if now - number(&job, "startedAt")
            < if str_of(&job, "status") == "uploading" { STALE_UPLOAD_MS } else { STALE_MS }
        {
            return Err(fail("conflict", "Another import into this database is still running."));
        }
        stop_job(w, &job, "The import stopped before it finished.")?;
    }
    let mut properties = database.get("properties").and_then(Value::as_array).cloned().unwrap_or_default();
    let new = a.new_properties.as_array().cloned().unwrap_or_default();
    properties.extend(new.iter().cloned());
    if !new.is_empty() {
        properties_for(ctx, w, &me, &a.database_id, json!(properties))?;
    }
    let mapping = mapping_of(&properties, &a.columns);
    let mapped: Vec<&Value> = mapping.iter().flatten().copied().collect();
    if a.columns.iter().zip(&mapping).any(|(id, p)| id.as_ref().is_some_and(|s| !s.is_empty()) && p.is_none()) {
        return Err(fail("bad_request", "A column maps to a property that does not exist"));
    }
    if !mapped.iter().any(|p| field(p, "type") == "title") {
        return Err(fail("bad_request", "Map a column to the title property."));
    }
    let unique: std::collections::HashSet<_> = mapped.iter().map(|p| string(field(p, "id"))).collect();
    if unique.len() != mapped.len() {
        return Err(fail("bad_request", "Map each property once."));
    }
    if mapped.iter().any(|p| automatic(field(p, "type"))) {
        return Err(fail("bad_request", "Automatic properties cannot be imported"));
    }
    if a.key_property
        .as_ref()
        .is_some_and(|key| !key.is_empty() && !mapped.iter().any(|p| field(p, "id") == key.as_str()))
    {
        return Err(fail("bad_request", "Choose a key column that is imported"));
    }
    let mut job = fields(
        json!({"workspaceId": me.get("workspaceId"), "databaseId":a.database_id, "createdBy":me.get("_id"), "batchId":a.batch_id, "status":"uploading", "total":js_number(a.total), "received":0, "done":0, "columns":a.columns, "added":0, "updated":0, "errors":[], "errorCount":0, "startedAt":js_number(now)}),
    );
    if let Some(headers) = a.headers {
        // TS: hub/shared/databaseImport.ts:17 (importHeaderLabels)
        let labels: Vec<_> =
            headers
                .iter()
                .zip(&a.columns)
                .map(|(header, column)| {
                    if column.as_deref().is_none_or(str::is_empty) {
                        String::new()
                    } else {
                        import_header_label(header)
                    }
                })
                .collect();
        job.insert("headers".into(), json!(labels));
    }
    if let Some(key) = a.key_property.filter(|s| !s.is_empty()) {
        job.insert("keyProperty".into(), json!(key));
    }
    Ok(json!(w.insert(Table::DatabaseImports, job)?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportArgs {
    import_id: String,
}
fn import_args(a: Value) -> AppResult<String> {
    let a: ImportArgs = args(a)?;
    id_arg(&a.import_id, Table::DatabaseImports, "importId")?;
    Ok(a.import_id)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChunkArgs {
    import_id: String,
    offset: f64,
    records: Vec<Vec<String>>,
}
// TS: hub/convex/databaseImports.ts:219 (scheduleWork)
fn schedule_work(w: &Write, import_id: &str, mut patch: Doc) -> AppResult<()> {
    let worker = scheduler::run_after(w, 0.0, "databaseImports:work", json!({"importId":import_id}))?;
    patch.insert("workerId".into(), json!(worker));
    w.patch(Table::DatabaseImports, import_id, patch)?;
    Ok(())
}

fn public_job(mut job: Doc) -> Value {
    job.remove("workerId");
    Value::Object(job)
}

// TS: hub/convex/databaseImports.ts:228 (addChunk)
fn add_chunk(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ChunkArgs = args(a)?;
    id_arg(&a.import_id, Table::DatabaseImports, "importId")?;
    let (job, me) = mine_for(ctx, w, &a.import_id)?;
    let status = str_of(&job, "status");
    let restoring = job.contains_key("sourceNeeded") && matches!(status, "checking" | "writing");
    if status != "uploading" && !restoring {
        return Err(fail("conflict", "This import is no longer taking rows"));
    }
    let received = number(&job, "received");
    if !restoring && a.offset < received {
        return Ok(json!({"received":js_number(received)}));
    }
    if a.offset != if restoring { number(&job, "done") } else { received } {
        return Err(fail("bad_request", "Rows arrived out of order"));
    }
    if a.records.is_empty()
        || a.records.len() > IMPORT_CHUNK_ROWS
        || a.offset + a.records.len() as f64 > number(&job, "total")
    {
        return Err(fail("bad_request", "Invalid chunk of rows"));
    }
    let columns = job.get("columns").and_then(Value::as_array).map_or(0, Vec::len);
    let mut chars = 0usize;
    for record in &a.records {
        if record.len() > columns {
            return Err(fail("bad_request", "A row has more cells than the header."));
        }
        for cell in record {
            chars = chars.saturating_add(js_len(cell));
        }
    }
    if chars > CHUNK_CHARS {
        return Err(fail("bad_request", "These rows are too large to send together"));
    }
    let next_received = received + a.records.len() as f64;
    let has_nuls = a.records.iter().flatten().any(|cell| cell.contains('\0'));
    if has_nuls || restoring {
        let database = database_for(ctx, w, &me, str_of(&job, "databaseId"), Level::Edit)?;
        let properties = database.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let columns: Vec<Option<String>> = serde_json::from_value(job.get("columns").cloned().unwrap_or(Value::Null))?;
        let mapping = mapping_of(properties, &columns);
        let key = properties.iter().find(|p| p.get("id") == job.get("keyProperty"));
        for (row, record) in a.records.iter().enumerate() {
            for (cell, property) in record.iter().zip(&mapping) {
                if let Some(property) = property.filter(|p| matches_reference(p, key) && cell.contains('\0')) {
                    let row = a.offset + row as f64 + 2.0;
                    let name = string(field(property, "name"));
                    return Err(fail(
                        "bad_request",
                        format!("Row {row}: {name}: A null character changes the imported value."),
                    ));
                }
            }
        }
    }
    // Older workers read the array. Escape original text separately if storage would change it.
    let original = if has_nuls { serde_json::to_string(&a.records)? } else { String::new() };
    let records: Vec<Vec<String>> = if has_nuls {
        a.records.iter().map(|row| row.iter().map(|cell| cell.replace('\0', "")).collect()).collect()
    } else {
        a.records
    };
    if restoring {
        let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?
            .eq("importId", a.import_id.as_str())
            .eq("offset", js_number(a.offset));
        let staged = take_rows(w.walk(&range, Order::Asc, None)?, 1).pop();
        let Some(staged) = staged.filter(|chunk| {
            !chunk.contains_key("originalRecords")
                && number(&job, "sourceNeeded") == records.len() as f64
                && chunk.get("records") == Some(&json!(records))
        }) else {
            return Err(fail("conflict", "These rows do not match the staged import. Choose the original source."));
        };
        w.patch(Table::DatabaseImportChunks, str_of(&staged, "_id"), fields(json!({"originalRecords":original})))?;
        schedule_work(w, &a.import_id, fields(json!({"sourceNeeded":null})))?;
        return Ok(json!({"received":js_number(number(&job, "received"))}));
    }
    w.insert(
        Table::DatabaseImportChunks,
        fields(
            json!({"importId":a.import_id, "offset":js_number(a.offset), "records":records,"originalRecords":original}),
        ),
    )?;
    w.patch(Table::DatabaseImports, &a.import_id, fields(json!({"received":js_number(next_received)})))?;
    Ok(json!({"received":js_number(next_received)}))
}
// TS: hub/convex/databaseImports.ts:276 (run)
fn run(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    let (job, _) = mine_for(ctx, w, &id)?;
    if str_of(&job, "status") != "uploading" {
        return Ok(Value::Null);
    }
    if number(&job, "received") != number(&job, "total") {
        return Err(fail("bad_request", "Not every row arrived. Start the import again."));
    }
    schedule_work(w, &id, fields(json!({"status":"checking", "done":0})))?;
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:288 (get)
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let id = import_args(a)?;
    let (job, me) = mine_for(ctx, r, &id)?;
    check(&viewer_for(&me), job, &in_workspace)
        .map(|d| d.map(public_job))
        .ok_or_else(|| fail("not_found", "No such import"))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseArgs {
    database_id: String,
}
// TS: hub/convex/databaseImports.ts:295 (latest)
fn latest(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DatabaseArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let Some(database) = r.get(Table::Databases, &a.database_id)? else {
        return Ok(Visible::empty().map(|()| Value::Null));
    };
    let me = require_member(ctx, r, str_of(&database, "workspaceId"))?;
    let range = Index::get(Table::DatabaseImports, "by_databaseId")?.eq("databaseId", a.database_id.as_str());
    let rows = take_visible(
        r.walk(&range, Order::Desc, None)?,
        &viewer_for(&me),
        1,
        &|_: &_, d: &Doc| d.get("createdBy") == me.get("_id"),
        Some(50),
    )
    .0;
    Ok(rows.into_iter().next().map_or_else(|| Visible::empty().map(|()| Value::Null), |d| d.map(public_job)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkerArgs {
    import_id: String,
    #[serde(default)]
    scheduled_id: Option<String>,
    #[serde(default)]
    handoff: bool,
}

// TS: hub/convex/databaseImports.ts:316 (work)
fn work(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let WorkerArgs { import_id, scheduled_id, .. } = args(a)?;
    id_arg(&import_id, Table::DatabaseImports, "importId")?;
    let began = now_ms();
    let result = (|| -> AppResult<()> {
        loop {
            let handoff = now_ms() - began > WORKER_MS;
            let step = ctx.write(|w| {
                process(ctx.app, w, json!({"importId":import_id,"scheduledId":scheduled_id,"handoff":handoff}))
            })?;
            if step.get("finished") == Some(&Value::Bool(true)) {
                return Ok(());
            }
        }
    })();
    if let Err(e) = result {
        ctx.write(|w| {
            stop(ctx.app, w, json!({"importId":import_id,"scheduledId":scheduled_id,"message":message_of(&e)}))
        })?;
    }
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:335 (process)
fn process(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let WorkerArgs { import_id: id, scheduled_id, handoff } = args(a)?;
    id_arg(&id, Table::DatabaseImports, "importId")?;
    let Some(job) = w.get(Table::DatabaseImports, &id)? else {
        return Ok(json!({"finished":true}));
    };
    if job.contains_key("sourceNeeded") || !matches!(str_of(&job, "status"), "checking" | "writing") {
        return Ok(json!({"finished":true}));
    }
    let worker = job.get("workerId").and_then(Value::as_str);
    if worker.is_some() && worker != scheduled_id.as_deref() {
        return Ok(json!({"finished":true}));
    }
    if let (None, Some(id_of_worker)) = (worker, scheduled_id.as_deref()) {
        if scheduler::has_later_import_worker(w, &id, id_of_worker)? {
            return Ok(json!({"finished":true}));
        }
    }
    if handoff {
        schedule_work(w, &id, Doc::new())?;
        return Ok(json!({"finished":true}));
    }
    if let (None, Some(id_of_worker)) = (worker, scheduled_id.as_deref()) {
        w.patch(Table::DatabaseImports, &id, fields(json!({"workerId":id_of_worker})))?;
    }
    let me = w
        .get(Table::Members, str_of(&job, "createdBy"))?
        .filter(|m| !truthy(m.get("removed")))
        .ok_or_else(|| fail("forbidden", "The member who started this import has left the workspace"))?;
    let ctx = Ctx::new(app, &app.identity);
    let database = database_for(&ctx, w, &me, str_of(&job, "databaseId"), Level::Edit)?;
    let properties = database.get("properties").cloned().unwrap_or(Value::Null);
    let props = properties.as_array().map(Vec::as_slice).unwrap_or_default();
    let columns: Vec<Option<String>> = serde_json::from_value(job.get("columns").cloned().unwrap_or(Value::Null))?;
    let mapping = mapping_of(props, &columns);
    for (i, (column, property)) in columns.iter().zip(&mapping).enumerate() {
        if column.as_deref().is_none_or(str::is_empty) {
            continue;
        }
        let reason = match property {
            None => "its property was removed.",
            Some(p) if automatic(field(p, "type")) => "its property is now filled in automatically.",
            Some(_) => continue,
        };
        let header = job
            .get("headers")
            .and_then(|headers| headers.get(i))
            .and_then(Value::as_str)
            .map(import_header_label)
            .filter(|header| !header.is_empty())
            .unwrap_or_else(|| (i + 1).to_string());
        stop_job(w, &job, &format!("The column {header} can no longer be imported: {reason}"))?;
        return Ok(json!({"finished":true}));
    }
    let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?
        .eq("importId", id.as_str())
        .eq("offset", js_number(number(&job, "done")));
    let chunk = take_rows(w.walk(&range, Order::Asc, None)?, 1)
        .into_iter()
        .next()
        .ok_or_else(|| fail("conflict", "Some of the rows were lost. Start the import again."))?;
    let key = job
        .get("keyProperty")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .and_then(|key| props.iter().find(|p| field(p, "id") == key));
    let staged = chunk.get("records").unwrap_or(&Value::Null);
    let original = staged.as_str().or_else(|| chunk.get("originalRecords").and_then(Value::as_str));
    let records: Vec<Vec<String>> = if let Some(original) = original.filter(|s| !s.is_empty()) {
        serde_json::from_str(original)?
    } else {
        serde_json::from_value(staged.clone())?
    };
    if original.is_none()
        && records.iter().any(|row| {
            mapping.iter().enumerate().any(|(i, p)| {
                p.is_some_and(|p| {
                    matches_reference(p, key)
                        && (key.is_some_and(|key| field(key, "id") == field(p, "id"))
                            || row.get(i).is_some_and(|cell| !js_trim(cell).is_empty()))
                })
            })
        })
    {
        // Old arrays cannot prove which matches changed when storage dropped null characters.
        w.patch(Table::DatabaseImports, &id, fields(json!({"sourceNeeded": records.len()})))?;
        return Ok(json!({"finished":true}));
    }
    let members = members_of(w, &me)?;
    let done = number(&job, "done") + records.len() as f64;
    let rows: Vec<_> = records
        .iter()
        .enumerate()
        .map(|(i, record)| {
            (number(&job, "done") + i as f64 + 2.0, row_for(&ctx, w, &me, &properties, &mapping, &members, record, key))
        })
        .collect();
    if str_of(&job, "status") == "checking" {
        let bad: Vec<_> = rows
            .iter()
            .filter_map(|(number, row)| {
                row.as_ref().err().map(|message| json!({"row":js_number(*number), "message":message}))
            })
            .collect();
        let mut errors = job.get("errors").and_then(Value::as_array).cloned().unwrap_or_default();
        let error_count = number(&job, "errorCount") + bad.len() as f64;
        errors.extend(bad);
        errors.truncate(ERRORS_KEPT);
        let mut patch = fields(json!({"done":js_number(done), "errors":errors, "errorCount":js_number(error_count)}));
        let more = done < number(&job, "total");
        let last = !more;
        let finished = last && error_count != 0.0;
        if last && error_count != 0.0 {
            patch.extend(fields(json!({"status":"failed", "workerId":null, "message":"Nothing was imported. Fix the rows below and import the file again.", "finishedAt":js_number(now_ms())})));
        } else if last {
            patch.extend(fields(json!({"status":"writing", "done":0})));
        }
        w.patch(Table::DatabaseImports, &id, patch)?;
        if finished {
            drop_chunks(w, &id)?;
        }
        return Ok(json!({"finished":finished}));
    }
    let values: Vec<_> = rows
        .into_iter()
        .map(|(n, r)| r.map_err(|message| fail("conflict", format!("Row {n}: {message}"))))
        .collect::<AppResult<_>>()?;
    let added = add_for(
        &ctx,
        w,
        &me,
        str_of(&job, "databaseId"),
        &json!(values),
        AddRows {
            key_property: job.get("keyProperty").and_then(Value::as_str),
            batch_id: job.get("batchId").and_then(Value::as_str).map(str::to_owned),
            ..Default::default()
        },
    )?;
    w.delete(Table::DatabaseImportChunks, str_of(&chunk, "_id"))?;
    let finished = done >= number(&job, "total");
    let mut patch = fields(
        json!({"done":js_number(done), "added":js_number(number(&job, "added") + field(&added, "added").as_f64().unwrap_or(f64::NAN)), "updated":js_number(number(&job, "updated") + field(&added, "updated").as_f64().unwrap_or(f64::NAN))}),
    );
    if finished {
        patch.extend(fields(json!({"status":"done", "workerId":null, "finishedAt":js_number(now_ms())})));
    }
    w.patch(Table::DatabaseImports, &id, patch)?;
    Ok(json!({"finished":finished}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopArgs {
    import_id: String,
    message: String,
    #[serde(default)]
    scheduled_id: Option<String>,
}
// TS: hub/convex/databaseImports.ts:428 (stop)
fn stop(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let a: StopArgs = args(a)?;
    id_arg(&a.import_id, Table::DatabaseImports, "importId")?;
    if let Some(job) = w.get(Table::DatabaseImports, &a.import_id)?.filter(|job| !job.contains_key("sourceNeeded")) {
        let current = match (job.get("workerId").and_then(Value::as_str), a.scheduled_id.as_deref()) {
            (Some(worker), scheduled) => Some(worker) == scheduled,
            (None, Some(scheduled)) => !scheduler::has_later_import_worker(w, &a.import_id, scheduled)?,
            (None, None) => true,
        };
        if current {
            stop_job(w, &job, &a.message)?;
        }
    }
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:443 (cancel)
fn cancel(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    stop_job(w, &mine_for(ctx, w, &id)?.0, "The import was cancelled.")?;
    Ok(Value::Null)
}
#[cfg(test)]
mod tests;
