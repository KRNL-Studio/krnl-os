//! One private queue per membership. Only personal OAuth grants share it.
//! A grant survives token refresh. Its display name never establishes claim ownership.
use krnl_core::{access::Visible, id::is_id_of, AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{fewer, need_max, optional_ref, Args};
use super::names::{decide, project_for};
use crate::access::{access, ask_page, assert_open, live_project, require_member, seen_member, viewer_for, Access};
use crate::functions::{
    args::{args, id_arg},
    chat::is_deleted,
    fields, inbox,
    mcp_oauth::{client_for, Principal},
    now_ms, str_of, Functions, Run,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions =
    &[("inbox:handoffs", Run::Query(inbox_list)), ("inbox:closeHandoff", Run::Mutation(inbox_close))];
const LIMIT: usize = 20;

fn required<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<&'a str> {
    let value = need_max(a, k, max)?.trim();
    if value.is_empty() {
        return Err(AppError::app("bad_request", format!("{k} is required")));
    }
    Ok(value)
}

pub(super) fn focus(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Option<String>> {
    Ok(project_for(ctx, r, me, optional_ref(a, "project", 200)?)?.map(|p| str_of(&p, "_id").to_owned()))
}

/// Something a note points at, which its reader can see now.
pub(crate) struct Link {
    pub project: Option<String>,
    pub title: String,
    pub path: String,
}

/// The issue, page or chat message `id` names, if this member may see it. The path opens it in KRNL OS.
pub(crate) fn link(r: &Read, ac: &Access, id: &str) -> AppResult<Option<Link>> {
    let tables = [Table::Issues, Table::Docs, Table::Messages];
    let Some(table) = tables.into_iter().find(|t| is_id_of(id, *t)) else { return Ok(None) };
    r.get(table, id)?.map_or(Ok(None), |row| link_to(r, ac, table, row))
}

/// `link` for a row that was read already.
pub(crate) fn link_to(r: &Read, ac: &Access, table: Table, mut row: Doc) -> AppResult<Option<Link>> {
    let ws = str_of(ac.me(), "workspaceId");
    let id = str_of(&row, "_id").to_owned();
    if str_of(&row, "workspaceId") != ws {
        return Ok(None);
    }
    let seen = match table {
        // Whoever sees a channel sees its messages, but for the deleted ones.
        Table::Messages if is_deleted(&row) => return Ok(None),
        Table::Messages => {
            let Some(channel) = r.get(Table::Channels, str_of(&row, "channelId"))? else { return Ok(None) };
            row = channel;
            json!({ "channelId": row["_id"] })
        }
        Table::Issues => json!({ "issueId": id }),
        _ => json!({ "docId": id }),
    };
    if str_of(&row, "workspaceId") != ws || !ac.sees_notice(&fields(seen))? {
        return Ok(None);
    }
    let project = row.get("projectId").and_then(Value::as_str).map(str::to_owned);
    let base = format!("/w/{ws}{}", project.as_ref().map(|p| format!("/p/{p}")).unwrap_or_default());
    let (title, path) = match table {
        Table::Messages => {
            (format!("Thread in #{}", str_of(&row, "name")), format!("{base}/chat/{}?m={id}", str_of(&row, "_id")))
        }
        Table::Issues => (str_of(&row, "title").to_owned(), format!("{base}/issues/{id}")),
        _ => (str_of(&row, "title").to_owned(), format!("{base}/docs/{id}")),
    };
    Ok(Some(Link { project, title, path }))
}

pub(crate) fn destinations(r: &Read, ac: &Access, n: &Doc) -> AppResult<Option<Vec<Value>>> {
    let ws = str_of(ac.me(), "workspaceId");
    if str_of(n, "workspaceId") != ws || n.get("memberId") != ac.me().get("_id") {
        return Ok(None);
    }
    let project = n.get("projectId").and_then(Value::as_str);
    if let Some(p) = project {
        if live_project(r, p)?.is_none_or(|d| str_of(&d, "workspaceId") != ws) || !ac.perms(Some(p))?.any() {
            return Ok(None);
        }
    }
    let mut links = vec![];
    // Recheck every reference on every read, including inherited folder restrictions.
    for id in n.get("links").and_then(Value::as_array).into_iter().flatten() {
        let Some(link) = id.as_str().map(|id| link(r, ac, id)).transpose()?.flatten() else { return Ok(None) };
        if project.is_some_and(|p| link.project.as_deref() != Some(p)) {
            return Ok(None);
        }
        links.push(json!({"title":link.title,"path":link.path}));
    }
    Ok(Some(links))
}

fn public(mut n: Doc) -> Value {
    for k in ["writerGrant", "takerGrant", "userId", "memberId", "workspaceId", "_creationTime"] {
        n.remove(k);
    }
    if let Some(id) = n.remove("_id") {
        n.insert("id".into(), id);
    }
    Value::Object(n)
}

/// A note with what it links to.
type Linked = (Doc, Vec<Value>);

/// Open notes, newest first.
pub(super) fn notes(r: &Read, ac: &Access, project: Option<&str>) -> AppResult<Vec<Visible<Linked>>> {
    let me = ac.me();
    let range = Index::get(Table::Handoffs, "by_memberId")?.eq("memberId", me["_id"].clone());
    let (notes, _) = ask_page(
        r.walk(&range, Order::Desc, None)?,
        &viewer_for(me),
        |n| {
            Ok(!n.contains_key("closedAt")
                && n.get("memberId") == me.get("_id")
                && project.is_none_or(|p| str_of(n, "projectId") == p))
        },
        LIMIT,
    )?;
    let mut out = vec![];
    for note in notes {
        if let Some(links) = destinations(r, ac, note.get())? {
            out.push(note.map(|n| (n, links)));
        }
    }
    Ok(out)
}

fn rows(ctx: &Ctx, r: &Read, me: &Doc, project: Option<&str>, hub: bool) -> AppResult<Visible<Vec<Value>>> {
    let shown = |(n, links): Linked| {
        let mut note = public(n);
        if hub {
            note["links"] = json!(links)
        }
        note
    };
    let notes = notes(r, &access(ctx, r, me), project)?;
    Ok(Visible::from_rows(notes.into_iter().map(|n| n.map(shown)).collect()).flatten())
}

pub(super) fn open(ctx: &Ctx, r: &Read, me: &Doc, project: Option<&str>) -> AppResult<Visible<Vec<Value>>> {
    rows(ctx, r, me, project, false)
}

pub(super) fn list(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> Reply {
    Ok(open(ctx, r, me, focus(ctx, r, me, a)?.as_deref())?.map(Value::Array))
}

fn inbox_list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let Some((_, me)) = seen_member(ctx, r, &inbox::workspace_args(a)?)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    Ok(rows(ctx, r, me.get(), None, true)?.map(Value::Array))
}

fn current(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Doc> {
    id_arg(id, Table::Handoffs, "id")?;
    if let Some(n) = r.get(Table::Handoffs, id)? {
        if !n.contains_key("closedAt") && destinations(r, &access(ctx, r, me), &n)?.is_some() {
            return Ok(n);
        }
    }
    Err(AppError::app("not_found", "No such open hand-off"))
}

fn queue(r: &Read, me: &Doc) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::Handoffs, "by_memberId")?.eq("memberId", me["_id"].clone());
    Ok(decide(r.walk(&range, Order::Desc, None)?, 2 * LIMIT + 1))
}

fn make_room(w: &Write, ac: &Access) -> AppResult<()> {
    let mut open = queue(w, ac.me())?;
    open.retain(|n| !n.contains_key("closedAt"));
    if open.len() < LIMIT {
        return Ok(());
    }
    // Keep hidden notes until a write needs the space. The queue is newest first.
    for note in open.iter().rev() {
        if destinations(w, ac, note)?.is_none() {
            w.delete(Table::Handoffs, str_of(note, "_id"))?;
            return Ok(());
        }
    }
    Err(AppError::app("conflict", "Close an open hand-off first. The limit is 20."))
}

fn close(w: &Write, me: &Doc, id: &str, outcome: &str, by: &str) -> AppResult<()> {
    w.patch(Table::Handoffs, id, fields(json!({"closedAt":now_ms(),"outcome":outcome,"closedBy":by})))?;
    let mut closed = queue(w, me)?;
    closed.retain(|n| n.contains_key("closedAt"));
    closed.sort_by(|a, b| {
        b["closedAt"].as_f64().partial_cmp(&a["closedAt"].as_f64()).unwrap_or(std::cmp::Ordering::Equal)
    });
    for old in closed.iter().skip(LIMIT) {
        w.delete(Table::Handoffs, str_of(old, "_id"))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Close {
    workspace_id: String,
    id: String,
    outcome: String,
}

fn inbox_close(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: Close = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    assert_open(w, &a.workspace_id)?;
    current(ctx, w, &me, &a.id)?;
    let fields = fields(json!({"outcome":a.outcome}));
    close(w, &me, &a.id, required(&fields, "outcome", 800)?, str_of(&me, "name"))?;
    Ok(Value::Null)
}

pub(super) fn change(ctx: &Ctx, w: &Write, p: &Principal, action: &str, a: &Args) -> Reply {
    let me = &p.member;
    assert_open(w, &p.workspace_id)?;
    let grant = w.get(Table::McpGrants, &p.grant_id)?.ok_or_else(|| AppError::app("forbidden", "Connection ended"))?;
    let client =
        client_for(w, str_of(&grant, "clientId"))?.ok_or_else(|| AppError::app("forbidden", "Unknown client"))?;
    let name = str_of(&client, "name");
    let by = format!("{name} via {}", str_of(me, "name"));
    let (_, proof) = super::shown_to(me)?;
    if action == "handoff_write" {
        let links = match a.get("links") {
            None => vec![],
            Some(Value::Array(ids)) => {
                fewer("links", ids.len(), 8)?;
                ids.clone()
            }
            _ => return Err(AppError::app("bad_request", "Pass a list of ids")),
        };
        let to = optional_ref(a, "to", 120)?.unwrap_or("any").trim();
        if to.is_empty() {
            return Err(AppError::app("bad_request", "Choose an addressee"));
        }
        let mut n = fields(json!({
            "workspaceId": p.workspace_id, "memberId": p.member_id, "userId": me["userId"],
            "doing": required(a,"doing",160)?, "state": required(a,"state",800)?, "next": required(a,"next",800)?,
            "links": links, "to": to, "writtenBy": by, "writerGrant": p.grant_id,
        }));
        if let Some(project) = focus(ctx, w, me, a)? {
            n.insert("projectId".into(), json!(project));
        }
        let ac = access(ctx, w, me);
        if destinations(w, &ac, &n)?.is_none() {
            return Err(AppError::app("not_found", "Check the project and linked ids"));
        }
        make_room(w, &ac)?;
        let id = w.insert(Table::Handoffs, n.clone())?;
        n.insert("_id".into(), json!(id));
        return Ok(proof.map(|_| public(n)));
    }
    // Read and patch under the store's single writer lock, including for two tokens of one grant.
    let id = required(a, "id", 100)?;
    let mut n = current(ctx, w, me, id)?;
    if action == "handoff_take" {
        if n.contains_key("takerGrant") {
            return Err(AppError::app("conflict", "Already picked up"));
        }
        let to = str_of(&n, "to");
        if to == "person" || (to != "any" && !to.eq_ignore_ascii_case(name)) {
            return Err(AppError::app("forbidden", "Addressed to someone else"));
        }
        let patch = fields(json!({"takerGrant":p.grant_id,"takenBy":by}));
        w.patch(Table::Handoffs, id, patch.clone())?;
        n.extend(patch);
        Ok(proof.map(|_| public(n)))
    } else {
        if n.get("takerGrant").unwrap_or(&n["writerGrant"]) != &p.grant_id {
            return Err(AppError::app(
                "forbidden",
                "Only the current holder or the person in Inbox can close this hand-off",
            ));
        }
        close(w, me, id, required(a, "outcome", 800)?, &by)?;
        Ok(proof.map(|_| json!({"id":id,"closed":true})))
    }
}
