//! Channels: adding one, renaming it or setting its topic, archiving and restoring it, the archived
//! ones an owner or admin can bring back, and deleting one for good. A port of hub/convex/channels.ts.
//!
//! Deleting a channel for good (`channels:remove`) goes through deleteForever.ts's rule
//! (delete_forever.rs) and the purge (purge.rs).

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::delete_forever::{delete_forever_for, Target};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, decider_for, in_workspace, is_admin, require_member, viewer_for, visible_folder, Decision,
    Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("channels:create", Run::Mutation(create)),
    ("channels:update", Run::Mutation(update)),
    ("channels:remove", Run::Mutation(remove)),
    ("channels:setArchived", Run::Mutation(set_archived)),
    ("channels:archived", Run::Query(archived)),
];

const GENERAL: &str = "general";

/// A name as a channel keeps it: `name.trim().toLowerCase().replace(/^#/, '').replace(/[^a-z0-9-_ ]/g,
/// '').replace(/\s+/g, '-').slice(0, 40)`. A space the filtering leaves at either end becomes a dash,
/// as there. TS: channels.ts:10
fn clean(name: &str) -> String {
    let lowered = js_trim(name).to_lowercase();
    let lowered = lowered.strip_prefix('#').unwrap_or(&lowered);
    let mut out = String::new();
    let mut gap = false;
    for c in lowered.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | ' ')) {
        if c == ' ' {
            gap = true;
            continue;
        }
        if gap {
            out.push('-');
            gap = false;
        }
        out.push(c);
    }
    if gap {
        out.push('-');
    }
    js_slice(&out, 40).to_owned()
}

fn index() -> AppResult<&'static Index> {
    Ok(Index::get(Table::Channels, "by_workspaceId_and_projectId")?)
}

fn channel(r: &Read, id: &str) -> AppResult<Doc> {
    r.get(Table::Channels, id)?.ok_or_else(|| AppError::app("not_found", "No such channel"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    topic: Option<String>,
}

/// Add a channel as a member. TS: channels.ts:13
pub fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, project_id, folder_id, name, topic } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    create_channel(ctx, w, &me, project_id, folder_id, &name, topic.as_deref())
}

/// Add a channel as `me`: the page, and agents over the API. TS: channels.ts:26
pub fn create_channel(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    project_id: Option<String>,
    folder_id: Option<String>,
    name: &str,
    topic: Option<&str>,
) -> AppResult<Value> {
    let workspace_id = str_of(me, "workspaceId").to_owned();
    if let Some(p) = &project_id {
        match w.get(Table::Projects, p)? {
            Some(p) if str_of(&p, "workspaceId") == workspace_id => {}
            _ => return Err(AppError::app("not_found", "No such project")),
        }
    }
    if let Some(f) = &folder_id {
        let Some(p) = &project_id else {
            return Err(AppError::app("bad_request", "Only things in a project go in its folders"));
        };
        visible_folder(&access(ctx, w, me), f, Some(p))?;
    }
    let place = Place { project_id: project_id.clone(), folder_id: folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &place, Feature::Chat, Level::Edit, "folder")?;
    if project_id.is_none() && str_of(me, "role") == "guest" {
        return Err(AppError::app("forbidden", "Guests cannot add workspace channels"));
    }
    let n = clean(name);
    if n.is_empty() {
        return Err(AppError::app("bad_request", "Give the channel a name"));
    }
    assert_name_free(ctx, w, me, project_id.as_deref(), &n, None)?;
    let mut doc = fields(json!({ "workspaceId": workspace_id, "name": n }));
    if let Some(p) = project_id {
        doc.insert("projectId".into(), json!(p));
    }
    if let Some(f) = folder_id {
        doc.insert("folderId".into(), json!(f));
    }
    if let Some(t) = topic {
        doc.insert("topic".into(), json!(js_slice(t, 200)));
    }
    Ok(json!(w.insert(Table::Channels, doc)?))
}

/// A room's channel names are its own. Only names you can see clash: a channel in a folder you are
/// not in may share one, and is never revealed, and so may an archived one, which is in no list.
/// #general always clashes, as every room has one. `own` is the channel coming back from the archive with the name
/// it had. Then either of the two can be renamed. A name being typed is changed where it is typed.
/// TS: channels.ts:53
fn assert_name_free(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    project_id: Option<&str>,
    n: &str,
    own: Option<&str>,
) -> AppResult<()> {
    if n == GENERAL {
        return Err(AppError::app("conflict", format!("#{n} already exists here")));
    }
    let range = index()?
        .eq("workspaceId", me["workspaceId"].clone())
        .eq("projectId", project_id.map_or(Value::Null, |p| json!(p)));
    let siblings = r.walk(&range, Order::Asc, None)?.visible_take(&viewer_for(me), &in_workspace, 200);
    let ac = access(ctx, r, me);
    for c in &siblings {
        let c = c.get();
        if str_of(c, "name") == n
            && Some(str_of(c, "_id")) != own
            && !truthy(c.get("archivedAt"))
            && ac.open(c.get("folderId").and_then(Value::as_str))?
        {
            let next = if own.is_some() { "Rename one of them first." } else { "Choose another name." };
            return Err(AppError::app("conflict", format!("#{n} already exists here. {next}")));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    channel_id: String,
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    topic: Option<String>,
}

/// TS: channels.ts:65
pub fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UpdateArgs { channel_id, name, topic } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let c = channel(w, &channel_id)?;
    let me = require_member(ctx, w, str_of(&c, "workspaceId"))?;
    update_channel(ctx, w, &me, &c, name.as_deref(), topic.as_deref())?;
    Ok(Value::Null)
}

/// Rename a channel or set its topic, with edit access to chat where it is: the page, and agents over
/// the API. TS: channels.ts:77
pub fn update_channel(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    c: &Doc,
    name: Option<&str>,
    topic: Option<&str>,
) -> AppResult<()> {
    assert_can_at(ctx, w, me, &Place::of(c), Feature::Chat, Level::Edit, "channel")?;
    let mut patch = Doc::new();
    if let Some(name) = name.map(clean).filter(|n| n != str_of(c, "name")) {
        if name.is_empty() {
            return Err(AppError::app("bad_request", "Give the channel a name"));
        }
        // Every room keeps one #general: agents and new members land there.
        if str_of(c, "name") == GENERAL {
            return Err(AppError::app("bad_request", "Every room keeps its general channel, so it cannot be renamed"));
        }
        assert_name_free(ctx, w, me, c.get("projectId").and_then(Value::as_str), &name, None)?;
        patch.insert("name".into(), json!(name));
    }
    if let Some(topic) = topic {
        patch.insert("topic".into(), json!(js_slice(topic, 200)));
    }
    w.patch(Table::Channels, str_of(c, "_id"), patch)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    channel_id: String,
    confirm: String,
}

/// Delete a channel for good, with everything said in it, once its name is typed with its #. Owners and
/// admins only; general stays. TS: channels.ts:93
pub fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveArgs { channel_id, confirm } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let c = channel(w, &channel_id)?;
    let me = require_member(ctx, w, str_of(&c, "workspaceId"))?;
    delete_forever_for(ctx, w, &me, &Target::Channel(channel_id), &confirm)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetArchivedArgs {
    channel_id: String,
    archived: bool,
}

/// Archive a channel, or restore it. Owners and admins only; general stays. An archived channel is out
/// of every list, keeps what was said, and takes no new messages until it is restored.
/// TS: channels.ts:106
pub fn set_archived(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SetArchivedArgs { channel_id, archived } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let c = channel(w, &channel_id)?;
    let me = require_member(ctx, w, str_of(&c, "workspaceId"))?;
    archive_channel(ctx, w, &me, &c, archived)?;
    Ok(Value::Null)
}

/// Archive or restore a channel `me` can see. An agent decides as its device's owner, never in a run
/// (`decider_for`). TS: channels.ts:118
pub fn archive_channel(ctx: &Ctx, w: &Write, me: &Doc, c: &Doc, archived: bool) -> AppResult<()> {
    assert_can_at(ctx, w, me, &Place::of(c), Feature::Chat, Level::View, "channel")?;
    if !is_admin(&decider_for(ctx, w, me, Decision::Decide)?) {
        return Err(AppError::app("forbidden", "Only an owner or admin can archive a channel"));
    }
    if str_of(c, "name") == GENERAL {
        return Err(AppError::app("bad_request", "Every room keeps its general channel"));
    }
    if !archived {
        let id = str_of(c, "_id");
        assert_name_free(ctx, w, me, c.get("projectId").and_then(Value::as_str), str_of(c, "name"), Some(id))?;
    }
    if archived {
        super::run_requests::end_for(w, "channelId", str_of(c, "_id"))?;
    }
    let at = if archived { js_number(now_ms()) } else { Value::Null };
    w.patch(Table::Channels, str_of(c, "_id"), fields(json!({ "archivedAt": at })))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchivedArgs {
    workspace_id: String,
}

/// The workspace's archived channels an owner or admin can see, newest archived first.
/// TS: channels.ts:127
pub fn archived(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ArchivedArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, r, &workspace_id)?;
    if !is_admin(&me) {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    }
    let ac = access(ctx, r, &me);
    let failed = std::cell::RefCell::new(None);
    let range = index()?.eq("workspaceId", json!(workspace_id));
    let keep = |v: &Viewer, c: &Doc| {
        if failed.borrow().is_some() || !in_workspace(v, c) || !truthy(c.get("archivedAt")) {
            return false;
        }
        ac.open(c.get("folderId").and_then(Value::as_str)).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            false
        })
    };
    let walk = r.walk(&range, Order::Asc, None)?.take_while(|_| failed.borrow().is_none());
    let (rows, _) = walk.visible_page(&viewer_for(&me), &keep, 200);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let mut out: Vec<Visible<Value>> = rows
        .into_iter()
        .map(|c| {
            c.map(|c| {
                let mut row = json!({ "_id": c["_id"], "name": c["name"], "archivedAt": c["archivedAt"] });
                if let Some(p) = c.get("projectId") {
                    row["projectId"] = p.clone();
                }
                row
            })
        })
        .collect();
    let at = |v: &Visible<Value>| v.get()["archivedAt"].as_f64().unwrap_or_default();
    out.sort_by(|a, b| at(b).total_cmp(&at(a)));
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[cfg(test)]
mod tests;
