//! The agent API's folders and channels: hub/convex/agentApi.ts:2184-2242, :2301-2323,
//! :2336-2356. Organisation uses the same core functions as the app; access and archiving
//! decisions go through their device owner checks there.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{fewer, fits, need, need_max, optional_ref, str, Args, TEXT_MAX};
use super::names::{folder_for, member_for, project_for};
use super::reads::Take;
use super::writes::{bool, plain};
use super::Verified;
use crate::access::{access, folder_path, viewer_for, Feature, Folders, Level, Place};
use crate::functions::channels::{archive_channel, create_channel, update_channel};
use crate::functions::chat::not_archived;
use crate::functions::folders::{create_folder, move_folder, remove_folder, rename_folder, set_folder_access};
use crate::functions::js::{js_trim, truthy};
use crate::functions::str_of;
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

// TS: hub/convex/agentApi.ts:113 (newText)
fn new_text<'a>(a: &'a Args, k: &str, max: usize, kept: impl FnOnce(&str) -> String) -> AppResult<Option<&'a str>> {
    let Some(x) = a.get(k) else { return Ok(None) };
    let x = x.as_str().ok_or_else(|| bad(format!("{k} must be text")))?;
    fits(k, &kept(x), max)?;
    Ok(Some(x))
}

// TS: hub/convex/agentApi.ts:792 (inProject)
pub(super) fn in_project(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    reference: Option<&str>,
    item: &Doc,
    what: &str,
) -> AppResult<()> {
    if let Some(project) = project_for(ctx, r, me, reference)? {
        if item.get("projectId").and_then(Value::as_str) != Some(id(&project)) {
            return Err(bad(format!("That {what} is not in {}", str_of(&project, "name"))));
        }
    }
    Ok(())
}

// TS: hub/convex/agentApi.ts:922 (channelFor)
pub(super) fn channel_for(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Doc> {
    let reference = need_max(a, "channel", 100)?;
    let project_ref = optional_ref(a, "project", TEXT_MAX)?;
    let ac = access(ctx, r, me);
    let sees = |c: &Doc| -> AppResult<bool> {
        Ok(c.get("workspaceId") == me.get("workspaceId") && ac.can(&Place::of(c), Feature::Chat, Level::View)?)
    };
    if is_id_of(reference, Table::Channels) {
        if let Some(c) = r.get(Table::Channels, reference)? {
            if sees(&c)? {
                in_project(ctx, r, me, project_ref, &c, "channel")?;
                return Ok(c);
            }
        }
    }
    let project = project_for(ctx, r, me, project_ref)?;
    let name = js_trim(reference).strip_prefix('#').unwrap_or(js_trim(reference)).to_lowercase();
    let viewer = viewer_for(me);
    let mut take = Take::new(&viewer, 20, usize::MAX);
    take.feed(
        r.scan(
            Table::Channels,
            &[("workspaceId", me["workspaceId"].clone()), ("projectId", json!(project.as_ref().map(id)))],
            Order::Asc,
            None,
        )?,
        &|c| Ok(str_of(c, "name") == name && sees(c)?),
    )?;
    let rows: Vec<Doc> = take.finish().0.into_iter().map(Visible::into_inner).collect();
    let live: Vec<&Doc> = rows.iter().filter(|c| !truthy(c.get("archivedAt"))).collect();
    if live.len() == 1 {
        return Ok(live[0].clone());
    }
    if live.is_empty() && rows.len() == 1 {
        return Ok(rows[0].clone());
    }
    if rows.len() > 1 {
        return Err(AppError::app("conflict", format!("More than one channel here is called #{name}. Use its id.")));
    }
    let place =
        project.as_ref().map_or_else(|| "outside a project".to_owned(), |p| format!("in {}", str_of(p, "name")));
    Err(AppError::app("not_found", format!("No channel #{name} {place}. Name the project, or use the channel's id.")))
}

fn folder_result(all: &Folders, folder: Doc, project: &Doc) -> Visible<Value> {
    let mut rows: Vec<Doc> = all.iter().filter(|f| id(f) != id(&folder)).cloned().collect();
    rows.push(folder.clone());
    let path = folder_path(&Folders::new(rows, all.truncated), Some(id(&folder)));
    plain(json!({ "id": id(&folder), "path": path, "project": project["name"] }))
}

// TS: hub/convex/agentApi.ts:2184 (folder_add)
pub(super) fn folder_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("a named project");
    let ac = access(ctx, w, me);
    let parent = folder_for(&ac, Some(&project), str(a, "parent", 200)?)?;
    let folder = create_folder(ctx, w, me, id(&project), parent.as_ref().map(id), need_max(a, "name", 60)?)?;
    let all = ac.folders()?;
    Ok(folder_result(&all, w.get(Table::Folders, &folder)?.expect("the folder just made"), &project))
}

// TS: hub/convex/agentApi.ts:2218 (folder_update)
pub(super) fn folder_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("a named project");
    let ac = access(ctx, w, me);
    let folder = folder_for(&ac, Some(&project), Some(need_max(a, "folder", 200)?))?.expect("a named folder");
    let name = new_text(a, "name", 60, |x| {
        js_trim(x)
            .split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    })?;
    let moving = a.contains_key("parent") || a.contains_key("before");
    if name.is_none() && !moving {
        return Err(bad("Give a new name, a parent or before"));
    }
    if let Some(name) = name {
        rename_folder(ctx, w, me, id(&folder), name)?;
    }
    if moving {
        let parent = match a.get("parent") {
            None => folder.get("parentId").and_then(Value::as_str).map(str::to_owned),
            Some(Value::Null) => None,
            Some(Value::String(s)) if s.is_empty() => None,
            Some(_) => Some(
                id(&folder_for(&ac, Some(&project), Some(need_max(a, "parent", 200)?))?.expect("a named parent"))
                    .to_owned(),
            ),
        };
        let before = folder_for(&ac, Some(&project), optional_ref(a, "before", 200)?)?;
        move_folder(ctx, w, me, id(&folder), parent.as_deref(), before.as_ref().map(id))?;
    }
    let now = w.get(Table::Folders, id(&folder))?.expect("the folder just updated");
    let all = ac.folders()?;
    Ok(folder_result(&all, now, &project))
}

// TS: hub/convex/agentApi.ts:2238 (folder_delete)
pub(super) fn folder_delete(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("a named project");
    let folder =
        folder_for(&access(ctx, w, me), Some(&project), Some(need_max(a, "folder", 200)?))?.expect("a named folder");
    Ok(plain(json!({ "moved": remove_folder(ctx, w, me, id(&folder))? })))
}

// TS: hub/convex/agentApi.ts:2301 (channel_add)
pub(super) fn channel_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("a named project");
    let folder = folder_for(&access(ctx, w, me), Some(&project), str(a, "folder", 200)?)?;
    let channel = create_channel(
        ctx,
        w,
        me,
        Some(id(&project).to_owned()),
        folder.as_ref().map(|f| id(f).to_owned()),
        need_max(a, "name", 40)?,
        str(a, "topic", 200)?,
    )?;
    let row = w.get(Table::Channels, channel.as_str().expect("a channel id"))?.expect("the channel just made");
    Ok(plain(json!({ "id": channel, "name": row["name"], "project": project["name"] })))
}

// TS: hub/convex/agentApi.ts:2309 (channel_update)
pub(super) fn channel_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let name = new_text(a, "name", 40, |x| js_trim(x).strip_prefix('#').unwrap_or(js_trim(x)).to_owned())?;
    let topic = new_text(a, "topic", 200, |x| js_trim(x).to_owned())?;
    let archived = bool(a, "archived")?;
    if name.is_none() && topic.is_none() && archived.is_none() {
        return Err(bad("Give a new name, a topic or archived"));
    }
    let c = channel_for(ctx, w, me, a)?;
    let editing = name.is_some() || topic.is_some();
    if archived == Some(false) {
        archive_channel(ctx, w, me, &c, false)?;
    } else if editing && truthy(c.get("archivedAt")) {
        return Err(match not_archived(&c).expect_err("an archived channel") {
            AppError::App { message, .. } => bad(format!("{message} Pass archived: false to restore it.")),
            other => other,
        });
    }
    if editing {
        update_channel(ctx, w, me, &w.get(Table::Channels, id(&c))?.expect("the channel"), name, topic)?;
    }
    if archived == Some(true) {
        archive_channel(ctx, w, me, &w.get(Table::Channels, id(&c))?.expect("the channel"), true)?;
    }
    let after = w.get(Table::Channels, id(&c))?.expect("the channel just updated");
    let mut out = json!({ "id": id(&after), "name": after["name"], "archived": truthy(after.get("archivedAt")) });
    if truthy(after.get("topic")) {
        out["topic"] = after["topic"].clone();
    }
    Ok(plain(out))
}

// TS: hub/convex/agentApi.ts:2336 (folder_access)
pub(super) fn folder_access(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("a named project");
    let ac = access(ctx, w, me);
    let folder = folder_for(&ac, Some(&project), Some(need_max(a, "folder", 200)?))?.expect("a named folder");
    if a.get("members") == Some(&Value::Null) {
        set_folder_access(ctx, w, me, id(&folder), None)?;
        return Ok(plain(json!({ "folder": folder["name"], "restricted": false })));
    }
    let members = match a.get("members") {
        Some(Value::Array(xs)) if xs.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty())) => xs,
        _ => {
            return Err(bad(
                "members must be a list of names or ids, or null to open the folder to everyone in the project",
            ))
        }
    };
    fewer("members", members.len(), 500)?;
    let mut ids = Vec::new();
    for reference in members {
        ids.push(id(&member_for(w, me, reference.as_str())?.expect("a named member")).to_owned());
    }
    set_folder_access(ctx, w, me, id(&folder), Some(&ids))?;
    let after = w.get(Table::Folders, id(&folder))?.expect("the folder just updated");
    let mut names = Vec::new();
    for x in after.get("restrictedTo").and_then(Value::as_array).into_iter().flatten() {
        let member = w.get(Table::Members, x.as_str().expect("a member id"))?;
        names.push(member.as_ref().map_or("someone", |m| str_of(m, "name")).to_owned());
    }
    Ok(plain(json!({ "folder": after["name"], "restricted": true, "members": names })))
}
