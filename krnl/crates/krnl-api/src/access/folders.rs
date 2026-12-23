//! Where something lives: its project, and the folder it is filed in (lib/access.ts:404-508). A
//! folder with no `restrictedTo` lets in everyone who can see its project; one with a list lets in
//! only those members (owners and admins always). A member sees into a folder only when every folder
//! on the way up lets them in, so a restriction covers everything below it.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde_json::Value;

use super::{device_for, id, is_admin, kind, once, own_perms, removed, take, text, Access, Feature, Level, Perms};
use crate::rpc::Ctx;

pub const MAX_DEPTH: usize = 32;
/// Read at most this many folders per workspace; any beyond count as restricted.
pub const FOLDER_LIMIT: usize = 2000;
/// Where a doc's top page could not be found. No folder has this id, so it counts as restricted.
pub const UNRESOLVED: &str = "unresolved";

/// Where something is filed: a row's `projectId` and `folderId`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Place {
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub row_id: Option<String>,
}

impl Place {
    /// A row's own place, as today's backend passes the row itself.
    pub fn of(row: &Doc) -> Place {
        Place {
            project_id: text(row, "projectId").map(str::to_owned),
            folder_id: text(row, "folderId").map(str::to_owned),
            row_id: text(row, "_id").map(str::to_owned),
        }
    }

    pub fn project(project_id: Option<&str>) -> Place {
        Place { project_id: project_id.map(str::to_owned), ..Place::default() }
    }
}

/// Who a folder lets in before project access: everyone, or the members every restriction names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Audience {
    All,
    Only(HashSet<String>),
}

/// Every folder in a workspace, in the order they were read (as TS's `Map` keeps them), and whether
/// there were more than could be read.
#[derive(Debug, Default)]
pub struct Folders {
    rows: Vec<Doc>,
    at: HashMap<String, usize>,
    pub truncated: bool,
}

impl Folders {
    pub fn new(rows: Vec<Doc>, truncated: bool) -> Folders {
        let at = rows.iter().enumerate().map(|(i, f)| (id(f).to_owned(), i)).collect();
        Folders { rows, at, truncated }
    }

    pub fn get(&self, folder_id: &str) -> Option<&Doc> {
        self.at.get(folder_id).map(|i| &self.rows[*i])
    }

    /// Each folder, in the order they were read.
    pub fn iter(&self) -> impl Iterator<Item = &Doc> {
        self.rows.iter()
    }

    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.rows.iter().map(id)
    }
}

/// Who a folder lets in, before project access. A folder (or a parent) that cannot be found lets in
/// nobody but owners and admins. TS: lib/access.ts:434
pub fn audience_of(folders: &Folders, folder_id: Option<&str>) -> Audience {
    let mut out = Audience::All;
    let mut at = folder_id.filter(|f| !f.is_empty());
    let mut depth = 0;
    while let Some(fid) = at {
        let Some(f) = folders.get(fid).filter(|_| depth < MAX_DEPTH) else { return Audience::Only(HashSet::new()) };
        if let Some(list) = f.get("restrictedTo").and_then(Value::as_array) {
            let named: HashSet<String> = list.iter().filter_map(Value::as_str).map(str::to_owned).collect();
            out = match out {
                Audience::All => Audience::Only(named),
                Audience::Only(was) => Audience::Only(was.intersection(&named).cloned().collect()),
            };
        }
        at = text(f, "parentId");
        depth += 1;
    }
    out
}

/// Some folder in both trees lets in different people in `after` than in `before`. TS: lib/access.ts:454
pub fn audience_changes(before: &Folders, after: &Folders) -> bool {
    after.ids().any(|fid| before.get(fid).is_some() && audience_of(before, Some(fid)) != audience_of(after, Some(fid)))
}

/// Whether a folder lets this member in, by its lists alone (no runs, no project access).
pub fn lets_in(folders: &Folders, folder_id: Option<&str>, m: &Doc) -> bool {
    let Some(fid) = folder_id.filter(|f| !f.is_empty()) else { return true };
    if is_admin(m) {
        return true;
    }
    match audience_of(folders, Some(fid)) {
        Audience::All => true,
        Audience::Only(who) => who.contains(id(m)),
    }
}

/// Whether a folder's lists let a member in, and for an agent its device owner too (no device or
/// owner: not let in). Runs are not counted: this is for handing an agent work. TS: lib/access.ts:468
pub fn lets(ctx: &Ctx, r: &Read, folders: &Folders, folder_id: Option<&str>, m: &Doc) -> AppResult<bool> {
    if folder_id.is_none_or(str::is_empty) {
        return Ok(true);
    }
    if !lets_in(folders, folder_id, m) {
        return Ok(false);
    }
    if kind(m) != "agent" {
        return Ok(true);
    }
    Ok(device_for(ctx, r, m)?.is_some_and(|d| lets_in(folders, folder_id, &d.owner)))
}

/// Whether a member could see a place on their own: its folders' lists and their project access,
/// with no runs counted. `feature` None asks for any access to the project. TS: lib/access.ts:478
pub fn sees_own(r: &Read, folders: &Folders, m: &Doc, place: &Place, feature: Option<Feature>) -> AppResult<bool> {
    if removed(m) || !lets_in(folders, place.folder_id.as_deref(), m) {
        return Ok(false);
    }
    let p = own_perms(r, m, place.project_id.as_deref())?;
    Ok(match feature {
        Some(f) => p.get(f) >= Level::View,
        None => p.any(),
    })
}

/// Every folder in a workspace, read once per call. TS: lib/access.ts:485
pub fn folders_of(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Arc<Folders>> {
    once(&ctx.memo.folders, workspace_id.to_owned(), || {
        let range =
            Index::get(Table::Folders, "by_workspaceId_and_projectId_and_order")?.eq("workspaceId", workspace_id);
        let rows = take(r.walk(&range, Order::Asc, None)?, FOLDER_LIMIT, |_| true);
        let truncated = rows.len() == FOLDER_LIMIT;
        Ok(Arc::new(Folders::new(rows, truncated)))
    })
}

/// `now` lets in someone `was` did not. TS: lib/access.ts:496
pub fn wider(was: &Audience, now: &Audience) -> bool {
    match (was, now) {
        (Audience::All, _) => false,
        (_, Audience::All) => true,
        (Audience::Only(was), Audience::Only(now)) => now.iter().any(|x| !was.contains(x)),
    }
}

/// Moving something from one folder to another shows it to someone who could not see it before.
pub fn widens(folders: &Folders, from: Option<&str>, to: Option<&str>) -> bool {
    wider(&audience_of(folders, from), &audience_of(folders, to))
}

/// "Marketing / Campaigns": a folder's name with its parents'. TS: lib/access.ts:507
pub fn folder_path(folders: &Folders, folder_id: Option<&str>) -> Option<String> {
    let mut names: Vec<&str> = Vec::new();
    let mut f = folder_id.filter(|f| !f.is_empty()).and_then(|fid| folders.get(fid));
    while let Some(folder) = f.filter(|_| names.len() < MAX_DEPTH) {
        names.insert(0, text(folder, "name").unwrap_or_default());
        f = text(folder, "parentId").and_then(|p| folders.get(p));
    }
    Some(names.join(" / ")).filter(|p| !p.is_empty())
}

/// Whether perms show a project at all: anything but agents. TS: folders.ts:59 `seesProject`
pub fn sees_project(p: &Perms) -> bool {
    [Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards].iter().any(|f| p.get(*f) != Level::None)
}

/// A folder the member can see, in `project_id` when one is named, or `not_found`. It lives here,
/// beside the access it checks, for every module that files things in folders. TS: folders.ts:68
pub fn visible_folder(ac: &Access, folder_id: &str, project_id: Option<&str>) -> AppResult<Doc> {
    let folders = ac.folders()?;
    if let Some(f) = folders.get(folder_id) {
        let in_project = project_id.is_none_or(|p| text(f, "projectId") == Some(p));
        if in_project && ac.open(Some(id(f)))? && sees_project(&ac.perms(text(f, "projectId"))?) {
            return Ok(f.clone());
        }
    }
    Err(AppError::app("not_found", "No such folder"))
}
