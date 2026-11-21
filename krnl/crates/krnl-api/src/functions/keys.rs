//! Agent keys and connecting devices: a device's key made by pairing or by hand, the workspace API
//! keys an owner makes for one agent (KOB-144), listing and revoking them, and what the agent API asks
//! of a bearer token. A port of hub/convex/keys.ts.
//!
//! A key is shown once, when it is made, and only its SHA-256 is stored (`tokenHash`), with its last
//! four characters as a hint. A pairing code is stored the same way (`codeHash`).

use std::collections::{HashMap, HashSet};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use krnl_core::access::{check, Membership, Role, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Index, Order, Read, Write};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::runs::{fail_queued, DISCONNECTED};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    ask_page, assert_open, closing_at, current_members, deletion_day, in_workspace, is_admin, key_agents, key_levels,
    live_project, require_member, unique, viewer_for, Level, Perms,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("keys:startPairing", Run::Mutation(start_pairing)),
    ("keys:pairing", Run::Query(pairing)),
    ("keys:create", Run::Mutation(create)),
    ("keys:list", Run::Query(list)),
    ("keys:revoke", Run::Mutation(revoke)),
    ("keys:revokeMany", Run::Mutation(revoke_many)),
    ("keys:createWorkspaceKey", Run::Mutation(create_workspace_key)),
    ("keys:workspaceKeys", Run::Query(workspace_keys)),
];

const MINUTE: f64 = 60_000.0;
const PAIR_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const PAIR_TTL: f64 = 15.0 * MINUTE;
/// hub/shared/workspaceKeys.ts: a day, and the most days a workspace key lasts (approved by Rohit).
const KEY_DAY: f64 = 24.0 * 60.0 * 60_000.0;
const KEY_MAX_DAYS: f64 = 365.0;
const PROJECTS_MAX: usize = 50;
/// lib/many.ts: the most keys one change takes (KOB-147).
const MANY_MAX: usize = 100;
const TOO_MANY_TRIES: &str = "Too many tries; wait a minute";
const USED_OR_EXPIRED: &str = "That code is used or expired. Ask for a new one: in KRNL OS, Invite people or agents → An agent (or Agents → Connect a device).";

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

/// A pairing code: each byte picks a letter or digit that cannot be mistaken for another.
fn code_of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| PAIR_ALPHABET[usize::from(*b) % PAIR_ALPHABET.len()] as char).collect()
}

/// The rate-limit key for the caller's network address. The address is hashed before it is kept; a
/// caller with no known address shares one bucket. TS: keys.ts:31
pub(crate) fn caller_key(ip: Option<&str>) -> String {
    match ip.filter(|ip| !ip.is_empty()) {
        Some(ip) => format!("ip:{}", sha256(&format!("atlas-client-ip:{ip}"))),
        None => "ip:unknown".into(),
    }
}

/// A token bucket as @convex-dev/rate-limiter keeps one (`calculateRateLimit`, one shard): `rate`
/// tokens added each `period`, at most `capacity`, and an attempt takes one.
struct Bucket {
    name: &'static str,
    rate: f64,
    period: f64,
    capacity: f64,
}

/// Unauthenticated attempts are charged to the caller's address, so one client cannot use up the
/// allowance of everyone else. The `All` bucket is a generous ceiling over every caller together.
/// TS: hub/server/engine/runtime.ts:1731
const REDEEM_PAIRING: Bucket = Bucket { name: "redeemPairing", rate: 20.0, period: MINUTE, capacity: 20.0 };
const REDEEM_PAIRING_ALL: Bucket = Bucket { name: "redeemPairingAll", rate: 200.0, period: MINUTE, capacity: 200.0 };

// TS: hub/server/engine/runtime.ts:1731 (spendPairingAttempt)
fn pairing_balance(w: &Write, b: &Bucket, key: &str, now: f64) -> anyhow::Result<(f64, f64)> {
    let (held, ts) = w
        .conn()
        .prepare_cached("select value, ts from pairing_limits where name = ?1 and caller = ?2")?
        .query_row([b.name, key], |row| Ok((row.get::<_, f64>(0)?, row.get::<_, f64>(1)?)))
        .optional()?
        .unwrap_or((b.capacity, now));
    let balance = (held + (now - ts).max(0.0) * (b.rate / b.period)).min(b.capacity);
    Ok((balance, ts))
}

fn spend_pairing_attempt(w: &Write, caller: &str, now: f64) -> anyhow::Result<bool> {
    // A full bucket is equivalent to a new bucket. Clear at most one batch per call.
    w.conn()
        .prepare_cached(
            "delete from pairing_limits where (name, caller) in (
            select name, caller from pairing_limits where full_at <= ?1 order by full_at, name, caller limit 32
        )",
        )?
        .execute([now])?;
    let global = pairing_balance(w, &REDEEM_PAIRING_ALL, "", now)?;
    let local = pairing_balance(w, &REDEEM_PAIRING, caller, now)?;
    let admitted = global.0 >= 1.0 && local.0 >= 1.0;
    for (b, key, (balance, ts)) in [(&REDEEM_PAIRING_ALL, "", global), (&REDEEM_PAIRING, caller, local)] {
        if !admitted && ts <= now {
            continue;
        }
        let value = balance - if admitted { 1.0 } else { 0.0 };
        let full_at = now + (b.capacity - value) / (b.rate / b.period);
        w.conn().prepare_cached(
            "insert into pairing_limits (name, caller, value, ts, full_at) values (?1, ?2, ?3, ?4, ?5)
             on conflict (name, caller) do update set value = excluded.value, ts = excluded.ts, full_at = excluded.full_at",
        )?.execute(params![b.name, key, value, now, full_at])?;
    }
    Ok(admitted)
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

/// A device's or an agent's name as TS cuts it: trimmed, then its first 60 characters.
fn label_of(label: &str) -> &str {
    js_slice(js_trim(label), 60)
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

/// Whom a walk is checked for when its rows decide something and are never shown.
fn deciding() -> Viewer {
    Viewer { user_id: String::new(), memberships: HashMap::new() }
}

/// The same, for rows in one workspace, which the access model's `ask_page` checks they are.
fn deciding_in(workspace_id: &str) -> Viewer {
    let member = Membership { member_id: String::new(), role: Role::Member };
    Viewer { user_id: String::new(), memberships: HashMap::from([(workspace_id.to_owned(), member)]) }
}

/* ------------------------------------------------------------------ pairing */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StartPairingArgs {
    workspace_id: String,
    label: String,
    #[serde(default, deserialize_with = "optional")]
    perms: Option<PermsArg>,
    #[serde(default, deserialize_with = "optional")]
    invited: Option<bool>,
}

impl StartPairingArgs {
    pub(super) fn checked(value: Value) -> AppResult<Self> {
        let a: Self = args(value)?;
        id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
        Ok(a)
    }
}

/// Start connecting a device: a one-time code for the setup command. The device trades it for a
/// key, so no key is ever copied by hand. TS: keys.ts:48
pub fn start_pairing(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let StartPairingArgs { workspace_id, label, perms, invited } = StartPairingArgs::checked(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can connect devices"));
    }
    assert_open(w, &workspace_id)?;
    let name = label_of(&label);
    if name.is_empty() {
        return Err(bad("Name the device"));
    }
    let mut bytes = [0u8; 14];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let code = code_of(&bytes);
    let mut p = fields(json!({
        "workspaceId": workspace_id,
        "label": name,
        "perms": perms.map_or(Perms::ALL_EDIT, Perms::from),
        "codeHash": sha256(&code),
        "expiresAt": js_number(now_ms() + PAIR_TTL),
        "createdBy": str_of(&me, "_id"),
    }));
    if invited == Some(true) {
        p.insert("invited".into(), json!(true));
    }
    let pairing_id = w.insert(Table::Pairings, p)?;
    Ok(json!({ "pairingId": pairing_id, "code": code }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairingArgs {
    pairing_id: String,
}

/// The setup page watches this to show the device arriving. TS: keys.ts:74
pub fn pairing(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let PairingArgs { pairing_id } = args(a)?;
    id_arg(&pairing_id, Table::Pairings, "pairingId")?;
    let Some(p) = r.get(Table::Pairings, &pairing_id)? else { return Ok(Visible::empty()) };
    let me = require_member(ctx, r, str_of(&p, "workspaceId"))?;
    if p.get("createdBy") != me.get("_id") && !is_admin(&me) {
        return Ok(Visible::empty());
    }
    let Some(p) = check(&viewer_for(&me), p, &in_workspace) else { return Ok(Visible::empty()) };
    let now = now_ms();
    Ok(p.map(|p| {
        let state = if truthy(p.get("keyId")) {
            "connected"
        } else if p.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at < now) {
            "expired"
        } else {
            "waiting"
        };
        let found = p.get("found").filter(|f| !f.is_null()).cloned().unwrap_or(json!([]));
        let mut out = json!({ "state": state, "found": found });
        if let Some(device) = p.get("device") {
            out["device"] = device.clone();
        }
        out
    }))
}

/// What a device found it can run (`found`), as its validator takes it.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Found {
    name: String,
    ready: bool,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RedeemArgs {
    code: String,
    device: String,
    found: Vec<Found>,
}

/// The device side of pairing, which POST /api/pair calls with the caller's network address. Its
/// arguments are `{ code, device, found }`, and it answers `{ ok: true, key, workspace, label,
/// invited }` or `{ ok: false, error }`. TS: keys.ts:95
pub(crate) fn redeem_pairing(w: &Write, client_ip: Option<&str>, a: Value) -> AppResult<Value> {
    redeem_at(w, client_ip, a, now_ms())
}

/// `redeem_pairing` at the time `now`, which today's backend reads once per call.
fn redeem_at(w: &Write, client_ip: Option<&str>, a: Value, now: f64) -> AppResult<Value> {
    let RedeemArgs { code, device, found } = args(a)?;
    // Returned, not thrown, so the rate-limit count sticks.
    if !spend_pairing_attempt(w, &caller_key(client_ip), now)? {
        return Ok(json!({ "ok": false, "error": TOO_MANY_TRIES }));
    }
    let code_hash = sha256(&js_trim(&code).to_uppercase());
    let p = unique(w, Table::Pairings, &[("codeHash", json!(code_hash))])?;
    let live =
        |p: &Doc| !truthy(p.get("keyId")) && !p.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at < now);
    let Some(p) = p.filter(live) else { return Ok(json!({ "ok": false, "error": USED_OR_EXPIRED })) };
    let workspace_id = str_of(&p, "workspaceId");
    let invited = truthy(p.get("invited"));
    let key = new_key();
    let mut k = fields(json!({
        "workspaceId": workspace_id,
        "label": p.get("label"),
        "tokenHash": sha256(&key),
        "hint": hint_of(&key),
        "perms": p.get("perms"),
        "createdBy": p.get("createdBy"),
        "revoked": false,
    }));
    if invited {
        k.insert("invited".into(), json!(true));
    }
    let key_id = w.insert(Table::ApiKeys, k)?;
    let found: Vec<Found> = found.into_iter().take(10).collect();
    w.patch(
        Table::Pairings,
        str_of(&p, "_id"),
        fields(json!({ "keyId": key_id, "device": js_slice(&device, 60), "found": found })),
    )?;
    // Setting a device up again takes over its agents, and the named agents that run as them, so
    // history and mentions carry on. An invitation never does: the device name it reports is not
    // proof of ownership, so an invited key only ever gets identities of its own.
    if !invited {
        take_over(w, &p, &device, &key_id)?;
    }
    let workspace = w.get(Table::Workspaces, workspace_id)?;
    let name = workspace.and_then(|ws| ws.get("name").filter(|n| !n.is_null()).cloned()).unwrap_or(json!("KRNL OS"));
    Ok(json!({ "ok": true, "key": key, "workspace": name, "label": p.get("label"), "invited": invited }))
}

/// The agents a device had on its earlier key, and the named agents that run as them, move to its
/// new key. TS: keys.ts:128
fn take_over(w: &Write, p: &Doc, device: &str, key_id: &str) -> AppResult<()> {
    let workspace_id = str_of(p, "workspaceId");
    let suffix = format!("@{device}");
    // Only agents on a key the same person made: two people's machines can share a name.
    // Archived ones too, so one restored later is on the device's new key.
    let decides = deciding_in(workspace_id);
    let on_their_key = |m: &Doc| -> AppResult<bool> {
        let agent = m.get("agent");
        let field = |f: &str| agent.and_then(|a| a.get(f));
        let Some(old) = field("keyId").and_then(Value::as_str).filter(|k| !k.is_empty()) else { return Ok(false) };
        if truthy(field("hostId")) || !str_of(m, "name").ends_with(&suffix) {
            return Ok(false);
        }
        let old = w.get(Table::ApiKeys, old)?;
        Ok(old.is_some_and(|o| o.get("createdBy") == p.get("createdBy") && !truthy(o.get("invited"))))
    };
    let (hosts, _) = ask_page(current_members(w, workspace_id, "agent", true)?, &decides, on_their_key, 500)?;
    for host in hosts {
        let host = host.into_inner();
        // Its named agents run on the same key as it does.
        let old = host["agent"]["keyId"].as_str().unwrap_or_default();
        let host_id = host.get("_id").cloned();
        let named = key_agents(w, old, workspace_id)?
            .filter(|m| m.get("agent").and_then(|a| a.get("hostId")) == host_id.as_ref())
            .visible_take(&decides, &in_workspace, 200);
        for m in std::iter::once(host).chain(named.into_iter().map(Visible::into_inner)) {
            let mut agent = m["agent"].clone();
            agent["keyId"] = json!(key_id);
            w.patch(Table::Members, str_of(&m, "_id"), fields(json!({ "agent": agent })))?;
        }
    }
    Ok(())
}

/* ------------------------------------------------------------------ device keys */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CreateArgs {
    workspace_id: String,
    label: String,
    #[serde(default, deserialize_with = "optional")]
    perms: Option<PermsArg>,
}

impl CreateArgs {
    pub(super) fn checked(value: Value) -> AppResult<Self> {
        let a: Self = args(value)?;
        id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
        Ok(a)
    }
}

/// Make a key for a device by hand. The key is returned once and never stored. TS: keys.ts:148
pub fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, label, perms } = CreateArgs::checked(a)?;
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

/// A key's row as Settings lists it: never the key itself.
fn listed(k: Value, more: Value) -> Value {
    let mut row = more;
    for (field, from) in [("_id", "_id"), ("hint", "hint"), ("revoked", "revoked"), ("createdAt", "_creationTime")] {
        row[field] = k[from].clone();
    }
    if let Some(at) = k.get("lastUsedAt") {
        row["lastUsedAt"] = at.clone();
    }
    row
}

/// The device keys, for owners and admins, newest first. TS: keys.ts:171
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
            let more = json!({ "label": k["label"], "perms": k["perms"], "agents": agents });
            listed(k, more)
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
    disconnect_key(ctx, w, &k)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeManyArgs {
    workspace_id: String,
    key_ids: Vec<String>,
}

/// Revoke several keys at once (KOB-147): device keys and workspace API keys alike, each as one
/// revoke does it. TS: keys.ts:217
pub fn revoke_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RevokeManyArgs { workspace_id, key_ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &key_ids {
        id_arg(id, Table::ApiKeys, "keyIds")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can revoke keys"));
    }
    each_once(&key_ids, "keys", |id| {
        let k = w.get(Table::ApiKeys, id)?.filter(|k| str_of(k, "workspaceId") == workspace_id);
        let Some(k) = k else { return Ok(Some("gone")) };
        if truthy(k.get("revoked")) {
            return Ok(Some("already revoked"));
        }
        disconnect_key(ctx, w, &k)?;
        Ok(None)
    })
}

/// Does `act` to each id once (lib/many.ts `eachOnce`). One refused is skipped in the refusal's own
/// words, and the rest still go; `act` may also give a reason of its own to skip one.
fn each_once(
    ids: &[String],
    what: &str,
    mut act: impl FnMut(&str) -> AppResult<Option<&'static str>>,
) -> AppResult<Value> {
    if ids.len() > MANY_MAX {
        return Err(bad(format!("ids: change at most {MANY_MAX} {what} at once, not {}", ids.len())));
    }
    let mut done = 0;
    let mut skipped = Vec::new();
    let mut seen = HashSet::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        match act(id) {
            Ok(None) => done += 1,
            Ok(Some(reason)) => skipped.push(json!({ "id": id, "reason": reason })),
            Err(AppError::App { message, .. }) => skipped.push(json!({ "id": id, "reason": message })),
            Err(e) => return Err(e),
        }
    }
    Ok(json!({ "done": done, "skipped": skipped }))
}

/// A device's key stops working. Runs waiting for the device will never start: they end now, and
/// whoever asked hears. Runs going on it stop too, because a run's token works only while its
/// device's key does. TS: keys.ts:234
pub(crate) fn disconnect_key(ctx: &Ctx, w: &Write, key: &Doc) -> AppResult<()> {
    let id = str_of(key, "_id");
    if !truthy(key.get("revoked")) {
        w.patch(Table::ApiKeys, id, fields(json!({ "revoked": true })))?;
    }
    // Oldest first, as TS: tell_left's follow-up for a batch depends on which run ends first.
    let index = Index::get(Table::Runs, "by_deviceKeyId_and_status")?;
    let queued = index.eq("deviceKeyId", id).eq("status", "queued");
    let mut after = None;
    loop {
        let waiting =
            w.walk(&queued, Order::Asc, after.as_ref())?.visible_take(&deciding(), &|_: &Viewer, _: &Doc| true, 200);
        if waiting.is_empty() {
            break;
        }
        after = waiting.last().map(|run| index.cursor(run.get()));
        // TS: keys.ts:242
        for run in &waiting {
            let agent = w.get(Table::Members, str_of(run.get(), "agentId"))?;
            let key_id = agent
                .as_ref()
                .and_then(|a| a.get("agent"))
                .and_then(|a| a.get("keyId"))
                .and_then(Value::as_str)
                .unwrap_or(id);
            if key_id == id {
                fail_queued(ctx, w, run.get(), DISCONNECTED)?;
            }
        }
    }
    // TS: hub/convex/keys.ts:234 (disconnectKey): moved agents and old requeues can name another key or none.
    let workspace = str_of(key, "workspaceId");
    let agents = key_agents(w, id, workspace)?.visible_take(&deciding_in(workspace), &in_workspace, usize::MAX);
    for agent in agents {
        let queued = Index::get(Table::Runs, "by_agentId_and_status")?
            .eq("agentId", str_of(agent.get(), "_id"))
            .eq("status", "queued");
        loop {
            let waiting =
                w.walk(&queued, Order::Asc, None)?.visible_take(&deciding(), &|_: &Viewer, _: &Doc| true, 200);
            if waiting.is_empty() {
                break;
            }
            for run in waiting {
                fail_queued(ctx, w, run.get(), DISCONNECTED)?;
            }
        }
    }
    Ok(())
}

/* ------------------------------------------------------------------ bearer tokens */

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

/// A live agent key, for the remote MCP endpoint: `{ label }`, the agent it speaks as by default.
/// TS: keys.ts:347
#[allow(dead_code, reason = "T5's agent API is its first caller")]
pub(crate) fn agent_key(r: &Read, token_hash: &str) -> AppResult<Option<Value>> {
    let Some(key) = unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])? else { return Ok(None) };
    if truthy(key.get("revoked")) || closing_at(r, str_of(&key, "workspaceId"))?.is_some_and(|at| at != 0.0) {
        return Ok(None);
    }
    Ok(Some(json!({ "label": key.get("label") })))
}

/* ------------------------------------------------------------------ workspace API keys */

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum KeyLevel {
    Read,
    Write,
}

impl KeyLevel {
    fn name(self) -> &'static str {
        match self {
            KeyLevel::Read => "read",
            KeyLevel::Write => "write",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CreateWorkspaceKeyArgs {
    workspace_id: String,
    name: String,
    project_ids: Vec<String>,
    level: KeyLevel,
    days: f64,
}

impl CreateWorkspaceKeyArgs {
    pub(super) fn checked(value: Value) -> AppResult<Self> {
        let a: Self = args(value)?;
        id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
        for id in &a.project_ids {
            id_arg(id, Table::Projects, "projectIds")?;
        }
        Ok(a)
    }
}

/// Make a workspace API key for one agent (KOB-144): owners only, limited to chosen projects, read
/// or write, for a year at most. Its agent is made with it and has no grant of its own: the key's
/// projects are all it reaches. The key is returned once and never stored. TS: keys.ts:273
pub fn create_workspace_key(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a = CreateWorkspaceKeyArgs::checked(a)?;
    let workspace_id = a.workspace_id.as_str();
    let me = require_member(ctx, w, workspace_id)?;
    if str_of(&me, "role") != "owner" {
        return Err(forbidden("role: only an owner can make a workspace API key"));
    }
    assert_open(w, workspace_id)?;
    let name = label_of(&a.name);
    if name.is_empty() || name.contains(['<', '>', '\n', '@']) {
        return Err(bad("name: give the agent a name, without @, < or >"));
    }
    if w.first(Table::Members, &[("workspaceId", json!(workspace_id)), ("name", json!(name))])?.is_some() {
        return Err(AppError::app("conflict", format!("name: \"{name}\" is already someone here; choose another")));
    }
    let mut seen = HashSet::new();
    let project_ids: Vec<&str> = a.project_ids.iter().map(String::as_str).filter(|id| seen.insert(*id)).collect();
    if project_ids.is_empty() {
        return Err(bad("projects: choose at least one project"));
    }
    if project_ids.len() > PROJECTS_MAX {
        return Err(bad(format!("projects: a key reaches at most {PROJECTS_MAX} projects")));
    }
    for id in &project_ids {
        if live_project(w, id)?.is_none_or(|p| str_of(&p, "workspaceId") != workspace_id) {
            return Err(bad(format!("projects: {id} is not a project in this workspace")));
        }
    }
    if a.days.fract() != 0.0 || a.days < 1.0 || a.days > KEY_MAX_DAYS {
        return Err(bad(format!("days: a workspace key lasts from 1 day to a year ({KEY_MAX_DAYS} days)")));
    }
    let key = new_key();
    let level = a.level.name();
    let id = w.insert(
        Table::ApiKeys,
        fields(json!({
            "workspaceId": workspace_id,
            "label": name,
            "tokenHash": sha256(&key),
            "hint": hint_of(&key),
            "perms": key_levels(level),
            "createdBy": str_of(&me, "_id"),
            "revoked": false,
            "scope": { "projects": project_ids, "level": level, "expiresAt": js_number(now_ms() + a.days * KEY_DAY) },
        })),
    )?;
    let agent_id = w.insert(
        Table::Members,
        fields(json!({
            "workspaceId": workspace_id,
            "kind": "agent",
            "name": name,
            "role": "member",
            "agent": { "runtime": "local", "createdBy": str_of(&me, "_id"), "keyId": id },
        })),
    )?;
    Ok(json!({ "id": id, "key": key, "agentId": agent_id }))
}

/// The workspace API keys, for Settings: owners only, newest first. TS: keys.ts:315
pub fn workspace_keys(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let me = require_member(ctx, r, &workspace_id)?;
    if str_of(&me, "role") != "owner" {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    }
    let viewer = viewer_for(&me);
    let walk = r.scan(Table::ApiKeys, &[("workspaceId", json!(workspace_id))], Order::Desc, None)?;
    let scoped = |v: &Viewer, k: &Doc| in_workspace(v, k) && truthy(k.get("scope"));
    let (keys, _) = walk.visible_page(&viewer, &scoped, 100);
    let mut rows = Vec::with_capacity(keys.len());
    for k in keys {
        let mut projects = Vec::new();
        for id in k.get()["scope"]["projects"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if let Some(p) = live_project(r, id)?.and_then(|p| check(&viewer, p, &in_workspace)) {
                projects.push(p.map(|p| json!({ "_id": p["_id"], "name": p["name"] })));
            }
        }
        rows.push(k.zip(Visible::from_rows(projects).flatten()).map(|(k, projects)| {
            let k = Value::Object(k);
            let more = json!({
                "name": k["label"],
                "level": k["scope"]["level"],
                "projects": projects,
                "expiresAt": k["scope"]["expiresAt"],
            });
            listed(k, more)
        }));
    }
    Ok(Visible::from_rows(rows).flatten().map(Value::Array))
}

#[cfg(test)]
mod tests;
