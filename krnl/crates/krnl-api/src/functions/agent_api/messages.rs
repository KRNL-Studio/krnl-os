//! The agent API's message changes: delete_message, resolve, mention_share and message_edit.
//! Each uses chat's member functions, as today's API does. TS: hub/convex/agentApi.ts:1580-1597,
//! :1626-1637, :2325-2333, :3017-3028.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::args::{need, need_max, Args};
use super::names::member_for;
use super::writes::{link_mentions, plain};
use super::Verified;
use crate::access::{access, assert_can_at, decider_for, Decision, Feature, Level, Place};
use crate::functions::chat::{
    assert_can_write, edit_message, not_archived, remove_many_for, remove_message, share_mention_for, WriteTo,
};
use crate::functions::{fields, str_of};
use crate::rpc::Ctx;

fn message(r: &Read, reference: &str) -> AppResult<Option<Doc>> {
    Ok(if is_id_of(reference, Table::Messages) { r.get(Table::Messages, reference)? } else { None })
}

fn missing() -> AppError {
    AppError::app("not_found", "No such message")
}

// TS: hub/convex/agentApi.ts:1580 (delete_message)
pub(super) fn delete_message(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    decider_for(ctx, w, me, Decision::Delete)?;
    if let Some(ids) = a.get("ids") {
        if a.contains_key("id") {
            return Err(AppError::app("bad_request", "Give id for one message or ids for several, not both"));
        }
        let ids = match ids {
            Value::Array(ids) if ids.iter().all(Value::is_string) => {
                ids.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>()
            }
            _ => return Err(AppError::app("bad_request", "ids must be a list of message ids")),
        };
        return remove_many_for(ctx, w, me, &ids, false).map(plain);
    }
    let m =
        message(w, need(a, "id")?)?.filter(|m| m.get("workspaceId") == me.get("workspaceId")).ok_or_else(missing)?;
    if m.get("authorId") != me.get("_id") {
        return Err(AppError::app("forbidden", "An agent can only delete its own messages"));
    }
    assert_can_write(ctx, w, me, &m, WriteTo::Delete)?;
    remove_message(w, &m, me)?;
    Ok(plain(json!({ "ok": true })))
}

// TS: hub/convex/agentApi.ts:1626 (resolve)
pub(super) fn resolve(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let m =
        message(w, need(a, "id")?)?.filter(|m| m.get("workspaceId") == me.get("workspaceId")).ok_or_else(missing)?;
    let channel = w.get(Table::Channels, str_of(&m, "channelId"))?.ok_or_else(missing)?;
    assert_can_at(ctx, w, me, &Place::of(&channel), Feature::Chat, Level::Comment, "message")?;
    not_archived(&channel)?;
    w.patch(Table::Messages, str_of(&m, "_id"), fields(json!({ "resolved": true })))?;
    Ok(plain(json!({ "ok": true })))
}

// TS: hub/convex/agentApi.ts:2325 (mention_share)
pub(super) fn mention_share(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let m = message(w, need(a, "message")?)?;
    let channel = match &m {
        Some(m) if m.get("workspaceId") == me.get("workspaceId") => w.get(Table::Channels, str_of(m, "channelId"))?,
        _ => None,
    };
    let (Some(m), Some(channel)) = (m, channel) else { return Err(missing()) };
    if !access(ctx, w, me).can(&Place::of(&channel), Feature::Chat, Level::View)? {
        return Err(missing());
    }
    let who = member_for(w, me, Some(need_max(a, "member", 100)?))?.expect("a required member was found");
    share_mention_for(ctx, w, me, &m, &channel, str_of(&who, "_id"))?;
    Ok(plain(json!({ "ok": true, "channel": format!("#{}", str_of(&channel, "name")), "member": who["name"] })))
}

// TS: hub/convex/agentApi.ts:3019 (message_edit)
pub(super) fn message_edit(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let m = message(w, need(a, "id")?)?;
    let channel = match &m {
        Some(m) if m.get("workspaceId") == me.get("workspaceId") => w.get(Table::Channels, str_of(m, "channelId"))?,
        _ => None,
    };
    let (Some(m), Some(channel)) = (m, channel) else { return Err(missing()) };
    let body = link_mentions(w, me, need_max(a, "text", usize::MAX)?)?;
    let reach = edit_message(ctx, w, me, &m, &channel, &body)?;
    let mut out = json!({ "ok": true });
    if !reach.not_told.is_empty() {
        out["notTold"] = reach.not_told.iter().map(|x| x["name"].clone()).collect();
        out["notToldWhy"] = json!("They cannot see this channel, so they were not told.");
    }
    Ok(plain(out))
}
