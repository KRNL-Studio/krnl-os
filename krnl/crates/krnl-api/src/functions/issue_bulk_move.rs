//! Moving issues to another project (issueBulk.ts:417-613, KOB-52). Each issue takes the project's next number, and
//! its old key keeps finding it through issueMoves (agent_api/names.rs issue_at). Owners and admins move issues
//! anywhere they can edit; anyone else only where nobody new would see them.
//!

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::{names::decide, Verified};
use super::args::{args, id_arg, optional};
use super::claims::assert_may_move;
use super::github_store::take;
use super::issue_bulk::{ids_of, reason, Skip};
use super::issues::{add_activity, assert_may_leave_family, leave_family, next_rank, valid_assignee};
use super::js::js_number;
use super::work_queue_state::queue_holds;
use super::{fields, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, current_members, folders_of, is_admin, lasting_perms, lets, require_member, visible_folder,
    Feature, Level, Perms, Place,
};
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions = &[("issueBulk:move", Run::Mutation(move_))];

/// The most issues one move takes in a call. Each is a dozen reads and writes, so the screens send a bigger move a
/// hundred at a time.
// TS: hub/shared/bulk.ts:10
pub(crate) const MOVE_MAX: usize = 100;

/// The most members, people and agents together, whose access a move compares. A workspace bigger than this moves
/// issues across projects only through an owner or admin.
// TS: hub/convex/issueBulk.ts:420
const VIEWERS_READ: usize = 500;

/// The most GitHub links one move takes with its issues. TS: hub/convex/issueBulk.ts:458
const LINKS_MOVED: usize = 1000;

// TS: hub/convex/issueBulk.ts:455
const WIDER: &str = "More people would see it there, which only an owner or admin can allow. Ask an admin.";

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// Who can see issues filed at a place, for each place one move compares, from one read of the members: by their
/// lasting access, with no run counted, since a run narrows an agent only while it lasts and a moved issue stays
/// moved. A place is None when there are more members than a move compares, or folders than can be read.
// TS: hub/convex/issueBulk.ts:425 (audiences)
struct Audiences {
    workspace_id: String,
    everyone: Option<Option<Rc<Vec<Doc>>>>,
    perms: HashMap<String, Perms>,
    places: HashMap<String, Option<Rc<HashSet<String>>>>,
}

impl Audiences {
    fn new(workspace_id: &str) -> Audiences {
        Audiences {
            workspace_id: workspace_id.to_owned(),
            everyone: None,
            perms: HashMap::new(),
            places: HashMap::new(),
        }
    }

    fn members(&mut self, r: &Read) -> AppResult<Option<Rc<Vec<Doc>>>> {
        if self.everyone.is_none() {
            let mut out: Vec<Doc> = Vec::new();
            for kind in ["human", "agent"] {
                let n = VIEWERS_READ + 1 - out.len();
                out.extend(decide(current_members(r, &self.workspace_id, kind, false)?, n));
            }
            self.everyone = Some(if out.len() > VIEWERS_READ { None } else { Some(Rc::new(out)) });
        }
        Ok(self.everyone.clone().flatten())
    }

    fn at(
        &mut self,
        ctx: &Ctx,
        r: &Read,
        project_id: &str,
        folder_id: Option<&str>,
    ) -> AppResult<Option<Rc<HashSet<String>>>> {
        let key = format!("{project_id}/{}", folder_id.unwrap_or_default());
        if let Some(known) = self.places.get(&key) {
            return Ok(known.clone());
        }
        let all = self.members(r)?;
        let folders = folders_of(ctx, r, &self.workspace_id)?;
        let seen = match all {
            Some(all) if !folders.truncated => {
                let mut out = HashSet::new();
                for m in all.iter() {
                    let perms_key = format!("{}/{project_id}", id(m));
                    if !self.perms.contains_key(&perms_key) {
                        self.perms.insert(perms_key.clone(), lasting_perms(ctx, r, m, project_id)?);
                    }
                    if self.perms[&perms_key].issues >= Level::View && lets(ctx, r, &folders, folder_id, m)? {
                        out.insert(id(m).to_owned());
                    }
                }
                Some(Rc::new(out))
            }
            _ => None,
        };
        self.places.insert(key, seen.clone());
        Ok(seen)
    }
}

/// The issue, if `me` may move it to `folder_id` in `project`; otherwise the reason it stays, as a refusal.
// TS: hub/convex/issueBulk.ts:461 (movable)
fn movable(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue_id: &str,
    project: &Doc,
    folder_id: Option<&str>,
    audience: &mut Audiences,
) -> AppResult<Doc> {
    let issue = w.get(Table::Issues, issue_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
    let Some(issue) = issue else { return Err(fail("not_found", "No such issue")) };
    assert_can_at(ctx, w, me, &Place::of(&issue), Feature::Issues, Level::Edit, "issue")?;
    if str_of(&issue, "projectId") == id(project) {
        return Err(fail("bad_request", format!("it is in {} already", str_of(project, "name"))));
    }
    if queue_holds(w, &issue)? {
        return Err(fail("conflict", "it is part of open Work queue jobs"));
    }
    if w.first(Table::Pins, &[("issueId", json!(issue_id))])?.is_some() {
        return Err(fail("bad_request", "it was pinned on a site, which stays in its project"));
    }
    if !is_admin(me) {
        let here = audience.at(ctx, w, str_of(&issue, "projectId"), issue.get("folderId").and_then(Value::as_str))?;
        let wanted = audience.at(ctx, w, id(project), folder_id)?;
        // Its own code: the person may edit it, so the reason can be said in full.
        let wider = match (here, wanted) {
            (Some(here), Some(wanted)) => wanted.iter().any(|m| !here.contains(m)),
            _ => true,
        };
        if wider {
            return Err(fail("wider", WIDER));
        }
    }
    assert_may_leave_family(ctx, w, me, &issue)?;
    Ok(issue)
}

struct PlannedMove {
    issue: Doc,
    unassigned: Option<String>,
}

/// Moves one issue to `folder_id` in `project_id`, once `movable` has said it may go. It takes the project's next
/// number, and its old key keeps finding it. Its activity, description history and files go with it, and so do its
/// GitHub links where that project is connected to their repository (`repo_ids`). An assignee who cannot see it there
/// is taken off.
// TS: hub/convex/issueBulk.ts:490-552 (moveIssue)
fn move_issue(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    plan: &PlannedMove,
    project_id: &str,
    folder_id: Option<&str>,
    repo_ids: &[f64],
) -> AppResult<String> {
    let PlannedMove { issue, unassigned } = plan;
    let project = w.get(Table::Projects, project_id)?.expect("the project a move goes to is there");
    let from = w.get(Table::Projects, str_of(issue, "projectId"))?.expect("the project an issue is in is there");
    let (number, mut assignment) = if w.sync_capture_device_v2()?.is_some() {
        let (number, assignment) = w.allocate_issue_number(id(&project))?;
        (number as f64, assignment)
    } else {
        (project.get("nextIssueNumber").and_then(Value::as_f64).unwrap_or(0.0), Doc::new())
    };
    // Sub-issues belong to their parent's project, so a move to another one takes it out of its family.
    let current = w.get(Table::Issues, id(issue))?.expect("the moving issue still exists");
    leave_family(ctx, w, &current, me, &format!("moved to {}", str_of(&project, "name")))?;
    w.patch(Table::Projects, id(&project), fields(json!({ "nextIssueNumber": js_number(number + 1.0) })))?;
    let assignee_id = if unassigned.is_none() { issue.get("assigneeId").and_then(Value::as_str) } else { None };
    let old_number = issue.get("number").cloned().unwrap_or(Value::Null);
    let old_number_text = number_text(&old_number);
    let mut moved = fields(json!({
        "workspaceId": str_of(issue, "workspaceId"),
        "projectId": id(&from),
        "number": old_number,
        "issueId": id(issue),
        "key": format!("{}-{old_number_text}", str_of(&from, "key").to_uppercase()),
    }));
    if let Some(previous) = issue.get(krnl_store::ISSUE_NUMBER_ASSIGNMENT).filter(|_| !assignment.is_empty()) {
        moved.insert(krnl_store::ISSUE_NUMBER_ASSIGNMENT.into(), previous.clone());
    }
    w.insert(Table::IssueMoves, moved)?;
    let key = format!("{}-{}", str_of(&project, "key"), number_text(&js_number(number)));
    let rank = next_rank(w, id(&project), str_of(issue, "status"))?;
    if !assignment.is_empty() {
        assignment.insert(krnl_store::ISSUE_NUMBER_ISSUED.into(), Value::Null);
    }
    assignment.extend(fields(json!({
        "projectId": id(&project),
        "number": js_number(number),
        "folderId": folder_id,
        "rank": js_number(rank),
        "assigneeId": assignee_id,
    })));
    if unassigned.is_some() {
        assignment.insert("claim".into(), Value::Null);
    }
    w.patch(Table::Issues, id(issue), assignment)?;
    // A pull request's link goes with it where the new project is connected to that repository (`repo_ids`), so its
    // releases count the issue. Elsewhere the link stays with the connection that made it, which keeps it up to date
    // (github.ts). `move_many_for` has counted them.
    // TS: hub/convex/issueBulk.ts:534-541
    for repo_id in repo_ids {
        for link in take(w, &links_of(id(issue), *repo_id)?, Order::Asc, usize::MAX)? {
            w.patch(Table::GithubLinks, id(&link), fields(json!({ "projectId": id(&project) })))?;
        }
    }
    add_activity(
        w,
        id(issue),
        id(me),
        "change",
        &format!("moved it from {}-{old_number_text} to {key}", str_of(&from, "key")),
    )?;
    if let Some(who) = unassigned {
        add_activity(
            w,
            id(issue),
            id(me),
            "change",
            &format!("unassigned {who}, who cannot see it in {}", str_of(&project, "name")),
        )?;
    }
    Ok(key)
}

/// An issue's GitHub links to one repository. TS: `by_issueId_and_repoId`, as issueBulk.ts:539 and :597 ask it
fn links_of(issue_id: &str, repo_id: f64) -> AppResult<IndexRange> {
    Ok(Index::get(Table::GithubLinks, "by_issueId_and_repoId")?
        .eq("issueId", issue_id)
        .eq("repoId", js_number(repo_id)))
}

/// A number as a template string writes it.
fn number_text(n: &Value) -> String {
    match n.as_f64() {
        Some(n) => super::js::js_number_text(n),
        None => "undefined".into(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveArgs {
    issue_ids: Vec<String>,
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
}

/// Moves issues to another project, into a folder of it or none. Owners and admins move them anywhere they can edit;
/// anyone else only where nobody new would see them, as filing in a folder allows.
// TS: hub/convex/issueBulk.ts:558 (move)
fn move_(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: MoveArgs = args(a)?;
    for id in &a.issue_ids {
        id_arg(id, Table::Issues, "issueIds")?;
    }
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    if let Some(f) = &a.folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let Some(project) = w.get(Table::Projects, &a.project_id)? else {
        return Err(fail("not_found", "No such project"));
    };
    let me = require_member(ctx, w, str_of(&project, "workspaceId"))?;
    let moved = move_many_for(ctx, w, &me, &a.issue_ids, &project, a.folder_id.as_deref(), &Verified::default())?;
    Ok(moved.to_json())
}

/// One issue moved, with its new key.
pub(crate) struct Moved {
    pub(crate) issue_id: String,
    pub(crate) key: String,
}

pub(crate) struct Moves {
    pub(crate) moved: Vec<Moved>,
    pub(crate) skipped: Vec<Skip>,
}

impl Moves {
    fn to_json(&self) -> Value {
        json!({
            "moved": self.moved.iter().map(|m| json!({ "issueId": m.issue_id, "key": m.key })).collect::<Vec<_>>(),
            "skipped": self.skipped.iter().map(Skip::to_json).collect::<Vec<_>>(),
        })
    }
}

// TS: hub/convex/issueBulk.ts:560 (moveManyFor)
pub(crate) fn move_many_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue_ids: &[String],
    project: &Doc,
    folder_id: Option<&str>,
    caller: &Verified,
) -> AppResult<Moves> {
    let project_id = id(project);
    if let Some(f) = folder_id {
        visible_folder(&access(ctx, w, me), f, Some(project_id))?;
    }
    let place =
        Place { project_id: Some(project_id.to_owned()), folder_id: folder_id.map(str::to_owned), ..Place::default() };
    assert_can_at(ctx, w, me, &place, Feature::Issues, Level::Edit, "item")?;
    // Said after the access check, so only someone who could move issues here learns its name or that it is archived.
    if str_of(project, "status") == "archived" {
        return Err(fail(
            "bad_request",
            format!("{} is archived. Restore it to move issues into it.", str_of(project, "name")),
        ));
    }
    let ids = ids_of(issue_ids)?;
    if ids.len() > MOVE_MAX {
        return Err(fail("bad_request", format!("Move at most {MOVE_MAX} issues at once, not {}", ids.len())));
    }
    let mut audience = Audiences::new(str_of(me, "workspaceId"));
    let repos = take(w, &Index::get(Table::GithubRepos, "by_projectId")?.eq("projectId", project_id), Order::Asc, 100)?;
    // `new Set(repos.map((r) => r.repoId))`: each repository once, in the order first met.
    let mut repo_ids: Vec<f64> = Vec::new();
    for repo_id in repos.iter().filter_map(|r| r.get("repoId").and_then(Value::as_f64)) {
        if !repo_ids.contains(&repo_id) {
            repo_ids.push(repo_id);
        }
    }
    // What may go is decided first, so an issue that stays (held by the Work queue, say) counts for nothing below.
    let mut going = Vec::new();
    let mut skipped = Vec::new();
    for issue_id in &ids {
        let plan = movable(ctx, w, me, issue_id, project, folder_id, &mut audience).and_then(|issue| {
            let mut unassigned = None;
            if let Some(assignee) = issue.get("assigneeId").and_then(Value::as_str) {
                if let Err(e) = valid_assignee(ctx, w, project, folder_id, Some(assignee)) {
                    reason(e)?;
                    if let Some(claim) = issue.get("claim") {
                        assert_may_move(w, me, claim, caller.run.as_deref(), caller.session.as_deref())?;
                    }
                    let name = w.get(Table::Members, assignee)?;
                    unassigned = Some(name.as_ref().map_or("its assignee", |m| str_of(m, "name")).to_owned());
                }
            }
            Ok(PlannedMove { issue, unassigned })
        });
        match plan {
            Ok(plan) => going.push(plan),
            Err(e) => skipped.push(Skip { issue_id: issue_id.clone(), reason: reason(e)? }),
        }
    }
    // Each link that goes with its issue is written, so a move takes at most so many, counted before anything moves.
    // Only links to a repository the project is connected to go; the rest stay and count for nothing.
    // TS: hub/convex/issueBulk.ts:593-602
    let mut links = 0;
    for PlannedMove { issue, .. } in &going {
        for repo_id in &repo_ids {
            links += take(w, &links_of(id(issue), *repo_id)?, Order::Asc, LINKS_MOVED + 1 - links)?.len();
            if links > LINKS_MOVED {
                return Err(fail(
                    "bad_request",
                    format!("These issues have more than {LINKS_MOVED} GitHub links between them. Move fewer at once."),
                ));
            }
        }
    }
    let mut moved = Vec::new();
    for plan in &going {
        let issue = &plan.issue;
        match move_issue(ctx, w, me, plan, project_id, folder_id, &repo_ids) {
            Ok(key) => moved.push(Moved { issue_id: id(issue).to_owned(), key }),
            Err(e) => skipped.push(Skip { issue_id: id(issue).to_owned(), reason: reason(e)? }),
        }
    }
    Ok(Moves { moved, skipped })
}
