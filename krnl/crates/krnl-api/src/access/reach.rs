//! What one member may reach, for the length of one call: each project's perms and the workspace's
//! folders are read once, however many things are checked (lib/access.ts:510-675). Every read and
//! write of a channel, issue, doc or board asks `at`, `can` or `assert_can_at`: the project's perms,
//! or nothing at all inside a folder that shuts the member out. Nothing checks folders another way.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};

use super::{
    being_deleted, folders_of, is_admin, lets_in, parties_of, perms_for, refuse, removed, text, truthy, workspace,
};
use super::{Feature, Folders, Level, Perms, Place, MAX_DEPTH, UNRESOLVED};
use crate::functions::is_deleted;
use crate::rpc::Ctx;

/// The folders that shut a member out (or, in a run, its starter), with everything below them.
#[derive(Debug)]
pub struct Closed {
    /// Every party is an owner or admin, so no folder is closed.
    pub all: bool,
    pub ids: HashSet<String>,
}

/// Which folders a member may open (`Access::open`), with everything it needs already read.
pub struct Opens {
    closed: Arc<Closed>,
    folders: Arc<Folders>,
}

impl Opens {
    pub fn open(&self, folder_id: Option<&str>) -> bool {
        let Some(fid) = folder_id.filter(|f| !f.is_empty()) else { return true };
        self.closed.all || (self.folders.get(fid).is_some() && !self.closed.ids.contains(fid))
    }
}

pub struct Access<'a> {
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    me: Doc,
    perms: RefCell<HashMap<String, Perms>>,
    closed: RefCell<Option<Arc<Closed>>>,
    /// What runs and inbox items name (`named`).
    named: RefCell<HashMap<String, Option<Doc>>>,
    /// The rows being deleted for good, when the caller knows them. Otherwise each check asks about its own row.
    going: Option<Arc<HashSet<String>>>,
}

#[derive(Clone, Copy)]
enum Source {
    Issue,
    Channel,
}

/// TS: lib/access.ts:520 `access(ctx, m)`.
pub fn access<'a>(ctx: &'a Ctx<'a>, r: &'a Read<'a>, m: &Doc) -> Access<'a> {
    let me = m.clone();
    let (perms, closed, named) = (RefCell::default(), RefCell::default(), RefCell::default());
    Access { ctx, r, me, perms, closed, named, going: None }
}

impl Access<'_> {
    pub fn me(&self) -> &Doc {
        &self.me
    }

    /// The same access, told every row that is being deleted for good (`deletions_under_way`), so a read of many
    /// things does not ask about each one. Never in a write, which can start a deletion after it was told.
    pub fn knowing(self, going: Arc<HashSet<String>>) -> Self {
        Access { going: Some(going), ..self }
    }

    /// Everything the member can do in a project (None: workspace-wide).
    pub fn perms(&self, project_id: Option<&str>) -> AppResult<Perms> {
        let k = project_id.unwrap_or_default().to_owned();
        if let Some(p) = self.perms.borrow().get(&k) {
            return Ok(*p);
        }
        let p = perms_for(self.ctx, self.r, &self.me, project_id)?;
        self.perms.borrow_mut().insert(k, p);
        Ok(p)
    }

    /// Every folder in the workspace, by id.
    pub fn folders(&self) -> AppResult<Arc<Folders>> {
        folders_of(self.ctx, self.r, workspace(&self.me))
    }

    /// TS: lib/access.ts:545
    pub fn closed(&self) -> AppResult<Arc<Closed>> {
        if let Some(c) = self.closed.borrow().as_ref() {
            return Ok(c.clone());
        }
        let mut parties = vec![Some(self.me.clone())];
        parties.extend(parties_of(self.ctx, self.r, &self.me)?);
        let mut ids = HashSet::new();
        let all = parties.iter().all(|x| x.as_ref().is_some_and(|x| is_admin(x) && !removed(x)));
        if !all {
            let folders = self.folders()?;
            for fid in folders.ids() {
                if parties.iter().any(|x| x.as_ref().is_none_or(|x| !lets_in(&folders, Some(fid), x))) {
                    ids.insert(fid.to_owned());
                }
            }
        }
        let c = Arc::new(Closed { all, ids });
        *self.closed.borrow_mut() = Some(c.clone());
        Ok(c)
    }

    /// Whether a folder (None: the project itself) lets this member in. One that cannot be found does not.
    pub fn open(&self, folder_id: Option<&str>) -> AppResult<bool> {
        let Some(fid) = folder_id.filter(|f| !f.is_empty()) else { return Ok(true) };
        let c = self.closed()?;
        if c.all {
            return Ok(true);
        }
        Ok(self.folders()?.get(fid).is_some() && !c.ids.contains(fid))
    }

    /// `open`, read once, for a check that cannot fail: a walk's policy.
    pub fn opens(&self) -> AppResult<Opens> {
        Ok(Opens { closed: self.closed()?, folders: self.folders()? })
    }

    /// The perms for one thing where it is filed: none at all inside a folder that shuts them out.
    pub fn at(&self, place: &Place) -> AppResult<Perms> {
        if self.open(place.folder_id.as_deref())? && !self.purging(place)? {
            self.perms(place.project_id.as_deref())
        } else {
            Ok(Perms::NONE)
        }
    }

    fn purging(&self, place: &Place) -> AppResult<bool> {
        match place.row_id.as_deref() {
            Some(id) => match &self.going {
                Some(going) => Ok(going.contains(id)),
                None => being_deleted(self.r, workspace(&self.me), id),
            },
            None => Ok(false),
        }
    }

    pub fn can(&self, place: &Place, feature: Feature, need: Level) -> AppResult<bool> {
        Ok(self.at(place)?.get(feature) >= need)
    }

    /// Where a doc is: a child page is filed wherever its top page is. A page whose top page cannot
    /// be found is UNRESOLVED, which counts as restricted. `known` saves reads for a list.
    /// TS: lib/access.ts:561
    pub fn doc_place(&self, doc: &Doc, known: Option<&HashMap<String, Doc>>) -> AppResult<Place> {
        Self::resolve_doc_place(self.r, doc, known)
    }

    /// TS: lib/access.ts:656 docPlace
    pub(crate) fn resolve_doc_place(r: &Read, doc: &Doc, known: Option<&HashMap<String, Doc>>) -> AppResult<Place> {
        Self::resolve_doc_place_with(
            doc,
            |table, id| {
                if table == Table::Docs {
                    if let Some(row) = known.and_then(|rows| rows.get(id)) {
                        return Ok(Some(row.clone()));
                    }
                    return Ok(r.page_head(id)?.map(|(page, _)| page));
                }
                Ok(r.get(table, id)?)
            },
            |id| being_deleted(r, text(doc, "workspaceId").unwrap_or_default(), id),
        )
    }

    pub(crate) fn resolve_doc_place_with(
        doc: &Doc,
        mut get: impl FnMut(Table, &str) -> AppResult<Option<Doc>>,
        mut is_pending_deletion: impl FnMut(&str) -> AppResult<bool>,
    ) -> AppResult<Place> {
        let mut top = doc.clone();
        let mut row_id = text(doc, "_id").map(str::to_owned);
        let mut depth = 0;
        while let Some(parent_id) = text(&top, "parentId").map(str::to_owned) {
            let parent = if depth < MAX_DEPTH { get(Table::Docs, &parent_id)? } else { None };
            let Some(parent) = parent else {
                return Ok(Place {
                    project_id: text(doc, "projectId").map(str::to_owned),
                    folder_id: Some(UNRESOLVED.into()),
                    row_id,
                });
            };
            if is_pending_deletion(&parent_id)? {
                row_id = Some(parent_id);
            }
            top = parent;
            depth += 1;
        }
        if truthy(&top, "databaseTemplateId") {
            // TS: lib/access.ts:664-669: a template page is filed where its database is.
            let template = get(Table::DatabaseTemplates, text(&top, "databaseTemplateId").unwrap_or_default())?;
            let database = match &template {
                Some(template) => get(Table::Databases, text(template, "databaseId").unwrap_or_default())?,
                None => None,
            };
            let placed = match (&template, &database) {
                (Some(template), Some(db)) => {
                    text(template, "pageId") == text(&top, "_id")
                        && !truthy(db, "archived")
                        && text(db, "workspaceId") == text(doc, "workspaceId")
                        // Not in TS: a page in another project cannot read past its database's (review-332).
                        && text(db, "projectId") == text(doc, "projectId")
                }
                _ => false,
            };
            let Some(database) = database.filter(|_| placed) else {
                return Err(AppError::app("not_found", "No such template page"));
            };
            return Ok(Place::of(&database));
        }
        if truthy(&top, "databaseRowId") {
            // A row's page is filed where its database is. TS: lib/access.ts:670
            let ws = text(doc, "workspaceId");
            let row = get(Table::DatabaseRows, text(&top, "databaseRowId").unwrap_or_default())?;
            let database = match &row {
                Some(row) => get(Table::Databases, text(row, "databaseId").unwrap_or_default())?,
                None => None,
            };
            let placed = match (&row, &database) {
                (Some(row), Some(db)) => {
                    !truthy(row, "archived")
                        && text(row, "pageId") == text(&top, "_id")
                        && !truthy(db, "archived")
                        && text(db, "workspaceId") == ws
                        // Not in TS: a page whose project is not its database's (a project move
                        // moves pages before databases, moveKnowledge.ts:154) is placed in neither,
                        // so a caller that checks only the page's project cannot read past the
                        // database's (review-332).
                        && text(db, "projectId") == text(doc, "projectId")
                }
                _ => false,
            };
            let Some(database) = database.filter(|_| placed) else {
                return Err(AppError::app("not_found", "No such row page"));
            };
            return Ok(Place::of(&database));
        }
        Ok(Place {
            project_id: text(doc, "projectId").map(str::to_owned),
            folder_id: text(&top, "folderId").map(str::to_owned),
            row_id,
        })
    }

    /// `doc_place` for a list: a page that cannot be placed is restricted, so the list skips it,
    /// while a direct read still fails. TS: lib/access.ts:562
    pub fn list_place(&self, doc: &Doc, known: Option<&HashMap<String, Doc>>) -> AppResult<Place> {
        match self.doc_place(doc, known) {
            Err(AppError::App { .. }) => Ok(Place {
                project_id: text(doc, "projectId").map(str::to_owned),
                folder_id: Some(UNRESOLVED.into()),
                row_id: text(doc, "_id").map(str::to_owned),
            }),
            other => other,
        }
    }

    /// A row that a run or an inbox item names, read once however many name it: of a page or a board, not what is
    /// written or drawn on it, and of an issue, a channel or a message, only its place.
    pub(crate) fn named(&self, table: Table, id: &str) -> AppResult<Option<Doc>> {
        if let Some(got) = self.named.borrow().get(id) {
            return Ok(got.clone());
        }
        let got = match table {
            Table::Issues | Table::Channels | Table::Messages => {
                let place = self.r.place(table, id)?;
                if place.is_none() {
                    self.r.await_row(table, workspace(&self.me));
                }
                place
            }
            Table::Docs => self.r.page_head(id)?.map(|(page, _)| page),
            Table::Boards => self.r.get_without(table, id, "board")?.map(|(board, _)| board),
            _ => self.r.get(table, id)?,
        };
        self.named.borrow_mut().insert(id.to_owned(), got.clone());
        Ok(got)
    }

    /// A run's issue or channel: None when it names none, Some(None) when it has gone.
    fn source(&self, run: &Doc, of: Source) -> AppResult<Option<Option<Doc>>> {
        let (field, table) = match of {
            Source::Issue => ("issueId", Table::Issues),
            Source::Channel => ("channelId", Table::Channels),
        };
        text(run, field).map(|id| self.named(table, id)).transpose()
    }

    /// Whether a run's source is still there and in a folder this member can open. A run whose issue
    /// or channel has been deleted fails closed for anyone a folder could shut out. TS: lib/access.ts:572
    pub fn run_folders_open(&self, run: &Doc) -> AppResult<bool> {
        if self.closed()?.all {
            return Ok(true);
        }
        for of in [Source::Issue, Source::Channel] {
            match self.source(run, of)? {
                None => {}
                Some(None) => return Ok(false),
                Some(Some(from)) => {
                    if !self.open(text(&from, "folderId"))? {
                        return Ok(false);
                    }
                }
            }
        }
        Ok(true)
    }

    /// Whether this member may see a run: agents access to its project and to the projects its issue
    /// and channel are in, its sources open to them, and both theirs to see. TS: lib/access.ts:627
    pub fn run_visible(&self, run: &Doc) -> AppResult<bool> {
        let Some(chain) = run_lineage(self.r, run)? else { return Ok(false) };
        for part in &chain {
            if !self.run_source_visible(part)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn run_source_visible(&self, run: &Doc) -> AppResult<bool> {
        // Its own project first, which settles most refusals without reading where the run came from.
        if let Some(p) = text(run, "projectId") {
            if !self.can(&Place::project(Some(p)), Feature::Agents, Level::View)? {
                return Ok(false);
            }
        }
        let issue = self.source(run, Source::Issue)?.flatten();
        let channel = self.source(run, Source::Channel)?.flatten();
        // Its prompt quotes the issue it is about (kob-513) and the message that asked for it (kob-490).
        // TS: lib/access.ts:632-633
        for (from, feature) in [(&issue, Feature::Issues), (&channel, Feature::Chat)] {
            if let Some(from) = from {
                if !self.can(&Place::of(from), feature, Level::View)? {
                    return Ok(false);
                }
            }
        }
        let mut projects: Vec<&str> = Vec::new();
        for p in [
            text(run, "projectId"),
            issue.as_ref().and_then(|i| text(i, "projectId")),
            channel.as_ref().and_then(|c| text(c, "projectId")),
        ]
        .into_iter()
        .flatten()
        {
            if !projects.contains(&p) {
                projects.push(p);
            }
        }
        let projects: Vec<Option<&str>> =
            if projects.is_empty() { vec![None] } else { projects.into_iter().map(Some).collect() };
        for p in projects {
            if !self.can(&Place::project(p), Feature::Agents, Level::View)? {
                return Ok(false);
            }
        }
        self.run_folders_open(run)
    }

    /// Whether an inbox item still points at something this member can see now: each thing it names,
    /// in its own feature and folder. A thing that cannot be found fails closed. TS: lib/access.ts:595
    pub fn sees_notice(&self, n: &Doc) -> AppResult<bool> {
        if super::cloud_guest(self.r, &self.me)?
            && !["issueId", "channelId", "messageId", "docId", "runId", "boardId"]
                .iter()
                .any(|key| text(n, key).is_some())
            && n.get("issueIds").and_then(|v| v.as_array()).is_none_or(|ids| ids.is_empty())
        {
            return Ok(false);
        }
        let listed = n.get("issueIds").and_then(|v| v.as_array()).into_iter().flatten().filter_map(|v| v.as_str());
        for i in text(n, "issueId").into_iter().chain(listed) {
            let Some(issue) = self.named(Table::Issues, i)? else { return Ok(false) };
            if !self.can(&Place::of(&issue), Feature::Issues, Level::View)? {
                return Ok(false);
            }
        }
        let mut channel_id = n.get("channelId").and_then(|v| v.as_str()).map(str::to_owned);
        // A deleted message takes its inbox items with it: their previews quote it.
        if let Some(mid) = text(n, "messageId") {
            let Some(m) = self.named(Table::Messages, mid)? else { return Ok(false) };
            if is_deleted(&m) {
                return Ok(false);
            }
            if channel_id.is_none() {
                channel_id = m.get("channelId").and_then(|v| v.as_str()).map(str::to_owned);
            }
        }
        if let Some(cid) = channel_id.filter(|c| !c.is_empty()) {
            let Some(c) = self.named(Table::Channels, &cid)? else { return Ok(false) };
            if truthy(&c, "archivedAt") || !self.can(&Place::of(&c), Feature::Chat, Level::View)? {
                return Ok(false);
            }
        }
        if let Some(did) = text(n, "docId") {
            let place = match self.named(Table::Docs, did)? {
                Some(d) => self.doc_place(&d, None).ok(),
                None => None,
            };
            match place {
                Some(place) if self.can(&place, Feature::Docs, Level::View)? => {}
                _ => return Ok(false),
            }
        }
        if let Some(rid) = text(n, "runId") {
            let Some(run) = self.r.get(Table::Runs, rid)? else { return Ok(false) };
            if !self.run_visible(&run)? {
                return Ok(false);
            }
        }
        if let Some(bid) = text(n, "boardId") {
            let Some(board) = self.named(Table::Boards, bid)? else { return Ok(false) };
            if truthy(&board, "archived") || !self.can(&Place::of(&board), Feature::Boards, Level::View)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// The member's perms for one thing where it is filed. TS: lib/access.ts:634
pub fn perms_at(ctx: &Ctx, r: &Read, m: &Doc, place: &Place) -> AppResult<Perms> {
    access(ctx, r, m).at(place)
}

/// `assert_can` for one thing where it is filed. Inside a folder that shuts them out, it is not
/// there at all. TS: lib/access.ts:639
pub fn assert_can_at(
    ctx: &Ctx,
    r: &Read,
    m: &Doc,
    place: &Place,
    feature: Feature,
    need: Level,
    noun: &str,
) -> AppResult<()> {
    let ac = access(ctx, r, m);
    if !ac.open(place.folder_id.as_deref())? || ac.purging(place)? {
        return Err(AppError::app("not_found", format!("No such {noun}")));
    }
    if ac.perms(place.project_id.as_deref())?.get(feature) < need {
        return refuse(r, m, feature, need);
    }
    Ok(())
}

/// A hand-off carries all its ancestor runs' restrictions. TS: hub/convex/lib/access.ts:693
pub(crate) fn run_lineage(r: &Read, run: &Doc) -> AppResult<Option<Vec<Doc>>> {
    let mut chain = vec![run.clone()];
    let mut current = run.clone();
    while let Some(parent_id) = text(&current, "parentRunId") {
        let Some(parent) = r.get(Table::Runs, parent_id)? else { return Ok(None) };
        if parent.get("workspaceId") != current.get("workspaceId") || chain.len() == 4 {
            return Ok(None);
        }
        chain.push(parent.clone());
        current = parent;
    }
    Ok(Some(chain))
}
