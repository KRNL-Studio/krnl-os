//! hub/convex/search.ts: `search:all`, the command menu's search on the device. Everything matching that the member
//! can see: issues, docs, database rows, boards, App Pages (the core's own), folders and chat, each checked where it
//! is filed, so nothing in a folder that shuts them out comes back. The words are matched by the store's search indexes (krnl-store search.rs), ranked as
//! today's backend ranks them.
//!
//! Kept database rows appear after move-in puts them in the searched table. Template pages are placed by their database through
//! `Access::list_place` (TS: hub/convex/lib/access.ts:581-586,606-612).
//!
//! Three things the core finds that today's backend does not (F06): an issue by its key (`WR-2`, `wr 2`, `WR2`),
//! listed first; issue and page titles by emoji or other symbols, which the search indexes hold no words for; and
//! databases by name, listed with the rows under Databases (as `row` hits that link the database, since the
//! command menu has no kind of their own for them). So a query that names a key or a database answers more than
//! today's backend does, and everything that backend answers keeps its place and order after the key's issue.
//!
//! A message's title is cut at 120 UTF-16 units. Where that splits an emoji, TS keeps half of it and this
//! drops it, since a Rust string cannot hold half a character.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, SearchIndex, SearchQuery};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::agent_api::shapes::plain;
use super::args::{args, id_arg};
use super::js::{js_len, js_number_text, js_slice, js_space, js_trim, truthy};
use super::knowledge::search::{search_for, SearchArgs};
use super::ui_pages::search_pages;
use super::{str_of, Functions, Run};
use crate::access::{access, ask_page, folder_path, in_workspace, member_of, viewer_for, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("search:all", Run::Query(all))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AllArgs {
    workspace_id: String,
    q: String,
}

/// A project's name and key, read once (`project`). One that is gone is `''` for both.
#[derive(Default)]
struct Projects(RefCell<HashMap<String, (String, String)>>);

impl Projects {
    fn get(&self, r: &Read, id: &str) -> AppResult<(String, String)> {
        if let Some(p) = self.0.borrow().get(id) {
            return Ok(p.clone());
        }
        let p = r.get(Table::Projects, id)?;
        let name = p.as_ref().map(|p| str_of(p, "name").to_owned()).unwrap_or_default();
        let key = p.as_ref().map(|p| str_of(p, "key").to_owned()).unwrap_or_default();
        self.0.borrow_mut().insert(id.to_owned(), (name.clone(), key.clone()));
        Ok((name, key))
    }

    fn name(&self, r: &Read, id: &str) -> AppResult<String> {
        Ok(self.get(r, id)?.0)
    }
}

/// How many of a workspace's newest issues, pages and databases a search by title alone looks at. Pages and
/// databases that could never match (row pages, archived ones) are passed over without counting, up to
/// `TITLE_READS` rows read in all, so a search never reads a whole large workspace.
const TITLE_SCAN: usize = 2000;
const TITLE_READS: usize = 4 * TITLE_SCAN;

/// A `take_while` that lets the first `n` rows through.
fn first<T>(n: usize) -> impl FnMut(&T) -> bool {
    let mut seen = 0;
    move |_| {
        seen += 1;
        seen <= n
    }
}

/// An issue key as people type it: the project's key and the issue's number, with a dash or a space
/// between them, or none when the key is all letters (`WR-2`, `wr 2`, `WR2`).
fn issue_key(text: &str) -> Option<(&str, f64)> {
    static KEY: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let key = KEY.get_or_init(|| {
        regex::Regex::new(r"^(?:([A-Za-z][A-Za-z0-9]{0,15})[-\s]+|([A-Za-z]{1,16}))([0-9]{1,9})$")
            .expect("a valid pattern")
    });
    let c = key.captures(text)?;
    let project = c.get(1).or_else(|| c.get(2))?.as_str();
    Some((project, c[3].parse().ok()?))
}

/// Whether a query holds no word the search indexes keep, yet is more than punctuation: an emoji, or another
/// symbol outside ASCII. Its matches are found by reading titles instead.
fn only_symbols(text: &str) -> bool {
    krnl_core::text_search::engine_query(text).is_none() && !text.is_ascii()
}

fn opt<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// One hit (`hit`), with its optional ids left out when they are not there.
fn hit(kind: &str, id: &str, title: &str, sub: &str, more: &[(&str, Option<&str>)]) -> Value {
    let mut out = Map::new();
    out.insert("kind".into(), json!(kind));
    out.insert("id".into(), json!(id));
    out.insert("title".into(), json!(title));
    out.insert("sub".into(), json!(sub));
    for (field, value) in more {
        if let Some(v) = value {
            out.insert((*field).into(), json!(v));
        }
    }
    Value::Object(out)
}

/// `replace(/\s+/g, ' ')`: each run of JavaScript whitespace as one space.
fn one_line(s: &str) -> String {
    let space = js_space;
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// A search on one of the store's search indexes, filtered to the workspace.
fn matching(table: Table, name: &str, field: &str, q: &str, ws: &str) -> AppResult<SearchQuery> {
    Ok(SearchIndex::get(table, name)?.search(field, q).eq("workspaceId", ws))
}

/// Everything matching, that the member can see.
// TS: hub/convex/search.ts:22
fn all(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let AllArgs { workspace_id, q } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = member_of(ctx, r, &workspace_id)?;
    let text = js_trim(&q);
    let Some(me) = me.filter(|_| js_len(text) >= 2) else { return Ok(Visible::<Vec<Value>>::empty().map(Value::from)) };
    let viewer = viewer_for(&me);
    let ac = access(ctx, r, &me);
    let at = |d: &Doc| ac.at(&Place::of(d));
    let projects = Projects::default();
    let mut out: Vec<Visible<Value>> = Vec::new();

    // An issue named by its key comes first: that is what someone who types `WR-2` is after. A key a project
    // used to have still names its issues (projects_with_key).
    let mut keyed: Option<String> = None;
    let mut issue_rows: Vec<Visible<Doc>> = Vec::new();
    let issue_fields = ["workspaceId", "projectId", "folderId", "title", "number"];
    if let Some((key, number)) = issue_key(text) {
        let projects = super::project_keys::workspace_projects(r, &workspace_id)?;
        for project in super::project_keys::projects_with_key(r, &projects, key)? {
            let range = Index::get(Table::Issues, "by_projectId_and_number")?
                .eq("projectId", str_of(project, "_id"))
                .eq("number", super::js::js_number(number));
            let (found, _) = ask_page(
                r.walk_projected(&range, Order::Asc, &issue_fields)?,
                &viewer,
                |i| Ok(at(i)?.issues >= Level::View),
                1,
            )?;
            if let Some(i) = found.into_iter().next() {
                keyed = Some(str_of(i.get(), "_id").to_owned());
                issue_rows.push(i);
                break;
            }
        }
    }
    let not_keyed = |i: &Doc| keyed.as_deref() != Some(str_of(i, "_id"));

    // Each kind walks its matches and keeps the first few the member can see, so hits they cannot see do not crowd
    // them out, within the search index's 1024 candidates (as in TS).
    let lower = text.to_lowercase();
    let (issues, _) = if only_symbols(text) {
        let range = Index::get(Table::Issues, "by_workspaceId")?.eq("workspaceId", workspace_id.as_str());
        let walk = r.walk_projected(&range, Order::Desc, &issue_fields)?.take_while(first(TITLE_SCAN));
        ask_page(
            walk,
            &viewer,
            |i| Ok(str_of(i, "title").to_lowercase().contains(&lower) && at(i)?.issues >= Level::View),
            10,
        )?
    } else {
        let issues =
            r.search_projected(&matching(Table::Issues, "search_title", "title", text, &workspace_id)?, &issue_fields)?;
        ask_page(issues, &viewer, |i| Ok(not_keyed(i) && at(i)?.issues >= Level::View), 10)?
    };
    issue_rows.extend(issues);
    for i in issue_rows {
        let (name, key) = projects.get(r, str_of(i.get(), "projectId"))?;
        let number = i.get().get("number").and_then(Value::as_f64).map_or_else(|| "undefined".into(), js_number_text);
        let d = i.get();
        let shown = hit(
            "issue",
            str_of(d, "_id"),
            str_of(d, "title"),
            &format!("{key}-{number} · {name}"),
            &[("projectId", opt(d, "projectId"))],
        );
        out.push(i.map(|_| shown));
    }

    // Docs match on their title as well as their text.
    let seen: RefCell<HashSet<String>> = RefCell::default();
    let doc_visible = |d: &Doc| -> AppResult<bool> {
        if seen.borrow().contains(str_of(d, "_id")) || truthy(d.get("databaseRowId")) || truthy(d.get("archived")) {
            return Ok(false);
        }
        Ok(ac.at(&ac.list_place(d, None)?)?.docs >= Level::View)
    };
    let doc_fields = [
        "workspaceId",
        "projectId",
        "folderId",
        "parentId",
        "databaseRowId",
        "databaseTemplateId",
        "archived",
        "title",
    ];
    let title_matches =
        |d: &Doc| -> AppResult<bool> { Ok(str_of(d, "title").to_lowercase().contains(&lower) && doc_visible(d)?) };
    let (by_title, _) = if only_symbols(text) {
        let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", workspace_id.as_str());
        let walk = r
            .walk_projected(&range, Order::Desc, &doc_fields)?
            .take_while(first(TITLE_READS))
            .filter(|d| !truthy(d.get("databaseRowId")) && !truthy(d.get("archived")))
            .take_while(first(TITLE_SCAN));
        ask_page(walk, &viewer, title_matches, 5)?
    } else {
        let titled =
            r.search_projected(&matching(Table::Docs, "search_title", "title", text, &workspace_id)?, &doc_fields)?;
        ask_page(titled, &viewer, title_matches, 5)?
    };
    for d in &by_title {
        seen.borrow_mut().insert(str_of(d.get(), "_id").to_owned());
    }
    let written =
        r.search_projected(&matching(Table::Docs, "search_markdown", "markdown", text, &workspace_id)?, &doc_fields)?;
    let (by_text, _) = ask_page(written, &viewer, doc_visible, 10)?;
    for d in by_title.into_iter().chain(by_text) {
        let row = d.get();
        let sub = match opt(row, "projectId") {
            Some(p) => projects.name(r, p)?,
            None => "Doc".to_owned(),
        };
        let shown = hit("doc", str_of(row, "_id"), str_of(row, "title"), &sub, &[("projectId", opt(row, "projectId"))]);
        out.push(d.map(|_| shown));
    }

    // Databases by name, ahead of their rows, in the same group. The command menu opens a hit's `url`.
    let range = Index::get(Table::Databases, "by_workspaceId")?.eq("workspaceId", workspace_id.as_str());
    let walk = r
        .walk_projected(&range, Order::Desc, &["workspaceId", "projectId", "folderId", "name", "archived"])?
        .take_while(first(TITLE_READS))
        .filter(|d| !truthy(d.get("archived")))
        .take_while(first(TITLE_SCAN));
    let (databases, _) = ask_page(
        walk,
        &viewer,
        |d| {
            Ok(!truthy(d.get("archived"))
                && str_of(d, "name").to_lowercase().contains(&lower)
                && at(d)?.docs >= Level::View)
        },
        5,
    )?;
    let mut database_hits = Vec::new();
    for d in databases {
        let row = d.get();
        let project_id = opt(row, "projectId");
        let sub = match project_id {
            Some(p) => format!("Database · {}", projects.name(r, p)?),
            None => "Database".to_owned(),
        };
        let project = project_id.map(|p| format!("p/{p}/")).unwrap_or_default();
        let url = format!("/w/{workspace_id}/{project}databases/{}", str_of(row, "_id"));
        let shown = hit(
            "row",
            str_of(row, "_id"),
            str_of(row, "name"),
            &sub,
            &[("projectId", project_id), ("url", Some(&url))],
        );
        database_hits.push(d.map(|_| shown));
    }

    // TS: search.ts:73, knowledge.ts searchFor for database rows only.
    let asked: SearchArgs = serde_json::from_value(json!({
        "workspaceId": workspace_id, "workspace": true, "q": text, "type": "row",
        "paginationOpts": { "numItems": 10, "cursor": null },
    }))
    .map_err(|e| AppError::Internal(e.into()))?;
    // The page searchFor shows is the member's to see, row by row; the hits are made of it.
    let page = search_for(ctx, r, &me, &asked)?;
    let mut row_hits = Vec::new();
    for row in page.get()["page"].as_array().into_iter().flatten() {
        let project_id = opt_value(row, "projectId");
        let sub = match project_id {
            Some(p) => projects.name(r, p)?,
            None => "Database row".to_owned(),
        };
        let fields = [("projectId", project_id), ("url", row["url"].as_str())];
        let id = row["id"].as_str().unwrap_or_default();
        row_hits.push(hit("row", id, row["title"].as_str().unwrap_or_default(), &sub, &fields));
    }
    let rows = page.map(|_| row_hits);
    out.extend(database_hits);
    let before = Visible::from_rows(std::mem::take(&mut out)).flatten();

    // TS: hub/convex/search.ts:77. Only active boards count towards the scan budget.
    let range = Index::get(Table::Boards, "by_workspaceId_and_archived")?
        .eq("workspaceId", workspace_id.as_str())
        .eq("archived", false);
    let mut active = 0;
    let boards =
        r.walk_projected(&range, Order::Asc, &["workspaceId", "projectId", "folderId", "name"])?.take_while(|_| {
            active += 1;
            active <= 2000
        });
    let (boards, _) = ask_page(
        boards,
        &viewer,
        |b| Ok(str_of(b, "name").to_lowercase().contains(&lower) && at(b)?.boards >= Level::View),
        5,
    )?;
    for b in boards {
        let row = b.get();
        let project_id = opt(row, "projectId");
        let sub = match project_id {
            Some(p) => projects.name(r, p)?,
            None => "Board".to_owned(),
        };
        let shown = hit("board", str_of(row, "_id"), str_of(row, "name"), &sub, &[("projectId", project_id)]);
        out.push(b.map(|_| shown));
    }

    // App Pages (the core's own, so today's backend has none): those Knowledge lists, by title.
    for page in search_pages(ctx, r, &me, text, None, 5)? {
        let row = page.get();
        let project_id = opt(row, "projectId");
        let sub = match project_id {
            Some(p) => projects.name(r, p)?,
            None => "App page".to_owned(),
        };
        let shown = hit("app", str_of(row, "_id"), str_of(row, "title"), &sub, &[("projectId", project_id)]);
        out.push(page.map(|_| shown));
    }

    let folders = ac.folders()?;
    let mut shown = 0;
    for f in folders.iter() {
        if shown >= 5 || !str_of(f, "name").to_lowercase().contains(&lower) || !ac.open(opt(f, "_id"))? {
            continue;
        }
        let p = ac.perms(opt(f, "projectId"))?;
        if p.chat == Level::None && p.issues == Level::None && p.docs == Level::None && p.boards == Level::None {
            continue;
        }
        let project = projects.name(r, str_of(f, "projectId"))?;
        let path = folder_path(&folders, opt(f, "parentId"));
        let sub: Vec<&str> =
            [Some(project.as_str()), path.as_deref()].into_iter().flatten().filter(|s| !s.is_empty()).collect();
        let found =
            hit("folder", str_of(f, "_id"), str_of(f, "name"), &sub.join(" / "), &[("projectId", opt(f, "projectId"))]);
        let Some(row) = check(&viewer, f.clone(), &in_workspace) else { continue };
        out.push(row.map(|_| found));
        shown += 1;
    }

    let channels: RefCell<HashMap<String, Doc>> = RefCell::default();
    let said = r.search_projected(
        &matching(Table::Messages, "search_body", "body", text, &workspace_id)?,
        &["workspaceId", "channelId"],
    )?;
    let (messages, _) = ask_page(
        said,
        &viewer,
        |m| {
            let Some(channel) = r.get(Table::Channels, str_of(m, "channelId"))? else { return Ok(false) };
            // An archived channel is out of every list, search included.
            if truthy(channel.get("archivedAt")) || at(&channel)?.chat < Level::View {
                return Ok(false);
            }
            channels.borrow_mut().insert(str_of(m, "_id").to_owned(), channel);
            Ok(true)
        },
        10,
    )?;
    let channels = channels.into_inner();
    for m in messages {
        let id = str_of(m.get(), "_id");
        let row = r
            .get(Table::Messages, id)?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Search result disappeared")))?;
        let channel = &channels[id];
        let author = r.get(Table::Members, str_of(&row, "authorId"))?;
        let mut names = HashMap::new();
        for x in row.get("mentions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if let Some(member) = r.get(Table::Members, x)? {
                names.insert(x.to_owned(), str_of(&member, "name").to_owned());
            }
        }
        let place = match opt(channel, "projectId") {
            Some(p) => projects.name(r, p)?,
            None => format!("#{}", str_of(channel, "name")),
        };
        let who = author.as_ref().and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("someone");
        let title = one_line(&plain(str_of(&row, "body"), &names));
        let shown = hit(
            "message",
            id,
            js_slice(&title, 120),
            &format!("{who} · {place}"),
            &[
                ("projectId", opt(channel, "projectId")),
                ("channelId", Some(str_of(channel, "_id"))),
                ("threadId", Some(opt(&row, "parentId").unwrap_or(id))),
            ],
        );
        out.push(m.map(|_| shown));
    }
    let after = Visible::from_rows(out).flatten();
    Ok(before.zip(rows).zip(after).map(|((mut all, rows), after)| {
        all.extend(rows);
        all.extend(after);
        // TS: hub/convex/search.ts:128-129, after the issue a key names.
        all.sort_by_key(|hit| {
            let named = hit["kind"] == "issue" && keyed.as_deref().is_some_and(|k| hit["id"] == k);
            (!named, js_trim(hit["title"].as_str().unwrap_or_default()).to_lowercase() != lower)
        });
        Value::from(all)
    }))
}

fn opt_value<'v>(v: &'v Value, field: &str) -> Option<&'v str> {
    v.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests;
