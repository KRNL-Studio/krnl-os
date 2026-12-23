//! Chat on the remote MCP. Each snapshot checks the live grant or key again.
//! Personal connections use the consenting member. Agent keys keep their own identity.

use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_mcp::Principal;
use krnl_store::{Doc, Order, Page, Read, Write};
use serde_json::{json, Value};

use super::args::{need, optional_ref};
use super::names::decide;
use super::shapes::{message_out, Lookups};
use super::{agent_for, bad, caller_for, read_only, reads, refuse, set_status, writes, Args, Status, Verified};
use crate::access::{
    access, current_members, directory_of, folders_of, in_workspace, viewer_for, Feature, Level, Place,
};
use crate::functions::agent_dispatch::sha256_hex;
use crate::functions::chat::{hears, is_deleted, McpAuthor};
use crate::functions::js::truthy;
use crate::functions::{mcp_oauth, now_ms, str_of};
use crate::rpc::Ctx;

fn unavailable() -> AppError {
    AppError::app("forbidden", "This connection is no longer available")
}

pub(crate) fn connection(p: &Principal) -> &str {
    match p {
        Principal::OAuth { grant_id, .. } => grant_id,
        Principal::Everywhere { connection_id, .. } => connection_id,
        Principal::Agent { token_hash, .. } => token_hash,
    }
}

fn member(ctx: &Ctx, r: &Read, p: &Principal) -> AppResult<Doc> {
    match p {
        Principal::OAuth { token_hash, .. } => {
            Ok(mcp_oauth::principal_for(ctx.app, r, token_hash)?.ok_or_else(unavailable)?.member)
        }
        // Chat is one space's, and its caller has entered it by now.
        Principal::Everywhere { .. } => Err(unavailable()),
        Principal::Agent { token_hash, agent, grant_token_hash, .. } => {
            if let Some(grant) = grant_token_hash {
                if !mcp_oauth::agent_grant_live(ctx.app, r, grant, token_hash)? {
                    return Err(unavailable());
                }
            }
            caller_for(ctx, r, token_hash, agent, false)?.me.ok_or_else(|| bad("Check in first"))
        }
    }
}

pub(crate) fn post(ctx: &Ctx, w: &Write, p: &Principal, args: &Args) -> AppResult<Value> {
    let (me, client, via) = match p {
        Principal::Everywhere { .. } => return Err(unavailable()),
        Principal::OAuth { token_hash, .. } => {
            let principal = mcp_oauth::principal_for(ctx.app, w, token_hash)?.ok_or_else(unavailable)?;
            if principal.scope != "write" {
                return Err(unavailable());
            }
            if !args.contains_key("channel_id") && optional_ref(args, "reply_to", 100)?.is_none() {
                return Err(bad("Give channel_id or reply_to"));
            }
            let via = str_of(&principal.member, "name").to_owned();
            (principal.member, mcp_oauth::client_label(w, &principal.client_id)?, via)
        }
        Principal::Agent { token_hash, agent, grant_token_hash, .. } => {
            if read_only(w, token_hash)? {
                return Err(unavailable());
            }
            let (caller, me) = agent_for(ctx, w, token_hash, agent, false)?;
            refuse(&caller, "post")?;
            let (client, owner_id) = if let Some(grant) = grant_token_hash {
                let auth =
                    mcp_oauth::authenticate(w, grant, &mcp_oauth::mcp_resource(ctx.app)?)?.ok_or_else(unavailable)?;
                if auth.scope != "write" || auth.agent.is_none_or(|a| a.token_hash != *token_hash) {
                    return Err(unavailable());
                }
                (mcp_oauth::client_label(w, &auth.client_id)?, auth.member_id)
            } else {
                (mcp_oauth::app_label(str_of(&caller.key, "label")), str_of(&caller.key, "createdBy").to_owned())
            };
            let owner = w
                .get(Table::Members, &owner_id)?
                .filter(|m| m.get("workspaceId") == me.get("workspaceId") && str_of(m, "kind") == "human")
                .ok_or_else(unavailable)?;
            set_status(w, &me, &Status::default(), true)?;
            (me, client, str_of(&owner, "name").to_owned())
        }
    };
    let source = McpAuthor { client, via, source: sha256_hex(connection(p)) };
    Ok(writes::post_from(ctx, w, &me, args, &Verified::default(), Some(source))?.into_inner())
}

fn channel(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Doc> {
    if is_id_of(id, Table::Channels) {
        if let Some(c) = r.get(Table::Channels, id)? {
            if c.get("workspaceId") == me.get("workspaceId")
                && access(ctx, r, me).can(&Place::of(&c), Feature::Chat, Level::View)?
            {
                return Ok(c);
            }
        }
    }
    Err(AppError::app("not_found", "No such channel"))
}

fn directory(ctx: &Ctx, r: &Read, me: &Doc, c: &Doc) -> AppResult<Value> {
    let ws = str_of(me, "workspaceId");
    let visible = directory_of(ctx, r, me)?;
    let folders = folders_of(ctx, r, ws)?;
    let mut members = vec![];
    let now = now_ms();
    for kind in ["human", "agent"] {
        for m in decide(current_members(r, ws, kind, false)?, 500) {
            if let Some(d) = &visible {
                if !d.sees(ctx, r, &m)? {
                    continue;
                }
            }
            let mut reachable = hears(ctx, r, &folders, &m, c)?;
            if kind == "agent" {
                let host = m.get("agent").and_then(|g| g.get("hostId")).unwrap_or(&m["_id"]);
                let status = r.first(Table::AgentStatus, &[("memberId", host.clone())])?;
                reachable &= status.is_some_and(|s| {
                    str_of(&s, "doing") != "offline"
                        && s.get("lastSeen")
                            .and_then(Value::as_f64)
                            .is_some_and(|t| now - t < 2.0 * super::HEARTBEAT_MS)
                });
            }
            members.push(json!({"handle":format!("@{}",str_of(&m,"name")),"kind":kind,"reachable":reachable}));
        }
    }
    Ok(json!(members))
}

pub(super) fn cursor(m: &Doc) -> String {
    Page { created: m["_creationTime"].as_f64().unwrap_or_default(), id: str_of(m, "_id").to_owned() }.encode()
}

fn includes(m: &Doc, field: &str, me: &Doc) -> bool {
    m.get(field).and_then(Value::as_array).is_some_and(|ids| ids.contains(&me["_id"]))
}

fn involved(r: &Read, m: &Doc, me: &Doc) -> AppResult<bool> {
    if includes(m, "mentions", me) || m.get("authorId") == me.get("_id") {
        return Ok(true);
    }
    let Some(id) = m.get("parentId").and_then(Value::as_str) else { return Ok(false) };
    Ok(r.get(Table::Messages, id)?.is_some_and(|root| {
        root.get("channelId") == m.get("channelId")
            && (root.get("authorId") == me.get("_id") || includes(&root, "voices", me))
    }))
}

const WINDOW: usize = 256;

fn channels(ctx: &Ctx, r: &Read, me: &Doc) -> AppResult<Value> {
    let scope = [("workspaceId", me["workspaceId"].clone())];
    let ac = access(ctx, r, me);
    let mut channels = vec![];
    for c in decide(r.scan(Table::Channels, &scope, Order::Asc, None)?, 1000) {
        if !truthy(c.get("archivedAt")) && ac.can(&Place::of(&c), Feature::Chat, Level::View)? {
            channels.push(json!({"channel_id":c["_id"], "name":c.get("name"),"projectId":c.get("projectId"),"folderId":c.get("folderId")}));
        }
    }
    let mut threads = vec![];
    let mut seen = std::collections::HashSet::new();
    let look = Lookups::new(r);
    for m in decide(r.scan(Table::Messages, &scope, Order::Desc, None)?, WINDOW) {
        let root = m.get("parentId").unwrap_or(&m["_id"]);
        if !is_deleted(&m)
            && (m.contains_key("parentId") || truthy(m.get("replyCount")) || includes(&m, "mentions", me))
            && channels.iter().any(|c| c["channel_id"] == m["channelId"])
            && involved(r, &m, me)?
            && seen.insert(root.clone())
        {
            threads.push(message_out(&m, &look, Some(200.0))?);
            if threads.len() == 30 {
                break;
            }
        }
    }
    Ok(json!({"channels":channels,"threads":threads}))
}

fn feed(ctx: &Ctx, r: &Read, me: &Doc, p: &Principal, args: &Args, wait: bool) -> AppResult<Value> {
    let thread = optional_ref(args, "thread", 100)?;
    if let Some(id) = thread {
        if !is_id_of(id, Table::Messages) {
            return Err(bad("Give the thread id returned by post or thread"));
        }
        let root = r
            .get(Table::Messages, id)?
            .filter(|m| m.get("workspaceId") == me.get("workspaceId") && !m.contains_key("parentId"))
            .ok_or_else(|| AppError::app("not_found", "No such thread"))?;
        channel(ctx, r, me, str_of(&root, "channelId"))?;
    }
    let after = optional_ref(args, "cursor", 150)?
        .map(|s| {
            Page::decode(s).filter(|x| x.created.is_finite() && x.created >= 0.0).ok_or_else(|| bad("Invalid cursor"))
        })
        .transpose()?;
    let first = after.is_none();
    let mut next = after.as_ref().map(Page::encode).unwrap_or_else(|| "0:".into());
    let walk = r.scan(
        Table::Messages,
        &[("workspaceId", me["workspaceId"].clone())],
        if first { Order::Desc } else { Order::Asc },
        after,
    )?;
    let mut rows = decide(walk, if first && wait { 1 } else { WINDOW + 1 });
    let mut more = rows.len() > WINDOW && !first;
    rows.truncate(WINDOW);
    if first {
        rows.reverse();
    }
    let source = sha256_hex(connection(p));
    let look = Lookups::new(r);
    let mut messages = vec![];
    for m in rows {
        // Do not expose the id of an inaccessible message in the cursor.
        next = format!("{}:~", m["_creationTime"].as_f64().unwrap_or_default());
        if (first && wait) || is_deleted(&m) || str_of(&m, "mcpSource") == source {
            continue;
        }
        let hit = if wait {
            includes(&m, "mentions", me) || thread.is_some_and(|id| str_of(&m, "parentId") == id)
        } else {
            (m.contains_key("parentId") || includes(&m, "mentions", me)) && involved(r, &m, me)?
        };
        if !hit {
            continue;
        }
        let Some(c) = look.row(Table::Channels, str_of(&m, "channelId"))? else { continue };
        if c.get("workspaceId") != me.get("workspaceId")
            || !access(ctx, r, me).can(&Place::of(&c), Feature::Chat, Level::View)?
        {
            continue;
        }
        next = cursor(&m);
        messages.push(message_out(&m, &look, None)?);
        if messages.len() >= 30 {
            more = true;
            break;
        }
    }
    Ok(json!({"cursor":next,"messages":messages,"more":more}))
}

pub(crate) fn read(ctx: &Ctx, r: &Read, p: &Principal, action: &str, args: &Args) -> AppResult<Value> {
    let me = member(ctx, r, p)?;
    match action {
        "channels" => channels(ctx, r, &me),
        "thread" => Ok(reads::thread(ctx, r, &me, args)?.into_inner()),
        "inbox" | "wait" => feed(ctx, r, &me, p, args, action == "wait"),
        "messages" | "chat_members" => {
            let c = channel(ctx, r, &me, need(args, "channel_id")?)?;
            if action == "chat_members" {
                return directory(ctx, r, &me, &c);
            }
            let mut rows = r
                .scan(Table::Messages, &[("channelId", c["_id"].clone())], Order::Desc, None)?
                .visible_take(&viewer_for(&me), &in_workspace, 50);
            rows.reverse();
            let look = Lookups::new(r);
            let items = rows.iter().map(|m| message_out(m.get(), &look, None)).collect::<AppResult<Vec<_>>>()?;
            Ok(json!(items))
        }
        _ => Err(bad("Unknown chat tool")),
    }
}
