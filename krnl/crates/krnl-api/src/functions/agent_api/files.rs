//! Filing, attachments, session ends and page settings (hub/convex/agentApi.ts:1298-1360, 2245-2305, 3053).

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::admin::new_text;
use super::args::{optional_ref, str, Args, TEXT_MAX};
use super::boards::board_for;
use super::names::{decide, find_issue, folder_for, issue_for, project_for};
use super::reads::Take;
use super::writes::{bool, plain};
use super::{bad, Verified};
use crate::access::{access, folder_path, viewer_for, Feature, Level, Place};
use crate::functions::docs::{update_doc, DocChange, Font};
use crate::functions::folders::{file_item, file_many_for, sees_item, table_of, ItemKind};
use crate::functions::js::{js_slice, js_trim, truthy};
use crate::functions::knowledge::agent::{doc_for, knowledge_enum, knowledge_text};
use crate::functions::{databases::database_for, files_access, now_ms, session_route::may_push, str_of};
use crate::rpc::Ctx;

// TS: hub/convex/agentApi.ts:1298 (doc_file_remove)
pub(super) fn doc_file_remove(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, w, me, a, false)?.into_inner();
    let storage_id = knowledge_text(a, "storageId", 100, true)?.unwrap();
    if !is_id_of(storage_id, Table::Storage) {
        return Err(AppError::app("not_found", "That file is not attached to this page"));
    }
    files_access::detach_file(ctx, w, me, str_of(&doc, "_id"), storage_id)?;
    Ok(plain(json!({ "ok": true, "docId": doc["_id"] })))
}

// TS: hub/convex/agentApi.ts:1326 (file_read)
pub(super) fn file_read(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let storage_id = knowledge_text(a, "storageId", 100, true)?.unwrap();
    if !is_id_of(storage_id, Table::Storage) {
        return Err(AppError::app("not_found", "No such file"));
    }
    files_access::read_file_for(ctx, r, me, storage_id)
}

// TS: hub/convex/agentApi.ts:1341 (session_waiting)
pub(super) fn session_waiting(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    _: &Args,
    verified: &Verified,
) -> AppResult<Visible<Value>> {
    let key = match me.get("agent").and_then(|a| a.get("keyId")).and_then(Value::as_str) {
        Some(id) => w.get(Table::ApiKeys, id)?,
        None => None,
    };
    let (Some(session), Some(key)) = (verified.session.as_deref(), key) else {
        return Ok(plain(json!({ "waiting": [] })));
    };
    let ac = access(ctx, w, me);
    let viewer = viewer_for(me);
    let range = Index::get(Table::Notifications, "by_recipientId_and_sessionId_and_doneAt")?
        .eq("recipientId", me["_id"].clone())
        .eq("sessionId", session)
        .eq("doneAt", Value::Null);
    let walk = w.walk(&range, Order::Desc, None)?;
    let mut take = Take::new(&viewer, 10, 200);
    take.feed(walk, &|n| Ok(ac.sees_notice(n)? && may_push(ctx, w, &key, n)?))?;
    let (rows, _) = take.finish();
    let waiting: Vec<Value> = rows
        .into_iter()
        .map(|n| {
            let n = n.into_inner();
            let mut out = json!({ "id": n["_id"], "title": n["title"] });
            if truthy(n.get("preview")) {
                out["preview"] = json!(js_slice(str_of(&n, "preview"), 200));
            }
            out
        })
        .collect();
    Ok(plain(json!({ "waiting": waiting })))
}

// TS: hub/convex/agentApi.ts:1355 (session_end)
pub(super) fn session_end(_: &Ctx, w: &Write, me: &Doc, _: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let row = match &verified.session {
        Some(id) => w.get(Table::LiveSessions, id)?,
        None => None,
    };
    if let Some(row) = row.filter(|s| s.get("agentId") == me.get("_id") && !s.contains_key("endedAt")) {
        w.patch(Table::LiveSessions, str_of(&row, "_id"), crate::functions::fields(json!({ "endedAt": now_ms() })))?;
    }
    Ok(plain(Value::Null))
}

// TS: hub/convex/agentApi.ts:472 (manyRefs)
pub(super) fn many_refs<'a>(list: &'a Value, name: &str) -> AppResult<Vec<(&'a str, &'a str)>> {
    let list = list
        .as_array()
        .filter(|l| !l.is_empty())
        .ok_or_else(|| bad(format!("{name} must be a list of {{kind, id}}")))?;
    if list.len() > 100 {
        return Err(bad(format!("{name}: at most 100 at once, not {}", list.len())));
    }
    list.iter()
        .map(|x| match (x.get("kind").and_then(Value::as_str), x.get("id").and_then(Value::as_str)) {
            (Some(kind), Some(id)) if !id.is_empty() => Ok((kind, id)),
            _ => Err(bad(format!("Each of {name} is {{kind, id}}"))),
        })
        .collect()
}

const KINDS: [&str; 5] = ["issue", "doc", "board", "channel", "database"];

fn kind_of(name: &str) -> AppResult<ItemKind> {
    match name {
        "issue" => Ok(ItemKind::Issue),
        "doc" => Ok(ItemKind::Doc),
        "board" => Ok(ItemKind::Board),
        "channel" => Ok(ItemKind::Channel),
        "database" => Ok(ItemKind::Database),
        _ => Err(bad("kind is issue, doc, board, channel or database")),
    }
}

// TS: hub/convex/agentApi.ts:2245 (file)
pub(super) fn file(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    if !a.get("folder").is_some_and(Value::is_string) {
        return Err(bad("Give folder: a folder of its project, or \"\" to take it out"));
    }
    if let Some(list) = a.get("items") {
        if KINDS.iter().any(|k| a.contains_key(*k)) {
            return Err(bad("Give items, or one of issue, doc, board, channel or database, not both"));
        }
        let ac = access(ctx, w, me);
        let mut items = Vec::new();
        for (kind, reference) in many_refs(list, "items")? {
            let parsed = kind_of(kind)?;
            let id = if parsed == ItemKind::Issue {
                find_issue(w, &ac, me, reference)?
                    .map(|i| str_of(&i, "_id").to_owned())
                    .unwrap_or_else(|| reference.to_owned())
            } else {
                reference.to_owned()
            };
            items.push((parsed, id));
        }
        let (kind, named) = &items[0];
        let table = table_of(*kind)?;
        let first = if is_id_of(named, table) { w.get(table, named)? } else { None };
        // One it cannot see says nothing of where it is.
        let first = match first {
            Some(i) if sees_item(&ac, *kind, &i)? => Some(i),
            _ => None,
        };
        let home = project_for(ctx, w, me, optional_ref(a, "project", TEXT_MAX)?)?;
        let home = match home {
            Some(p) => Some(p),
            None => match first.as_ref().and_then(|i| i.get("projectId")).and_then(Value::as_str) {
                Some(id) => w.get(Table::Projects, id)?,
                None => None,
            },
        };
        let folder = folder_for(&ac, home.as_ref(), str(a, "folder", 200)?)?;
        let result = file_many_for(ctx, w, me, &items, folder.as_ref().map(|f| str_of(f, "_id")))?;
        return Ok(plain(json!({ "filed": result["done"], "skipped": result["skipped"],
            "folder": folder_path(ac.folders()?.as_ref(), folder.as_ref().map(|f| str_of(f, "_id"))) })));
    }
    let given: Vec<&str> = KINDS.into_iter().filter(|k| a.contains_key(*k)).collect();
    if given.len() > 1 {
        return Err(bad(format!("File one thing a call; not {}", given.join(" and "))));
    }
    let kind = given.first().copied().ok_or_else(|| bad("Give one of issue, doc, board, channel or database"))?;
    let reference = optional_ref(a, kind, 200)?.unwrap();
    let project = project_for(ctx, w, me, optional_ref(a, "project", TEXT_MAX)?)?;
    let parsed = kind_of(kind)?;
    let id = match parsed {
        ItemKind::Issue => str_of(&issue_for(w, &access(ctx, w, me), me, reference)?, "_id").to_owned(),
        ItemKind::Doc => {
            let mut args = Args::new();
            args.insert("id".into(), json!(reference));
            if let Some(p) = &project {
                args.insert("project".into(), p["_id"].clone());
            }
            str_of(&doc_for(ctx, w, me, &args, false)?.into_inner(), "_id").to_owned()
        }
        ItemKind::Board => {
            let mut args = Args::new();
            args.insert("id".into(), json!(reference));
            if let Some(p) = &project {
                args.insert("project".into(), p["_id"].clone());
            }
            str_of(&board_for(ctx, w, me, &args, Level::View)?, "_id").to_owned()
        }
        ItemKind::Database => {
            if !is_id_of(reference, Table::Databases) {
                return Err(AppError::app("not_found", "No such database"));
            }
            str_of(&database_for(ctx, w, me, reference, Level::View)?, "_id").to_owned()
        }
        ItemKind::Channel => {
            let range = Index::get(Table::Channels, "by_workspaceId_and_projectId")?
                .eq("workspaceId", me["workspaceId"].clone())
                .eq("projectId", project.as_ref().map_or(Value::Null, |p| p["_id"].clone()));
            let rows = decide(w.walk(&range, Order::Asc, None)?, 100);
            let missing = || AppError::app("not_found", format!("No channel \"{reference}\""));
            let id = if is_id_of(reference, Table::Channels) {
                reference.to_owned()
            } else {
                rows.iter()
                    .find(|c| str_of(c, "name") == reference.strip_prefix('#').unwrap_or(reference))
                    .map(|c| str_of(c, "_id").to_owned())
                    .ok_or_else(missing)?
            };
            let channel = w.get(Table::Channels, &id)?.ok_or_else(missing)?;
            let ac = access(ctx, w, me);
            if channel.get("workspaceId") != me.get("workspaceId")
                || !ac.open(channel.get("folderId").and_then(Value::as_str))?
                || !ac.can(&Place::of(&channel), Feature::Chat, Level::View)?
            {
                return Err(missing());
            }
            id
        }
    };
    let item = w.get(table_of(parsed)?, &id)?;
    let home = match item.as_ref().and_then(|i| i.get("projectId")).and_then(Value::as_str) {
        Some(id) => w.get(Table::Projects, id)?,
        None => None,
    };
    if let Some(project) = project.filter(|p| home.as_ref().and_then(|h| h.get("_id")) != p.get("_id")) {
        return Err(bad(format!(
            "That {kind} is in {}, not {}",
            home.as_ref().map_or("no project", |p| str_of(p, "name")),
            str_of(&project, "name")
        )));
    }
    let ac = access(ctx, w, me);
    let folder = folder_for(&ac, home.as_ref(), str(a, "folder", 200)?)?;
    file_item(ctx, w, me, parsed, &id, folder.as_ref().map(|f| str_of(f, "_id")))?;
    Ok(plain(json!({ "ok": true, kind: reference,
        "folder": folder_path(ac.folders()?.as_ref(), folder.as_ref().map(|f| str_of(f, "_id"))) })))
}

// TS: hub/convex/agentApi.ts:3055 (doc_update)
pub(super) fn doc_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, w, me, a, false)?;
    // A database row's page names its row, which takes a longer title than a page does.
    let title = new_text(a, "title", if truthy(doc.get().get("databaseRowId")) { 2000 } else { 200 }, js_trim)?;
    let icon = match a.get("icon") {
        Some(Value::Null) => Some(None),
        _ => new_text(a, "icon", usize::MAX, |x| x)?.map(|i| Some(i.to_owned())),
    };
    let archived = bool(a, "archived")?;
    let font = knowledge_enum(a, "font", &["default", "sans", "serif"])?.map(|f| match f {
        "sans" => Font::Sans,
        "serif" => Font::Serif,
        _ => Font::Default,
    });
    let change = DocChange { title: title.map(|t| t.to_owned()), icon, archived, font };
    update_doc(ctx, w, me, doc.get(), change)?;
    let after = w
        .get(Table::Docs, str_of(doc.get(), "_id"))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("a page went while it was updated")))?;
    let set = |k: &str| after.get(k).filter(|v| !v.is_null()).cloned();
    Ok(doc.map(|_| {
        json!({ "id": after["_id"], "title": after["title"], "icon": set("icon"), "font": set("font").unwrap_or(json!("default")),
                "archived": after["archived"] })
    }))
}
