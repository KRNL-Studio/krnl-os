//! Names to rows (agentApi.ts:443-556, lib/projectKeys.ts, lib/issueKeys.ts): the project, issue,
//! member or folder an agent names, by id, name, key or path. One it cannot see is answered as one
//! that does not exist.

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use crate::access::{current_members, folder_path, visible_folder, visible_project_ids, Access, Feature, Level, Place};
use crate::functions::js::{js_number, js_slice, js_trim, truthy};
use crate::functions::project_keys::{insert_project, projects_with_key, NewProject};
use crate::functions::str_of;
use crate::rpc::Ctx;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// Rows of a walk this code reads to decide, before anything is shown.
pub fn decide<I: Iterator<Item = Doc>>(walk: Walk<I>, n: usize) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, n).0.into_iter().map(Visible::into_inner).collect()
}

/// A project's `order`, as its index sorts them.
fn order_of(p: &Doc) -> f64 {
    p.get("order").and_then(Value::as_f64).unwrap_or(0.0)
}

/// Every project in a workspace, in sidebar order, the first `n`. TS walks by_workspaceId_and_order;
/// this store has none, so it reads them in creation order and sorts them stably by order, which is
/// the index's order (ties by creation). TS: lib/projectKeys.ts:9 workspaceProjects (500)
pub fn workspace_projects(r: &Read, workspace_id: &str, n: usize) -> AppResult<Vec<Doc>> {
    let mut all =
        decide(r.scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?, usize::MAX);
    all.sort_by(|a, b| order_of(a).total_cmp(&order_of(b)));
    all.truncate(n);
    Ok(all)
}

/// TS: lib/projectKeys.ts:134
fn project_named<'p>(projects: &[&'p Doc], r: &str) -> AppResult<Option<&'p Doc>> {
    let lower = js_trim(r).to_lowercase();
    let by_name: Vec<&Doc> = projects.iter().copied().filter(|p| str_of(p, "name").to_lowercase() == lower).collect();
    if by_name.len() == 1 {
        return Ok(Some(by_name[0]));
    }
    let by_key: Vec<&Doc> = projects.iter().copied().filter(|p| str_of(p, "key").to_lowercase() == lower).collect();
    let found = if by_name.is_empty() { by_key } else { by_name.clone() };
    if found.len() > 1 {
        let what = if by_name.is_empty() {
            format!("{} is the key", r.to_uppercase())
        } else {
            format!("\"{r}\" is the name")
        };
        let names: Vec<&str> = found.iter().map(|p| str_of(p, "name")).collect();
        return Err(fail(
            "conflict",
            format!("{what} of more than one project: {}. Use the project's id.", names.join(", ")),
        ));
    }
    Ok(found.first().copied())
}

/// Edit distance in UTF-16 units, with two neighbouring letters swapped counted as one slip.
/// TS: lib/projectKeys.ts:161
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<u16> = a.encode_utf16().collect();
    let b: Vec<u16> = b.encode_utf16().collect();
    let mut before: Vec<usize> = Vec::new();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut next = vec![i];
        for j in 1..=b.len() {
            let mut v = (row[j] + 1).min(next[j - 1] + 1).min(row[j - 1] + usize::from(a[i - 1] != b[j - 1]));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                v = v.min(before[j - 2] + 1);
            }
            next.push(v);
        }
        before = row;
        row = next;
    }
    row[b.len()]
}

/// The project whose name or key is nearest to a mistyped one, if any is close enough to suggest.
/// TS: lib/projectKeys.ts:148
fn closest_project<'p>(projects: &[&'p Doc], r: &str) -> Option<&'p Doc> {
    let lower = js_trim(r).to_lowercase();
    let mut best: Option<(&Doc, usize)> = None;
    for p in projects {
        for candidate in [str_of(p, "name").to_lowercase(), str_of(p, "key").to_lowercase()] {
            let distance = edit_distance(&lower, &candidate);
            let near = distance <= 1.max(candidate.encode_utf16().count() / 3);
            if near && best.is_none_or(|(_, d)| distance < d) {
                best = Some((p, distance));
            }
        }
    }
    best.map(|(p, _)| p)
}

/// What a project reference names: a project the agent sees, or nothing, with the refusal that says so.
enum Named {
    Project(Doc),
    Unknown(AppError),
}

/// TS: agentApi.ts:443 (projectFor, up to its create branch)
fn named_project(ctx: &Ctx, r: &Read, me: &Doc, reference: &str) -> AppResult<Named> {
    let workspace = str_of(me, "workspaceId");
    let all = workspace_projects(r, workspace, 500)?;
    let visible = visible_project_ids(ctx, r, me)?;
    let seen: Vec<&Doc> = all.iter().filter(|p| visible.has(id(p))).collect();
    let by_id = is_id_of(reference, Table::Projects).then(|| all.iter().find(|p| id(p) == reference)).flatten();
    let p = match by_id {
        Some(p) => Some(p),
        None => project_named(&seen, reference)?,
    };
    let lower = js_trim(reference).to_lowercase();
    let missing = || fail("not_found", format!("No project \"{reference}\""));
    if p.is_none()
        && all.iter().any(|x| str_of(x, "name").to_lowercase() == lower || str_of(x, "key").to_lowercase() == lower)
    {
        return Err(missing());
    }
    if let Some(p) = p {
        if !visible.has(id(p)) {
            return Err(missing());
        }
        return Ok(Named::Project(p.clone()));
    }
    let near = closest_project(&seen, reference)
        .map(|n| format!("Did you mean \"{}\" ({})? ", str_of(n, "name"), str_of(n, "key")))
        .unwrap_or_default();
    Ok(Named::Unknown(fail("not_found", format!("No project \"{reference}\". {near}The projects tool lists them."))))
}

/// The project an agent named, by id, name or key. Only project_add creates one: anywhere else a typo
/// would make a stray project, so an unknown name is refused with the closest match. TS: agentApi.ts:443
pub fn project_for(ctx: &Ctx, r: &Read, me: &Doc, reference: Option<&str>) -> AppResult<Option<Doc>> {
    let Some(reference) = reference.filter(|s| !s.is_empty()) else { return Ok(None) };
    match named_project(ctx, r, me, reference)? {
        Named::Project(p) => Ok(Some(p)),
        Named::Unknown(refusal) => Err(refusal),
    }
}

/// `project_for`, where a name that names no project at all makes one when the call asks for it
/// (issue_add's `create_project`). A project the agent cannot see is still refused, never made twice.
/// TS: agentApi.ts:443 (projectFor with create)
pub(super) fn project_or_new(ctx: &Ctx, w: &Write, me: &Doc, reference: &str, create: bool) -> AppResult<Doc> {
    match named_project(ctx, w, me, reference)? {
        Named::Project(p) => Ok(p),
        Named::Unknown(refusal) if !create => Err(refusal),
        Named::Unknown(_) => {
            if str_of(me, "role") == "guest" {
                return Err(fail("forbidden", "This agent cannot create projects"));
            }
            let name = js_slice(js_trim(reference), 80);
            insert_project(w, str_of(me, "workspaceId"), name, None, NewProject::default())
        }
    }
}

/// The issue a project's number names. TS: lib/issueKeys.ts:6 issueAt
pub(crate) fn issue_at(r: &Read, project_id: &str, number: f64) -> AppResult<Option<Doc>> {
    if r.sync_capture_device_v2()?.is_some() {
        if number.fract() != 0.0 || !(1.0..=((1_u64 << 53) - 1) as f64).contains(&number) {
            return Ok(None);
        }
        let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(None) };
        return Ok(r.shared_numbered_issue(&project, number as i64)?);
    }
    let range = Index::get(Table::Issues, "by_projectId_and_number")?
        .eq("projectId", project_id)
        .eq("number", js_number(number));
    if let Some(here) = decide(r.walk(&range, Order::Asc, None)?, 1).pop() {
        return Ok(Some(here));
    }
    // Or the one that has since moved to another project (KOB-52). A project never gives a number out twice.
    let moved = Index::get(Table::IssueMoves, "by_projectId_and_number")?
        .eq("projectId", project_id)
        .eq("number", js_number(number));
    match decide(r.walk(&moved, Order::Asc, None)?, 1).pop() {
        Some(m) => Ok(r.get(Table::Issues, str_of(&m, "issueId"))?),
        None => Ok(None),
    }
}

/// An issue the agent sees, by id or key. TS: agentApi.ts:497
pub fn find_issue(r: &Read, ac: &Access, me: &Doc, reference: &str) -> AppResult<Option<Doc>> {
    let workspace = str_of(me, "workspaceId");
    let seen = |i: Option<Doc>| -> AppResult<Option<Doc>> {
        let Some(i) = i.filter(|i| str_of(i, "workspaceId") == workspace) else { return Ok(None) };
        Ok(ac.can(&Place::of(&i), Feature::Issues, Level::View)?.then_some(i))
    };
    if is_id_of(reference, Table::Issues) {
        return seen(r.get(Table::Issues, reference)?);
    }
    // /^([A-Za-z0-9]+)-(\d+)$/ on the trimmed text.
    let t = js_trim(reference);
    let Some((key, number)) = t.rsplit_once('-') else { return Ok(None) };
    let fits = !key.is_empty()
        && key.bytes().all(|b| b.is_ascii_alphanumeric())
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit());
    if !fits {
        return Ok(None);
    }
    // A key the project has now, or one it used to have (KOB-123): VAL-12 still names Vale's issue after it became VLE.
    let upper = key.to_uppercase();
    let projects = workspace_projects(r, workspace, 500)?;
    let mut sharing = projects_with_key(r, &projects, key)?;
    if sharing.len() > 1 {
        // Which of several is asked only about those where it sees issues.
        let mut theirs = Vec::new();
        for p in sharing {
            if ac.perms(Some(id(p)))?.issues >= Level::View {
                theirs.push(p);
            }
        }
        sharing = theirs;
    }
    if sharing.len() > 1 {
        let names: Vec<&str> = sharing.iter().map(|p| str_of(p, "name")).collect();
        return Err(fail(
            "conflict",
            format!(
                "{upper} is the key of more than one project: {}. Use the issue's id, which a search gives, or rename a key in project settings.",
                names.join(", ")
            ),
        ));
    }
    let Some(p) = sharing.first() else { return Ok(None) };
    let n: f64 = number.parse().unwrap_or(f64::NAN);
    seen(issue_at(r, id(p), n)?)
}

/// An issue this agent can see, by id or key. TS: agentApi.ts:465
pub fn issue_for(r: &Read, ac: &Access, me: &Doc, reference: &str) -> AppResult<Doc> {
    find_issue(r, ac, me, reference)?
        .ok_or_else(|| fail("not_found", format!("No issue \"{reference}\". Use a key like VAL-12.")))
}

/// A member by id, name, first name, "self", "owner" or "me". TS: agentApi.ts:518
pub fn member_for(r: &Read, me: &Doc, reference: Option<&str>) -> AppResult<Option<Doc>> {
    let Some(reference) = reference.filter(|s| !s.is_empty()) else { return Ok(None) };
    if reference == "self" || reference == str_of(me, "name") {
        return Ok(Some(me.clone()));
    }
    let workspace = str_of(me, "workspaceId");
    if is_id_of(reference, Table::Members) {
        let m = r.get(Table::Members, reference)?;
        if let Some(m) = m.filter(|m| str_of(m, "workspaceId") == workspace && !truthy(m.get("removed"))) {
            return Ok(Some(m));
        }
    }
    let mut all = decide(current_members(r, workspace, "human", false)?, 500);
    all.extend(decide(current_members(r, workspace, "agent", false)?, 500));
    let lower = reference.to_lowercase();
    let lower = lower.strip_prefix('@').unwrap_or(&lower);
    // A person's own connection says "me" for that person. From an agent, 'owner' or 'me' is the person who
    // owns the workspace.
    if lower == "me" && str_of(me, "kind") == "human" {
        return Ok(Some(me.clone()));
    }
    if lower == "owner" || lower == "me" {
        return all
            .into_iter()
            .find(|m| str_of(m, "role") == "owner")
            .map(Some)
            .ok_or_else(|| fail("not_found", "No owner"));
    }
    let name = |m: &Doc| str_of(m, "name").to_lowercase();
    let hit =
        all.iter().find(|m| name(m) == lower).or_else(|| all.iter().find(|m| name(m).split(' ').next() == Some(lower)));
    hit.cloned()
        .map(Some)
        .ok_or_else(|| fail("not_found", format!("Nobody called \"{reference}\" here. The members tool lists who is.")))
}

/// A folder in a project, by id, path ("Marketing / Campaigns") or a name only one folder has.
/// TS: agentApi.ts:539
pub fn folder_for(ac: &Access, project: Option<&Doc>, reference: Option<&str>) -> AppResult<Option<Doc>> {
    let Some(reference) = reference.filter(|s| !s.is_empty()) else { return Ok(None) };
    let all = ac.folders()?;
    if all.get(reference).is_some() {
        return visible_folder(ac, reference, project.map(id)).map(Some);
    }
    let Some(project) = project else { return Err(fail("bad_request", "Name the project the folder is in")) };
    let want: Vec<String> = reference.split('/').map(|x| js_trim(x).to_lowercase()).filter(|x| !x.is_empty()).collect();
    let want = want.join(" / ");
    let mut hits: Vec<&Doc> = Vec::new();
    for f in all.iter() {
        if str_of(f, "projectId") != id(project) || !ac.open(Some(id(f)))? {
            continue;
        }
        let path = folder_path(&all, Some(id(f))).unwrap_or_default().to_lowercase();
        if path == want {
            return Ok(Some(f.clone()));
        }
        if str_of(f, "name").to_lowercase() == want {
            hits.push(f);
        }
    }
    if hits.len() == 1 {
        return Ok(Some(hits[0].clone()));
    }
    Err(fail(
        "not_found",
        if hits.is_empty() {
            format!("No folder \"{reference}\" in {}. The folders tool lists them.", str_of(project, "name"))
        } else {
            format!("More than one folder is called \"{reference}\"; give its path, like \"Marketing / {reference}\"")
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_swapped_pair_of_letters_is_one_slip() {
        assert_eq!(edit_distance("lanuch", "launch"), 1);
        assert_eq!(edit_distance("", "abc"), 3);
        assert_eq!(edit_distance("kitten", "sitting"), 3);
    }
}
