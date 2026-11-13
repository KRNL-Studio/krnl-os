//! Literal server import port of hub/convex/databaseImports.ts. Work is an action; each chunk's
//! process is its own transaction, so a later failure keeps earlier committed writing chunks.
use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, optional};
use super::database_csv::csv_values;
use super::database_relations::{random_uuid, resolve_relations};
use super::database_runtime::{database_rows_for, RowSelector};
use super::database_shared::{automatic, field, parse_cell, string};
use super::database_values::{validate_cell, validate_values};
use super::databases::{add_for, database_for, properties_arg, properties_for, AddRows};
use super::js::{js_len, js_number, js_slice, truthy};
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
    ("databaseImports:cleanup", Job::Mutation(cleanup)),
];
const IMPORT_MAX_ROWS: f64 = 50_000.0;
const IMPORT_CHUNK_ROWS: usize = 500;
const CHUNK_CHARS: usize = 2_000_000;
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
// TS: hub/convex/databaseImports.ts:36 (messageOf)
fn message_of(error: &AppError) -> String {
    message_text(&error.to_string())
}
fn message_text(text: &str) -> String {
    js_slice(if text.is_empty() { "Something went wrong" } else { text }, 300).to_owned()
}
// TS: hub/convex/databaseImports.ts:48 (mineFor)
fn mine_for(ctx: &Ctx, r: &Read, id: &str) -> AppResult<(Doc, Doc)> {
    let job = r.get(Table::DatabaseImports, id)?.ok_or_else(|| fail("not_found", "No such import"))?;
    let me = require_member(ctx, r, str_of(&job, "workspaceId"))?;
    if job.get("createdBy") != me.get("_id") {
        return Err(fail("not_found", "No such import"));
    }
    Ok((job, me))
}
// TS: hub/convex/databaseImports.ts:57 (mappingOf)
fn mapping_of<'a>(properties: &'a [Value], columns: &[Option<String>]) -> Vec<Option<&'a Value>> {
    columns
        .iter()
        .map(|id| {
            id.as_deref().filter(|id| !id.is_empty()).and_then(|id| properties.iter().find(|p| field(p, "id") == id))
        })
        .collect()
}

/// Opaque provenance, not an ID or a security credential. Old untagged jobs remain unprovable.
pub(super) fn import_group(job: &Doc) -> Option<&str> {
    let group = job.get("importGroup")?.as_str()?;
    let bytes = group.as_bytes();
    (bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            14 => *b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        }))
    .then_some(group)
}

/// Only native staging needs raw selector evidence: hosted JSONB cannot hold legacy raw NUL values.
/// The JSON string contains escaped NULs, so fresh string cleanup cannot erase this evidence.
fn source_records(chunk: &Doc, records: &[Vec<String>], columns: usize) -> AppResult<Option<Vec<Vec<String>>>> {
    let Some(source) = chunk.get("sourceRecords") else { return Ok(None) };
    let invalid = || fail("conflict", "Import source provenance is invalid. Start the import again.");
    let encoded = source
        .as_str()
        .filter(|s| s.len() <= CHUNK_CHARS * 6 + IMPORT_CHUNK_ROWS * 100 * 3 + 2000 && !s.contains('\0'))
        .ok_or_else(invalid)?;
    let raw: Vec<Vec<String>> = serde_json::from_str(encoded).map_err(|_| invalid())?;
    if raw.is_empty()
        || raw.len() > IMPORT_CHUNK_ROWS
        || raw.len() != records.len()
        || raw.iter().any(|r| r.len() > columns)
        || raw.iter().flatten().map(|s| js_len(s)).sum::<usize>() > CHUNK_CHARS
        || raw
            .iter()
            .zip(records)
            .any(|(a, b)| a.len() != b.len() || a.iter().zip(b).any(|(a, b)| a.replace('\0', "") != *b))
    {
        return Err(invalid());
    }
    Ok(Some(raw))
}

#[allow(
    clippy::too_many_arguments,
    reason = "native staging evidence is checked against the current authorised selectors"
)]
fn refuse_legacy_aliases(
    w: &Write,
    database_id: &str,
    properties: &Value,
    mapping: &[Option<&Value>],
    members: &[Value],
    records: &[Vec<String>],
    raw: Option<&[Vec<String>]>,
    key: Option<&Value>,
) -> AppResult<()> {
    let person_mapped = mapping.iter().any(|p| p.is_some_and(|p| field(p, "type") == "person"));
    let Some(raw) = raw else {
        // Old empty person cells can hide a cleaned NUL-only name too. Only non-selector old jobs may proceed.
        if key.is_some() || person_mapped {
            return Err(fail("conflict", "Import source provenance is unavailable. Start the import again."));
        }
        return Ok(());
    };
    let mut raw_keys = Vec::new();
    for (original, cleaned) in raw.iter().zip(records) {
        for (i, p) in mapping.iter().enumerate() {
            let Some(p) = p else { continue };
            let before = original.get(i).map(String::as_str).unwrap_or("");
            let after = cleaned.get(i).map(String::as_str).unwrap_or("");
            if before == after {
                continue;
            }
            if key.is_some_and(|key| field(key, "id") == field(p, "id")) {
                if let (Ok(a), Ok(b)) = (parse_cell(before, p, &json!({})), parse_cell(after, p, &json!({}))) {
                    if a != b && !raw_keys.contains(&a) {
                        raw_keys.push(a);
                    }
                }
            }
            if field(p, "type") == "person" {
                let one = [Some(*p)];
                // parse_cell uses comma-delimited person selectors. Check each changed selector:
                // an explicit ID elsewhere in the cell must not hide an extra wrong assignment.
                for token in before.split(',').filter(|token| token.contains('\0')) {
                    let clean = token.replace('\0', "");
                    if let (Ok(a), Ok(b)) =
                        (csv_values(&[token.to_owned()], &one, members), csv_values(&[clean], &one, members))
                    {
                        let id = string(field(p, "id"));
                        let selected = a.get(id).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
                        let next = b.get(id).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
                        if selected != next
                            && members.iter().any(|m| {
                                field(m, "name").as_str().is_some_and(|name| name.contains('\0'))
                                    && selected.contains(field(m, "id"))
                            })
                        {
                            return Err(fail("conflict", "Import cleanup would change a legacy person match. Use a member ID or a clean name explicitly."));
                        }
                    }
                }
            }
        }
    }
    if let Some(key) = key.filter(|_| !raw_keys.is_empty()) {
        let selector = RowSelector {
            row_ids: None,
            key_property: Some(string(field(key, "id"))),
            key_values: Some(&raw_keys),
            with_archived: false,
        };
        if !database_rows_for(w, database_id, properties, &selector)?.is_empty() {
            return Err(fail(
                "conflict",
                "Import cleanup would change a legacy key match. Use a clean key explicitly.",
            ));
        }
    }
    Ok(())
}
// TS: hub/convex/databaseImports.ts:62 (rowFor)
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
    let values = csv_values(record, mapping, members).map_err(|s| message_text(&s))?;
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
// TS: hub/convex/databaseImports.ts:95 (membersOf)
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
// TS: hub/convex/databaseImports.ts:104 (dropChunks)
fn drop_chunks(w: &Write, id: &str) -> AppResult<()> {
    let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id);
    let chunks = take_rows(w.walk(&range, Order::Asc, None)?, 101);
    let full = chunks.len() == 101;
    for chunk in chunks {
        w.delete(Table::DatabaseImportChunks, str_of(&chunk, "_id"))?;
    }
    if full && !take_rows(w.walk(&range, Order::Asc, None)?, 1).is_empty() {
        scheduler::run_after(w, 0.0, "databaseImports:cleanup", json!({"importId":id}))?;
    }
    Ok(())
}

// TS: hub/convex/databaseImports.ts (cleanup). Each deletion batch and its continuation commit together.
fn cleanup(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    if w.get(Table::DatabaseImports, &id)?.is_some_and(|job| str_of(&job, "status") == "failed") {
        drop_chunks(w, &id)?;
    }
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
// TS: hub/convex/databaseImports.ts:113 (stopJob)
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
        fields(json!({"status":"failed", "message":message, "finishedAt":js_number(now_ms())})),
    )?;
    drop_chunks(w, str_of(job, "_id"))
}

/// Native startup settles only the import named by a well-formed interrupted worker. It never replays it.
pub(super) fn recover_interrupted(w: &Write, scheduled: &Doc) -> AppResult<()> {
    if str_of(scheduled, "name") != "databaseImports:work"
        || scheduled.get("component").and_then(Value::as_str) != Some("")
    {
        return Ok(());
    }
    let Some(a) = scheduled.get("args").and_then(Value::as_array).filter(|a| a.len() == 1).and_then(|a| a.first())
    else {
        return Ok(());
    };
    let Ok(id) = import_args(a.clone()) else { return Ok(()) };
    let Some(job) = w.get(Table::DatabaseImports, &id)? else { return Ok(()) };
    if !matches!(str_of(&job, "status"), "checking" | "writing") {
        return Ok(());
    }
    // Malformed old progress cannot authorise an invented count or Undo target.
    if !job.get("batchId").and_then(Value::as_str).is_some_and(|batch| !batch.is_empty() && js_len(batch) <= 200)
        || ["total", "received", "done", "added", "updated"].iter().any(|key| {
            let n = number(&job, key);
            !n.is_finite() || n.fract() != 0.0 || !(0.0..=IMPORT_MAX_ROWS).contains(&n)
        })
        || number(&job, "done") > number(&job, "received")
        || number(&job, "received") > number(&job, "total")
        || number(&job, "added") + number(&job, "updated") > number(&job, "done")
    {
        return Ok(());
    }
    stop_job(w, &job, "The import stopped before it finished.")
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartArgs {
    database_id: String,
    batch_id: String,
    total: f64,
    columns: Vec<Option<String>>,
    new_properties: Value,
    #[serde(default, deserialize_with = "optional")]
    key_property: Option<String>,
}
// TS: hub/convex/databaseImports.ts:124 (start)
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
    if a.batch_id.is_empty() || js_len(&a.batch_id) > 200 || a.columns.len() > 100 {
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
        json!({"workspaceId": me.get("workspaceId"), "databaseId":a.database_id, "createdBy":me.get("_id"), "batchId":a.batch_id, "importGroup":random_uuid(), "status":"uploading", "total":js_number(a.total), "received":0, "done":0, "columns":a.columns, "added":0, "updated":0, "errors":[], "errorCount":0, "startedAt":js_number(now)}),
    );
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
// TS: hub/convex/databaseImports.ts:185 (addChunk)
fn add_chunk(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ChunkArgs = args(a)?;
    id_arg(&a.import_id, Table::DatabaseImports, "importId")?;
    let (job, _) = mine_for(ctx, w, &a.import_id)?;
    if str_of(&job, "status") != "uploading" {
        return Err(fail("conflict", "This import is no longer taking rows"));
    }
    let received = number(&job, "received");
    if a.offset < received {
        return Ok(json!({"received":js_number(received)}));
    }
    if a.offset != received {
        return Err(fail("bad_request", "Rows arrived out of order"));
    }
    if a.records.is_empty()
        || a.records.len() > IMPORT_CHUNK_ROWS
        || received + a.records.len() as f64 > number(&job, "total")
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
    let received = received + a.records.len() as f64;
    let source_records = serde_json::to_string(&a.records)?;
    // TS storedJson cleans fresh record strings at persistence, after all raw chunk checks.
    // Do not apply this boundary to old chunks, existing database rows or other job fields.
    let records: Vec<Vec<String>> =
        a.records.into_iter().map(|row| row.into_iter().map(|s| s.replace('\0', "")).collect()).collect();
    w.insert(
        Table::DatabaseImportChunks,
        fields(json!({"importId":a.import_id, "offset":js_number(a.offset), "records":records, "sourceRecords":source_records})),
    )?;
    w.patch(Table::DatabaseImports, &a.import_id, fields(json!({"received":js_number(received)})))?;
    Ok(json!({"received":js_number(received)}))
}
// TS: hub/convex/databaseImports.ts:209 (run)
fn run(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    let (job, _) = mine_for(ctx, w, &id)?;
    if str_of(&job, "status") != "uploading" {
        return Ok(Value::Null);
    }
    if number(&job, "received") != number(&job, "total") {
        return Err(fail("bad_request", "Not every row arrived. Start the import again."));
    }
    w.patch(Table::DatabaseImports, &id, fields(json!({"status":"checking", "done":0})))?;
    scheduler::run_after(w, 0.0, "databaseImports:work", json!({"importId":id}))?;
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:222 (get)
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let id = import_args(a)?;
    let (mut job, me) = mine_for(ctx, r, &id)?;
    job.remove("importGroup");
    check(&viewer_for(&me), job, &in_workspace)
        .map(|d| d.map(Value::Object))
        .ok_or_else(|| fail("not_found", "No such import"))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseArgs {
    database_id: String,
}
// TS: hub/convex/databaseImports.ts:229 (latest)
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
    Ok(rows.into_iter().next().map_or_else(
        || Visible::empty().map(|()| Value::Null),
        |d| {
            d.map(|mut job| {
                job.remove("importGroup");
                Value::Object(job)
            })
        },
    ))
}
// TS: hub/convex/databaseImports.ts:250 (work)
fn work(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    let began = now_ms();
    let result = (|| -> AppResult<()> {
        loop {
            let step = ctx.write(|w| process(ctx.app, w, json!({"importId":id})))?;
            if step.get("finished") == Some(&Value::Bool(true)) {
                return Ok(());
            }
            if now_ms() - began > WORKER_MS {
                ctx.write(|w| scheduler::run_after(w, 0.0, "databaseImports:work", json!({"importId":id})))?;
                return Ok(());
            }
        }
    })();
    if let Err(e) = result {
        ctx.write(|w| stop(ctx.app, w, json!({"importId":id, "message":message_of(&e)})))?;
    }
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:272 (process)
fn process(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    let Some(job) = w.get(Table::DatabaseImports, &id)? else {
        return Ok(json!({"finished":true}));
    };
    if !matches!(str_of(&job, "status"), "checking" | "writing") {
        return Ok(json!({"finished":true}));
    }
    let me = w
        .get(Table::Members, str_of(&job, "createdBy"))?
        .filter(|m| !truthy(m.get("removed")))
        .ok_or_else(|| fail("forbidden", "The member who started this import has left the workspace"))?;
    let ctx = Ctx::new(app, &app.identity);
    let database = database_for(&ctx, w, &me, str_of(&job, "databaseId"), Level::Edit)?;
    let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?
        .eq("importId", id.as_str())
        .eq("offset", js_number(number(&job, "done")));
    let chunk = take_rows(w.walk(&range, Order::Asc, None)?, 1)
        .into_iter()
        .next()
        .ok_or_else(|| fail("conflict", "Some of the rows were lost. Start the import again."))?;
    let properties = database.get("properties").cloned().unwrap_or(Value::Null);
    let props = properties.as_array().map(Vec::as_slice).unwrap_or_default();
    let columns: Vec<Option<String>> = serde_json::from_value(job.get("columns").cloned().unwrap_or(Value::Null))?;
    let mapping = mapping_of(props, &columns);
    if columns.iter().zip(&mapping).any(|(id, p)| id.as_ref().is_some_and(|id| !id.is_empty()) && p.is_none()) {
        return Err(fail("conflict", "A mapped property was removed. Start the import again."));
    }
    if mapping.iter().flatten().any(|p| automatic(field(p, "type"))) {
        return Err(fail("conflict", "A mapped property can no longer be imported. Start the import again."));
    }
    let group = import_group(&job);
    if job.contains_key("importGroup") && group.is_none() {
        return Err(fail("conflict", "Import provenance is invalid. Start the import again."));
    }
    let key = job
        .get("keyProperty")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .and_then(|key| props.iter().find(|p| field(p, "id") == key));
    let members = members_of(w, &me)?;
    let records: Vec<Vec<String>> = serde_json::from_value(chunk.get("records").cloned().unwrap_or(Value::Null))?;
    let raw = source_records(&chunk, &records, columns.len())?;
    let done = number(&job, "done") + records.len() as f64;
    let rows: Vec<_> = records
        .iter()
        .enumerate()
        .map(|(i, record)| {
            (number(&job, "done") + i as f64 + 2.0, row_for(&ctx, w, &me, &properties, &mapping, &members, record, key))
        })
        .collect();
    // Invalid rows never consume a selector. Keep their ordinary error list and first refusal.
    if rows.iter().all(|(_, row)| row.is_ok())
        && (str_of(&job, "status") == "writing" || number(&job, "errorCount") == 0.0)
    {
        refuse_legacy_aliases(
            w,
            str_of(&job, "databaseId"),
            &properties,
            &mapping,
            &members,
            &records,
            raw.as_deref(),
            key,
        )?;
    }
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
            patch.extend(fields(json!({"status":"failed", "message":"Nothing was imported. Fix the rows below and import the file again.", "finishedAt":js_number(now_ms())})));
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
            import_group: group,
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
        patch.extend(fields(json!({"status":"done", "finishedAt":js_number(now_ms())})));
    }
    w.patch(Table::DatabaseImports, &id, patch)?;
    Ok(json!({"finished":finished}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopArgs {
    import_id: String,
    message: String,
}
// TS: hub/convex/databaseImports.ts:338 (stop)
fn stop(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let a: StopArgs = args(a)?;
    id_arg(&a.import_id, Table::DatabaseImports, "importId")?;
    if let Some(job) = w.get(Table::DatabaseImports, &a.import_id)? {
        stop_job(w, &job, &a.message)?;
    }
    Ok(Value::Null)
}
// TS: hub/convex/databaseImports.ts:349 (cancel)
fn cancel(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let id = import_args(a)?;
    stop_job(w, &mine_for(ctx, w, &id)?.0, "The import was cancelled.")?;
    Ok(Value::Null)
}
#[cfg(test)]
mod tests;
