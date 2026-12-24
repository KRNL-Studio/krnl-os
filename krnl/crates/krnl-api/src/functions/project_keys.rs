//! The keys projects go by (lib/projectKeys.ts). No two projects in a workspace share a key, and a
//! key a project used to have stays its own, so an old issue key never names another project's
//! issue (KOB-54, KOB-123).
//!
//! `hadKey`, `projectsWithKey`, `projectNamed` and `closestProject` are for the agent API, GitHub
//! and the importer, and come with their ports.

use std::collections::HashSet;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::colors::project_key;
use super::js::js_number;
use super::{fields, str_of};
use crate::access::{assert_open, take, Projects};

pub const KEY_MAX: usize = 5;

fn order_of(p: &Doc) -> f64 {
    p.get("order").and_then(Value::as_f64).unwrap_or(0.0)
}

/// Every project in a workspace in sidebar order. TS walks `by_workspaceId_and_order`; this store
/// has no such index, so it reads them in creation order and sorts them stably by order, which is
/// the index's order (ties by creation).
fn by_order(r: &Read, workspace_id: &str) -> AppResult<Vec<Doc>> {
    let walk = r.scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?;
    let mut all = take(walk, usize::MAX, |_| true);
    all.sort_by(|a, b| order_of(a).total_cmp(&order_of(b)));
    Ok(all)
}

/// `workspaceProjects`: the first 500 projects in a workspace, in sidebar order.
pub(crate) fn workspace_projects(r: &Read, workspace_id: &str) -> AppResult<Vec<Doc>> {
    let mut all = by_order(r, workspace_id)?;
    all.truncate(500);
    Ok(all)
}

fn retired_in(r: &Read, workspace_id: &str, key: Option<&str>, n: usize) -> AppResult<Vec<Doc>> {
    let mut range = Index::get(Table::RetiredKeys, "by_workspaceId_and_key")?.eq("workspaceId", workspace_id);
    if let Some(key) = key {
        range = range.eq("key", key);
    }
    Ok(take(r.walk(&range, Order::Asc, None)?, n, |_| true))
}

/// `retiredKeys`: the keys projects in a workspace used to have.
pub(crate) fn retired_keys(r: &Read, workspace_id: &str) -> AppResult<Vec<Doc>> {
    retired_in(r, workspace_id, None, 1000)
}

/// `hadKey`: whether a key names this project, as its key now or one it used to have.
// TS: hub/convex/lib/projectKeys.ts:24-33
pub(crate) fn had_key(r: &Read, project: &Doc, key: &str) -> AppResult<bool> {
    let upper = key.to_uppercase();
    if str_of(project, "key").to_uppercase() == upper {
        return Ok(true);
    }
    let range = Index::get(Table::RetiredKeys, "by_projectId_and_key")?
        .eq("projectId", str_of(project, "_id"))
        .eq("key", upper);
    Ok(!take(r.walk(&range, Order::Asc, None)?, 1, |_| true).is_empty())
}

/// `projectsWithKey`: the projects that have a key now or, when none has it, the ones that used to (KOB-123): VAL-12
/// still names Vale's issue after Vale became VLE.
// TS: hub/convex/lib/projectKeys.ts:36
pub(crate) fn projects_with_key<'p>(r: &Read, projects: &'p [Doc], key: &str) -> AppResult<Vec<&'p Doc>> {
    let upper = key.to_uppercase();
    let now: Vec<&Doc> = projects.iter().filter(|p| str_of(p, "key").to_uppercase() == upper).collect();
    let Some(first) = projects.first().filter(|_| now.is_empty()) else { return Ok(now) };
    let old = retired_in(r, str_of(first, "workspaceId"), Some(&upper), 10)?;
    Ok(projects.iter().filter(|p| old.iter().any(|o| str_of(o, "projectId") == str_of(p, "_id"))).collect())
}

/// `freeKey`: `base`, or `base` with a number on the end, whichever no project in the workspace has
/// or used to have.
pub(crate) fn free_key(projects: &[Doc], base: &str, retired: &[Doc]) -> String {
    let taken: HashSet<String> = projects
        .iter()
        .map(|p| str_of(p, "key").to_uppercase())
        .chain(retired.iter().map(|r| str_of(r, "key").to_owned()))
        .collect();
    if !taken.contains(base) {
        return base.to_owned();
    }
    let mut n = 2u64;
    loop {
        let number = n.to_string();
        let head: String = base.chars().take(KEY_MAX.saturating_sub(number.len())).collect();
        let key = format!("{head}{number}");
        if !taken.contains(&key) {
            return key;
        }
        n += 1;
    }
}

/// A new project's fields besides its workspace, name and colour.
#[derive(Default)]
pub(crate) struct NewProject<'a> {
    pub status: Option<&'a str>,
    pub description: Option<&'a str>,
}

/// `insertProject`, the one way to make a project: the first of the name's key, then that with a
/// number on the end, that no project in the workspace has or had, and its #general channel.
pub(crate) fn insert_project(
    w: &Write,
    workspace_id: &str,
    name: &str,
    color: Option<&str>,
    more: NewProject,
) -> AppResult<Doc> {
    assert_open(w, workspace_id)?;
    let all = by_order(w, workspace_id)?;
    // Match freshColour in the project picker, including palette order for ties.
    const COLOURS: [&str; 8] = ["#4f46e5", "#0e7490", "#15803d", "#7e22ce", "#1d4ed8", "#4d7c0f", "#a21caf", "#475569"];
    let color = color.unwrap_or_else(|| {
        COLOURS
            .into_iter()
            .min_by_key(|c| all.iter().filter(|p| str_of(p, "color").eq_ignore_ascii_case(c)).count())
            .unwrap()
    });
    let last = all.last().map(order_of);
    let projects = &all[..all.len().min(500)];
    let retired = retired_keys(w, workspace_id)?;
    let mut doc = fields(json!({
        "workspaceId": workspace_id,
        "name": name,
        "key": free_key(projects, &project_key(name), &retired),
        "color": color,
        "status": more.status.unwrap_or("active"),
        "nextIssueNumber": 1,
        "order": js_number(last.unwrap_or(0.0) + 1.0),
    }));
    if let Some(d) = more.description {
        doc.insert("description".into(), json!(d));
    }
    let id = w.insert(Table::Projects, doc)?;
    w.insert(
        Table::Channels,
        fields(json!({ "workspaceId": workspace_id, "projectId": id, "name": "general", "topic": format!("Talk about {name}") })),
    )?;
    w.get(Table::Projects, &id)?.ok_or_else(|| AppError::not_found("project"))
}

/// `assertKeyFree`: refuses a key another project in the workspace has, or used to have, since its
/// old issue keys still name its issues. That project is named only when it is one of those `seen`.
pub(crate) fn assert_key_free(r: &Read, project: &Doc, projects: &[Doc], key: &str, seen: &Projects) -> AppResult<()> {
    let project_id = str_of(project, "_id");
    let called =
        |p: &Doc| if seen.has(str_of(p, "_id")) { str_of(p, "name").to_owned() } else { "another project".into() };
    if let Some(other) =
        projects.iter().find(|p| str_of(p, "_id") != project_id && str_of(p, "key").to_uppercase() == key)
    {
        let name = called(other);
        return Err(AppError::app("conflict", format!("{key} is already the key of {name}. Pick another key.")));
    }
    let old = retired_in(r, str_of(project, "workspaceId"), Some(key), 10)?;
    let had = old
        .iter()
        .filter_map(|o| projects.iter().find(|p| str_of(p, "_id") == str_of(o, "projectId")))
        .find(|p| str_of(p, "_id") != project_id);
    if let Some(had) = had {
        let name = called(had);
        return Err(AppError::app(
            "conflict",
            format!("{key} was the key of {name}, and its old issue keys still name its issues. Pick another key."),
        ));
    }
    Ok(())
}

/// `retireKey`: a project's old key is kept as its own when its key changes, so issue keys written
/// under it still find its issues. Taking back a key it used to have makes that key its own again.
pub(crate) fn retire_key(w: &Write, project: &Doc, next: &str) -> AppResult<()> {
    let old = str_of(project, "key").to_uppercase();
    if old == next {
        return Ok(());
    }
    let project_id = str_of(project, "_id");
    let kept = |key: &str| -> AppResult<Option<Doc>> {
        let range = Index::get(Table::RetiredKeys, "by_projectId_and_key")?.eq("projectId", project_id).eq("key", key);
        Ok(take(w.walk(&range, Order::Asc, None)?, 1, |_| true).pop())
    };
    if let Some(back) = kept(next)? {
        w.delete(Table::RetiredKeys, str_of(&back, "_id"))?;
    }
    if kept(&old)?.is_none() {
        w.insert(
            Table::RetiredKeys,
            fields(json!({ "workspaceId": project["workspaceId"], "projectId": project_id, "key": old })),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(key: &str) -> Doc {
        fields(json!({ "key": key }))
    }

    #[test]
    fn a_free_key_skips_the_keys_projects_have_and_had() {
        assert_eq!(free_key(&[project("ks")], "KS", &[]), "KS2");
        assert_eq!(free_key(&[project("KS"), project("KS2")], "KS", &[fields(json!({ "key": "KS3" }))]), "KS4");
        assert_eq!(free_key(&[project("ATL")], "ATLAS", &[]), "ATLAS");
        // A number on the end takes the place of the last letters, so the key stays five long.
        assert_eq!(free_key(&[project("ATLAS")], "ATLAS", &[]), "ATLA2");
        let many: Vec<Doc> =
            std::iter::once(project("ATLAS")).chain((2..=9).map(|n| project(&format!("ATLA{n}")))).collect();
        assert_eq!(free_key(&many, "ATLAS", &[]), "ATL10");
    }
}
