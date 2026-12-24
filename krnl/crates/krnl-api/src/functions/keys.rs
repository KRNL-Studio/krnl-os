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
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Index, Order, Read, Write};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::many::each_once;
use super::runs::{fail_queued, DISCONNECTED};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, ask_page, assert_open, closing_at, current_members, deletion_day, in_workspace, is_admin, key_agents,
    key_levels, live_project, require_member, unique, viewer_for, Level, Perms,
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
    ("keys:resolveIssue", Run::Query(resolve_issue_key)),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueKeyArgs {
    workspace_id: String,
    key: String,
}

pub(super) fn issue_number_alias_field(key: &str) -> String {
    format!("issueNumberAliasV2:{key}")
}

/// Native issue-key links resolve in the caller's workspace and keep the usual issue visibility check.
fn resolve_issue_key(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let IssueKeyArgs { workspace_id, key } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, r, &workspace_id)?;
    let key = js_trim(&key);
    let issue = if r.sync_capture_device_v2()?.is_some() && !is_id_of(key, Table::Issues) {
        resolve_shared_issue(r, &workspace_id, key)?
    } else {
        super::agent_api::names::find_issue(r, &access(ctx, r, &me), &me, key)?
    };
    let Some(row) = issue.filter(|row| str_of(row, "workspaceId") == workspace_id) else {
        return Ok(Visible::empty());
    };
    let Some((_, issue)) = super::issues::readable_issue(ctx, r, str_of(&row, "_id"))? else {
        return Ok(Visible::empty());
    };
    Ok(issue.map(|issue| json!(str_of(&issue, "_id"))))
}

fn resolve_shared_issue(r: &Read, workspace: &str, reference: &str) -> AppResult<Option<Doc>> {
    let (bare, issue_id) = reference.split_once('~').map_or((reference, None), |(key, id)| (key, Some(id)));
    let Some((project_key, number)) = bare.rsplit_once('-') else { return Ok(None) };
    if project_key.is_empty()
        || !project_key.bytes().all(|b| b.is_ascii_alphanumeric())
        || number.is_empty()
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return Ok(None);
    }
    let Some(number) = number.parse::<i64>().ok().filter(|n| (1..=(1 << 53) - 1).contains(n)) else {
        return Ok(None);
    };
    if let Some(id) = issue_id {
        if !is_id_of(id, Table::Issues) {
            return Ok(None);
        }
        let key = format!("{}-{number}", project_key.to_ascii_uppercase());
        let field = issue_number_alias_field(&key);
        return Ok(r.get(Table::Issues, id)?.filter(|row| row.get(&field) == Some(&Value::Bool(true))));
    }

    use super::project_keys::{projects_with_key, workspace_projects};
    let projects = workspace_projects(r, workspace)?;
    let found = projects_with_key(r, &projects, project_key)?;
    let [project] = found.as_slice() else { return Ok(None) };
    super::agent_api::names::issue_at(r, str_of(project, "_id"), number as f64)
}

const MINUTE: f64 = 60_000.0;
const PAIR_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const PAIR_TTL: f64 = 15.0 * MINUTE;
/// hub/shared/workspaceKeys.ts: a day, and the most days a workspace key lasts (approved by the owner).
const KEY_DAY: f64 = 24.0 * 60.0 * 60_000.0;
const KEY_MAX_DAYS: f64 = 365.0;
const PROJECTS_MAX: usize = 50;
const TOO_MANY_TRIES: &str = "Too many tries; wait a minute";
const USED_OR_EXPIRED: &str = "That code is used or expired. Ask for a new one: in KRNL OS, Invite people or agents → An agent (or Agents → Connect a device).";

/// TS: keys.ts:14
pub(crate) fn sha256(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// 32 random bytes, URL-safe, after a prefix that says what it is. TS: keys.ts:20
pub fn new_secret(prefix: &str) -> String {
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
    computer: Option<String>,
    found: Vec<Found>,
}

struct ReturningDevice {
    key_id: String,
    name: String,
}

/// Check the bearer against the device that owns the name, never its display label.
/// A key outside this workspace or belonging to another person counts as no proof.
fn returning_device(
    r: &Read,
    pairing: &Doc,
    token_hash: &str,
    requested: &str,
    automatic: bool,
) -> AppResult<Option<ReturningDevice>> {
    let Some(key) = unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])? else { return Ok(None) };
    let workspace = str_of(pairing, "workspaceId");
    if str_of(&key, "workspaceId") != workspace
        || key.get("createdBy") != pairing.get("createdBy")
        || truthy(key.get("revoked"))
        || truthy(key.get("invited"))
        || truthy(key.get("scope"))
    {
        return Ok(None);
    }
    let id = str_of(&key, "_id");
    let name = if let Some(old) = r.first(Table::Pairings, &[("keyId", json!(id))])? {
        let name = str_of(&old, "device");
        if name.is_empty() || (!automatic && name != requested) {
            return Ok(None);
        }
        name.to_owned()
    } else {
        // A hand-made key has no pairing row. It must already own the requested host.
        let suffix = format!("@{requested}");
        let found = key_agents(r, id, workspace)?.visible_rows(&deciding_in(workspace), &in_workspace).any(|agent| {
            !truthy(agent.get().get("agent").and_then(|a| a.get("hostId")))
                && str_of(agent.get(), "name").ends_with(&suffix)
        });
        if !found {
            return Ok(None);
        }
        requested.to_owned()
    };
    Ok(Some(ReturningDevice { key_id: id.to_owned(), name }))
}

/// Reserve a name in the same write as redemption. A paired device owns its name
/// even before its first poll, and its display label can be completely different.
fn device_names(
    r: &Read,
    pairing: &Doc,
    automatic: bool,
    returning: Option<&ReturningDevice>,
) -> AppResult<HashSet<String>> {
    let workspace = str_of(pairing, "workspaceId");
    let viewer = deciding_in(workspace);
    let here = &[("workspaceId", json!(workspace))];
    let mut taken = HashSet::new();
    let mut recoverable = HashSet::new();
    for key in r.scan(Table::ApiKeys, here, Order::Asc, None)?.visible_rows(&viewer, &in_workspace) {
        let key = key.get();
        if truthy(key.get("scope")) || truthy(key.get("invited")) {
            continue;
        }
        let id = str_of(key, "_id");
        if truthy(key.get("revoked")) || returning.is_some_and(|old| old.key_id == id) {
            if key.get("createdBy") == pairing.get("createdBy") {
                recoverable.insert(id.to_owned());
            }
            continue;
        }
        if automatic {
            taken.insert(str_of(key, "label").to_ascii_lowercase());
        }
        if let Some(p) = r.first(Table::Pairings, &[("keyId", json!(id))])? {
            taken.insert(str_of(&p, "device").to_ascii_lowercase());
        }
    }
    // Include agents on hand-made keys and archived names. Removed names cannot be reused.
    for member in r.scan(Table::Members, here, Order::Asc, None)?.visible_rows(&viewer, &in_workspace) {
        let m = member.get();
        let name = str_of(m, "name").to_ascii_lowercase();
        let agent = m.get("agent");
        let field = |k| agent.and_then(|a| a.get(k));
        if !truthy(m.get("removed"))
            && !truthy(field("hostId"))
            && field("keyId").and_then(Value::as_str).is_some_and(|id| recoverable.contains(id))
        {
            continue;
        }
        if let Some((tool, device)) = name.rsplit_once('@') {
            if automatic || matches!(tool, "agent" | "codex" | "claude" | "claude-code") {
                taken.insert(device.to_owned());
            }
        }
        if automatic && str_of(m, "kind") == "agent" {
            taken.insert(name);
        }
    }
    Ok(taken)
}

fn desktop_name(computer: &str, taken: &HashSet<String>) -> Option<String> {
    (0..=99)
        .map(|i| match i {
            0 => computer.to_owned(),
            1 => format!("{computer}-app"),
            _ => format!("{computer}-app-{i}"),
        })
        .find(|name| !taken.contains(name))
}

/// The device side of pairing, which POST /api/pair calls with the caller's network address. Its
/// arguments are `{ code, device, found, computer? }`, and it answers `{ ok: true, key, workspace, label,
/// invited }` or `{ ok: false, error }`. TS: keys.ts:95
pub(crate) fn redeem_pairing(w: &Write, client_ip: Option<&str>, a: Value, previous: Option<&str>) -> AppResult<Value> {
    redeem_at(w, client_ip, a, now_ms(), previous)
}

/// `redeem_pairing` at the time `now`, which today's backend reads once per call.
fn redeem_at(w: &Write, client_ip: Option<&str>, a: Value, now: f64, previous: Option<&str>) -> AppResult<Value> {
    let RedeemArgs { code, mut device, computer, found } = args(a)?;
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
    let automatic = computer.is_some() && !invited;
    let returning = match previous {
        Some(hash) if !invited => returning_device(w, &p, hash, &device, automatic)?,
        _ => None,
    };
    if !invited {
        let taken = device_names(w, &p, automatic, returning.as_ref())?;
        if let Some(old) = &returning {
            device.clone_from(&old.name);
        } else if let Some(computer) = computer {
            let Some(name) = desktop_name(&computer, &taken) else {
                return Ok(
                    json!({"ok": false, "error": "No free computer name. Use Connect a device with another name."}),
                );
            };
            device = name;
        }
        if taken.contains(&device.to_ascii_lowercase()) {
            return Ok(
                json!({"ok": false, "error": "This device name is in use. Choose another or revoke the old device first."}),
            );
        }
    }
    let label = if automatic { json!(device) } else { p["label"].clone() };
    let key = new_key();
    let mut k = fields(json!({
        "workspaceId": workspace_id,
        "label": label,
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
    // Rotate in this write. Keep the queued work with its agents instead of
    // disconnecting the device. A failed transfer rolls back the revocation too.
    if let Some(old) = returning {
        w.patch(Table::ApiKeys, &old.key_id, fields(json!({"revoked": true})))?;
    }
    // After revocation the same owner can reclaim the hosts and their named agents, so
    // history and mentions carry on. An invitation never does: the device name it reports is not
    // proof of ownership, so an invited key only ever gets identities of its own.
    if !invited {
        take_over(w, &p, &device, &key_id)?;
    }
    let workspace = w.get(Table::Workspaces, workspace_id)?;
    let name = workspace.and_then(|ws| ws.get("name").filter(|n| !n.is_null()).cloned()).unwrap_or(json!("KRNL OS"));
    let mut reply = json!({ "ok": true, "key": key, "workspace": name, "label": label, "invited": invited });
    if automatic {
        reply["device"] = json!(device);
    }
    Ok(reply)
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
        Ok(old.is_some_and(|o| {
            truthy(o.get("revoked"))
                && o.get("createdBy") == p.get("createdBy")
                && str_of(&o, "workspaceId") == workspace_id
                && !truthy(o.get("invited"))
                && !truthy(o.get("scope"))
        }))
    };
    let (hosts, _) = ask_page(current_members(w, workspace_id, "agent", true)?, &decides, on_their_key, usize::MAX)?;
    for host in hosts {
        let host = host.into_inner();
        // Its named agents run on the same key as it does.
        let old = host["agent"]["keyId"].as_str().unwrap_or_default();
        let host_id = host.get("_id").cloned();
        let named = key_agents(w, old, workspace_id)?
            .filter(|m| m.get("agent").and_then(|a| a.get("hostId")) == host_id.as_ref())
            .visible_take(&decides, &in_workspace, usize::MAX);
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
            let mut more = json!({ "label": k["label"], "perms": k["perms"], "agents": agents });
            if truthy(k.get("runnerStopped")) {
                more["runnerStopped"] = json!(true);
            }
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
        let Some(k) = k else { return Ok(Some("gone".into())) };
        if truthy(k.get("revoked")) {
            return Ok(Some("already revoked".into()));
        }
        disconnect_key(ctx, w, &k)?;
        Ok(None)
    })
}

/// A device's key stops working. Runs waiting for the device will never start: they end now, and
/// whoever asked hears. Runs going on it stop too, because a run's token works only while its
/// device's key does. TS: keys.ts:234
pub(crate) fn disconnect_key(ctx: &Ctx, w: &Write, key: &Doc) -> AppResult<()> {
    let id = str_of(key, "_id");
    if !truthy(key.get("revoked")) {
        super::run_requests::end_for(w, "deviceKeyId", id)?;
        super::run_requests::end_for(w, "connectionId", id)?;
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

#[cfg(test)]
mod issue_key_tests {
    use super::*;
    use crate::functions::agent_api::tests::World;
    use krnl_core::Hlc;
    use krnl_store::sync_authority_store::{Action, AuthorityPin, Command};

    fn claim(n: u8) -> String {
        let clock = Hlc { millis: 100 + u64::from(n), counter: 0, device: u64::from(n) };
        format!("issueNumberBlockV2:{}:{clock}", hex::encode([n; 32]))
    }

    fn claimed_issue(
        world: &World,
        studio: &crate::functions::agent_api::tests::Studio,
        project: &str,
        key: &str,
        number: i64,
        block: &str,
        title: &str,
    ) -> String {
        world.put(
            Table::Issues,
            json!({
                "workspaceId":studio.ws,"projectId":project,"number":number,"title":title,"status":"todo",
                "priority":0,"labels":[],"rank":2048,"creatorId":studio.owner,
                "issueNumberClaimV2":{"project":project,"number":number,"block":block,"key":key}
            }),
        )
    }

    fn settle(world: &World, workspace: &str, project: &str) -> usize {
        world.app.store.write(|w| Ok(super::super::issues::settle_issue_numbers(w, workspace, project)?)).unwrap()
    }

    #[test]
    fn an_unambiguous_old_bare_key_survives_settlement_and_replication() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope, TypedRowId};
        let world = World::new("old-bare-number");
        let replica = World::new("old-bare-replica");
        world.app.store.write(|w| w.enable_sync_capture_v2([1; 32])).unwrap();
        replica.app.store.write(|w| w.enable_sync_capture_v2([2; 32])).unwrap();
        let studio = world.studio("Issue keys");
        let project = world.project(&studio, "Atlas");
        world.ui("projects:update", json!({"projectId":project,"key":"ATL"}));
        let (older, younger) = (claim(1), claim(2));
        world.patch(Table::Projects, &project, json!({(&older):1,(&younger):1}));
        let winner = claimed_issue(&world, &studio, &project, "ATL", 1, &older, "Winner");
        let loser = claimed_issue(&world, &studio, &project, "ATL", 1, &younger, "Losing one");
        let alone = claimed_issue(&world, &studio, &project, "ATL", 2, &younger, "Losing two");
        assert_eq!(settle(&world, &studio.ws, &project), 2);
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, studio.ws.clone()).unwrap(),
            place: Place::Project(TypedRowId::new(Table::Projects, project.clone()).unwrap()),
            feature: Feature::Issues,
            epoch: 1,
        };
        let outbox = world.app.store.read(|r| r.sync_outbox_v2(0, 100)).unwrap();
        for (seq, rows) in outbox {
            let mut hash = [3; 32];
            hash[..8].copy_from_slice(&seq.to_le_bytes());
            let batch =
                BatchProvenance { scope: scope.clone(), author: [1; 32], sequence: seq as u64, batch_hash: hash };
            let mutations = rows
                .into_iter()
                .filter(|row| !row.mutation.row.table().is_local())
                .map(|row| row.mutation)
                .collect::<Vec<_>>();
            replica.app.store.write(|w| w.apply_batch_v2(&batch, &mutations)).unwrap();
        }
        for store in [&world.app.store, &replica.app.store] {
            store
                .read(|r| {
                    let project = r.get(Table::Projects, &project)?.unwrap();
                    assert_eq!(r.shared_numbered_issue(&project, 1)?.unwrap()["_id"], winner);
                    assert_eq!(r.shared_numbered_issue(&project, 2)?.unwrap()["_id"], alone);
                    assert_ne!(r.get(Table::Issues, &loser)?.unwrap()["number"], 1);
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(world.ui("keys:resolveIssue", json!({"workspaceId":studio.ws,"key":"ATL-2"})), alone);
    }

    #[test]
    fn a_late_older_claim_restores_the_original_assignment_of_the_new_winner() {
        let world = World::new("late-number-claim");
        world.app.store.write(|w| w.enable_sync_capture_v2([1; 32])).unwrap();
        let studio = world.studio("Late issue claims");
        let project = world.project(&studio, "Atlas");
        world.ui("projects:update", json!({"projectId":project,"key":"ATL"}));
        let (late, middle, young) = (claim(1), claim(2), claim(3));
        world.patch(Table::Projects, &project, json!({(&middle):33,(&young):65}));
        let middle = claimed_issue(&world, &studio, &project, "ATL", 65, &middle, "Middle");
        let younger = claimed_issue(&world, &studio, &project, "ATL", 65, &young, "Younger");
        assert_eq!(settle(&world, &studio.ws, &project), 1);
        let old = world.ui("issues:get", json!({"issueId":younger}))["key"].as_str().unwrap().to_owned();
        assert_eq!(old, "ATL-129");
        assert_eq!(
            world.app.store.read(|r| r.get(Table::Issues, &younger)).unwrap().unwrap()[krnl_store::ISSUE_NUMBER_ISSUED]
                ["number"],
            65
        );
        // Older settlements only left the immutable assignment in the audit journal.
        world.patch(Table::Issues, &younger, json!({(krnl_store::ISSUE_NUMBER_ISSUED):null}));
        world.patch(Table::Projects, &project, json!({(&late):1}));
        assert_eq!(settle(&world, &studio.ws, &project), 2);
        assert_eq!(settle(&world, &studio.ws, &project), 0);
        assert_eq!(world.ui("keys:resolveIssue", json!({"workspaceId":studio.ws,"key":"ATL-65"})), younger);
        assert_eq!(world.ui("keys:resolveIssue", json!({"workspaceId":studio.ws,"key":old})), younger);
        assert_ne!(world.ui("issues:get", json!({"issueId":middle}))["issue"]["number"], 65);
    }

    #[test]
    fn a_shared_move_uses_a_destination_block_even_with_an_old_project_counter() {
        let world = World::new("shared-issue-move-number");
        world.app.store.write(|w| w.enable_sync_capture_v2([1; 32])).unwrap();
        let studio = world.studio("Move issue claims");
        let source = world.project(&studio, "Source");
        let destination = world.project(&studio, "Atlas");
        world.ui("projects:update", json!({"projectId":destination,"key":"ATL"}));
        let issued = world.issue(&studio, json!({"projectId":source,"title":"Move me"}));
        let id = issued["id"].as_str().unwrap();
        let older = claim(2);
        world.patch(Table::Projects, &destination, json!({(&older):1}));
        let response = world.ui("issueBulk:move", json!({"projectId": destination,"issueIds":[id]}));
        assert_eq!(response["moved"][0]["key"], "ATL-65");
        let row = world.first(Table::Issues, &[("projectId", json!(destination))]).unwrap();
        assert_eq!(row[krnl_store::ISSUE_NUMBER_ASSIGNMENT]["project"], destination);
        assert_eq!(row[krnl_store::ISSUE_NUMBER_ASSIGNMENT]["number"], 65);
        assert_eq!(world.ui("keys:resolveIssue", json!({"workspaceId":studio.ws,"key":issued["key"]})), id);
    }

    #[test]
    fn agent_and_github_choose_the_older_claim_before_settlement() {
        use crate::functions::doc_content::tests::activate_shared_baseline;
        use crate::functions::github::tests::{pr, Pr, PR};
        use crate::functions::github_lib::digest;
        let world = World::new("number-claim-readers");
        let studio = world.studio("Issue readers");
        world.app.store.write(|w| activate_shared_baseline(w, &studio.ws, None, [], [1; 32])).unwrap();
        let project = world.project(&studio, "Atlas");
        world.ui("projects:update", json!({"projectId":project,"key":"ATL"}));
        let (older, younger) = (claim(1), claim(2));
        world.patch(Table::Projects, &project, json!({(&older):1,(&younger):1}));
        // The losing issue was filed first, so creation-order lookup would take it.
        let loser = claimed_issue(&world, &studio, &project, "ATL", 2, &younger, "Younger claim");
        let winner = claimed_issue(&world, &studio, &project, "ATL", 2, &older, "Older claim");
        let (_, hash) = world.key(&studio, "MacBook");
        let issue = world.ok(&hash, "codex@mac", "issue", json!({"id":"ATL-2"}));
        assert_eq!(issue["title"], "Older claim");
        world.put(Table::GithubInstallations, json!({"workspaceId":studio.ws,"installationId":77}));
        world.put(
            Table::GithubRepos,
            json!({
                "workspaceId":studio.ws,"projectId":project,"installationId":77,"repoId":501,
                "fullName":"krnl/atlas","defaultBranch":"main","automation":true
            }),
        );
        let mut payload = pr(Pr { branch: "atl-2-older", title: "ATL-2 work", body: "Fixes ATL-2", ..PR });
        payload["installation"] = json!({"id":77});
        payload["repository"] = json!({"id":501,"full_name":"krnl/atlas","default_branch":"main"});
        let event = digest("pull_request", &payload, now_ms()).unwrap();
        world
            .app
            .store
            .write(|w| {
                super::super::github_ingest::ingest_authoritative(w, &studio.ws, "claim-reader", &event)?;
                assert_eq!(w.get(Table::Issues, &winner)?.unwrap()["status"], "in_progress");
                assert_eq!(w.get(Table::Issues, &loser)?.unwrap()["status"], "todo");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn authority_replaces_a_losing_number_once_and_both_links_keep_their_issue() {
        let world = World::new("shared-issue-keys");
        let store = &world.app.store;
        let pin = AuthorityPin { workspace: [1; 32], device: [2; 32], epoch: 1 };
        store
            .write(|w| {
                w.enable_sync_capture_v2(pin.device)?;
                w.activate_authority(pin, pin.device)
            })
            .unwrap();
        let studio = world.studio("Issue keys");
        let project = world.project(&studio, "Atlas");
        world.ui("projects:update", json!({"projectId": project, "key": "ATL"}));
        let first = world.issue(&studio, json!({"projectId": project, "title": "First issue"}));
        let first_id = first["id"].as_str().unwrap();
        let loser = store
            .write(|w| {
                let clock = Hlc { millis: now_ms() as u64 + 60_000, counter: 0, device: 2 };
                let field = format!("issueNumberBlockV2:{}:{clock}", hex::encode([3; 32]));
                w.patch(Table::Projects, &project, [(field.clone(), json!(1))].into_iter().collect())?;
                w.insert(
                    Table::Issues,
                    fields(json!({
                        "workspaceId": studio.ws, "projectId": project, "number": 1, "title": "Offline issue",
                        "status": "todo", "priority": 0, "labels": [], "rank": 2048, "creatorId": studio.owner,
                        "issueNumberClaimV2": {"project": project, "number": 1, "block": field, "key": "ATL"}
                    })),
                )
            })
            .unwrap();
        let find = |key: &str| world.ui("keys:resolveIssue", json!({"workspaceId": studio.ws, "key": key}));
        assert_eq!(find("ATL-1"), first_id);
        assert_eq!(find(&loser), loser);
        world.ui("projects:update", json!({"projectId": project, "key": "NEW"}));

        let settle = |request| {
            store
                .write(|w| {
                    let command = Command {
                        request: [request; 16],
                        claimant: [4; 32],
                        resource: project.as_bytes(),
                        intent: [5; 32],
                        action: Action::Control,
                    };
                    w.execute_authority(pin, &command, |w, _| {
                        Ok(json!(super::super::issues::settle_issue_numbers(w, &studio.ws, &project)?))
                    })
                })
                .unwrap()
        };
        assert_eq!(settle(6).reply.result, 1);
        let replay = settle(6);
        assert!(replay.replayed);
        assert_eq!(replay.reply.result, 1);
        assert_eq!(settle(7).reply.result, 0);
        assert_eq!(find("ATL-1"), first_id);
        assert_eq!(find("NEW-65"), loser);
        assert_eq!(find(&format!("ATL-1~{loser}")), loser);
        assert_eq!(find(&format!("NEW-1~{loser}")), loser);
        assert_eq!(find(&format!("ATL-2~{loser}")), Value::Null);
        assert_eq!(world.ui("issues:get", json!({"issueId": loser}))["issue"]["number"], 65);
        assert_eq!(store.read(|r| r.count(Table::IssueActivity, &[("issueId", json!(loser))])).unwrap(), 1);
    }
}
