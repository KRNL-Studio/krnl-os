//! hub/convex/archive.ts: archiving and restoring several things at once (KOB-146): pages, boards, channels
//! and projects, from a list or an archive view. Each goes as it would alone, by its own rule; one that
//! cannot is skipped, saying why.
//!
//! Only in the core: `archive:projectCounts`, what Settings > Archive says each project holds, in one call.

use std::collections::{HashMap, HashSet};

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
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
    access, assert_can_at, in_workspace, is_admin, require_member, seen_member, visible_project_ids, Access, Feature,
    Level, Place, MAX_DEPTH,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("archive:setMany", Run::Mutation(set_many)),
    ("archive:projectCounts", Run::Query(project_counts)),
    ("archive:projectItems", Run::Query(project_items)),
];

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
            assert_can_at(ctx, w, me, &Place::of(&board), Feature::Boards, Level::Edit, "canvas")?;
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

// The board and channel lists show up to 200 items. At this point the UI says "200+".
const CAP: usize = 200;

const PAGE_FIELDS: &[&str] =
    &["workspaceId", "projectId", "folderId", "parentId", "databaseRowId", "databaseTemplateId", "archived"];

fn parent_id(d: &Doc) -> Option<&str> {
    d.get("parentId").and_then(Value::as_str).filter(|id| !id.is_empty())
}

struct Archive<'a> {
    r: &'a Read<'a>,
    viewer: &'a Viewer,
    ac: &'a Access<'a>,
    workspace: &'a str,
    project: &'a str,
}

impl Archive<'_> {
    fn range(&self, table: Table, index: &str) -> AppResult<IndexRange> {
        Ok(Index::get(table, index)?.eq("workspaceId", self.workspace).eq("projectId", self.project))
    }

    // Use a key cursor after every batch, including when every row was hidden.
    fn visit(
        &self,
        range: &IndexRange,
        order: Order,
        fields: &[&str],
        allowed: impl Fn(&Doc) -> AppResult<bool>,
        mut show: impl FnMut(Visible<Doc>),
    ) -> AppResult<usize> {
        let mut n = 0;
        let mut after = None;
        while n < CAP {
            let batch = self.r.walk_projected_batch(range, order, fields, after.as_ref(), CAP - n)?;
            let rows: Vec<_> = batch.visible_rows(self.viewer, &in_workspace).collect();
            let Some(last) = rows.last() else { break };
            after = Some(range.index().cursor(last.get()));
            for row in rows {
                if allowed(row.get())? {
                    show(row);
                    n += 1;
                }
            }
        }
        Ok(n)
    }

    // A visible child inherits its parent's folder. If the parent is an ordinary archived page
    // in this project, the same archive will show it and restore the child with it.
    fn covered(&self, parent: &Doc) -> bool {
        str_of(parent, "workspaceId") == self.workspace
            && str_of(parent, "projectId") == self.project
            && parent.get("archived") == Some(&Value::Bool(true))
            && !parent.contains_key("databaseRowId")
            && !parent.contains_key("databaseTemplateId")
    }

    fn pages(&self, detail: bool, mut show: impl FnMut(Visible<Doc>)) -> AppResult<usize> {
        // List newest first. Count top pages first, then group siblings so we can skip a whole family.
        let (index, order) = if detail {
            ("by_workspaceId_and_projectId_and_archived", Order::Desc)
        } else {
            ("by_workspaceId_and_projectId_and_archived_and_parentId", Order::Asc)
        };
        let base = self.range(Table::Docs, index)?.eq("archived", true);
        let mut range = base.clone();
        let mut fields = PAGE_FIELDS.to_vec();
        if detail {
            fields.extend(["title", "updatedAt", "createdBy"]);
        }
        let mut after = None;
        let mut n = 0;
        while n < CAP {
            let batch = self.r.walk_projected_batch(&range, order, &fields, after.as_ref(), CAP - n)?;
            let rows: Vec<_> = batch.visible_rows(self.viewer, &in_workspace).collect();
            let Some(last) = rows.last() else { break };
            let parents = self.parents(&rows)?;
            let covered = |d: &Doc| parent_id(d).and_then(|id| parents.get(id)).is_some_and(|p| self.covered(p));
            if !detail && covered(last.get()) {
                range = base.clone().gt("parentId", last.get()["parentId"].clone());
                after = None;
            } else {
                after = Some(range.index().cursor(last.get()));
            }
            for row in rows {
                let d = row.get();
                if !d.contains_key("databaseRowId")
                    && !d.contains_key("databaseTemplateId")
                    && !covered(d)
                    && self.ac.open(self.ac.list_place(d, Some(&parents))?.folder_id.as_deref())?
                {
                    show(row);
                    n += 1;
                }
            }
        }
        Ok(n)
    }

    // Load each level together, keeping only the placement fields for this batch.
    fn parents(&self, rows: &[Visible<Doc>]) -> AppResult<HashMap<String, Doc>> {
        let mut parents = HashMap::new();
        let mut ids: HashSet<_> = rows.iter().filter_map(|row| parent_id(row.get()).map(str::to_owned)).collect();
        for depth in 0..MAX_DEPTH {
            if ids.is_empty() {
                break;
            }
            let keys: Vec<_> = ids.drain().map(Value::String).collect();
            let level =
                self.r.get_by_ids_projected(Table::Docs, &keys, ("workspaceId", self.workspace), PAGE_FIELDS)?;
            for page in level {
                if depth > 0 || !self.covered(&page) {
                    if let Some(id) = parent_id(&page) {
                        ids.insert(id.to_owned());
                    }
                }
                parents.insert(str_of(&page, "_id").to_owned(), page);
            }
            ids.retain(|id| !parents.contains_key(id));
        }
        Ok(parents)
    }

    fn boards(&self) -> AppResult<usize> {
        let range = self.range(Table::Boards, "by_workspaceId_and_projectId_and_archived")?.eq("archived", true);
        self.visit(
            &range,
            Order::Asc,
            &["workspaceId", "projectId", "folderId", "archived"],
            |b| self.ac.can(&Place::of(b), Feature::Boards, Level::View),
            |_| {},
        )
    }

    fn channels(&self, show: impl FnMut(Visible<Doc>)) -> AppResult<usize> {
        let range =
            self.range(Table::Channels, "by_workspaceId_and_projectId_and_archivedAt")?.gt("archivedAt", Value::Null);
        self.visit(
            &range,
            Order::Desc,
            &["workspaceId", "projectId", "folderId", "archivedAt", "name"],
            |c| Ok(truthy(c.get("archivedAt")) && self.ac.open(c.get("folderId").and_then(Value::as_str))?),
            show,
        )
    }
}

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
    let projects = r.scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?;
    let mut out = vec![];
    for p in projects.visible_rows(&viewer, &listed) {
        let id = str_of(p.get(), "_id");
        let ac = access(ctx, r, me.get());
        let perms = ac.perms(Some(id))?;
        let archive = Archive { r, viewer: &viewer, ac: &ac, workspace: &workspace_id, project: id };
        let pages = if perms.docs >= Level::View { archive.pages(false, |_| {})? } else { 0 };
        let boards = if perms.boards >= Level::View { archive.boards()? } else { 0 };
        let channels = if is_admin(me.get()) { archive.channels(|_| {})? } else { 0 };
        if pages + boards + channels > 0 {
            out.push(p.map(|project| {
                json!({
                    "projectId": project["_id"], "name": project["name"], "color": project.get("color"),
                    "pages": pages, "boards": boards, "channels": channels, "cap": CAP
                })
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    workspace_id: String,
    project_id: String,
}

// Use the same ranges and permission checks for the links as for their counts.
fn project_items(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { workspace_id, project_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(Visible::empty()) };
    if !visible_project_ids(ctx, r, me.get())?.has(&project_id) {
        return Ok(Visible::empty());
    }
    let ac = access(ctx, r, me.get());
    let perms = ac.perms(Some(&project_id))?;
    let archive = Archive { r, viewer: &viewer, ac: &ac, workspace: &workspace_id, project: &project_id };
    let mut pages = vec![];
    let mut channels = vec![];
    if perms.docs >= Level::View {
        archive.pages(true, |row| {
            pages.push(row.map(|d| {
                json!({
                    "_id": d["_id"], "title": d.get("title"), "updatedAt": d["updatedAt"], "createdBy": d["createdBy"]
                })
            }))
        })?;
    }
    if is_admin(me.get()) {
        archive.channels(|row| {
            channels.push(row.map(|c| {
                json!({
                    "_id": c["_id"], "projectId": project_id, "name": c["name"], "archivedAt": c["archivedAt"]
                })
            }))
        })?;
    }
    Ok(Visible::from_rows(pages).flatten().zip(Visible::from_rows(channels).flatten()).map(|(docs, channels)|
        json!({ "docs": docs, "canEdit": perms.docs >= Level::Edit, "channels": channels, "hasBoards": perms.boards >= Level::View })))
}

#[cfg(test)]
mod counts_tests;
#[cfg(test)]
mod tests;
