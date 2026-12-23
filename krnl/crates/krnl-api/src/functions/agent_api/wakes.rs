//! An agent's doorbell, by tool (agent_wakes.rs): where KRNL OS sends a signed call when the agent is
//! mentioned or given an issue and nothing here can start it. The core's own; today's backend has none.
//!
//! An agent sets its own, or one who may edit agents sets one for any agent in the workspace. In a run, changing
//! any doorbell takes the starter's right to edit agents. The secret is never shown again, to anyone.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::args::{need_max, optional_ref, Args};
use super::names::member_for;
use super::shapes::iso;
use super::writes::plain;
use super::Verified;
use crate::access::{perms_for, sealed_run, Level};
use crate::functions::agent_wakes::{seal, secret_key, wake_of, wake_url, URL_MAX};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;

/// The agent a call is about: `member` when given, else the caller, once the caller may read its doorbell, or
/// `change` it.
fn target(ctx: &Ctx, r: &Read, me: &Doc, a: &Args, change: bool) -> AppResult<Doc> {
    let agent = match optional_ref(a, "member", 100)? {
        None => me.clone(),
        Some(named) => member_for(r, me, Some(named))?
            .ok_or_else(|| AppError::app("not_found", format!("Nobody called \"{named}\" here.")))?,
    };
    if str_of(&agent, "kind") != "agent" {
        return Err(AppError::app(
            "bad_request",
            format!("{} is not an agent, so it has no doorbell", str_of(&agent, "name")),
        ));
    }
    let yourself = str_of(&agent, "_id") == str_of(me, "_id");
    if !yourself && (str_of(me, "role") == "guest" || perms_for(ctx, r, me, None)?.agents < Level::Edit) {
        return Err(AppError::app(
            "forbidden",
            "You can set your own doorbell, or another agent's when you may edit agents in this workspace",
        ));
    }
    // A run acts for whoever started it, so its own doorbell is theirs to change too.
    if change && sealed_run(ctx, me).is_some() && perms_for(ctx, r, me, None)?.agents < Level::Edit {
        return Err(AppError::app(
            "forbidden",
            "In a run, changing a doorbell needs the person who started it to have edit access to agents",
        ));
    }
    Ok(agent)
}

/// A doorbell as the tools show it: never its secret.
fn shown(agent: &Doc, wake: Option<&Doc>) -> AppResult<Value> {
    let Some(wake) = wake else { return Ok(json!({ "member": agent["name"], "set": false })) };
    let mut out = json!({ "member": agent["name"], "set": true, "url": wake["url"] });
    if let Some(at) = wake.get("lastAt").and_then(Value::as_f64) {
        out["lastAt"] = json!(iso(at)?);
    }
    for k in ["lastStatus", "lastError"] {
        if let Some(v) = wake.get(k).filter(|v| !v.is_null()) {
            out[k] = v.clone();
        }
    }
    if wake.get("pendingSince").is_some_and(|v| !v.is_null()) {
        out["ringing"] = json!(true);
    }
    Ok(out)
}

pub(super) fn agent_wake(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let agent = target(ctx, r, me, a, false)?;
    let wake = wake_of(r, str_of(&agent, "_id"))?;
    Ok(plain(shown(&agent, wake.as_ref())?))
}

pub(super) fn agent_wake_set(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let agent = target(ctx, w, me, a, true)?;
    let url = wake_url(need_max(a, "url", URL_MAX)?)?;
    let secret = need_max(a, "secret", 200)?.trim();
    secret_key(secret)?;
    let agent_id = str_of(&agent, "_id");
    let sealed = seal(w, secret, agent_id)?;
    let now = now_ms();
    let set = json!({ "url": url.as_str(), "secret": sealed, "setBy": me["_id"], "updatedAt": now, "lastError": null });
    match wake_of(w, agent_id)? {
        Some(wake) => {
            w.patch(Table::AgentWakes, str_of(&wake, "_id"), fields(set))?;
        }
        None => {
            let mut row = set;
            row["workspaceId"] = agent["workspaceId"].clone();
            row["memberId"] = json!(agent_id);
            row["createdAt"] = json!(now);
            row.as_object_mut().expect("an object").remove("lastError");
            w.insert(Table::AgentWakes, fields(row))?;
        }
    }
    let wake = wake_of(w, agent_id)?;
    Ok(plain(shown(&agent, wake.as_ref())?))
}

pub(super) fn agent_wake_clear(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let agent = target(ctx, w, me, a, true)?;
    let cleared = match wake_of(w, str_of(&agent, "_id"))? {
        Some(wake) => w.delete(Table::AgentWakes, str_of(&wake, "_id"))?.is_some(),
        None => false,
    };
    Ok(plain(json!({ "member": agent["name"], "cleared": cleared })))
}
