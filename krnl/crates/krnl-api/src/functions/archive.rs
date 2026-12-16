//! hub/convex/archive.ts: archiving and restoring several things at once (KOB-146): pages, boards, channels
//! and projects, from a list or an archive view. Each goes as it would alone, by its own rule; one that
//! cannot is skipped, saying why.
//!
//! Only in the core: `archive:projectCounts`, what Settings > Archive says each project holds, in one call.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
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
    access, ask_page, assert_can_at, in_workspace, is_admin, require_member, seen_member, visible_project_ids, Feature,
    Level, Place,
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

/// Pages archived with their parents come back together. Count the visible roots as Project Archive does.
fn top_pages(docs: &[Visible<Doc>]) -> usize {
    let ids: std::collections::HashSet<_> = docs.iter().map(|d| str_of(d.get(), "_id")).collect();
    docs.iter().filter(|d| !ids.contains(str_of(d.get(), "parentId"))).count()
}

/// Count the archive of each live project the viewer can see. Use the same permissions as the three
/// archive lists, without their display limits. Read only the fields needed to place and count each row.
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
    let ac = access(ctx, r, me.get());
    let mut out = vec![];
    for p in projects {
        let id = str_of(p.get(), "_id");
        let range = |table, index| -> AppResult<krnl_store::IndexRange> {
            Ok(Index::get(table, index)?.eq("workspaceId", workspace_id.as_str()).eq("projectId", id))
        };
        let perms = ac.perms(Some(id))?;
        let pages = if perms.docs >= Level::View {
            let docs = range(Table::Docs, "by_workspaceId_and_projectId")?;
            let fields =
                ["workspaceId", "projectId", "folderId", "parentId", "databaseRowId", "databaseTemplateId", "archived"];
            let archived = r.walk_projected(&docs, Order::Asc, &fields)?.filter(|d| {
                truthy(d.get("archived")) && !d.contains_key("databaseRowId") && !d.contains_key("databaseTemplateId")
            });
            let (rows, _) =
                ask_page(archived, &viewer, |d| ac.open(ac.list_place(d, None)?.folder_id.as_deref()), usize::MAX)?;
            top_pages(&rows)
        } else {
            0
        };
        let boards = if perms.boards >= Level::View {
            let boards = range(Table::Boards, "by_workspaceId_and_projectId_and_archived")?.eq("archived", true);
            let archived = r.walk_projected(&boards, Order::Asc, &["workspaceId", "projectId", "folderId"])?;
            ask_page(archived, &viewer, |b| ac.can(&Place::of(b), Feature::Boards, Level::View), usize::MAX)?.0.len()
        } else {
            0
        };
        let channels = if is_admin(me.get()) {
            let channels = range(Table::Channels, "by_workspaceId_and_projectId")?;
            let archived = r
                .walk_projected(&channels, Order::Asc, &["workspaceId", "folderId", "archivedAt"])?
                .filter(|c| truthy(c.get("archivedAt")));
            ask_page(archived, &viewer, |c| ac.open(c.get("folderId").and_then(Value::as_str)), usize::MAX)?.0.len()
        } else {
            0
        };
        if pages + boards + channels > 0 {
            out.push(p.map(|project| json!({ "projectId": project["_id"], "pages": pages, "boards": boards, "channels": channels })));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[cfg(test)]
mod counts_tests;
#[cfg(test)]
mod tests;
