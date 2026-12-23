//! The workspace shares a default, and the themes its people offer. The account owns its choice and theme library.
//!
//! What a maker adds to a theme (`own`, own.rs) travels beside the themes in `get`, and `list` leaves it out. An app
//! from before the maker refuses a theme with a field it does not know. This way it shows the same colours without
//! the rest, and what it writes back keeps what it never saw.
use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, no_args};
use super::boot::workspace_args;
use super::prosemirror::take_rows;
use super::{fields, str_of, Functions, Run};
use crate::access::{
    assert_open, in_workspace, is_admin, require_account_user, require_member, seen_member, viewer_of, workspace_scope,
};
use crate::rpc::{Ctx, Reply};

pub(crate) mod model;
mod own;
mod pictures;
#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[
    ("appearance:get", Run::Query(get)),
    ("appearance:setPersonal", Run::Mutation(set_personal)),
    ("appearance:setWorkspace", Run::Mutation(set_workspace)),
    ("appearance:list", Run::Query(list)),
    ("appearance:save", Run::Mutation(save)),
    ("appearance:remove", Run::Mutation(remove)),
    ("appearance:library", Run::Query(library)),
    ("appearance:addPicture", Run::Mutation(pictures::add)),
    ("appearance:picture", Run::Action(pictures::load)),
    ("appearance:offers", Run::Query(offers)),
    ("appearance:offer", Run::Mutation(offer)),
    ("appearance:withdraw", Run::Mutation(withdraw)),
];

/// The most themes a person keeps, and a workspace has on offer.
const MAX_SAVED: u64 = 100;
const MAX_OFFERS: u64 = 40;

fn mine(v: &Viewer, d: &Doc) -> bool {
    str_of(d, "userId") == v.user_id
}

/// Takes what its maker added out of the theme a choice carries.
fn part(choice: &mut Value) -> Value {
    choice.get_mut("custom").and_then(Value::as_object_mut).and_then(|t| t.remove("own")).unwrap_or_default()
}

fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace = workspace_args(a)?;
    let Some((viewer, _)) = seen_member(ctx, r, &workspace)? else { return Ok(Visible::empty()) };
    let default = r
        .first(Table::WorkspaceAppearance, &[("workspaceId", json!(workspace))])?
        .and_then(|d| check(&viewer, d, &in_workspace))
        .map(|d| d.map(|mut d| d.remove("value").unwrap_or_default()))
        .unwrap_or_else(Visible::empty);
    let can_save = workspace_scope(ctx).is_none();
    let personal = if can_save {
        r.first(Table::AppearancePreferences, &[("userId", json!(viewer.user_id))])?
            .and_then(|d| check(&viewer, d, &mine))
            .map(|d| d.map(|mut d| d.remove("value").unwrap_or_default()))
            .unwrap_or_else(Visible::empty)
    } else {
        Visible::empty()
    };
    Ok(default.zip(personal).map(|(mut workspace, mut personal)| {
        let own = json!({"workspace":part(&mut workspace),"personal":part(&mut personal)});
        let mut reply = json!({"workspace":workspace,"personal":personal,"canSave":can_save});
        if own["workspace"].is_object() || own["personal"].is_object() {
            reply["own"] = own;
        }
        reply
    }))
}

/// A theme written by an app that never saw what its maker added keeps it.
fn keep_own(theme: &mut Value, stored: Option<&Value>) {
    let Some(stored) = stored.filter(|s| s["id"] == theme["id"]) else { return };
    if let (None, Some(own)) = (theme.get("own"), stored.get("own")) {
        theme["own"] = own.clone();
    }
}

// A null choice restores inheritance. Derive the stored keys from the checked lookup.
fn put(w: &Write, table: Table, keys: &[(&str, Value)], value: Value) -> AppResult<Value> {
    if let Some(d) = w.first(table, keys)? {
        if value.is_null() {
            w.delete(table, str_of(&d, "_id"))?;
        } else {
            w.patch(table, str_of(&d, "_id"), fields(json!({"value":value})))?;
        }
    } else if !value.is_null() {
        let mut row = fields(json!({"value":value}));
        for (key, val) in keys {
            row.insert((*key).to_owned(), val.clone());
        }
        w.insert(table, row)?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    value: Value,
}

fn set_personal(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Choice { value } = args(a)?;
    let user = require_account_user(ctx, w)?;
    let mut value = model::preference(value)?;
    let keys = [("userId", user["_id"].clone())];
    if let Some(theme) = value.get_mut("custom") {
        let before = w.first(Table::AppearancePreferences, &keys)?;
        keep_own(theme, before.as_ref().and_then(|d| d.get("value")?.get("custom")));
        pictures::keep(ctx, w, theme, Some(&user["_id"]), None)?;
    }
    put(w, Table::AppearancePreferences, &keys, value)?;
    pictures::tidy_person(w, &user["_id"])?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DefaultChoice {
    workspace_id: String,
    value: Value,
}

fn set_workspace(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DefaultChoice { workspace_id, value } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "kind") != "human" || !is_admin(&me) {
        return Err(AppError::app("forbidden", "Only owners and admins can change the workspace appearance"));
    }
    assert_open(w, &workspace_id)?;
    let mut value = model::preference(value)?;
    let keys = [("workspaceId", json!(workspace_id))];
    if let Some(theme) = value.get_mut("custom") {
        let before = w.first(Table::WorkspaceAppearance, &keys)?;
        keep_own(theme, before.as_ref().and_then(|d| d.get("value")?.get("custom")));
        share(ctx, w, theme, &workspace_id)?;
    }
    put(w, Table::WorkspaceAppearance, &keys, value)?;
    pictures::tidy_workspace(w, &workspace_id)?;
    Ok(Value::Null)
}

/// Makes a theme ready for other people: its picture becomes the workspace's, and free CSS stays with its writer.
fn share(ctx: &Ctx, w: &Write, theme: &mut Value, workspace: &str) -> AppResult<()> {
    if theme.pointer("/own/css").is_some() {
        return Err(AppError::app("bad_request", "Your own CSS can't be shared. Share the parts that travel instead"));
    }
    pictures::keep(ctx, w, theme, None, Some(workspace))
}

/// This person's saved themes, whole.
fn library(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let user = require_account_user(ctx, r)?;
    let viewer = viewer_of(r, &user)?;
    let rows = r.scan(Table::SavedThemes, &[("userId", user["_id"].clone())], Order::Asc, None)?;
    Ok(Visible::from_rows(rows.visible_take(&viewer, &mine, usize::MAX))
        .flatten()
        .map(|rows| Value::Array(rows.into_iter().map(|mut row| row.remove("value").unwrap_or_default()).collect())))
}

/// The same for an app from before the maker.
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    Ok(library(ctx, r, a)?.map(|mut themes| {
        for theme in themes.as_array_mut().into_iter().flatten() {
            theme.as_object_mut().and_then(|t| t.remove("own"));
        }
        themes
    }))
}

fn save(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Choice { value } = args(a)?;
    let user = require_account_user(ctx, w)?;
    let mut theme = model::read(value)?;
    let keys = [("userId", user["_id"].clone()), ("themeId", theme["id"].clone())];
    match w.first(Table::SavedThemes, &keys)? {
        Some(before) => keep_own(&mut theme, before.get("value")),
        None if w.count(Table::SavedThemes, &keys[..1])? >= MAX_SAVED => {
            return Err(AppError::app("limit", "You can keep 100 themes. Remove one you no longer use first"));
        }
        None => {}
    }
    pictures::keep(ctx, w, &mut theme, Some(&user["_id"]), None)?;
    put(w, Table::SavedThemes, &keys, theme)?;
    pictures::tidy_person(w, &user["_id"])?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Remove {
    theme_id: String,
}

fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Remove { theme_id } = args(a)?;
    let user = require_account_user(ctx, w)?;
    if !model::id(&theme_id) {
        return Err(AppError::app("bad_request", "Invalid theme id"));
    }
    put(w, Table::SavedThemes, &[("userId", user["_id"].clone()), ("themeId", json!(theme_id))], Value::Null)?;
    pictures::tidy_person(w, &user["_id"])?;
    Ok(Value::Null)
}

fn rows_in(r: &Read, table: Table, workspace: &str) -> AppResult<Vec<Doc>> {
    Ok(take_rows(r.scan(table, &[("workspaceId", json!(workspace))], Order::Asc, None)?, usize::MAX))
}

/// The themes people here offered to each other. Guests are not shown them.
fn offers(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace)? else { return Ok(Visible::empty()) };
    if !pictures::may_share(me.get()) {
        return Ok(Visible::empty());
    }
    let rows = r.scan(Table::WorkspaceThemes, &[("workspaceId", json!(workspace))], Order::Asc, None)?;
    Ok(Visible::from_rows(rows.visible_take(&viewer, &in_workspace, MAX_OFFERS as usize)).flatten().map(|rows| {
        let shown = rows.into_iter().map(|mut row| json!({"theme":row.remove("value"),"by":row.remove("offeredBy")}));
        Value::Array(shown.collect())
    }))
}

fn sharer(ctx: &Ctx, w: &Write, workspace: &str) -> AppResult<Doc> {
    id_arg(workspace, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, workspace)?;
    if !pictures::may_share(&me) {
        return Err(AppError::app("forbidden", "Only people in this workspace can offer themes"));
    }
    assert_open(w, workspace)?;
    Ok(me)
}

/// Offers this person's theme to everyone in the workspace, or puts their newer version in its place.
fn offer(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DefaultChoice { workspace_id, value } = args(a)?;
    let me = sharer(ctx, w, &workspace_id)?;
    let mut theme = model::read(value)?;
    let keys = [("workspaceId", json!(workspace_id)), ("themeId", theme["id"].clone())];
    let before = w.first(Table::WorkspaceThemes, &keys)?;
    if before.as_ref().is_some_and(|d| d.get("offeredBy") != me.get("_id")) {
        return Err(AppError::app("forbidden", "Someone else offered this theme. Offer yours under its own name"));
    }
    if before.is_none() && w.count(Table::WorkspaceThemes, &keys[..1])? >= MAX_OFFERS {
        return Err(AppError::app("limit", "This workspace has 40 themes on offer. Take one back first"));
    }
    share(ctx, w, &mut theme, &workspace_id)?;
    if let Some(d) = before {
        w.patch(Table::WorkspaceThemes, str_of(&d, "_id"), fields(json!({"value":theme})))?;
    } else {
        let row = json!({"workspaceId":workspace_id,"themeId":theme["id"],"offeredBy":me["_id"],"value":theme});
        w.insert(Table::WorkspaceThemes, fields(row))?;
    }
    pictures::tidy_workspace(w, &workspace_id)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Withdraw {
    workspace_id: String,
    theme_id: String,
}

/// Takes a theme off offer. Whoever kept it has their own copy.
fn withdraw(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Withdraw { workspace_id, theme_id } = args(a)?;
    let me = sharer(ctx, w, &workspace_id)?;
    let keys = [("workspaceId", json!(workspace_id)), ("themeId", json!(theme_id))];
    let Some(offer) = w.first(Table::WorkspaceThemes, &keys)? else { return Ok(Value::Null) };
    if !pictures::may_withdraw(&me, &offer) {
        return Err(AppError::app(
            "forbidden",
            "Only whoever offered this theme, an owner or an admin can take it back",
        ));
    }
    w.delete(Table::WorkspaceThemes, str_of(&offer, "_id"))?;
    pictures::tidy_workspace(w, &workspace_id)?;
    Ok(Value::Null)
}
