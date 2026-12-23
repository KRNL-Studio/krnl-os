//! hub/convex/moveKnowledge.ts: move an archived project's docs, databases and boards into another
//! project, under copies of their folders. Other project contents stay put.
//!
//! One part has no TypeScript twin: docs, databases and boards krnl-import kept aside in `importedRows`
//! (`move_kept`). Hosted they are rows of the project like any other, so they move with the live ones,
//! under the same budget, and end where the hosted move puts them.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::params;
use krnl_store::{kept_field, Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::delete_forever::stalled;
use super::folders::MAX_DEPTH;
use super::js::{js_number, order_cmp_desc, truthy};
use super::{fields, str_of, Functions, Job, Jobs, Run};
use crate::access::{access, is_admin, require_member, take, visible_project_ids, FOLDER_LIMIT};
use crate::rpc::Ctx;
use crate::{scheduler, App};

pub(super) const FUNCTIONS: Functions = &[("moveKnowledge:start", Run::Mutation(start))];
pub(super) const JOBS: Jobs = &[("moveKnowledge:step", Job::Mutation(step))];
const MOVED_PER_CALL: usize = 200;
/// A child page, and a database's row or template page, goes wherever its parent goes, with no folder of its own.
const INHERITS: [&str; 3] = ["parentId", "databaseRowId", "databaseTemplateId"];

fn fail(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

fn text<'a>(row: &'a Doc, key: &str) -> AppResult<&'a str> {
    row.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("moveKnowledge: stored row has no string {key}")))
}

fn opt<'a>(row: &'a Doc, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn order(row: &Doc) -> f64 {
    row.get("order").and_then(Value::as_f64).unwrap_or(f64::NAN)
}

fn next_order(last: Option<&Doc>) -> Value {
    js_number(last.filter(|f| f.get("order").is_some_and(|v| !v.is_null())).map_or(0.0, order) + 1.0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartArgs {
    project_id: String,
    to: String,
}

// TS: hub/convex/moveKnowledge.ts:21 (start), including the refusal order.
fn start(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let StartArgs { project_id, to } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    id_arg(&to, Table::Projects, "to")?;
    let from = w.get(Table::Projects, &project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let me = require_member(ctx, w, text(&from, "workspaceId")?)?;
    if str_of(&me, "kind") != "human" || !is_admin(&me) {
        return Err(AppError::app(
            "forbidden",
            "Only an owner or admin can move a project’s docs, databases and canvases",
        ));
    }
    if truthy(from.get("deletingAt")) {
        return Err(fail("This project is being deleted for good"));
    }
    if str_of(&from, "status") != "archived" {
        return Err(fail("Archive the project first"));
    }
    if truthy(from.get("moving")) {
        if from.get("moving").and_then(|m| m.get("to")).and_then(Value::as_str) != Some(&to)
            || !stalled(w, from.get("moving").and_then(|m| m.get("next")))?
        {
            return Err(fail("Its docs, databases and canvases are moving already"));
        }
        return Ok(json!({ "done": move_some(w, &project_id)? }));
    }
    if truthy(from.get("movingIn")) {
        return Err(fail(
            "Another project’s docs, databases and canvases are moving into it. Try once they are there.",
        ));
    }
    let target = w.get(Table::Projects, &to)?;
    let visible = visible_project_ids(ctx, w, &me)?;
    let target = target
        .filter(|t| t.get("workspaceId") == from.get("workspaceId") && visible.has(&to))
        .ok_or_else(|| AppError::app("not_found", "No such project to move them to"))?;
    if to == project_id || str_of(&target, "status") == "archived" || truthy(target.get("deletingAt")) {
        return Err(fail("Choose a project that is not archived"));
    }
    if truthy(target.get("moving")) {
        return Err(fail("That project’s own docs are moving to another project. Choose another."));
    }
    if truthy(target.get("movingIn")) {
        return Err(fail("Another project’s docs are moving into that one. Try once they are there."));
    }
    let all = access(ctx, w, &me).folders()?;
    let theirs: Vec<_> = all.iter().filter(|f| opt(f, "projectId") == Some(&project_id)).collect();
    if all.truncated || all.iter().count() + theirs.len() + 1 > FOLDER_LIMIT {
        return Err(fail("This workspace has too many folders to copy these. Delete some empty folders first."));
    }
    let mut ordered: Vec<_> = theirs
        .into_iter()
        .map(|f| {
            let mut n = 1;
            let mut parent = opt(f, "parentId").and_then(|p| all.get(p));
            while let Some(p) = parent.filter(|_| n <= MAX_DEPTH) {
                n += 1;
                parent = opt(p, "parentId").and_then(|p| all.get(p));
            }
            (f, n)
        })
        .collect();
    ordered.sort_by_key(|(_, depth)| *depth);
    if ordered.iter().any(|(_, depth)| depth + 1 > MAX_DEPTH) {
        return Err(fail("Its folders go too deep to fit under one more. Move the deepest ones up first."));
    }
    let mut roots: Vec<_> =
        all.iter().filter(|f| opt(f, "projectId") == Some(&to) && opt(f, "parentId").is_none()).collect();
    roots.sort_by(|a, b| order_cmp_desc(order(a), order(b)));
    let top = w.insert(
        Table::Folders,
        fields(json!({
            "workspaceId": text(&from, "workspaceId")?, "projectId": to,
            "name": text(&from, "name")?, "order": next_order(roots.first().copied()),
        })),
    )?;
    let mut copies: Vec<Copy> = Vec::new();
    for (f, _) in ordered {
        let parent =
            opt(f, "parentId").and_then(|p| copies.iter().find(|c| c.from == p)).map_or(top.as_str(), |c| &c.to);
        let made = make(w, &from, &to, f, Some(parent))?;
        copies.push(Copy { from: text(f, "_id")?.to_owned(), to: made });
    }
    w.patch(Table::Projects, &project_id, fields(json!({ "moving": { "to": to, "top": top, "folders": copies } })))?;
    w.patch(Table::Projects, &to, fields(json!({ "movingIn": project_id })))?;
    Ok(json!({ "done": move_some(w, &project_id)? }))
}

#[derive(Deserialize, Serialize)]
struct Copy {
    from: String,
    to: String,
}

#[derive(Deserialize)]
struct Moving {
    to: String,
    top: String,
    folders: Vec<Copy>,
}

fn moving(from: &Doc) -> AppResult<Moving> {
    let mut moving: Moving = serde_json::from_value(from.get("moving").cloned().unwrap_or(Value::Null))
        .map_err(|e| AppError::Internal(anyhow::anyhow!("moveKnowledge: invalid stored moving state: {e}")))?;
    let mut copies: Vec<Copy> = Vec::new();
    for copy in moving.folders {
        if let Some(old) = copies.iter_mut().find(|c| c.from == copy.from) {
            old.to = copy.to;
        } else {
            copies.push(copy);
        }
    }
    moving.folders = copies;
    Ok(moving)
}

fn make(w: &Write, from: &Doc, to: &str, f: &Doc, parent: Option<&str>) -> AppResult<String> {
    let mut row = fields(json!({ "workspaceId": text(from, "workspaceId")?, "projectId": to,
        "name": text(f, "name")?, "order": f.get("order").ok_or_else(|| AppError::Internal(anyhow::anyhow!("moveKnowledge: folder has no order")))? }));
    if let Some(p) = parent {
        row.insert("parentId".into(), json!(p));
    }
    if let Some(list) = f.get("restrictedTo").filter(|v| truthy(Some(v))) {
        row.insert("restrictedTo".into(), list.clone());
    }
    Ok(w.insert(Table::Folders, row)?)
}

// TS: hub/convex/moveKnowledge.ts:100 (placer). The list keeps Map insertion order when a copy is replaced.
struct Placer<'a> {
    from: &'a Doc,
    moving: Moving,
}

impl Placer<'_> {
    fn there(&self, r: &Read, id: &str) -> AppResult<bool> {
        Ok(r.get(Table::Folders, id)?.is_some_and(|f| opt(&f, "projectId") == Some(&self.moving.to)))
    }

    fn place(&mut self, w: &Write, folder: Option<&str>, depth: usize) -> AppResult<String> {
        let Some(folder) = folder else {
            if !self.there(w, &self.moving.top)? {
                let range = Index::get(Table::Folders, "by_workspaceId_and_projectId_and_order")?
                    .eq("workspaceId", text(self.from, "workspaceId")?)
                    .eq("projectId", self.moving.to.as_str());
                let last = take(w.walk(&range, Order::Desc, None)?, 1, |_| true);
                let f = fields(json!({ "name": text(self.from, "name")?, "order": next_order(last.first()) }));
                self.moving.top = make(w, self.from, &self.moving.to, &f, None)?;
            }
            return Ok(self.moving.top.clone());
        };
        if let Some(copy) = self.moving.folders.iter().find(|c| c.from == folder) {
            if self.there(w, &copy.to)? {
                return Ok(copy.to.clone());
            }
        }
        let f = w.get(Table::Folders, folder)?;
        let (f, parent) = match f.filter(|f| opt(f, "projectId") == opt(self.from, "_id") && depth < MAX_DEPTH) {
            Some(f) => {
                let parent = self.place(w, opt(&f, "parentId"), depth + 1)?;
                (f, parent)
            }
            None => (
                fields(json!({ "name": "Owners and admins only", "order": 0, "restrictedTo": [] })),
                self.place(w, None, 0)?,
            ),
        };
        let made = make(w, self.from, &self.moving.to, &f, Some(&parent))?;
        if let Some(copy) = self.moving.folders.iter_mut().find(|c| c.from == folder) {
            copy.to = made.clone();
        } else {
            self.moving.folders.push(Copy { from: folder.to_owned(), to: made.clone() });
        }
        Ok(made)
    }

    fn save(&self, w: &Write, next: String) -> AppResult<()> {
        w.patch(
            Table::Projects,
            text(self.from, "_id")?,
            fields(json!({ "moving": {
            "to": self.moving.to, "top": self.moving.top, "folders": self.moving.folders, "next": next,
        } })),
        )?;
        Ok(())
    }
}

// TS: hub/convex/moveKnowledge.ts:146 (moveSome). One combined 200-item budget, docs before databases before boards,
// each table's kept rows after its live ones.
fn move_some(w: &Write, project_id: &str) -> AppResult<bool> {
    let Some(from) = w.get(Table::Projects, project_id)?.filter(|f| truthy(f.get("moving"))) else { return Ok(true) };
    let mut placer = Placer { moving: moving(&from)?, from: &from };
    let workspace = text(&from, "workspaceId")?;
    let mut moved = 0;
    for table in [Table::Docs, Table::Databases, Table::Boards] {
        if moved == MOVED_PER_CALL {
            break;
        }
        let range =
            Index::get(table, "by_workspaceId_and_projectId")?.eq("workspaceId", workspace).eq("projectId", project_id);
        let rows = take(w.walk(&range, Order::Asc, None)?, MOVED_PER_CALL - moved, |_| true);
        for row in &rows {
            let inherits = table == Table::Docs && INHERITS.iter().any(|k| truthy(row.get(*k)));
            let folder = if inherits { Value::Null } else { json!(placer.place(w, opt(row, "folderId"), 0)?) };
            w.patch(table, text(row, "_id")?, fields(json!({ "projectId": placer.moving.to, "folderId": folder })))?;
        }
        moved += rows.len();
        if moved < MOVED_PER_CALL {
            moved += move_kept(w, &mut placer, table, workspace, project_id, MOVED_PER_CALL - moved)?;
        }
    }
    if moved < MOVED_PER_CALL {
        w.patch(Table::Projects, project_id, fields(json!({ "moving": null })))?;
        if w.get(Table::Projects, &placer.moving.to)?.is_some_and(|t| opt(&t, "movingIn") == Some(project_id)) {
            w.patch(Table::Projects, &placer.moving.to, fields(json!({ "movingIn": null })))?;
        }
        return Ok(true);
    }
    placer.save(w, scheduler::run_after(w, 0.0, "moveKnowledge:step", json!({ "projectId": project_id }))?)?;
    Ok(false)
}

/// Moves at most `room` of the project's `table` rows that krnl-import kept aside in `importedRows`, oldest
/// first, as `move_some` moves its live ones: into the target, filed by `place`, a page that inherits losing its
/// folder. Left in the project, deleting it for good would take them with it (purge.rs), and a kept database
/// would be dropped as having lost its home (database_move_in.rs). Returns how many moved.
fn move_kept(
    w: &Write,
    placer: &mut Placer,
    table: Table,
    workspace: &str,
    project_id: &str,
    room: usize,
) -> AppResult<usize> {
    let sql = format!(
        "select id, doc from importedRows where tbl = ?1 and workspaceId = ?2 and {} = ?3 order by created, id limit ?4",
        kept_field("projectId")
    );
    let kept = w
        .conn()
        .prepare_cached(&sql)
        .and_then(|mut stmt| {
            stmt.query_map(params![table.name(), workspace, project_id, room as i64], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<(String, String)>, _>>()
        })
        .map_err(anyhow::Error::from)?;
    for (id, doc) in &kept {
        let row: Doc = serde_json::from_str(doc).map_err(anyhow::Error::from)?;
        let inherits = table == Table::Docs && INHERITS.iter().any(|k| truthy(row.get(*k)));
        let folder = if inherits { None } else { Some(placer.place(w, opt(&row, "folderId"), 0)?) };
        w.conn()
            .execute(
                "update importedRows set doc = case when ?3 is null
                 then json_remove(json_set(doc, '$.projectId', ?2), '$.folderId')
                 else json_set(doc, '$.projectId', ?2, '$.folderId', ?3) end
                 where id = ?1 and tbl = ?4",
                params![id, placer.moving.to, folder, table.name()],
            )
            .map_err(anyhow::Error::from)?;
    }
    Ok(kept.len())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepArgs {
    project_id: String,
}

// TS: hub/convex/moveKnowledge.ts:191 (step). Internal only; the ordinary scheduler owns recovery.
fn step(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let StepArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    move_some(w, &project_id)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
