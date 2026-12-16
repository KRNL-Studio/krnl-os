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
//!   storage: those of issues, pages and boards (their media rows), and those on chat messages, each
//!   claimed by its message again (`messageMedia`) as sending it claimed it. What the message and its claim
//!   say of each file is made again as sending makes it: its name made safe, its size from the bytes stored,
//!   and the type it was stored with. Nothing else the export's entry holds comes in. A file on a message
//!   that is not in the export, is larger than an attachment may be, names something that is not a file,
//!   or is on a message already, is taken off the message and counted in the report (`messageFiles`).
//! - Rows keep their creation times.
//!
//! What stays out, and is reported: secrets and anything that lets someone or something in (device and
//! agent keys, room codes, grants, GitHub connections, what's true? links, public forms), agent runs,
//! records of issues moving between projects of the old workspace, a row of another workspace or of
//! none, a row whose parent is not in the export, and an attachment whose file is not. Fields that hold
//! a secret (the export map's `never`) or work in flight (a lease, a claim, a queue job, a pending
//! conversion) are dropped from every row, whatever the file holds. An id that names nothing the import
//! brings is dropped too; one inside a text is kept, and counted in the report as a link to nowhere.
//!
//! The whole import is one write: it lands whole or not at all. One import runs at a time, within
//! `Limits`, which are much lower on a hosted core.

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

use super::files_access::attachment_name;
use super::{attached_files, export_map, fields, str_of, workspaces};
use crate::access::require_user;
use crate::rpc::Ctx;
use crate::storage::{self, ATTACHMENT_MAX_BYTES};
use crate::App;

pub const PATH: &str = "/api/workspace-import";

/// How much an import may take. The export is held in memory while it is read, and its tables are parsed
/// whole, so a hosted core, which any of its members can send one to, takes much less than the desktop.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    /// The largest export the route reads.
    pub body: usize,
    /// The most JSON the tables may unpack to, counted as it is read, not as the ZIP declares it.
    pub tables: u64,
    /// The most values (lists, objects, and the items in them) the tables may hold. Parsed JSON takes
    /// ten or more times the room of its text when it is mostly small values, as `[0,0,0]` or `[{},{}]`
    /// is, so the bytes alone do not bound the memory an import takes.
    pub values: u64,
    /// A server's limits: it has the room of a small machine, where the desktop app has far more.
    pub server: bool,
}

pub(crate) const LOCAL_LIMITS: Limits =
    Limits { body: 512 * 1024 * 1024, tables: 1024 * 1024 * 1024, values: 64 * 1024 * 1024, server: false };
pub(crate) const HOSTED_LIMITS: Limits =
    Limits { body: 256 * 1024 * 1024, tables: 128 * 1024 * 1024, values: 2 * 1024 * 1024, server: true };

/// One import at a time on a core: each holds its export and its parsed tables in memory, so two at once
/// would hold twice as much, and they would only wait on the write lock in turn anyway.
static RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct Running;

impl Running {
    fn take() -> Option<Running> {
        use std::sync::atomic::Ordering;
        RUNNING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).ok().map(|_| Running)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, std::sync::atomic::Ordering::Release);
    }
}

fn mb(bytes: u64) -> u64 {
    bytes / (1024 * 1024)
}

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
    ("roomCodes", "Invite codes are not carried over. Make new ones to invite people."),
    ("grants", "People come in as former members, so their permissions stay behind. Invite them again."),
    ("githubInstallations", "GitHub connections are not carried over. Connect GitHub again."),
    ("githubRepos", "GitHub connections are not carried over. Connect GitHub again."),
    ("githubLinks", "GitHub connections are not carried over. Connect GitHub again."),
    ("releaseFeeds", "Release feeds need GitHub. Set them up again once it is connected."),
    ("whatsTrueLinks", "Product docs links need their credential, which never leaves the server. Connect again."),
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

/// How many values `json` holds, near enough: each list and object, and each item after the first in
/// one (its commas), outside strings. Counted before the text is parsed, so it costs no more memory.
fn values_in(json: &str) -> u64 {
    let (mut n, mut in_string, mut escaped) = (0u64, false, false);
    for b in json.bytes() {
        if in_string {
            match b {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'[' | b'{' | b',' => n += 1,
                _ => {}
            }
        }
    }
    n
}

fn read_export(bytes: Vec<u8>, limits: Limits) -> AppResult<Export> {
    let tables_max = limits.tables;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| bad(NOT_AN_EXPORT))?;
    let mut tables = BTreeMap::new();
    let mut files = HashMap::new();
    let too_large =
        || bad(format!("This export's tables unpack to more than {} MB, too much to import here.", mb(tables_max)));
    // What is left of `tables_max`, less each table as it is actually read: an entry's declared size is the
    // ZIP author's word, and an entry can inflate to far more.
    let mut left = tables_max;
    let mut values_left = limits.values;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| bad(NOT_AN_EXPORT))?;
        let name = entry.name().map_err(|_| bad(NOT_AN_EXPORT))?.into_owned();
        if let Some(table) = name.strip_prefix("tables/").and_then(|n| n.strip_suffix(".json")) {
            if entry.size() > left {
                return Err(too_large());
            }
            let mut text = String::new();
            entry
                .take(left + 1)
                .read_to_string(&mut text)
                .map_err(|_| bad(format!("{name} in this export could not be read.")))?;
            left = left.checked_sub(text.len() as u64).ok_or_else(too_large)?;
            values_left = values_left.checked_sub(values_in(&text)).ok_or_else(|| {
                // The desktop app can move the workspace to the server once it is in.
                let elsewhere = if limits.server {
                    " Import it in the KRNL OS desktop app, which can hold more, and move it here from there."
                } else {
                    ""
                };
                bad(format!(
                    "This export's tables hold more than {} values, too many to import here.{elsewhere}",
                    limits.values
                ))
            })?;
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
/// (a link, a mention) are changed when the import brings them and left as they are otherwise; each one
/// left is counted in `unlinked`, for the report, since that link now leads nowhere.
fn remap(value: &mut Value, map: &HashMap<String, String>, unlinked: &mut u64) -> bool {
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
            let mut mapped = false;
            for m in token.find_iter(s) {
                if map.contains_key(m.as_str()) {
                    mapped = true;
                } else if is_id(m.as_str()) {
                    *unlinked += 1;
                }
            }
            if mapped {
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
            items.retain_mut(|item| remap(item, map, unlinked));
            true
        }
        Value::Object(fields) => {
            fields.retain(|_, v| remap(v, map, unlinked));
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

const NOT_OF_WORKSPACE: &str = "It is not of the exported workspace.";

/// Whether a row is of the exported workspace, as krnl-import checks it: a row of a table whose rows name
/// their workspace names this one, and any other row names this one or none and has a parent (whose own
/// workspace the parent check then follows). Without this a hand-made row of another workspace, or of
/// none, would come in with no workspace: nothing would own it, and deleting the workspace would leave it.
fn of_workspace(table: &str, t: Table, row: &Doc, old_ws: &str) -> bool {
    let named = row.get("workspaceId");
    if t.in_workspace() {
        return named.and_then(Value::as_str) == Some(old_ws);
    }
    named.is_none_or(|n| n.as_str() == Some(old_ws))
        && parents(table)
            .iter()
            .any(|(field, _)| row.get(*field).and_then(Value::as_str).is_some_and(|p| !p.is_empty()))
}

/// The tables whose rows each claim one stored file, named by `storageId`.
fn media(table: &str) -> bool {
    matches!(table, "issueMedia" | "docMedia" | "boardMedia")
}

/// The files a chat message carries (`files`, as `attach_to_message` writes it): its stored id, and the
/// rest of what the message shows of it.
fn message_files(row: &Doc) -> impl Iterator<Item = &serde_json::Map<String, Value>> {
    row.get("files").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object)
}

/// The type a file of the export is stored again with. A media row names it, except a board's image,
/// whose name is its hash and its kind (`boards:attach` takes only these), and which the board shows only
/// when it is stored as an image.
fn content_type_of(row: &serde_json::Map<String, Value>) -> &str {
    if let Some(t) = row.get("contentType").and_then(Value::as_str).filter(|t| !t.is_empty()) {
        return t;
    }
    let name = row.get("name").and_then(Value::as_str).unwrap_or_default().to_ascii_lowercase();
    match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ => "application/octet-stream",
    }
}

/// Why a message's file is not on it after the import.
const MESSAGE_FILE_MISSING: &str =
    "These files on chat messages were not in the export, or were too large, so their messages came in without them.";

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
    /// Ids inside texts (a link, a mention) of things the import does not bring: those links lead nowhere.
    unlinked: u64,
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

/// Leaves out every row whose parent is not among `rows`, and with it every row below it, however deep.
/// A parent is a field of `parents_of(table)` holding a non-empty id. One pass to find the rows whose
/// parent is missing, then one walk down from them: a chain of n rows costs about n, not n squared (a
/// chain whose root's parent was missing used to take one pass over every row per level, inside the
/// write). Rows that only point at each other, a cycle with nothing missing, stay, as before. The ids
/// of `rows` are unique by now.
fn prune_orphans<'p>(
    rows: &mut Vec<(&'static str, Table, Doc)>,
    report: &mut Report,
    mut parents_of: impl FnMut(&str) -> &'p [(&'p str, &'p str)],
) {
    let mut dead = vec![false; rows.len()];
    {
        let index: HashMap<&str, usize> =
            rows.iter().enumerate().map(|(i, (_, _, row))| (str_of(row, "_id"), i)).collect();
        let mut children: HashMap<&str, Vec<usize>> = HashMap::new();
        let mut below: Vec<usize> = Vec::new();
        for (i, (table, _, row)) in rows.iter().enumerate() {
            for (field, _) in parents_of(table) {
                let Some(parent) = row.get(*field).and_then(Value::as_str).filter(|p| !p.is_empty()) else {
                    continue;
                };
                if index.contains_key(parent) {
                    children.entry(parent).or_default().push(i);
                } else if !dead[i] {
                    dead[i] = true;
                    below.push(i);
                }
            }
        }
        while let Some(i) = below.pop() {
            for &child in children.get(str_of(&rows[i].2, "_id")).map_or(&[][..], Vec::as_slice) {
                if !dead[child] {
                    dead[child] = true;
                    below.push(child);
                }
            }
        }
    }
    let mut dead = dead.into_iter();
    rows.retain(|(table, _, _)| {
        let orphan = dead.next().unwrap_or(false);
        if orphan {
            report.leave_out(table, 1, "Its parent is not in the export.");
        }
        !orphan
    });
}

/// The editor's copy of an imported page, made from its blocks when they read as a page and from its
/// Markdown otherwise, as the page's first version. Its revision history came in with it
/// (`docRevisions`), so no revision is recorded: the page reads as it was exported.
fn write_page(w: &Write, id: &str, ws: &str, blocks: Option<&Value>, markdown: &str) -> AppResult<()> {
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

/// An exported page can hold a table the core will not lay out as a page, in its blocks and in its
/// Markdown, as the editor never checks a table's size. The import is one write, so refusing it leaves
/// nothing behind; the refusal names the page and says what to do (DECISIONS.md, 16 Dec 2026).
fn not_importable(title: &str, markdown: &str, error: AppError) -> AppError {
    // Blocks that do not read as a page give way to the Markdown (`write_page`), so its refusal is the one.
    if !super::docs_node::refused_for_oversized_table(&json!({ "markdown": markdown }), &error) {
        return error;
    }
    let title = if title.trim().is_empty() { "Untitled" } else { title };
    AppError::app(
        "bad_request",
        format!(
            "\"{title}\" has {}, so nothing was imported. Split the table into smaller ones, export again and \
             import the new file",
            super::docs_node::OVERSIZED_TABLE
        ),
    )
}

/// Imports `export` (`read_export`) as a new workspace of the caller. Returns its id, its name and what
/// came in and what stayed out.
fn import(ctx: &Ctx, w: &Write, mut export: Export) -> AppResult<Value> {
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

    // Which rows come in. A row whose parent stays out stays out with it, however deep (prune_orphans).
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
    rows.retain(|(table, t, row)| {
        let why = if table_number_of(str_of(row, "_id")) != Some(t.number()) {
            Some("Its id is not one of its table's.")
        } else if !of_workspace(table, *t, row, &old_ws) {
            Some(NOT_OF_WORKSPACE)
        } else if media(table) && !export.files.contains_key(str_of(row, "storageId")) {
            Some("Its file is not in the export.")
        } else {
            None
        };
        if let Some(why) = why {
            report.leave_out(table, 1, why);
        }
        why.is_none()
    });
    let mut seen = HashSet::new();
    rows.retain(|(_, _, row)| seen.insert(str_of(row, "_id").to_owned()));
    prune_orphans(&mut rows, &mut report, parents);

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
    let old_general_row = rows
        .iter()
        .find(|(t, _, c)| *t == "channels" && c.get("projectId").is_none() && str_of(c, "name") == "general")
        .map(|(_, _, c)| c);
    let old_general = old_general_row.map(|c| str_of(c, "_id").to_owned());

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

    // #general is the new workspace's own row, so what the export's says of it is copied over: its topic, with the
    // ids in it changed as every text's are, and when its last message was sent, which orders the channel list and
    // marks it unread.
    if let Some(old) = old_general_row {
        let mut patch = Doc::new();
        if let Some(topic) = old.get("topic").filter(|t| t.is_string()) {
            let mut topic = topic.clone();
            if remap(&mut topic, &map, &mut report.unlinked) {
                patch.insert("topic".into(), topic);
            }
        }
        if let Some(at) = old.get("lastMessageAt").filter(|t| t.as_f64().is_some_and(f64::is_finite)) {
            patch.insert("lastMessageAt".into(), at.clone());
        }
        if !patch.is_empty() {
            w.patch(Table::Channels, &general, patch)?;
        }
    }

    // The attached files, stored again: a media row's, and every file on a chat message.
    let mut stored = HashSet::new();
    for (table, _, row) in &rows {
        let files: Vec<&serde_json::Map<String, Value>> = if media(table) {
            vec![row]
        } else if *table == "messages" {
            message_files(row).collect()
        } else {
            continue;
        };
        for file in files {
            let old = file.get("storageId").and_then(Value::as_str).unwrap_or_default();
            if old.is_empty() || map.contains_key(old) {
                continue;
            }
            let Some(bytes) = export.file(old)? else { continue };
            let new = storage::store_imported(w, ctx.app, &ws, &me, content_type_of(file), &bytes)?;
            map.insert(old.to_owned(), new);
            stored.insert(old.to_owned());
        }
    }
    report.files = stored.len() as u64;
    let mut message_files_missing = 0;
    // The files this import stored, by their new ids, and those a message has claimed already.
    let imported_files: HashSet<String> = stored.iter().map(|old| map[old].clone()).collect();
    let mut claimed_files = HashSet::new();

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
            doc.retain(|_, v| remap(v, &map, &mut report.unlinked));
            doc
        };
        let id = &map[&old];
        // A message keeps only the files that came in, each claimed by it again, so it can be read through
        // its channel and the file sweep keeps it. One left without its file would show a name that opens nothing.
        let mut doc = doc;
        let mut claims = Vec::new();
        if table == "messages" {
            let channel = str_of(&doc, "channelId").to_owned();
            let author = doc.get("authorId").and_then(Value::as_str).unwrap_or(&me).to_owned();
            // A `files` that is not a list holds no file.
            if doc.get("files").is_some_and(|f| !f.is_array()) {
                doc.remove("files");
            }
            if let Some(files) = doc.get_mut("files").and_then(Value::as_array_mut) {
                let before = files.len();
                let mut made = Vec::new();
                for f in files.iter() {
                    // Only a file this import stored (`remap` took the id off one whose bytes did not come in, and
                    // gave another row's new id to one that named a row), claimed by one message: a second claim
                    // makes the file open from neither (files_access `attachment_for`).
                    let storage_id = f.get("storageId").and_then(Value::as_str).unwrap_or_default();
                    if !imported_files.contains(storage_id) || !claimed_files.insert(storage_id.to_owned()) {
                        continue;
                    }
                    let Some(meta) = w.get(Table::Storage, storage_id)? else { continue };
                    // As sending a file makes it (`attached_files::attach_to_message`): its name made safe, and its
                    // size and type from the file as stored here. Nothing else the export's object holds.
                    let name = attachment_name(f.get("name").and_then(Value::as_str).unwrap_or_default());
                    made.push(attached_files::summary(storage_id, &name, &meta));
                }
                message_files_missing += (before - made.len()) as u64;
                *files = made;
                for f in files.iter() {
                    let mut claim = fields(f.clone());
                    claim.extend(fields(json!({
                        "workspaceId": ws,
                        "channelId": channel,
                        "messageId": id,
                        "createdBy": author,
                    })));
                    claims.push(claim);
                }
            }
            if doc.get("files").and_then(Value::as_array).is_some_and(Vec::is_empty) {
                doc.remove("files");
            }
        }
        let page = (table == "docs").then(|| {
            (doc.get("blocks").cloned(), str_of(&doc, "markdown").to_owned(), str_of(&doc, "title").to_owned())
        });
        w.insert_fresh(t, id, created, doc)?;
        for claim in claims {
            w.insert_fresh(Table::MessageMedia, &new_id(Table::MessageMedia), created, claim)?;
        }
        if let Some((blocks, markdown, title)) = page {
            write_page(w, id, &ws, blocks.as_ref(), &markdown)
                .map_err(|error| not_importable(&title, &markdown, error))?;
        }
        *report.imported.entry(table.to_owned()).or_default() += 1;
    }

    // Not named after the claims' table: the report's keys that are tables count that table's rows.
    report.leave_out("messageFiles", message_files_missing, MESSAGE_FILE_MISSING);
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
        "unlinked": report.unlinked,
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
    let limits = if app.remote_auth.is_remote() { HOSTED_LIMITS } else { LOCAL_LIMITS };
    // Taken before the body is read, so only one export is held in memory at a time.
    let Some(running) = Running::take() else {
        return answer(
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "code": "busy", "message": "Another import is running here. Try again when it has finished." }),
        );
    };
    let Ok(body) = storage::bounded_body(req, limits.body).await else {
        let message = format!("A workspace export can be up to {} MB to import here.", mb(limits.body as u64));
        return answer(StatusCode::PAYLOAD_TOO_LARGE, json!({ "code": "too_large", "message": message }));
    };
    let run = tokio::task::spawn_blocking(move || {
        let _running = running;
        // Unzipped and parsed before the write lock is taken: every other write on the core waits on it.
        let export = read_export(body, limits)?;
        let (value, writes) = app.store.write_tracked(|w| {
            let ctx = Ctx::new(&app, &caller);
            import(&ctx, w, export).map_err(anyhow::Error::from)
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
