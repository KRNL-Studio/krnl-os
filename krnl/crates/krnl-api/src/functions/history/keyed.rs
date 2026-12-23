//! The CLI's calls, under a device key: importing (`ingestWithKey`) and everything the labeller does
//! (`labelOp`). Both reach a person's history through `history_owner`, the one way from a key to it.
//! TS: history.ts:145-174, 347-374

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::ingest::{ingest, SessionIn, SESSION_IN};
use super::labels::{self, ItemState, JudgedIn, ReprojectIn, RetopicIn, StateIn, WrittenIn};
use super::{owner, validate, V};
use crate::access::{assert_open, deletion_day, foreign_starters, unique, HISTORY_CLOSED};
use crate::functions::args::{args, optional};
use crate::functions::js::truthy;
use crate::functions::{now_ms, str_of};
use crate::rpc::Ctx;
use crate::{App, Identity};

/// TS: history.ts:145
pub const HISTORY_RUN: &str = "History is private to the device owner; runs cannot read it";
/// TS: history.ts:146
pub const HISTORY_INVITED: &str = "History is private to the owner's own devices; invited agents cannot read it";
/// TS: history.ts:147
pub const HISTORY_WORKSPACE_KEY: &str =
    "key: history is private to the owner's own devices; a workspace API key reads no one's history";

fn forbidden(message: &str) -> AppError {
    AppError::app("forbidden", message)
}

/// The one way from a device key to a person's history. Everything that reads or writes history for a
/// key (the CLI's /api/history, the agent API's history actions) gets the owner here, so the refusals
/// live in one place: a run's token never opens it, an invited agent's key is not one of the owner's
/// devices, and a device holding a run someone else started stays closed until it ends.
/// TS: history.ts:153 historyOwner
pub(crate) fn history_owner(ctx: &Ctx, r: &Read, key: &Doc, run: Option<&Doc>) -> AppResult<String> {
    if run.is_some() {
        return Err(forbidden(HISTORY_RUN));
    }
    if truthy(key.get("invited")) {
        return Err(forbidden(HISTORY_INVITED));
    }
    if truthy(key.get("scope")) {
        return Err(forbidden(HISTORY_WORKSPACE_KEY));
    }
    if !foreign_starters(ctx, r, key)?.is_empty() {
        return Err(forbidden(HISTORY_CLOSED));
    }
    match r.get(Table::Members, str_of(key, "createdBy"))? {
        Some(c) if truthy(c.get("userId")) && !truthy(c.get("removed")) => Ok(str_of(&c, "userId").to_owned()),
        _ => Err(forbidden("This key was not made by a person who can own history")),
    }
}

/// The key behind a bearer token, if it is live. A key in a workspace waiting to be deleted is refused,
/// saying so (KOB-17). TS: hub/convex/keys.ts:248 keyFor
/// A copy, as agent_api/caller.rs keeps one, until T1 ports keys.ts; then both use keys.rs's.
fn key_for(r: &Read, token_hash: &str) -> AppResult<Option<Doc>> {
    let found = unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])?;
    let Some(k) = found.filter(|k| !truthy(k.get("revoked"))) else { return Ok(None) };
    if truthy(k.get("scope")) {
        if let Some(at) = k["scope"].get("expiresAt").and_then(Value::as_f64).filter(|at| *at <= now_ms()) {
            return Err(AppError::app(
                "unauthorized",
                format!(
                    "This workspace API key expired on {}. An owner can make a new one in Settings, under Devices.",
                    deletion_day(at)
                ),
            ));
        }
    }
    assert_open(r, str_of(&k, "workspaceId"))?;
    Ok(Some(k))
}

/// The person behind a key, for a call made as no one (an internal mutation).
fn owner_of_key(app: &App, r: &Read, token_hash: &str) -> AppResult<String> {
    let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = Ctx::new(app, &nobody);
    let key = key_for(r, token_hash)?.ok_or_else(|| AppError::app("unauthorized", "That key is not valid"))?;
    history_owner(&ctx, r, &key, None)
}

// ------------------------------------------------------------ the upload limit

/// Uploads per minute one key may make, and as many at once: today's `historyIngest` token bucket.
/// TS: agentLimits.ts:16. Kept in this process's memory, as agent_limits.rs keeps the agent API's
/// budgets, which have no place for this one yet.
const UPLOADS_PER_MINUTE: f64 = 30.0;
const MINUTE: f64 = 60_000.0;
/// Past this many keys, the buckets that have filled up again are dropped, as agent_limits.rs does.
const KEPT: usize = 10_000;

fn buckets() -> &'static Mutex<HashMap<String, (f64, f64)>> {
    static BUCKETS: OnceLock<Mutex<HashMap<String, (f64, f64)>>> = OnceLock::new();
    BUCKETS.get_or_init(Mutex::default)
}

/// One upload from `key`'s bucket, or how many milliseconds until one is back.
fn take_upload(key: &str, now: f64) -> Result<(), f64> {
    let rate = UPLOADS_PER_MINUTE / MINUTE;
    let mut all = buckets().lock().unwrap_or_else(|e| e.into_inner());
    if all.len() > KEPT {
        all.retain(|_, (value, at)| *value + (now - *at) * rate < UPLOADS_PER_MINUTE);
    }
    let (value, at) = all.entry(key.to_owned()).or_insert((UPLOADS_PER_MINUTE, now));
    let left = (*value + (now - *at) * rate).min(UPLOADS_PER_MINUTE) - 1.0;
    if left < 0.0 {
        return Err(-left / rate);
    }
    (*value, *at) = (left, now);
    Ok(())
}

/// Give back an upload whose change did not happen: today's limit is taken inside the change's own
/// transaction, so a change that fails takes nothing.
fn give_back_upload(key: &str) {
    let mut all = buckets().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((value, _)) = all.get_mut(key) {
        *value = (*value + 1.0).min(UPLOADS_PER_MINUTE);
    }
}

// ------------------------------------------------------------ the calls

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IngestArgs {
    token_hash: String,
    sessions: Vec<SessionIn>,
}

/// TS: history.ts:164
const INGEST_WITH_KEY: V = V::Object(&[("tokenHash", false, V::String), ("sessions", false, V::Array(&SESSION_IN))]);

/// The CLI's upload. TS: history.ts:163 ingestWithKey
pub(super) fn ingest_with_key(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    validate(&INGEST_WITH_KEY, &a, "")?;
    let IngestArgs { token_hash, sessions } = args(a)?;
    let user_id = owner_of_key(app, w, &token_hash)?;
    if let Err(retry_after) = take_upload(&token_hash, now_ms()) {
        let seconds = (retry_after / 1000.0).ceil();
        return Err(AppError::app("rate_limited", format!("Too many history uploads; try again in {seconds}s")));
    }
    let done = ingest(w, &user_id, sessions);
    if done.is_err() {
        give_back_upload(&token_hash);
    }
    done
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LabelOpArgs {
    token_hash: String,
    op: String,
    #[serde(default, deserialize_with = "optional")]
    limit: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    idle_ms: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    claude: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    jev: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    written: Option<Vec<WrittenIn>>,
    #[serde(default, deserialize_with = "optional")]
    judged: Option<Vec<JudgedIn>>,
    #[serde(default, deserialize_with = "optional")]
    retopic: Option<Vec<RetopicIn>>,
    #[serde(default, deserialize_with = "optional")]
    reproject: Option<ReprojectIn>,
    #[serde(default, deserialize_with = "optional")]
    states: Option<Vec<StateIn>>,
}

const ITEM_STATE: V = V::Union(&[V::Literal("superseded"), V::Literal("resolved")]);

/// `writtenIn`, with `itemIn`. TS: history.ts:180-182
const WRITTEN_IN: V = V::Object(&[
    ("source", false, V::String),
    ("id", false, V::String),
    ("summary", false, V::String),
    ("topic", false, V::String),
    ("kind", true, V::String),
    ("outcome", true, V::String),
    ("count", false, V::Number),
    (
        "items",
        false,
        V::Array(&V::Object(&[
            ("type", false, V::Union(&[V::Literal("decision"), V::Literal("open")])),
            ("seq", false, V::Number),
            ("text", false, V::String),
        ])),
    ),
]);

/// `judgedIn`. TS: history.ts:183-191
const JUDGED_IN: V = V::Object(&[
    ("source", false, V::String),
    ("id", false, V::String),
    ("kind", false, V::String),
    ("outcome", false, V::String),
    ("topic", false, V::String),
    (
        "conf",
        false,
        V::Object(&[("kind", false, V::Number), ("outcome", false, V::Number), ("topic", false, V::Number)]),
    ),
    (
        "items",
        false,
        V::Array(&V::Object(&[
            ("id", false, V::Id(Table::HistoryItems)),
            ("conf", false, V::Number),
            ("state", true, ITEM_STATE),
        ])),
    ),
]);

/// TS: history.ts:355
const LABEL_OP: V = V::Object(&[
    ("tokenHash", false, V::String),
    ("op", false, V::String),
    ("limit", true, V::Number),
    ("idleMs", true, V::Number),
    ("claude", true, V::Boolean),
    ("jev", true, V::Boolean),
    ("written", true, V::Array(&WRITTEN_IN)),
    ("judged", true, V::Array(&JUDGED_IN)),
    (
        "retopic",
        true,
        V::Array(&V::Object(&[
            ("source", false, V::String),
            ("id", false, V::String),
            ("topic", false, V::String),
            ("heading", true, V::String),
        ])),
    ),
    (
        "reproject",
        true,
        V::Object(&[
            ("source", false, V::String),
            ("id", false, V::String),
            ("project", false, V::String),
            ("fromSeq", false, V::Number),
        ]),
    ),
    ("states", true, V::Array(&V::Object(&[("id", false, V::Id(Table::HistoryItems)), ("state", false, ITEM_STATE)]))),
]);

/// The CLI's calls beyond importing, all under the device key. TS: history.ts:354 labelOp
pub(super) fn label_op(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    validate(&LABEL_OP, &a, "")?;
    let a: LabelOpArgs = args(a)?;
    let user_id = owner_of_key(app, w, &a.token_hash)?;
    let viewer = owner(&user_id);
    let limit = a.limit.unwrap_or(20.0).min(40.0);
    let none = || Ok(Value::Null);
    match a.op.as_str() {
        "pending_write" => labels::pending_write(w, &viewer, limit, a.idle_ms.unwrap_or(0.0)),
        "pending_judge" => labels::pending_judge(w, &viewer, limit),
        "crosscheck" => labels::crosscheck(w, &viewer),
        "written" => labels::apply_written(w, &viewer, a.written.as_deref().unwrap_or_default()).and_then(|_| none()),
        "judged" => labels::apply_judged(w, &viewer, a.judged.as_deref().unwrap_or_default()).and_then(|_| none()),
        "pending_cluster" => labels::pending_cluster(w, &viewer),
        "retopic" => labels::apply_retopic(w, &viewer, a.retopic.as_deref().unwrap_or_default()).and_then(|_| none()),
        // `reprojectSession(ctx, userId, a.reproject!)` reads `.source` of what may be undefined.
        "reproject" => match &a.reproject {
            Some(r) => labels::reproject_session(w, &viewer, r),
            None => Err(AppError::Internal(anyhow::anyhow!("Cannot read properties of undefined (reading 'source')"))),
        },
        "item_states" => {
            let states: Vec<(String, ItemState)> = a.states.iter().flatten().map(|s| (s.id.clone(), s.state)).collect();
            labels::apply_item_states(w, &viewer, &states).and_then(|_| none())
        }
        "watching" => labels::watching(w, &user_id, a.claude, a.jev),
        op => Err(AppError::app("bad_request", format!("Unknown op {op}"))),
    }
}
