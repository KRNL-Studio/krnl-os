//! What a call names, and what each of those things is called, as far as the person who is asked may see it.

use std::collections::HashSet;

use krnl_core::id::table_number_of;
use krnl_core::{AppResult, Table};
use krnl_mcp::Group;
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Map, Value};

use super::super::agent_api::names::{find_issue, member_for, project_for};
use super::super::agent_api::{board_names, channel_for, delete_ids, Args};
use super::super::databases::{title_property, visible_view};
use super::super::js::{js_len, js_slice, js_trim};
use super::super::keys::sha256;
use super::super::knowledge::agent::doc_for;
use super::super::runs::{id, issue_key, text};
use super::super::str_of;
use crate::access::{access, directory_of, folder_path, unique, visible_folder, Access, Feature, Level, Place};
use crate::rpc::Ctx;

/// The things a call names that its question remembers. Where it happens and who it is for come on top.
const NAMED_MAX: usize = 50;
/// The most of one argument a person is shown.
const SHOWN_MAX: usize = 4000;
/// The most of a message, a prompt or a comment that stands for it.
const QUOTED: usize = 120;

/// What the call names, as `{ id, stamp }`, the main thing first. A stamp is the whole row as it is now:
/// it is kept for what a delete takes away, so nothing goes that changed after the person was asked.
pub(super) fn named(ctx: &Ctx, w: &Write, me: &Doc, group: Group, action: &str, args: &Value) -> AppResult<Vec<Value>> {
    let empty = Args::new();
    let a = args.as_object().unwrap_or(&empty);
    let given = |key: &str| a.get(key).and_then(Value::as_str);
    let mut direct: Vec<String> = Vec::new();
    if action == "delete_forever" {
        // What it cannot find now was refused when the call was tried.
        direct = delete_ids(ctx, w, me, a).unwrap_or_default();
    } else {
        // A long list comes last, so it takes no place from the folder or the parent beside it.
        let (lists, singles): (Vec<_>, Vec<_>) = a.iter().partition(|(_, value)| value.is_array());
        for (key, value) in singles.into_iter().chain(lists) {
            let list = value.as_array().map_or_else(|| std::slice::from_ref(value), Vec::as_slice);
            for s in list.iter().take(NAMED_MAX).filter_map(Value::as_str) {
                direct.extend(referred(ctx, w, me, key, None, s));
            }
        }
    }
    // Written by its title alone, a document that has that title already is the one that is written.
    if action == "doc_write" && given("id").is_none() && a.get("create") != Some(&json!(true)) {
        if let Some(title) = given("title") {
            let mut by_title = Args::from_iter([("id".to_owned(), json!(title))]);
            by_title.extend(a.get("project").map(|p| ("project".to_owned(), p.clone())));
            direct.extend(doc_for(ctx, w, me, &by_title, true).ok().map(|d| id(&d.into_inner()).to_owned()));
        }
    }
    // Where it happens, or who it is for: these name a place, and a busy place changes all the time.
    let mut around: Vec<String> = Vec::new();
    if given("channel").is_some() {
        around.extend(channel_for(ctx, w, me, a).ok().map(|c| id(&c).to_owned()));
    }
    for key in ["to", "member", "assignee"] {
        around.extend(member_for(w, me, given(key)).ok().flatten().map(|m| id(&m).to_owned()));
    }
    around.extend(project_for(ctx, w, me, given("project")).ok().flatten().map(|p| id(&p).to_owned()));
    // The records a call can hold, such as `targets`, `items` and `edits`, name things too.
    let mut records = Vec::new();
    a.values().for_each(|value| references(value, &mut records));
    let nested = records.into_iter().take(NAMED_MAX).filter_map(|(key, kind, s)| referred(ctx, w, me, key, kind, s));

    let mut out: Vec<Value> = Vec::new();
    let direct = direct.into_iter().map(|i| (i, group == Group::Delete, NAMED_MAX));
    let around = around.into_iter().map(|i| (i, false, usize::MAX));
    let nested = nested.map(|i| (i, false, NAMED_MAX));
    for (row_id, stamped, most) in direct.chain(around).chain(nested) {
        if out.len() >= most || out.iter().any(|n| n["id"] == json!(row_id)) {
            continue;
        }
        let Some(row) =
            row_of(w, &row_id)?.filter(|row| row.get("workspaceId").or(row.get("_id")) == me.get("workspaceId"))
        else {
            continue;
        };
        let mut n = json!({ "id": row_id });
        if stamped {
            n["stamp"] = json!(sha256(&serde_json::to_string(&row).map_err(anyhow::Error::from)?));
        }
        out.push(n);
    }
    Ok(out)
}

fn issue_field(key: &str) -> bool {
    matches!(key, "id" | "key" | "ids" | "issue")
}

/// The row a field refers to: by its id, an issue by its key, and in a record of a project by its name.
fn referred(ctx: &Ctx, w: &Write, me: &Doc, key: &str, kind: Option<&str>, s: &str) -> Option<String> {
    if table_number_of(s).is_some() {
        return Some(s.to_owned());
    }
    match kind {
        None | Some("issue") if issue_field(key) => find_issue(w, &access(ctx, w, me), me, s).ok().flatten(),
        Some("project") if key == "id" => project_for(ctx, w, me, Some(s)).ok().flatten(),
        _ => None,
    }
    .map(|row| id(&row).to_owned())
}

/// The references in the records a value holds: the field, the record's own `kind`, and what it says.
fn references<'a>(value: &'a Value, out: &mut Vec<(&'a str, Option<&'a str>, &'a str)>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| references(item, out)),
        Value::Object(record) => {
            let kind = record.get("kind").and_then(Value::as_str);
            for (key, value) in record {
                let list = value.as_array().map_or_else(|| std::slice::from_ref(value), Vec::as_slice);
                let strings = list.iter().filter_map(Value::as_str);
                let refers = |s: &&str| table_number_of(s).is_some() || issue_field(key);
                out.extend(strings.filter(refers).map(|s| (key.as_str(), kind, s)));
                references(value, out);
            }
        }
        _ => {}
    }
}

pub(super) fn table_of(row_id: &str) -> Option<Table> {
    table_number_of(row_id).and_then(Table::from_number)
}

fn row_of(r: &Read, row_id: &str) -> AppResult<Option<Doc>> {
    match table_of(row_id) {
        Some(table) => Ok(r.get(table, row_id)?),
        None => Ok(None),
    }
}

fn quoted(words: &str) -> String {
    format!("\u{201c}{}\u{201d}", js_trim(js_slice(js_trim(words), QUOTED)))
}

/// A row by the words in its title. One without any is only a row of its database.
fn row_title(database: &Doc, row: &Doc) -> String {
    let title = title_property(&Value::Object(database.clone()));
    let words = title["id"].as_str().and_then(|p| row.get("values")?.get(p)?.as_str()).map_or("", js_trim);
    match words {
        "" => format!("A row in {}", str_of(database, "name")),
        words => format!("{} in {}", quoted(words), str_of(database, "name")),
    }
}

/// One named thing as its reader may see it: `{ title, place?, path? }`, or None for what they may not.
pub(in crate::functions) fn seen(ctx: &Ctx, r: &Read, reader: &Doc, row_id: &str) -> AppResult<Option<Value>> {
    let (Some(table), Some(row)) = (table_of(row_id), row_of(r, row_id)?) else { return Ok(None) };
    let ac = access(ctx, r, reader);
    let name = |d: &Doc, key: &str| str_of(d, key).to_owned();
    let under = |table: Table, key: &str| r.get(table, str_of(&row, key));
    let at = |d: &Doc| Place::of(d);
    let page = |kind: &'static str, d: &Doc| Some((kind, name(d, "_id")));
    let (place, feature, title, page) = match table {
        Table::Issues => {
            let project = under(Table::Projects, "projectId")?.unwrap_or_default();
            let title = format!("{} {}", issue_key(&project, &row), str_of(&row, "title"));
            (at(&row), Feature::Issues, title, page("issues", &row))
        }
        Table::Docs => {
            let Ok(place) = ac.doc_place(&row, None) else { return Ok(None) };
            (place, Feature::Docs, name(&row, "title"), page("docs", &row))
        }
        // A file on a document, by the upload it is.
        Table::Storage => {
            let file = unique(r, Table::DocMedia, &[("storageId", json!(row_id))]).ok().flatten();
            let Some(file) = file else { return Ok(None) };
            let Some(doc) = r.get(Table::Docs, str_of(&file, "docId"))? else { return Ok(None) };
            let Ok(place) = ac.doc_place(&doc, None) else { return Ok(None) };
            (place, Feature::Docs, name(&file, "name"), page("docs", &doc))
        }
        Table::Boards => (at(&row), Feature::Boards, name(&row, "name"), page("boards", &row)),
        Table::BoardComments => {
            let Some(b) = under(Table::Boards, "boardId")? else { return Ok(None) };
            let title = format!("{} on {}", quoted(str_of(&row, "body")), str_of(&b, "name"));
            (at(&b), Feature::Boards, title, page("boards", &b))
        }
        Table::Databases => (at(&row), Feature::Docs, name(&row, "name"), page("databases", &row)),
        Table::DatabaseRows
        | Table::DatabaseComments
        | Table::DatabaseForms
        | Table::DatabaseTemplates
        | Table::DatabaseViews => {
            let Some(d) = under(Table::Databases, "databaseId")? else { return Ok(None) };
            if table == Table::DatabaseViews && !visible_view(&Value::Object(row.clone()), reader) {
                return Ok(None);
            }
            let title = match table {
                Table::DatabaseRows => row_title(&d, &row),
                Table::DatabaseComments => format!("{} in {}", quoted(str_of(&row, "body")), str_of(&d, "name")),
                _ => format!("{} in {}", str_of(&row, "name"), str_of(&d, "name")),
            };
            (at(&d), Feature::Docs, title, page("databases", &d))
        }
        Table::UiPages | Table::UiWidgets => (at(&row), Feature::Docs, name(&row, "title"), None),
        Table::Channels => (at(&row), Feature::Chat, format!("#{}", str_of(&row, "name")), page("chat", &row)),
        Table::Messages => {
            let Some(c) = under(Table::Channels, "channelId")? else { return Ok(None) };
            let title = format!("{} in #{}", quoted(str_of(&row, "body")), str_of(&c, "name"));
            (at(&c), Feature::Chat, title, Some(("chat", format!("{}?m={row_id}", str_of(&c, "_id")))))
        }
        Table::GithubProposals => {
            let Some(issue) = under(Table::Issues, "issueId")? else { return Ok(None) };
            let project = r.get(Table::Projects, str_of(&issue, "projectId"))?.unwrap_or_default();
            let number = row.get("number").cloned().unwrap_or_default();
            let pull = format!("{}#{number} {}", str_of(&row, "repo"), str_of(&row, "title"));
            let title = format!("{pull}, for {} {}", issue_key(&project, &issue), str_of(&issue, "title"));
            (at(&issue), Feature::Issues, title, page("issues", &issue))
        }
        // These have a project, and no access of their own beyond it.
        Table::Folders | Table::Sites | Table::GithubStrays | Table::Projects => {
            let project = if table == Table::Projects { Some(row_id) } else { text(&row, "projectId") };
            let visible = match table {
                Table::Folders => visible_folder(&ac, row_id, None).is_ok(),
                _ => ac.perms(project)?.any(),
            };
            if !visible || row.get("workspaceId") != reader.get("workspaceId") {
                return Ok(None);
            }
            let title = match table {
                Table::Folders => folder_path(&*ac.folders()?, Some(row_id)).unwrap_or_default(),
                Table::GithubStrays => name(&row, "repo"),
                _ => name(&row, "name"),
            };
            let place = project.filter(|_| table != Table::Projects);
            return Ok(Some(thing(r, reader, title, place, page("f", &row).filter(|_| table == Table::Folders))?));
        }
        Table::Runs => {
            if row.get("workspaceId") != reader.get("workspaceId") || !ac.run_visible(&row)? {
                return Ok(None);
            }
            let agent = under(Table::Members, "agentId")?.unwrap_or_default();
            let title = format!("{}: {}", str_of(&agent, "name"), quoted(str_of(&row, "prompt")));
            return Ok(Some(thing(r, reader, title, text(&row, "projectId"), None)?));
        }
        // A note is private to whoever it was left for.
        Table::Handoffs => {
            let own = row.get("memberId") == reader.get("_id") && row.get("workspaceId") == reader.get("workspaceId");
            return Ok(own.then(|| json!({ "title": name(&row, "doing") })));
        }
        Table::Members => {
            let hidden = match directory_of(ctx, r, reader)? {
                Some(directory) => !directory.sees(ctx, r, &row)?,
                None => false,
            };
            let title = name(&row, "name");
            return Ok((!hidden).then(|| json!({ "title": title })));
        }
        _ => return Ok(None),
    };
    if row.get("workspaceId") != reader.get("workspaceId") || !ac.can(&place, feature, Level::View)? {
        return Ok(None);
    }
    Ok(Some(thing(r, reader, title, place.project_id.as_deref(), page)?))
}

/// A thing its reader may see, with its project and its page.
fn thing(
    r: &Read,
    reader: &Doc,
    title: String,
    project: Option<&str>,
    page: Option<(&str, String)>,
) -> AppResult<Value> {
    let project = match project {
        Some(p) => r.get(Table::Projects, p)?,
        None => None,
    };
    let mut out = json!({ "title": title });
    if let Some(p) = &project {
        out["place"] = p["name"].clone();
    }
    if let Some((page, at)) = page {
        let project = project.map_or_else(String::new, |p| format!("/p/{}", id(&p)));
        out["path"] = json!(format!("/w/{}{project}/{page}/{at}", str_of(reader, "workspaceId")));
    }
    Ok(out)
}

/// What the call's own words for things stand for, as far as its reader may see them: `me`, the key of a
/// project it is `about`, a property of its database, and a card, part, arrow or frame of its board.
pub(super) fn names_in(ctx: &Ctx, r: &Read, reader: &Doc, q: &Doc, about: &[Value]) -> AppResult<Value> {
    let mut out = Map::new();
    if let Some(asker) = text(q, "askerId").filter(|asker| *asker != id(reader)) {
        out.extend(r.get(Table::Members, asker)?.map(|m| ("me".to_owned(), json!(str_of(&m, "name")))));
    }
    let empty = Args::new();
    let a = q.get("args").and_then(Value::as_object).unwrap_or(&empty);
    let mut records = Vec::new();
    references(&q["args"], &mut records);
    let projects = records.into_iter().filter(|(key, kind, _)| *key == "id" && *kind == Some("project")).map(|r| r.2);
    let projects: Vec<&str> = projects.chain(a.get("project").and_then(Value::as_str)).collect();
    for thing in about.iter().filter_map(|t| t["id"].as_str()).filter(|t| table_of(t) == Some(Table::Projects)) {
        let Some(project) = r.get(Table::Projects, thing)? else { continue };
        let by_key = projects.iter().filter(|given| given.eq_ignore_ascii_case(str_of(&project, "key")));
        out.extend(by_key.map(|given| ((*given).to_owned(), project["name"].clone())));
    }
    let mut said = HashSet::new();
    a.values().for_each(|value| words_in(value, &mut said));
    let ac = access(ctx, r, reader);
    if let Some(database) = database_of(r, reader, &ac, a)? {
        let properties = database.get("properties").and_then(Value::as_array).into_iter().flatten();
        let ids = properties.filter_map(|p| Some((p["id"].as_str().filter(|p| said.contains(p))?, &p["name"])));
        out.extend(ids.map(|(property, name)| (property.to_owned(), name.clone())));
    }
    if str_of(q, "action").starts_with("board_") {
        // A board that cannot be read now is one whose cards keep the names the call gave them.
        let names = board_names(ctx, r, reader, a).unwrap_or_default();
        out.extend(names.into_iter().filter(|(part, _)| said.contains(part.as_str())).map(|(p, n)| (p, json!(n))));
    }
    Ok(Value::Object(out))
}

fn database_of(r: &Read, reader: &Doc, ac: &Access, a: &Args) -> AppResult<Option<Doc>> {
    let given = a.get("database").and_then(Value::as_str).filter(|d| table_of(d) == Some(Table::Databases));
    let Some(database) = given.map(|d| r.get(Table::Databases, d)).transpose()?.flatten() else { return Ok(None) };
    let seen = database.get("workspaceId") == reader.get("workspaceId")
        && ac.can(&Place::of(&database), Feature::Docs, Level::View)?;
    Ok(seen.then_some(database))
}

/// Every text in a value, and the name of every field in its records.
fn words_in<'a>(value: &'a Value, out: &mut HashSet<&'a str>) {
    match value {
        Value::String(s) => {
            out.insert(s);
        }
        Value::Array(items) => items.iter().for_each(|item| words_in(item, out)),
        Value::Object(record) => record.iter().for_each(|(key, value)| {
            out.insert(key);
            words_in(value, out);
        }),
        _ => {}
    }
}

/// The arguments as a person reads them: long text is cut, and says so, and a secret is not shown.
pub(super) fn shown_args(args: &Value) -> Value {
    match args {
        Value::String(s) if js_len(s) > SHOWN_MAX => {
            json!(format!("{}\n\u{2026} and {} more characters", js_slice(s, SHOWN_MAX), js_len(s) - SHOWN_MAX))
        }
        Value::Array(items) => Value::Array(items.iter().map(shown_args).collect()),
        Value::Object(map) => {
            let shown =
                |(k, v): (&String, &Value)| (k.clone(), if k == "secret" { json!("(hidden)") } else { shown_args(v) });
            Value::Object(map.iter().map(shown).collect::<Map<_, _>>())
        }
        other => other.clone(),
    }
}
