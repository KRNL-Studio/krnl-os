//! Who a member may see in the workspace's directory (lib/directory.ts). A guest came in for a
//! project, so they see only the people who can reach a project they are in and the agents let into
//! one; everyone else sees the whole workspace.

use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::json;

use super::{
    current_members, id, kind, member_of, perms_for, take, text, unique, visible_project_ids, Perms, Projects,
};
use crate::rpc::Ctx;

/// Projects a guest's directory is drawn from, at most this many.
const GUEST_PROJECTS: usize = 20;

fn reaches(ctx: &Ctx, r: &Read, m: &Doc, project_id: &str) -> AppResult<bool> {
    Ok(perms_for(ctx, r, m, Some(project_id))?.any())
}

/// Whether an agent was let into this project by name, and can still do something there. For a
/// guest a workspace-wide grant does not count: every device's agent holds one (KOB-24).
/// TS: lib/directory.ts:21
pub fn agent_in_project(ctx: &Ctx, r: &Read, agent: &Doc, project_id: &str) -> AppResult<bool> {
    let scoped = unique(r, Table::Grants, &[("memberId", json!(id(agent))), ("projectId", json!(project_id))])?;
    let Some(scoped) = scoped else { return Ok(false) };
    Ok(Perms::of(&scoped["perms"])?.any() && reaches(ctx, r, agent, project_id)?)
}

/// Whether `m` may be shown to a guest who sees these projects. TS: lib/directory.ts:30
pub fn in_guest_projects(ctx: &Ctx, r: &Read, m: &Doc, projects: &[String]) -> AppResult<bool> {
    for p in projects {
        let shown = if kind(m) == "agent" { agent_in_project(ctx, r, m, p)? } else { reaches(ctx, r, m, p)? };
        if shown {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The members a guest may see: themself, and whoever `in_guest_projects` lets through.
pub struct Directory {
    me: String,
    projects: Vec<String>,
}

impl Directory {
    pub fn sees(&self, ctx: &Ctx, r: &Read, m: &Doc) -> AppResult<bool> {
        Ok(id(m) == self.me || in_guest_projects(ctx, r, m, &self.projects)?)
    }
}

/// Who a member may see in the directory. None is everyone. TS: lib/directory.ts:44
pub fn directory_of(ctx: &Ctx, r: &Read, me: &Doc) -> AppResult<Option<Directory>> {
    if text(me, "role") != Some("guest") {
        return Ok(None);
    }
    // A guest who still holds workspace-wide access sees every project, as a member would.
    let Projects::Only(mine) = visible_project_ids(ctx, r, me)? else { return Ok(None) };
    Ok(Some(Directory { me: id(me).to_owned(), projects: mine.into_iter().take(GUEST_PROJECTS).collect() }))
}

/// The users whose presence the caller may hear in a workspace they are a guest of: themself and the
/// people of their projects. None is everyone.
pub(crate) fn peers_of(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Option<Vec<String>>> {
    let Some(me) = member_of(ctx, r, workspace_id)? else { return Ok(Some(Vec::new())) };
    let Some(directory) = directory_of(ctx, r, &me)? else { return Ok(None) };
    let mut out = Vec::new();
    for m in take(current_members(r, workspace_id, "human", false)?, 500, |_| true) {
        if directory.sees(ctx, r, &m)? {
            out.extend(text(&m, "userId").map(str::to_owned));
        }
    }
    Ok(Some(out))
}
