//! Importing a workspace export: the ZIP Settings > Export workspace makes (hub/src/export/runner.ts,
//! from `exports:page`), read back as a new workspace of the person importing it.
//!
//! The ZIP holds a JSON array of rows for each table (`tables/<table>.json`) and the attached files
//! (`files/<storageId>-<name>`). The Markdown beside them is for people and is not read.
//!
//! What comes in, and how:
//! - A new workspace, made as `workspaces:create` makes one, with the export's name and colour. Every
//!   row gets a new id, and every id in it (a field, a list, a link or a mention in a text) is changed
//!   to the new one. So the same export can be imported twice, even into the database it came from,
//!   and nothing in it points at a row this database already has.
//! - The person importing is the owner. The export's member who is them (by account, or else by a
//!   name only one active person has) becomes their new membership, so what they wrote stays theirs.
//!   Every other person and agent comes in as a former member, by name and kind only: their account,
//!   keys and permissions stay behind, and they are invited again to come back.
//! - The workspace's #general is the new workspace's own; the rows of the export's go into it.
//! - Pages come in with their Markdown and revision history, and the editor's copy of each is made
//!   from its blocks or Markdown. Attached files are stored again, counted against the workspace's
//!   storage.
//! - Rows keep their creation times.
//!
//! What stays out, and is reported: secrets and anything that lets someone or something in (device and
//! agent keys, room codes, grants, GitHub connections, what's true? links, public forms), agent runs,
//! records of issues moving between projects of the old workspace, a row whose parent is not in the
//! export, and an attachment whose file is not. Fields that hold a secret (the export map's `never`)
//! or work in flight (a lease, a claim, a queue job, a pending conversion) are dropped from every row,
//! whatever the file holds. An id that names nothing the import brings is dropped too.
//!
//! The whole import is one write: it lands whole or not at all.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, Read as _};
use std::sync::{Arc, OnceLock};

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use krnl_core::parents::parents;
use krnl_core::{new_id, table_number_of, AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use regex::Regex;
use serde_json::{json, Value};

use super::{export_map, fields, str_of, workspaces};
use crate::access::require_user;
use crate::rpc::Ctx;
use crate::storage::{self, ATTACHMENT_MAX_BYTES};
use crate::App;

pub const PATH: &str = "/api/workspace-import";
/// The largest export the route reads. It is held in memory while it is read.
pub const MAX_BYTES: usize = 512 * 1024 * 1024;
/// The most JSON the tables may unpack to.
const TABLES_MAX_BYTES: u64 = 1024 * 1024 * 1024;

const NOT_AN_EXPORT: &str =
    "This file is not a KRNL OS workspace export. Choose the ZIP that Settings > Export workspace made.";

/// The tables that come in, parents before their children.
const IMPORTED: &[&str] = &[
    "members",
    "projects",
    "folders",
    "channels",
    "sites",
    "workingRules",
    "retiredKeys",
    "issues",
    "issueDescriptions",
    "issueActivity",
    "issueMedia",
    "reviews",
    "pins",
    "changelogEntries",
    "docs",
    "docRevisions",
    "docLinks",
    "docMedia",
    "databases",
    "databaseTemplates",
    "databaseViews",
    "databaseRows",
    "databaseRelationEdges",
    "databaseComments",
    "databaseChanges",
    "boards",
    "boardOps",
    "boardComments",
    "boardMedia",
    "messages",
];

/// The tables an export carries that stay out, and why, in the words the report shows.
const LEFT_OUT: &[(&str, &str)] = &[
    ("apiKeys", "Device and agent keys stay with the workspace they were made for. Make new ones here."),
    ("roomCodes", "Room codes are not carried over. Make new ones to invite people."),
    ("grants", "People come in as former members, so their permissions stay behind. Invite them again."),
    ("githubInstallations", "GitHub connections are not carried over. Connect GitHub again."),
    ("githubRepos", "GitHub connections are not carried over. Connect GitHub again."),
    ("githubLinks", "GitHub connections are not carried over. Connect GitHub again."),
    ("releaseFeeds", "Release feeds need GitHub. Set them up again once it is connected."),
    ("whatsTrueLinks", "What's true? links need their credential, which never leaves the server. Connect again."),
    ("databaseForms", "Public forms have their own link and key. Publish the form again."),
    ("runs", "Agent runs belong to the devices that ran them."),
    ("issueMoves", "Where issues moved from names projects of the old workspace."),
];

/// Fields dropped from every row of a table: work in flight, which here would wait on nothing or be
/// done a second time, and links that only mean something in the old workspace.
const IN_FLIGHT: &[(&str, &[&str])] = &[
    ("projects", &["deletingAt", "deletionId", "moving", "movingIn"]),
    ("issues", &["workQueue", "claim"]),
    ("databases", &["timeRefreshAt", "computedLeases", "conversion"]),
    ("databaseRows", &["pendingConversion"]),
    ("messages", &["sessionId", "runId"]),
];

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn table_named(name: &str) -> Option<Table> {
    Table::ALL.into_iter().find(|t| t.name() == name)
}

/// An id of any table, as the whole of a string.
fn is_id(s: &str) -> bool {
    table_number_of(s).is_some()
}

/// What the export holds, read from the ZIP.
struct Export {
    tables: BTreeMap<String, Vec<Doc>>,
    /// Each attached file's entry in the ZIP, by the storage id it had.
    files: HashMap<String, usize>,
    archive: zip::ZipArchive<Cursor<Vec<u8>>>,
}

fn read_export(bytes: Vec<u8>) -> AppResult<Export> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| bad(NOT_AN_EXPORT))?;
    let mut tables = BTreeMap::new();
    let mut files = HashMap::new();
    let mut unpacked = 0u64;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| bad(NOT_AN_EXPORT))?;
        let name = entry.name().map_err(|_| bad(NOT_AN_EXPORT))?.into_owned();
        if let Some(table) = name.strip_prefix("tables/").and_then(|n| n.strip_suffix(".json")) {
            unpacked = unpacked.saturating_add(entry.size());
            if unpacked > TABLES_MAX_BYTES {
                return Err(bad("This export is too large to import here."));
            }
            let mut text = String::new();
            entry
                .take(TABLES_MAX_BYTES + 1)
                .read_to_string(&mut text)
                .map_err(|_| bad(format!("{name} in this export could not be read.")))?;
            let rows: Vec<Value> = serde_json::from_str(&text)
                .map_err(|_| bad(format!("{name} in this export is not a list of rows.")))?;
            let rows = rows
                .into_iter()
                .map(|row| match row {
                    Value::Object(row) => Ok(row),
                    _ => Err(bad(format!("{name} in this export holds something that is not a row."))),
                })
                .collect::<AppResult<Vec<_>>>()?;
            tables.insert(table.to_owned(), rows);
        } else if let Some((id, _)) = name.strip_prefix("files/").and_then(|rest| rest.split_once('-')) {
            files.insert(id.to_owned(), i);
        }
    }
    Ok(Export { tables, files, archive })
}

impl Export {
    fn file(&mut self, storage_id: &str) -> AppResult<Option<Vec<u8>>> {
        let Some(&index) = self.files.get(storage_id) else { return Ok(None) };
        let entry = self.archive.by_index(index).map_err(|_| bad(NOT_AN_EXPORT))?;
        if entry.size() > ATTACHMENT_MAX_BYTES {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        entry
            .take(ATTACHMENT_MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| bad(format!("A file in this export could not be read ({storage_id}).")))?;
        Ok(Some(bytes))
    }
}

/// Changes every id `map` has to its new one, in place. A string that is a whole id the import does
/// not bring is dropped: returns false, and a list or object leaves it out. Ids inside a longer text
/// (a link, a mention) are changed when the import brings them and left as they are otherwise.
fn remap(value: &mut Value, map: &HashMap<String, String>) -> bool {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    match value {
        Value::String(s) => {
            if is_id(s) {
                return match map.get(s.as_str()) {
                    Some(new) => {
                        *s = new.clone();
                        true
                    }
                    None => false,
                };
            }
            let token = TOKEN.get_or_init(|| Regex::new(r"\b[0-9a-z]{31,37}\b").expect("a valid pattern"));
            if token.find_iter(s).any(|m| map.contains_key(m.as_str())) {
                *s = token
                    .replace_all(s, |c: &regex::Captures| {
                        let old = &c[0];
                        map.get(old).cloned().unwrap_or_else(|| old.to_owned())
                    })
                    .into_owned();
            }
            true
        }
        Value::Array(items) => {
            items.retain_mut(|item| remap(item, map));
            true
        }
        Value::Object(fields) => {
            fields.retain(|_, v| remap(v, map));
            true
        }
        _ => true,
    }
}

/// Every whole id in a value, at any depth.
fn whole_ids<'v>(value: &'v Value, out: &mut Vec<&'v str>) {
    match value {
        Value::String(s) if is_id(s) => out.push(s),
        Value::Array(items) => items.iter().for_each(|v| whole_ids(v, out)),
        Value::Object(fields) => fields.values().for_each(|v| whole_ids(v, out)),
        _ => {}
    }
}

fn created_of(row: &Doc) -> f64 {
    row.get("_creationTime").and_then(Value::as_f64).filter(|c| c.is_finite() && *c >= 0.0).unwrap_or(f64::MAX)
}

fn active_human(m: &Doc) -> bool {
    str_of(m, "kind") == "human" && m.get("removed") != Some(&Value::Bool(true))
}

#[derive(Default)]
struct Report {
    imported: BTreeMap<String, u64>,
    /// Rows left out, by table: how many, and why.
    left_out: BTreeMap<String, (u64, String)>,
    files: u64,
    former_members: u64,
}

impl Report {
    fn leave_out(&mut self, table: &str, rows: u64, why: &str) {
        if rows == 0 {
            return;
        }
        let entry = self.left_out.entry(table.to_owned()).or_insert((0, why.to_owned()));
        entry.0 += rows;
    }
}

/// The editor's copy of an imported page, made from its blocks when they read as a page and from its
/// Markdown otherwise, as the page's first version. Its revision history came in with it
/// (`docRevisions`), so no revision is recorded: the page reads as it was exported.
fn write_page(w: &Write, id: &str, ws: &str, blocks: Option<Value>, markdown: &str) -> AppResult<()> {
    let from_blocks = blocks
        .filter(|b| b.as_array().is_some_and(|b| !b.is_empty()))
        .and_then(|blocks| super::docs_node::prepare_document(json!({ "blocks": blocks })).ok());
    let prepared = match from_blocks {
        Some(prepared) => prepared,
        None => super::docs_node::prepare_document(json!({ "markdown": markdown }))?,
    };
    let content = prepared["content"].as_str().unwrap_or_default();
    let node = krnl_docs::document::parse_document(content)?;
    super::doc_content::write_content(w, id, ws, None, &node, 1)?;
    Ok(())
}

/// Imports the export in `bytes` as a new workspace of the caller. Returns its id, its name and what
/// came in and what stayed out.
pub(crate) fn import(ctx: &Ctx, w: &Write, bytes: Vec<u8>) -> AppResult<Value> {
    let mut export = read_export(bytes)?;
    if export.tables.contains_key("users") || export.tables.contains_key("historySessions") {
        return Err(bad(
            "This is an export of one person's data (Export my data), not of a workspace. Choose a workspace export.",
        ));
    }
    let workspaces = export.tables.remove("workspaces").unwrap_or_default();
    let [old_workspace] = <[Doc; 1]>::try_from(workspaces).map_err(|_| bad(NOT_AN_EXPORT))?;
    let old_ws = str_of(&old_workspace, "_id").to_owned();
    if table_number_of(&old_ws) != Some(Table::Workspaces.number()) {
        return Err(bad(NOT_AN_EXPORT));
    }
    let user = require_user(ctx, w)?;
    let user_id = str_of(&user, "_id").to_owned();
    let mut report = Report::default();

    // Which rows come in. A row whose parent stays out stays out with it, so this runs until nothing
    // more drops.
    let mut rows: Vec<(&'static str, Table, Doc)> = Vec::new();
    for (name, table_rows) in std::mem::take(&mut export.tables) {
        if let Some(table) = IMPORTED.iter().find(|t| **t == name).copied() {
            match table_named(table) {
                Some(t) => rows.extend(table_rows.into_iter().map(|row| (table, t, row))),
                None => report.leave_out(&name, table_rows.len() as u64, "This version of KRNL OS cannot import it."),
            }
        } else if let Some((_, why)) = LEFT_OUT.iter().find(|(t, _)| *t == name) {
            report.leave_out(&name, table_rows.len() as u64, why);
        } else {
            report.leave_out(&name, table_rows.len() as u64, "This version of KRNL OS cannot import it.");
        }
    }
    let order = |table: &str| IMPORTED.iter().position(|t| *t == table).unwrap_or(usize::MAX);
    rows.sort_by(|a, b| order(a.0).cmp(&order(b.0)).then(created_of(&a.2).total_cmp(&created_of(&b.2))));
    let media = |table: &str| matches!(table, "issueMedia" | "docMedia" | "boardMedia");
    rows.retain(|(table, t, row)| {
        let id = str_of(row, "_id");
        let ok = table_number_of(id) == Some(t.number())
            && (!media(table) || export.files.contains_key(str_of(row, "storageId")));
        if !ok {
            let why = if media(table) { "Its file is not in the export." } else { "Its id is not one of its table's." };
            report.leave_out(table, 1, why);
        }
        ok
    });
    let mut seen = HashSet::new();
    rows.retain(|(_, _, row)| seen.insert(str_of(row, "_id").to_owned()));
    loop {
        let alive: HashSet<String> = rows.iter().map(|(_, _, row)| str_of(row, "_id").to_owned()).collect();
        let before = rows.len();
        rows.retain(|(table, _, row)| {
            let orphan = parents(table).iter().any(|(field, _)| {
                row.get(*field).and_then(Value::as_str).is_some_and(|p| !p.is_empty() && !alive.contains(p))
            });
            if orphan {
                report.leave_out(table, 1, "Its parent is not in the export.");
            }
            !orphan
        });
        if rows.len() == before {
            break;
        }
    }

    // The new workspace, and the rows of the export that are the new workspace's own.
    let wanted = str_of(&old_workspace, "name").trim().to_owned();
    let name = if wanted.is_empty() { "Imported workspace".to_owned() } else { wanted };
    let ws = workspaces::workspaces_create(ctx, w, json!({ "name": name }))?;
    let ws = ws.as_str().ok_or_else(|| AppError::Internal(anyhow::anyhow!("no workspace id")))?.to_owned();
    let me = w
        .first(Table::Members, &[("workspaceId", json!(ws)), ("userId", json!(user_id))])?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("the new workspace has no owner")))?;
    let me = str_of(&me, "_id").to_owned();
    let general = w
        .first(Table::Channels, &[("workspaceId", json!(ws))])?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("the new workspace has no #general")))?;
    let general = str_of(&general, "_id").to_owned();
    let mut patch = Doc::new();
    if let Some(color) = old_workspace.get("color").filter(|c| c.is_string()) {
        patch.insert("color".into(), color.clone());
    }
    if let Some(triage) = old_workspace.get("agentTriage").filter(|c| c.is_boolean()) {
        patch.insert("agentTriage".into(), triage.clone());
    }
    if !patch.is_empty() {
        w.patch(Table::Workspaces, &ws, patch)?;
    }

    let members: Vec<&Doc> = rows.iter().filter(|(t, _, _)| *t == "members").map(|(_, _, r)| r).collect();
    let by_account = members.iter().find(|m| active_human(m) && str_of(m, "userId") == user_id);
    let by_name = || {
        let mine: Vec<_> =
            members.iter().filter(|m| active_human(m) && str_of(m, "name") == str_of(&user, "name")).collect();
        (mine.len() == 1).then(|| mine[0])
    };
    let old_me = by_account.or_else(by_name).map(|m| str_of(m, "_id").to_owned());
    let old_general = rows
        .iter()
        .find(|(t, _, c)| *t == "channels" && c.get("projectId").is_none() && str_of(c, "name") == "general")
        .map(|(_, _, c)| str_of(c, "_id").to_owned());

    let mut map: HashMap<String, String> = HashMap::new();
    map.insert(old_ws.clone(), ws.clone());
    map.insert(user_id.clone(), user_id.clone());
    if let Some(old) = &old_me {
        map.insert(old.clone(), me.clone());
    }
    if let Some(old) = &old_general {
        map.insert(old.clone(), general.clone());
    }
    for (_, table, row) in &rows {
        map.entry(str_of(row, "_id").to_owned()).or_insert_with(|| new_id(*table));
    }
    // A member a row names who is not in the export comes in as a former member with no name.
    let mut strangers = Vec::new();
    for (_, _, row) in &rows {
        let mut ids = Vec::new();
        for (field, value) in row {
            if !field.starts_with('_') {
                whole_ids(value, &mut ids);
            }
        }
        for id in ids {
            if table_number_of(id) == Some(Table::Members.number()) && !map.contains_key(id) {
                map.insert(id.to_owned(), new_id(Table::Members));
                strangers.push(map[id].clone());
            }
        }
    }

    // The attached files, stored again.
    let mut stored = HashSet::new();
    for (table, _, row) in &rows {
        let old = str_of(row, "storageId");
        if !media(table) || map.contains_key(old) {
            continue;
        }
        let Some(bytes) = export.file(old)? else { continue };
        let content_type = row.get("contentType").and_then(Value::as_str).unwrap_or("application/octet-stream");
        let new = storage::store_imported(w, ctx.app, &ws, &me, content_type, &bytes)?;
        map.insert(old.to_owned(), new);
        stored.insert(old.to_owned());
    }
    report.files = stored.len() as u64;

    // The rows.
    for id in &strangers {
        let row = fields(
            json!({ "workspaceId": ws, "kind": "human", "name": "Former member", "role": "member", "removed": true }),
        );
        w.insert_fresh(Table::Members, id, crate::functions::now_ms(), row)?;
        report.former_members += 1;
    }
    for (table, t, row) in rows {
        let old = str_of(&row, "_id").to_owned();
        if Some(&old) == old_me.as_ref() || Some(&old) == old_general.as_ref() {
            continue;
        }
        if media(table) && !map.contains_key(str_of(&row, "storageId")) {
            report.leave_out(table, 1, "Its file could not be read.");
            continue;
        }
        let created = created_of(&row);
        let doc = if table == "members" {
            // A person or agent other than the importer: a former member, by name and kind only.
            report.former_members += 1;
            fields(json!({
                "workspaceId": ws,
                "kind": if str_of(&row, "kind") == "agent" { "agent" } else { "human" },
                "name": row.get("name").and_then(Value::as_str).unwrap_or("Former member"),
                "role": "member",
                "removed": true,
            }))
        } else {
            let never = export_map::never(table);
            let in_flight = IN_FLIGHT.iter().find(|(t, _)| *t == table).map_or(&[][..], |(_, f)| f);
            let mut doc = row;
            doc.retain(|k, _| !k.starts_with('_') && !never.contains(&k.as_str()) && !in_flight.contains(&k.as_str()));
            doc.retain(|_, v| remap(v, &map));
            doc
        };
        let id = &map[&old];
        let page = (table == "docs").then(|| (doc.get("blocks").cloned(), str_of(&doc, "markdown").to_owned()));
        w.insert_fresh(t, id, created, doc)?;
        if let Some((blocks, markdown)) = page {
            write_page(w, id, &ws, blocks, &markdown)?;
        }
        *report.imported.entry(table.to_owned()).or_default() += 1;
    }

    let left_out: Vec<Value> = report
        .left_out
        .iter()
        .map(|(table, (rows, why))| json!({ "table": table, "rows": rows, "why": why }))
        .collect();
    Ok(json!({
        "workspaceId": ws,
        "name": name,
        "imported": report.imported,
        "files": report.files,
        "formerMembers": report.former_members,
        "leftOut": left_out,
    }))
}

fn answer(status: StatusCode, body: Value) -> Response {
    storage::json(body, status)
}

/// `POST /api/workspace-import`: the export's bytes as the body, from a signed-in person.
pub(crate) async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    let headers = req.headers().clone();
    if !crate::signed_in(&app, &headers) {
        return answer(StatusCode::UNAUTHORIZED, json!({ "code": "unauthenticated", "message": "Sign in first." }));
    }
    let Some(caller) = crate::caller(&app, &headers) else {
        return answer(StatusCode::BAD_REQUEST, json!({ "code": "bad_request", "message": "Sign in first." }));
    };
    let Ok(body) = storage::bounded_body(req, MAX_BYTES).await else {
        return answer(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "code": "too_large", "message": "A workspace export can be up to 512 MB to import here." }),
        );
    };
    let run = tokio::task::spawn_blocking(move || {
        let (value, writes) = app.store.write_tracked(|w| {
            let ctx = Ctx::new(&app, &caller);
            import(&ctx, w, body).map_err(anyhow::Error::from)
        })?;
        crate::scheduler::announce(&app, &writes);
        Ok::<_, anyhow::Error>(value)
    })
    .await;
    match run {
        Ok(Ok(value)) => answer(StatusCode::OK, value),
        Ok(Err(error)) => match error.downcast::<AppError>() {
            Ok(AppError::App { code, message }) => {
                let status = if code == "quota_exceeded" || code == "storage_full" || code == "limit_reached" {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_REQUEST
                };
                answer(status, json!({ "code": code, "message": message }))
            }
            Ok(other) => {
                tracing::error!("workspace import: {other}");
                answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "code": "server", "message": "The import failed." }))
            }
            Err(error) => {
                tracing::error!("workspace import: {error:#}");
                answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "code": "server", "message": "The import failed." }))
            }
        },
        Err(error) => {
            tracing::error!("workspace import: {error}");
            answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "code": "server", "message": "The import failed." }))
        }
    }
}

#[cfg(test)]
#[path = "workspace_import/tests.rs"]
mod tests;
