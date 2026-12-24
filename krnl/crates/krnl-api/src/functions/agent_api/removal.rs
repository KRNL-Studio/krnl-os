//! The agent API's delete_forever and archive (hub/convex/agentApi.ts:482 deleteTarget, :1598, :1612), with
//! deleteForever.ts and archive.ts doing the work, as the app's Delete forever and Archive do.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::args::{need, Args};
use super::files::many_refs;
use super::names::{find_issue, project_for};
use super::organise::channel_for;
use super::writes::plain;
use super::{bad, Verified};
use crate::access::access;
use crate::functions::archive::{archive_many_for, Archivable};
use crate::functions::delete_forever::{delete_forever_for, remove_many_for, Target};
use crate::functions::str_of;
use crate::rpc::Ctx;

fn id(d: &Doc) -> String {
    str_of(d, "_id").to_owned()
}

/// The project an agent named, by name, key or id. `projectFor(...)!`: a reference it is given always
/// names one or is refused.
fn project_named(ctx: &Ctx, w: &Write, me: &Doc, reference: &str) -> AppResult<String> {
    project_for(ctx, w, me, Some(reference))?
        .map(|p| id(&p))
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("no project for a reference that was given")))
}

/// The one thing to delete, or the several of `targets`.
fn delete_targets(ctx: &Ctx, w: &Write, me: &Doc, a: &Args) -> AppResult<Vec<Target>> {
    let Some(list) = a.get("targets") else {
        return Ok(vec![delete_target(ctx, w, me, need(a, "kind")?, need(a, "id")?, a.get("project"))?]);
    };
    if a.contains_key("kind") || a.contains_key("id") {
        return Err(bad("Give kind and id for one, or targets for several, not both"));
    }
    many_refs(list, "targets")?
        .into_iter()
        .map(|(kind, reference)| delete_target(ctx, w, me, kind, reference, a.get("project")))
        .collect()
}

/// The ids a delete names, for the person asked to allow it.
pub(crate) fn delete_ids(ctx: &Ctx, w: &Write, me: &Doc, a: &Args) -> AppResult<Vec<String>> {
    Ok(delete_targets(ctx, w, me, a)?.iter().map(|t| t.id().to_owned()).collect())
}

/// What delete_forever names: a doc, database, row or board by id, a channel by id or name (in `project`),
/// an issue by key or id, a project by name, key or id, as everywhere else. TS: agentApi.ts:484 deleteTarget
fn delete_target(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    kind: &str,
    reference: &str,
    project: Option<&Value>,
) -> AppResult<Target> {
    let missing = || AppError::app("not_found", format!("No such {kind}"));
    if project.is_some() && kind != "channel" {
        return Err(bad("project names where a channel is; leave it out for any other kind"));
    }
    let by_id = |table: Table| if is_id_of(reference, table) { Ok(reference.to_owned()) } else { Err(missing()) };
    Ok(match kind {
        "doc" => Target::Doc(by_id(Table::Docs)?),
        "database" => Target::Database(by_id(Table::Databases)?),
        "board" => Target::Board(by_id(Table::Boards)?),
        "row" => Target::Row(by_id(Table::DatabaseRows)?),
        "channel" => {
            let mut a = Args::new();
            a.insert("channel".into(), json!(reference));
            if let Some(Value::String(p)) = project {
                a.insert("project".into(), json!(p));
            }
            Target::Channel(id(&channel_for(ctx, w, me, &a)?))
        }
        "issue" => Target::Issue(id(&find_issue(w, &access(ctx, w, me), me, reference)?.ok_or_else(missing)?)),
        "project" => Target::Project(project_named(ctx, w, me, reference)?),
        _ => return Err(bad("kind is doc, database, row, board, channel, issue or project")),
    })
}

/// Delete something for good, as Delete forever does in the app (KOB-35, KOB-137). Never from a run.
/// TS: hub/convex/agentApi.ts:1598 (delete_forever)
pub(super) fn delete_forever(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let confirm = need(a, "confirm")?;
    // Several at once (KOB-146): confirm is how many, and each that may not go is skipped, saying why.
    let mut targets = delete_targets(ctx, w, me, a)?;
    if a.contains_key("targets") {
        let r = remove_many_for(ctx, w, me, targets, confirm)?;
        return Ok(plain(json!({ "deleted": r["done"], "still_going": r["going"], "skipped": r["skipped"] })));
    }
    let t = targets.remove(0);
    let done = delete_forever_for(ctx, w, me, &t, confirm)?;
    Ok(plain(json!({ "ok": true, "done": done })))
}

/// Archive or restore several pages, boards, channels or projects (KOB-146), each by its own rule.
/// TS: hub/convex/agentApi.ts:1612 (archive)
pub(super) fn archive(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let Some(archived) = a.get("archived").and_then(Value::as_bool) else {
        return Err(bad("Give archived: true to archive, false to restore"));
    };
    let mut targets = Vec::new();
    let empty = Value::Null;
    for (kind, reference) in many_refs(a.get("targets").unwrap_or(&empty), "targets")? {
        let by_id = |table: Table| {
            if is_id_of(reference, table) {
                Ok(reference.to_owned())
            } else {
                Err(AppError::app("not_found", format!("No such {kind} {reference}")))
            }
        };
        targets.push(match kind {
            "project" => Archivable::Project(project_named(ctx, w, me, reference)?),
            "doc" => Archivable::Doc(by_id(Table::Docs)?),
            "database" => Archivable::Database(by_id(Table::Databases)?),
            "board" => Archivable::Board(by_id(Table::Boards)?),
            "channel" => Archivable::Channel(by_id(Table::Channels)?),
            _ => return Err(bad("kind is doc, database, board, channel or project")),
        });
    }
    let r = archive_many_for(ctx, w, me, targets, archived)?;
    let mut out = serde_json::Map::new();
    out.insert(if archived { "archived" } else { "restored" }.into(), r["done"].clone());
    out.insert("skipped".into(), r["skipped"].clone());
    Ok(plain(Value::Object(out)))
}
