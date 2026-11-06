//! Agent keys: a device's key made by hand, the keys a workspace's owners and admins list and revoke,
//! and what the agent API asks of a bearer token. A port of hub/convex/keys.ts.
//!
//! A key is shown once, when it is made, and only its SHA-256 is stored (`tokenHash`), with its last
//! four characters as a hint.

use std::collections::HashMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use krnl_core::access::{Viewer, Visible};
use krnl_core::{unported, AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::js::{js_slice, js_trim, truthy};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    assert_open, deletion_day, in_workspace, is_admin, key_agents, require_member, unique, viewer_for, Level, Perms,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions =
    &[("keys:create", Run::Mutation(create)), ("keys:list", Run::Query(list)), ("keys:revoke", Run::Mutation(revoke))];

/// TS: keys.ts:14
pub(crate) fn sha256(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// 32 random bytes, URL-safe, after a prefix that says what it is. TS: keys.ts:20
pub(crate) fn new_secret(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    secret_of(prefix, &bytes)
}

/// `btoa` with `+` and `/` made URL-safe and the padding cut: base64url without padding.
fn secret_of(prefix: &str, bytes: &[u8]) -> String {
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn new_key() -> String {
    new_secret("atlas_")
}

/// `key.slice(-4)`: a key is ASCII, so four bytes are four characters.
fn hint_of(key: &str) -> &str {
    &key[key.len().saturating_sub(4)..]
}

fn forbidden(message: &str) -> AppError {
    AppError::app("forbidden", message)
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// `perms` as its validator takes it (schema.ts): a level in each area, and nothing else.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PermsArg {
    agents: Level,
    boards: Level,
    chat: Level,
    docs: Level,
    issues: Level,
}

impl From<PermsArg> for Perms {
    fn from(p: PermsArg) -> Perms {
        Perms { agents: p.agents, boards: p.boards, chat: p.chat, docs: p.docs, issues: p.issues }
    }
}

/// A device's label as TS cuts it: trimmed, then its first 60 characters.
fn label_of(label: &str) -> &str {
    js_slice(js_trim(label), 60)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    label: String,
    #[serde(default, deserialize_with = "optional")]
    perms: Option<PermsArg>,
}

/// Make a key for a device by hand. The key is returned once and never stored. TS: keys.ts:148
pub fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, label, perms } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can make agent keys"));
    }
    assert_open(w, &workspace_id)?;
    let name = label_of(&label);
    if name.is_empty() {
        return Err(bad("Name the device this key is for"));
    }
    let key = new_key();
    let id = w.insert(
        Table::ApiKeys,
        fields(json!({
            "workspaceId": workspace_id,
            "label": name,
            "tokenHash": sha256(&key),
            "hint": hint_of(&key),
            "perms": perms.map_or(Perms::ALL_EDIT, Perms::from),
            "createdBy": str_of(&me, "_id"),
            "revoked": false,
        })),
    )?;
    Ok(json!({ "id": id, "key": key }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

/// The device keys, for owners and admins, newest first: never the key itself. TS: keys.ts:171
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let me = require_member(ctx, r, &workspace_id)?;
    if !is_admin(&me) {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    }
    let viewer = viewer_for(&me);
    // Device keys only: workspace API keys have their own list, for owners (workspaceKeys).
    let walk = r.scan(Table::ApiKeys, &[("workspaceId", json!(workspace_id))], Order::Desc, None)?;
    let device_key = |v: &Viewer, k: &Doc| in_workspace(v, k) && !truthy(k.get("scope"));
    let (keys, _) = walk.visible_page(&viewer, &device_key, 100);
    let mut rows = Vec::with_capacity(keys.len());
    for k in keys {
        let agents = key_agents(r, str_of(k.get(), "_id"), &workspace_id)?.visible_take(&viewer, &in_workspace, 200);
        let names = agents.into_iter().map(|a| a.map(|a| a.get("name").cloned().unwrap_or(Value::Null))).collect();
        rows.push(k.zip(Visible::from_rows(names).flatten()).map(|(k, agents)| {
            let k = Value::Object(k);
            let mut row = json!({
                "_id": k["_id"],
                "label": k["label"],
                "hint": k["hint"],
                "perms": k["perms"],
                "revoked": k["revoked"],
                "createdAt": k["_creationTime"],
                "agents": agents,
            });
            if let Some(at) = k.get("lastUsedAt") {
                row["lastUsedAt"] = at.clone();
            }
            row
        }));
    }
    Ok(Visible::from_rows(rows).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeArgs {
    key_id: String,
}

/// TS: keys.ts:203
pub fn revoke(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RevokeArgs { key_id } = args(a)?;
    id_arg(&key_id, Table::ApiKeys, "keyId")?;
    let Some(k) = w.get(Table::ApiKeys, &key_id)? else { return Err(AppError::app("not_found", "No such key")) };
    let me = require_member(ctx, w, str_of(&k, "workspaceId"))?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can revoke keys"));
    }
    disconnect_key(w, &k)?;
    Ok(Value::Null)
}

/// Whom a walk is checked for when the rows decide something and are never shown.
fn deciding() -> Viewer {
    Viewer { user_id: String::new(), memberships: HashMap::new() }
}

/// A device's key stops working. Runs waiting for the device will never start: they end now, and
/// whoever asked hears. Runs going on it stop too, because a run's token works only while its
/// device's key does. TS: keys.ts:234
pub(crate) fn disconnect_key(w: &Write, key: &Doc) -> AppResult<()> {
    let id = str_of(key, "_id");
    if !truthy(key.get("revoked")) {
        w.patch(Table::ApiKeys, id, fields(json!({ "revoked": true })))?;
    }
    // TS walks by_deviceKeyId_and_status; this store's index on those two fields orders by starterId next.
    let queued = Index::get(Table::Runs, "by_deviceKeyId_and_status_and_starterId")?
        .eq("deviceKeyId", id)
        .eq("status", "queued");
    let waiting = w.walk(&queued, Order::Asc, None)?.visible_take(&deciding(), &|_: &Viewer, _: &Doc| true, 1);
    if !waiting.is_empty() {
        // TS: keys.ts:242, `failQueued(ctx, run, DISCONNECTED)` for each.
        unported!("failQueued (KOB-199)");
    }
    Ok(())
}

/// hub/shared/workspaceKeys.ts `expiredKeyText`.
fn expired_key_text(at: f64) -> String {
    format!(
        "This workspace API key expired on {}. An owner can make a new one in Settings, under Devices.",
        deletion_day(at)
    )
}

/// The key behind a bearer token, if it is live. A key in a workspace waiting to be deleted is
/// refused, saying so (KOB-17): its devices stop the moment deletion is asked for. TS: keys.ts:248
#[allow(dead_code, reason = "T5's agent API is its first caller")]
pub(crate) fn key_for(r: &Read, token_hash: &str) -> AppResult<Option<Doc>> {
    let Some(k) = unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])? else { return Ok(None) };
    if truthy(k.get("revoked")) {
        return Ok(None);
    }
    if truthy(k.get("scope")) {
        if let Some(at) = k["scope"].get("expiresAt").and_then(Value::as_f64).filter(|at| *at <= now_ms()) {
            return Err(AppError::app("unauthorized", expired_key_text(at)));
        }
    }
    assert_open(r, str_of(&k, "workspaceId"))?;
    Ok(Some(k))
}

/// Whether a bearer token is a read-only workspace API key (KOB-144). The dispatcher refuses its
/// writes before they reach anything; its rights refuse them too. TS: keys.ts:258
#[allow(dead_code, reason = "T5's agent API is its first caller")]
pub(crate) fn read_only(r: &Read, token_hash: &str) -> AppResult<bool> {
    let key = unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])?;
    Ok(key.and_then(|k| k.get("scope")?.get("level")?.as_str().map(|l| l == "read")).unwrap_or(false))
}

#[cfg(test)]
mod tests;
