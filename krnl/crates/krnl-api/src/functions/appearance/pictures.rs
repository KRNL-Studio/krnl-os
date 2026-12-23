//! The picture under a theme. A person's own is theirs alone. A theme they offer, or one that is the workspace's
//! default, gets a copy that belongs to the workspace, and whoever keeps that theme gets a copy of their own. So a
//! theme never points at a file its wearer may not read, and nobody learns that a theme they made is being worn.
//!
//! Each `themePictures` row claims one stored file. With `userId` it is that person's. Without one it is the
//! workspace's, for as long as its default or an offer uses it.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::args::{args, id_arg};
use super::super::prosemirror::take_rows;
use super::super::{fields, now_ms, str_of};
use crate::access::{assert_open, is_admin, member_of, require_account_user, require_member, workspace_scope};
use crate::rpc::{ActionCtx, Ctx};
use crate::storage::{self, Limits};

/// The most a picture may be: the maker makes it smaller than this first.
const MAX_PICTURE: usize = 400 * 1024;
const MAX_SIDE: u16 = 1600;
/// How many a person may have at once, and how long one no theme uses yet is kept while they work.
const MAX_PICTURES: usize = 120;
const KEPT_MS: f64 = 24. * 60. * 60_000.;

fn two(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*b.get(at)?, *b.get(at + 1)?]))
}

/// Whether these bytes are one picture and nothing else. A camera writes where and when a photo was taken in parts
/// of its own (Exif, XMP, IPTC, comments), and anything can be left after the end. None of that gets in.
pub(super) fn plain_jpeg(b: &[u8]) -> bool {
    fn walk(b: &[u8]) -> Option<bool> {
        if !b.starts_with(&[0xff, 0xd8]) {
            return Some(false);
        }
        let mut at = 2;
        let mut sized = false;
        loop {
            if *b.get(at)? != 0xff {
                return Some(false);
            }
            let marker = *b.get(at + 1)?;
            at += 2;
            if marker == 0xd9 {
                return Some(sized && at == b.len());
            }
            let length = usize::from(two(b, at)?);
            match marker {
                // JFIF, without the small copy it can hold.
                0xe0 if length == 16 => {}
                0xdb | 0xc4 | 0xdd => {}
                0xc0..=0xc2 if !sized => {
                    let (height, width) = (two(b, at + 3)?, two(b, at + 5)?);
                    sized = (1..=MAX_SIDE).contains(&width) && (1..=MAX_SIDE).contains(&height);
                    if !sized {
                        return Some(false);
                    }
                }
                0xda if sized => {
                    at += length;
                    // The scan itself, up to the next marker. A stuffed byte and a restart are part of it.
                    while *b.get(at)? != 0xff || matches!(*b.get(at + 1)?, 0 | 0xd0..=0xd7) {
                        at += 1;
                    }
                    continue;
                }
                _ => return Some(false),
            }
            at += length;
        }
    }
    walk(b) == Some(true)
}

fn row_of(r: &Read, file: &str) -> AppResult<Option<Doc>> {
    Ok(r.first(Table::ThemePictures, &[("storageId", json!(file))])?)
}

fn file_in(theme: &Value) -> Option<&str> {
    theme.pointer("/own/picture/file")?.as_str()
}

/// The theme a workspace's default brings with it.
fn default_theme(r: &Read, workspace: &str) -> AppResult<Option<Value>> {
    let row = r.first(Table::WorkspaceAppearance, &[("workspaceId", json!(workspace))])?;
    Ok(row.and_then(|d| d.get("value")?.get("custom").cloned()))
}

/// Whether this person may have this picture: their own, the workspace's for its people, and for a guest only the
/// one the workspace's default shows them.
fn may_see(ctx: &Ctx, r: &Read, row: &Doc) -> AppResult<bool> {
    if let Some(owner) = row.get("userId") {
        return Ok(workspace_scope(ctx).is_none() && ctx.user(r)?.is_some_and(|u| u["_id"] == *owner));
    }
    let workspace = str_of(row, "workspaceId");
    let Some(me) = member_of(ctx, r, workspace)? else { return Ok(false) };
    if str_of(&me, "role") != "guest" {
        return Ok(true);
    }
    Ok(default_theme(r, workspace)?.is_some_and(|t| file_in(&t) == Some(str_of(row, "storageId"))))
}

/// Points the theme at a copy that belongs to `to`: a person, or the workspace for `None`. A picture that is gone,
/// or was never theirs to see, is left out, and the theme shows its print instead.
pub(super) fn keep(
    ctx: &Ctx,
    w: &Write,
    theme: &mut Value,
    to: Option<&Value>,
    workspace: Option<&str>,
) -> AppResult<()> {
    let Some(file) = file_in(theme).map(str::to_owned) else { return Ok(()) };
    let kept = match row_of(w, &file)? {
        Some(row) if may_see(ctx, w, &row)? => copy_for(ctx, w, &row, to, workspace)?,
        _ => None,
    };
    let own = theme["own"].as_object_mut().expect("checked");
    match kept {
        Some(row) => {
            own["picture"]["file"] = row["storageId"].clone();
            own["picture"]["hash"] = row["hash"].clone();
        }
        None => {
            own.remove("picture");
        }
    }
    Ok(())
}

fn copy_for(ctx: &Ctx, w: &Write, row: &Doc, to: Option<&Value>, workspace: Option<&str>) -> AppResult<Option<Doc>> {
    let workspace = workspace.unwrap_or(str_of(row, "workspaceId"));
    if row.get("userId") == to && (to.is_some() || str_of(row, "workspaceId") == workspace) {
        return Ok(Some(row.clone()));
    }
    let same = |d: &Doc| d.get("hash") == row.get("hash");
    let there = match to {
        Some(user) => rows_of(w, "userId", user)?.into_iter().find(same),
        None => {
            rows_of(w, "workspaceId", &json!(workspace))?.into_iter().find(|d| d.get("userId").is_none() && same(d))
        }
    };
    if there.is_some() {
        return Ok(there);
    }
    let Some(me) = member_of(ctx, w, workspace)? else { return Ok(None) };
    let file = str_of(row, "storageId");
    let copy = storage::copy_stored_file(w, ctx.app, file, workspace, str_of(&me, "_id"), Limits::default())?;
    insert(w, workspace, &copy, row["hash"].clone(), to).map(Some)
}

fn insert(w: &Write, workspace: &str, file: &str, hash: Value, user: Option<&Value>) -> AppResult<Doc> {
    let mut row = fields(json!({"workspaceId":workspace,"storageId":file,"hash":hash,"at":now_ms()}));
    if let Some(user) = user {
        row.insert("userId".into(), user.clone());
    }
    w.insert(Table::ThemePictures, row.clone())?;
    Ok(row)
}

fn rows_of(r: &Read, field: &str, value: &Value) -> AppResult<Vec<Doc>> {
    let rows = r.scan(Table::ThemePictures, &[(field, value.clone())], Order::Asc, None)?;
    Ok(take_rows(rows, usize::MAX))
}

fn drop_row(w: &Write, row: &Doc) -> AppResult<()> {
    w.delete(Table::ThemePictures, str_of(row, "_id"))?;
    Ok(storage::delete(w, str_of(row, "storageId"))?)
}

/// Lets go of this person's pictures that none of their themes use, once they have had a day to use them.
pub(super) fn tidy_person(w: &Write, user: &Value) -> AppResult<()> {
    let by = [("userId", user.clone())];
    let saved = take_rows(w.scan(Table::SavedThemes, &by, Order::Asc, None)?, usize::MAX);
    let worn = w.first(Table::AppearancePreferences, &by)?;
    let mut themes: Vec<&Value> = saved.iter().filter_map(|d| d.get("value")).collect();
    themes.extend(worn.as_ref().and_then(|d| d.get("value")?.get("custom")));
    let used: Vec<&str> = themes.into_iter().filter_map(file_in).collect();
    for row in rows_of(w, "userId", user)? {
        let old = row.get("at").and_then(Value::as_f64).is_none_or(|at| at < now_ms() - KEPT_MS);
        if old && !used.contains(&str_of(&row, "storageId")) {
            drop_row(w, &row)?;
        }
    }
    Ok(())
}

/// The same for the workspace, whose copies are made only as something starts to use them.
pub(super) fn tidy_workspace(w: &Write, workspace: &str) -> AppResult<()> {
    let by = json!(workspace);
    let offers = super::rows_in(w, Table::WorkspaceThemes, workspace)?;
    let default = default_theme(w, workspace)?;
    let mut used: Vec<&str> = offers.iter().filter_map(|d| file_in(d.get("value")?)).collect();
    used.extend(default.as_ref().and_then(file_in));
    for row in rows_of(w, "workspaceId", &by)? {
        if row.get("userId").is_none() && !used.contains(&str_of(&row, "storageId")) {
            drop_row(w, &row)?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Add {
    workspace_id: String,
    data: String,
}

/// Keeps a picture this person's maker made, with the files of the workspace they are in.
pub(super) fn add(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Add { workspace_id, data } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let user = require_account_user(ctx, w)?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "kind") != "human" || str_of(&me, "role") == "guest" {
        return Err(AppError::app("forbidden", "Guests can't keep pictures in this workspace"));
    }
    assert_open(w, &workspace_id)?;
    if data.len() > MAX_PICTURE.div_ceil(3) * 4 {
        return Err(AppError::app("too_large", "A theme's picture must be at most 400 KB"));
    }
    let bytes = STANDARD.decode(&data).ok().filter(|b| plain_jpeg(b));
    let bytes = bytes.ok_or_else(|| AppError::app("bad_request", "That is not a picture a theme can use"))?;
    tidy_person(w, &user["_id"])?;
    let hash = json!(storage::digest(&bytes));
    let mine = rows_of(w, "userId", &user["_id"])?;
    if let Some(row) = mine.iter().find(|d| d.get("hash") == Some(&hash)) {
        w.patch(Table::ThemePictures, str_of(row, "_id"), fields(json!({"at":now_ms()})))?;
        return Ok(json!({"file":row["storageId"],"hash":hash}));
    }
    if mine.len() >= MAX_PICTURES {
        return Err(AppError::app("limit", "You have too many theme pictures. Remove a theme you no longer use"));
    }
    let file = storage::store_imported(w, ctx.app, &workspace_id, str_of(&me, "_id"), "image/jpeg", &bytes)?;
    insert(w, &workspace_id, &file, hash.clone(), Some(&user["_id"]))?;
    Ok(json!({"file":file,"hash":hash}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Load {
    file: String,
}

/// The picture's bytes. One that is gone and one that is not this person's to see are refused in the same words.
pub(super) fn load(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let Load { file } = args(a)?;
    id_arg(&file, Table::Storage, "file")?;
    let stored = ctx.query(|ctx, r| {
        let Some(row) = row_of(r, &file)? else { return Ok(None) };
        if !may_see(ctx, r, &row)? {
            return Ok(None);
        }
        Ok(r.get(Table::Storage, &file)?)
    })?;
    let none = || AppError::app("forbidden", "No access to that picture");
    let stored = stored.ok_or_else(none)?;
    let size = stored.get("size").and_then(Value::as_u64).unwrap_or(0);
    let key = stored.get("key").or_else(|| stored.get("path")).and_then(Value::as_str).unwrap_or_default();
    if size == 0 || size > MAX_PICTURE as u64 {
        return Err(none());
    }
    let bytes = storage::stored_range(ctx.app, key, size, 0, size - 1)?;
    Ok(json!({"data":STANDARD.encode(bytes)}))
}

pub(super) fn may_share(me: &Doc) -> bool {
    str_of(me, "kind") == "human" && str_of(me, "role") != "guest"
}

pub(super) fn may_withdraw(me: &Doc, offer: &Doc) -> bool {
    is_admin(me) || offer.get("offeredBy") == me.get("_id")
}
