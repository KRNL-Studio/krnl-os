//! Decisions: what was settled, why, by whom and where, so nobody has to ask again.
//!
//! A decision is a knowledge page of type `decision`. Its title is what was decided and its body is why, so
//! people read, edit, search, link, restrict and restore it like any page. The `decision` field adds what a
//! page has no place for: who decided, where it was decided and which AI saved it. A decision stands until
//! its page is archived or superseded. A superseded one can still be read, and names what replaced it.

use krnl_core::access::{Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::revisions::RevisionKind;
use krnl_store::{Doc, Index, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::args::{flag, need_max, optional_ref, str, Args};
use super::agent_api::handoffs::link;
use super::agent_api::names::{find_issue, project_for, workspace_projects};
use super::agent_api::shapes::iso;
use super::agent_api::{newest_of, shown_to, Newest};
use super::args::{args, id_arg, optional, required};
use super::doc_content::shared_workspace;
use super::docs::{create_doc, update_doc, CreateDocArgs, DocChange};
use super::docs_node::{prepare_document, write_document};
use super::js::truthy;
use super::knowledge::{editable, update_metadata_for, visible_successor, DocType, MetadataArgs, Status};
use super::mcp_oauth::{client_label, Principal};
use super::prosemirror::initialize_document;
use super::{fields, str_of, Functions, Run};
use crate::access::{
    access, assert_open, live_project, require_member, seen_member, viewer_for, visible_project_ids, Access, Feature,
    Level,
};
use crate::rpc::{ActionCtx, Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("decisions:list", Run::Query(list)),
    ("decisions:create", Run::Mutation(create)),
    ("decisions:update", Run::Action(update)),
    ("decisions:replace", Run::Mutation(replace)),
    ("decisions:remove", Run::Mutation(remove)),
];

/// The most a decision, its reason and a name take, in Unicode characters.
const WHAT: usize = 200;
const WHY: usize = 1_000;
const NAME: usize = 120;
const LISTED: usize = 200;
/// How many decisions a tool call returns, across the projects it asks about.
const TOOL_LISTED: usize = 50;

const COLUMNS: [&str; 16] = [
    "workspaceId",
    "projectId",
    "folderId",
    "parentId",
    "databaseRowId",
    "databaseTemplateId",
    "archived",
    "docType",
    "status",
    "supersededBy",
    "title",
    "markdown",
    "decision",
    "revision",
    "createdBy",
    "updatedAt",
];

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn stands(d: &Doc) -> bool {
    !truthy(d.get("archived")) && str_of(d, "status") != "superseded"
}

/// The newest `n` decisions of these projects together, that this member may see. Where a project is none,
/// they are about the whole workspace. `replaced` lists superseded ones too.
pub(crate) fn newest(
    r: &Read,
    ac: &Access,
    viewer: &Viewer,
    projects: &[Option<String>],
    replaced: bool,
    n: usize,
) -> AppResult<(Vec<Visible<Doc>>, bool)> {
    let step = (n + 1).div_ceil(projects.len().max(1));
    let mut lists = vec![];
    for project in projects {
        let range = Index::get(Table::Docs, "by_workspaceId_and_docType_and_projectId")?
            .eq("workspaceId", str_of(ac.me(), "workspaceId"))
            .eq("docType", "decision")
            .eq("projectId", json!(project));
        let shown = |d: &Doc| {
            Ok((stands(d) || (replaced && !truthy(d.get("archived"))))
                && ac.can(&ac.list_place(d, None)?, Feature::Docs, Level::View)?)
        };
        lists.push(Newest::new(r, range, &COLUMNS, step, Box::new(shown)));
    }
    newest_of(viewer, lists, n)
}

/// "Claude via Rohan", or "Rohan" when a person saved it.
fn saved_by(r: &Read, d: &Doc) -> AppResult<String> {
    let author = r.get(Table::Members, str_of(d, "createdBy"))?;
    let person = author.as_ref().map_or("Someone", |m| str_of(m, "name")).to_owned();
    let client = d.get("decision").and_then(|x| x["client"].as_str());
    Ok(client.map_or(person.clone(), |client| format!("{client} via {person}")))
}

pub(crate) fn decided_by(r: &Read, d: &Doc) -> AppResult<String> {
    if let Some(name) = d.get("decision").and_then(|x| x["decidedBy"].as_str()) {
        return Ok(name.to_owned());
    }
    let author = r.get(Table::Members, str_of(d, "createdBy"))?;
    Ok(author.map_or_else(|| "Someone".to_owned(), |m| str_of(&m, "name").to_owned()))
}

/// Where it was decided: a conversation's name, or a thing in KRNL OS while the reader may see it.
fn source(r: &Read, ac: &Access, d: &Doc) -> AppResult<Value> {
    let Some(from) = d.get("decision").and_then(|x| x["source"].as_object()) else { return Ok(Value::Null) };
    let kind = str_of(from, "kind");
    if kind == "conversation" {
        return Ok(json!({ "kind": kind, "title": from["title"] }));
    }
    Ok(match link(r, ac, str_of(from, "id"))? {
        Some(link) => json!({ "kind": kind, "id": from["id"], "title": link.title, "path": link.path }),
        None => Value::Null,
    })
}

pub(crate) fn source_title(r: &Read, ac: &Access, d: &Doc) -> AppResult<Option<String>> {
    Ok(source(r, ac, d)?["title"].as_str().map(str::to_owned))
}

fn path(d: &Doc) -> String {
    let project = d.get("projectId").and_then(Value::as_str).map(|p| format!("/p/{p}")).unwrap_or_default();
    format!("/w/{}{project}/docs/{}", str_of(d, "workspaceId"), str_of(d, "_id"))
}

fn out(r: &Read, ac: &Access, d: &Doc) -> AppResult<Value> {
    let why = str_of(d, "markdown").trim();
    // An older decision page can be long. The list quotes its start, and the page has the rest.
    let cut: String = why.chars().take(WHY).collect();
    let next = match d.get("supersededBy").and_then(Value::as_str) {
        Some(id) => visible_successor(r, ac, ac.me(), id)?,
        None => None,
    };
    Ok(json!({
        "id": d["_id"], "what": d["title"], "why": cut, "cut": cut.len() < why.len(),
        "projectId": d.get("projectId"), "decidedBy": decided_by(r, d)?, "savedBy": saved_by(r, d)?,
        "at": d["_creationTime"], "source": source(r, ac, d)?, "stands": stands(d),
        "replacedBy": next.map(|n| json!({ "id": n["_id"], "what": n["title"], "path": path(&n) })),
        "revision": d.get("revision"), "path": path(d),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(deserialize_with = "required")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    replaced: Option<bool>,
}

fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: ListArgs = args(a)?;
    ids(&a.workspace_id, a.project_id.as_deref())?;
    let nothing = || Ok(Visible::empty().map(|_: Value| json!({ "decisions": [], "more": false })));
    let Some((viewer, me)) = seen_member(ctx, r, &a.workspace_id)? else { return nothing() };
    if let Some(p) = &a.project_id {
        if live_project(r, p)?.is_none_or(|d| str_of(&d, "workspaceId") != a.workspace_id) {
            return nothing();
        }
    }
    let ac = access(ctx, r, me.get());
    let (rows, more) = newest(r, &ac, &viewer, &[a.project_id], a.replaced.unwrap_or(false), LISTED)?;
    let mut page = vec![];
    for d in rows {
        let row = out(r, &ac, d.get())?;
        page.push(d.map(|_| row));
    }
    let syncs = shared_workspace(r, &a.workspace_id)?;
    Ok(Visible::from_rows(page).flatten().map(|page| {
        let mut out = json!({ "decisions": page, "more": more });
        if syncs {
            out["syncs"] = json!(true);
        }
        out
    }))
}

fn ids(workspace: &str, project: Option<&str>) -> AppResult<()> {
    id_arg(workspace, Table::Workspaces, "workspaceId")?;
    project.map_or(Ok(()), |p| id_arg(p, Table::Projects, "projectId"))
}

/* ------------------------------------------------------------------ saving */

/// One line, since a decision is listed as one.
fn line(k: &str, text: &str, max: usize) -> AppResult<String> {
    let text = text.split(|c: char| c.is_whitespace() || c.is_control()).filter(|s| !s.is_empty());
    let text = text.collect::<Vec<_>>().join(" ");
    within(k, &text, max)?;
    Ok(text)
}

fn within(k: &str, text: &str, max: usize) -> AppResult<()> {
    if text.trim().is_empty() {
        return Err(bad(format!("{k} is required")));
    }
    let n = text.chars().count();
    if n > max {
        return Err(bad(format!("{k} is {n} characters; the limit is {max}. Say it more briefly.")));
    }
    Ok(())
}

struct New<'a> {
    what: &'a str,
    why: &'a str,
    project: Option<String>,
    source: Option<&'a str>,
    decided_by: Option<&'a str>,
    replaces: Option<&'a str>,
    client: Option<String>,
}

/// What a source names: an issue by key or id, a page or a message by id, or else a conversation by name.
fn source_for(r: &Read, ac: &Access, text: &str) -> AppResult<Value> {
    let text = line("source", text, WHAT)?;
    let is_key = text.split_once('-').is_some_and(|(key, n)| {
        !key.is_empty()
            && key.bytes().all(|b| b.is_ascii_alphanumeric())
            && !n.is_empty()
            && n.bytes().all(|b| b.is_ascii_digit())
    });
    let kinds = [(Table::Issues, "issue"), (Table::Docs, "doc"), (Table::Messages, "message")];
    let id = if is_key {
        // Text shaped like a key that names no issue ("GPT-5") is a conversation's name.
        find_issue(r, ac, ac.me(), &text)?.map(|i| str_of(&i, "_id").to_owned())
    } else {
        Some(text.clone())
    };
    if let Some((id, (_, kind))) =
        id.and_then(|id| Some((id.clone(), kinds.into_iter().find(|(t, _)| is_id_of(&id, *t))?)))
    {
        return match link(r, ac, &id)? {
            Some(_) => Ok(json!({ "kind": kind, "id": id })),
            None => Err(bad(format!("No {kind} \"{text}\" to name as the source"))),
        };
    }
    Ok(json!({ "kind": "conversation", "title": text }))
}

/// A decision this member may change.
fn decision(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Doc> {
    let missing = || bad(format!("No decision \"{id}\". The decisions tool lists them."));
    if !is_id_of(id, Table::Docs) {
        return Err(missing());
    }
    let found = r.get(Table::Docs, id)?.filter(|d| str_of(d, "docType") == "decision");
    if found.is_none_or(|d| d.get("workspaceId") != me.get("workspaceId")) {
        return Err(missing());
    }
    match editable(ctx, r, me, id) {
        Err(AppError::App { code: "not_found", .. }) => Err(missing()),
        other => other,
    }
}

fn unshared(r: &Read, me: &Doc) -> AppResult<()> {
    assert_open(r, str_of(me, "workspaceId"))?;
    if shared_workspace(r, str_of(me, "workspaceId"))? {
        return Err(AppError::app("unavailable", "Decisions cannot be saved in a workspace that syncs yet"));
    }
    Ok(())
}

/// Save a decision, and supersede the one it replaces. All of it happens, or none.
fn save(ctx: &Ctx, w: &Write, me: &Doc, new: New) -> AppResult<(Doc, bool)> {
    unshared(w, me)?;
    let what = line("what", new.what, WHAT)?;
    let why = new.why.trim();
    within("why", why, WHY)?;
    let old = new.replaces.map(|id| decision(ctx, w, me, id)).transpose()?;
    if old.as_ref().is_some_and(|d| !stands(d)) {
        return Err(bad("The decision this replaces has already been replaced. Read decisions again."));
    }
    // A decision that replaces another is about the same project unless it says otherwise.
    let inherited = || old.as_ref().and_then(|d| d.get("projectId")).and_then(Value::as_str).map(str::to_owned);
    let project = new.project.or_else(inherited);
    let ac = access(ctx, w, me);
    let same = |d: &Doc| str_of(d, "title").to_lowercase() == what.to_lowercase();
    let (standing, _) = newest(w, &ac, &viewer_for(me), std::slice::from_ref(&project), false, LISTED)?;
    if let Some(d) = standing.into_iter().map(Visible::into_inner).find(same) {
        // Two AIs in one conversation often save the same decision. It is kept once.
        if old.is_none_or(|old| old["_id"] == d["_id"]) {
            return Ok((d, false));
        }
        return Err(bad("That decision already stands. Give the older one's replacement its own words."));
    }
    let mut about = json!({});
    if let Some(source) = new.source {
        about["source"] = source_for(w, &ac, source)?;
    }
    if let Some(name) = new.decided_by {
        about["decidedBy"] = json!(line("decided_by", name, NAME)?);
    }
    if let Some(client) = new.client {
        about["client"] = json!(client);
    }
    let content = prepare_document(json!({ "markdown": why }))?;
    let made = CreateDocArgs { project_id: project, title: Some(what.clone()), ..Default::default() };
    let id = create_doc(ctx, w, me, made, false)?;
    // Pages count a title in UTF-16 units and cut it, so the whole one is put back here.
    w.patch(Table::Docs, &id, fields(json!({ "title": what, "docType": DocType::Decision, "decision": about })))?;
    let content = content["content"].as_str().unwrap_or_default();
    initialize_document(ctx, w, &id, str_of(me, "_id"), content, "Decision saved", RevisionKind::Created)?;
    if let Some(old) = old {
        supersede(ctx, w, me, str_of(&old, "_id"), Some(&id))?;
    }
    let saved = w.get(Table::Docs, &id)?.ok_or_else(|| AppError::Internal(anyhow::anyhow!("a saved decision went")))?;
    Ok((saved, true))
}

fn supersede(ctx: &Ctx, w: &Write, me: &Doc, id: &str, by: Option<&str>) -> AppResult<()> {
    let change = MetadataArgs {
        doc_id: id.to_owned(),
        status: Some(if by.is_some() { Status::Superseded } else { Status::Draft }),
        superseded_by: Some(by.map(str::to_owned)),
        ..Default::default()
    };
    update_metadata_for(ctx, w, me, change).map(drop)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    what: String,
    why: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    source: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    decided_by: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    replaces: Option<String>,
}

fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CreateArgs = args(a)?;
    ids(&a.workspace_id, a.project_id.as_deref())?;
    if let Some(id) = &a.replaces {
        id_arg(id, Table::Docs, "replaces")?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    let new = New {
        what: &a.what,
        why: &a.why,
        project: a.project_id,
        source: a.source.as_deref(),
        decided_by: a.decided_by.as_deref(),
        replaces: a.replaces.as_deref(),
        client: None,
    };
    Ok(save(ctx, w, &me, new)?.0["_id"].clone())
}

/// The decision an app call names, and the caller's membership where it is.
fn mine(ctx: &Ctx, r: &Read, id: &str) -> AppResult<(Doc, Doc)> {
    id_arg(id, Table::Docs, "id")?;
    let missing = || AppError::app("not_found", "No such decision");
    let found = r.get(Table::Docs, id)?.ok_or_else(missing)?;
    let me = require_member(ctx, r, str_of(&found, "workspaceId"))?;
    let found = decision(ctx, r, &me, id).map_err(|e| match e {
        AppError::App { code: "bad_request", .. } => missing(),
        e => e,
    })?;
    Ok((me, found))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    id: String,
    #[serde(default, deserialize_with = "optional")]
    what: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    why: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    decided_by: Option<String>,
    /// The revision the person read, which `why` replaces.
    #[serde(default, deserialize_with = "optional")]
    revision: Option<f64>,
}

/// A person corrects a decision. A changed mind is a new decision that replaces it.
fn update(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: UpdateArgs = args(a)?;
    let what = a.what.as_deref().map(|t| line("what", t, WHAT)).transpose()?;
    let name = a.decided_by.as_deref().map(|t| line("decidedBy", t, NAME)).transpose()?;
    ctx.query(|c, r| {
        let (me, _) = mine(c, r, &a.id)?;
        unshared(r, &me)
    })?;
    // The body first: when someone else has changed it since, nothing is changed.
    if let Some(why) = &a.why {
        within("why", why, WHY)?;
        let revision = a.revision.ok_or_else(|| bad("Pass the revision you read to change why"))?;
        write_document(
            ctx,
            json!({ "docId": a.id, "markdown": why.trim(), "expectedRevision": revision, "reason": "Decision edited" }),
        )?;
    }
    ctx.mutation(|c, w| {
        let (me, doc) = mine(c, w, &a.id)?;
        if let Some(name) = name {
            let mut about = doc.get("decision").filter(|d| d.is_object()).cloned().unwrap_or_else(|| json!({}));
            about["decidedBy"] = json!(name);
            w.patch(Table::Docs, &a.id, fields(json!({ "decision": about })))?;
        }
        if let Some(what) = what {
            update_doc(c, w, &me, &doc, DocChange { title: Some(what.clone()), ..Default::default() })?;
            w.patch(Table::Docs, &a.id, fields(json!({ "title": what })))?;
        }
        Ok(Value::Null)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceArgs {
    id: String,
    /// The decision that replaces it, or null for one that stands again.
    #[serde(deserialize_with = "required")]
    by: Option<String>,
}

fn replace(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ReplaceArgs = args(a)?;
    let (me, _) = mine(ctx, w, &a.id)?;
    unshared(w, &me)?;
    if let Some(by) = &a.by {
        mine(ctx, w, by)?;
    }
    supersede(ctx, w, &me, &a.id, a.by.as_deref())?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    id: String,
}

/// Archive it. The Archive has it, and Knowledge can bring it back.
fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RemoveArgs = args(a)?;
    let (me, doc) = mine(ctx, w, &a.id)?;
    update_doc(ctx, w, &me, &doc, DocChange { archived: Some(true), ..Default::default() })?;
    Ok(Value::Null)
}

/* ------------------------------------------------------------------ the tools */

/// A decision as a tool shows it: dates as text, and its project by key.
fn told(r: &Read, ac: &Access, d: &Doc) -> AppResult<Value> {
    let mut o = out(r, ac, d)?;
    o["at"] = json!(iso(o["at"].as_f64().unwrap_or(f64::NAN))?);
    let project = match d.get("projectId").and_then(Value::as_str) {
        Some(p) => r.get(Table::Projects, p)?.map(|p| p["key"].clone()),
        None => None,
    };
    let fields = o.as_object_mut().expect("a decision is an object");
    fields.remove("projectId");
    fields.insert("project".into(), json!(project));
    fields.retain(|k, v| !v.is_null() && (k != "cut" || v == &json!(true)));
    Ok(o)
}

/// `decisions`: what stands in one project and the workspace, or in every project the person sees.
pub(crate) fn tool_read(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> Reply {
    let replaced = flag(a, "replaced", false)?;
    let mut projects: Vec<Option<String>> = vec![None];
    match project_for(ctx, r, me, optional_ref(a, "project", 200)?)? {
        Some(p) => projects.push(Some(str_of(&p, "_id").to_owned())),
        None => {
            let seen = visible_project_ids(ctx, r, me)?;
            let all = workspace_projects(r, str_of(me, "workspaceId"), usize::MAX)?;
            let live = all.iter().filter(|p| str_of(p, "status") != "archived" && seen.has(str_of(p, "_id")));
            projects.extend(live.map(|p| Some(str_of(p, "_id").to_owned())));
        }
    }
    let (viewer, _) = shown_to(me)?;
    let ac = access(ctx, r, me);
    let (rows, more) = newest(r, &ac, &viewer, &projects, replaced, TOOL_LISTED)?;
    let mut page = vec![];
    for d in rows {
        let row = told(r, &ac, d.get())?;
        page.push(d.map(|_| row));
    }
    Ok(Visible::from_rows(page).flatten().map(|page| json!({ "decisions": page, "more": more })))
}

/// `decision_write`: an AI saves what was settled in its conversation.
pub(crate) fn tool_write(ctx: &Ctx, w: &Write, p: &Principal, a: &Args) -> Reply {
    let me = &p.member;
    let project = project_for(ctx, w, me, optional_ref(a, "project", 200)?)?;
    let new = New {
        what: need_max(a, "what", 2_000)?,
        why: need_max(a, "why", 20_000)?,
        project: project.map(|p| str_of(&p, "_id").to_owned()),
        source: str(a, "source", 2_000)?,
        decided_by: str(a, "decided_by", 2_000)?,
        replaces: optional_ref(a, "replaces", 100)?,
        client: Some(client_label(w, &p.client_id)?),
    };
    let (_, proof) = shown_to(me)?;
    let (saved, made) = save(ctx, w, me, new)?;
    let mut out = told(w, &access(ctx, w, me), &saved)?;
    out["saved"] = json!(made);
    if !made {
        out["note"] = json!("This decision was already saved and still stands.");
    }
    Ok(proof.map(|_| out))
}

#[cfg(test)]
mod tests;
