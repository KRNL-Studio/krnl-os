//! hub/convex/archive.ts: archiving and restoring several things at once (KOB-146): pages, boards, channels
//! and projects, from a list or an archive view. Each goes as it would alone, by its own rule; one that
//! cannot is skipped, saying why.
//!
//! Only in the core: `archive:projectCounts`, what Settings > Archive says each project holds, in one call.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::boards::update_board;
use super::channels::archive_channel;
use super::docs::{update_doc, DocChange};
use super::js::truthy;
use super::many::each_once;
use super::projects::{assert_may_change_project, update_project_for, ProjectPatch, Status};
use super::{str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, in_workspace, require_member, seen_member, visible_project_ids, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions =
    &[("archive:setMany", Run::Mutation(set_many)), ("archive:projectCounts", Run::Query(project_counts))];

/// What can be archived several at a time. TS: archive.ts:16 archivable
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Archivable {
    Doc(String),
    Database(String),
    Board(String),
    Channel(String),
    Project(String),
}

impl Archivable {
    pub(crate) fn id(&self) -> &str {
        match self {
            Archivable::Doc(id)
            | Archivable::Database(id)
            | Archivable::Board(id)
            | Archivable::Channel(id)
            | Archivable::Project(id) => id,
        }
    }

    /// The table its id is of, for `v.id(table)`.
    pub(crate) fn table(&self) -> Table {
        match self {
            Archivable::Doc(_) => Table::Docs,
            Archivable::Database(_) => Table::Databases,
            Archivable::Board(_) => Table::Boards,
            Archivable::Channel(_) => Table::Channels,
            Archivable::Project(_) => Table::Projects,
        }
    }
}

const GONE: &str = "it has gone, or you cannot see it";

/// A row of `me`'s workspace, or None.
fn ours(w: &Write, table: Table, id: &str, me: &Doc) -> AppResult<Option<Doc>> {
    Ok(w.get(table, id)?.filter(|row| row.get("workspaceId") == me.get("workspaceId")))
}

/// Each case checks access before it says whether the thing is archived, so one hidden from `me` gets the same
/// answer either way. TS: archive.ts:27 archiveOne
fn archive_one(ctx: &Ctx, w: &Write, me: &Doc, t: &Archivable, archived: bool) -> AppResult<Option<String>> {
    let already = if archived { "it is archived already" } else { "it is not archived" };
    let skip = |why: &str| Ok(Some(why.to_owned()));
    match t {
        Archivable::Doc(id) => {
            let Some(doc) = ours(w, Table::Docs, id, me)? else { return skip(GONE) };
            assert_can_at(ctx, w, me, &access(ctx, w, me).doc_place(&doc, None)?, Feature::Docs, Level::Edit, "doc")?;
            if doc.get("archived") == Some(&Value::Bool(archived)) {
                return skip(already);
            }
            update_doc(ctx, w, me, &doc, DocChange { archived: Some(archived), ..Default::default() })?;
        }
        Archivable::Database(_) => return skip("a database is not archived: delete it forever instead"),
        Archivable::Board(id) => {
            let Some(board) = ours(w, Table::Boards, id, me)? else { return skip(GONE) };
            assert_can_at(ctx, w, me, &Place::of(&board), Feature::Boards, Level::Edit, "board")?;
            if board.get("archived") == Some(&Value::Bool(archived)) {
                return skip(already);
            }
            update_board(ctx, w, me, &board, None, Some(archived))?;
        }
        Archivable::Channel(id) => {
            let Some(channel) = ours(w, Table::Channels, id, me)? else { return skip(GONE) };
            assert_can_at(ctx, w, me, &Place::of(&channel), Feature::Chat, Level::View, "channel")?;
            if truthy(channel.get("archivedAt")) == archived {
                return skip(already);
            }
            archive_channel(ctx, w, me, &channel, archived)?;
        }
        Archivable::Project(id) => {
            let Some(project) = ours(w, Table::Projects, id, me)? else { return skip(GONE) };
            assert_may_change_project(ctx, w, me, &project)?;
            if (str_of(&project, "status") == "archived") == archived {
                return skip(already);
            }
            let status = if archived { Status::Archived } else { Status::Active };
            update_project_for(ctx, w, me, &project, ProjectPatch { status: Some(status), ..Default::default() })?;
        }
    }
    Ok(None)
}

/// Each target once, by its own rule. One id named twice goes once, as the kind it was last named with.
/// TS: archive.ts:63 archiveManyFor
pub(crate) fn archive_many_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    targets: Vec<Archivable>,
    archived: bool,
) -> AppResult<Value> {
    let by_id = super::many::last_of_each(targets, Archivable::id);
    let ids: Vec<String> = by_id.iter().map(|t| t.id().to_owned()).collect();
    let target: std::collections::HashMap<&str, &Archivable> = by_id.iter().map(|t| (t.id(), t)).collect();
    each_once(&ids, "things", |id| archive_one(ctx, w, me, target[id], archived))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetManyArgs {
    workspace_id: String,
    targets: Vec<Archivable>,
    archived: bool,
}

/// Archive several pages, boards, channels or projects, or restore them, with archived false.
/// TS: archive.ts:69 setMany
fn set_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SetManyArgs { workspace_id, targets, archived } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for t in &targets {
        id_arg(t.id(), t.table(), "targets.id")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    archive_many_for(ctx, w, &me, targets, archived)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CountsArgs {
    workspace_id: String,
}

/// A query of this core's, by its path: the counts read through the very queries each project's Archive uses.
fn query(path: &str) -> super::Query {
    match super::find(path, "query") {
        Some(Run::Query(q)) => q,
        _ => unreachable!("{path} is a query of this core"),
    }
}

/// Of `docs:list`'s archived pages, those its project's Archive lists: a page archived with the page it is beneath
/// comes back with it, so only the top one counts.
fn top_pages(listed: &Value) -> usize {
    let docs = listed["docs"].as_array().map(Vec::as_slice).unwrap_or_default();
    let ids: std::collections::HashSet<&str> = docs.iter().filter_map(|d| d["_id"].as_str()).collect();
    docs.iter().filter(|d| d["parentId"].as_str().is_none_or(|p| !ids.contains(p))).count()
}

/// `archive:projectCounts`: each project that holds archived pages, boards or channels, with how many of each, for
/// Settings > Archive, in one call and for every project (the page used to ask three queries for each of up to 20).
/// Each count is what that project's own Archive lists, read through the queries it uses (`docs:list` with
/// `archived`, `boards:archived` and `channels:archived`), so the rules are theirs: a project the person cannot see
/// is never named, nothing in a folder they may not open is counted, and channels are counted for an admin only. A
/// project being deleted, or archived itself, is not listed, as the page lists neither. One holding nothing archived
/// that the person may see is left out, so a project's name is never the answer to anything it hides.
fn project_counts(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let CountsArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    let visible = visible_project_ids(ctx, r, me.get())?;
    let listed = |v: &Viewer, p: &Doc| {
        in_workspace(v, p)
            && visible.has(str_of(p, "_id"))
            && p.get("status").and_then(Value::as_str) != Some("archived")
            && !truthy(p.get("deletingAt"))
    };
    let (projects, _) = r
        .scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?
        .visible_page(&viewer, &listed, usize::MAX);
    let channels = query("channels:archived")(ctx, r, json!({ "workspaceId": workspace_id }))?;
    let mut out: Vec<Visible<Value>> = vec![];
    for p in projects {
        let id = str_of(p.get(), "_id").to_owned();
        let docs = query("docs:list")(ctx, r, json!({ "workspaceId": workspace_id, "projectId": id, "archived": true }))?;
        let boards = query("boards:archived")(ctx, r, json!({ "workspaceId": workspace_id, "projectId": id }))?;
        let pages = top_pages(docs.get());
        let boarded = boards.get().as_array().map_or(0, Vec::len);
        let chats = channels.get().as_array().into_iter().flatten().filter(|c| c["projectId"] == json!(id)).count();
        if pages + boarded + chats == 0 {
            continue;
        }
        out.push(p.zip(docs).zip(boards).map(
            |_| json!({ "projectId": id, "pages": pages, "boards": boarded, "channels": chats }),
        ));
    }
    Ok(Visible::from_rows(out).flatten().zip(channels).map(|(rows, _)| Value::Array(rows)))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod counts_tests;
