//! A person without standing access can ask the owner to send one immutable request.
//! Only a decision by that owner creates a run. The request itself never travels to a runner.
//! The same table, expiry and endings hold what an AI connection asks its person (approvals.rs).

use krnl_core::access::{check, Visible};
use krnl_core::{AppResult, Table};
use krnl_mcp::Group;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::chat::{is_deleted, note_reply};
use super::js::{js_len, js_number, truthy};
use super::notify::{notify, Notice};
use super::run_policy::{ids_in, rows_of, settings_of, RunLevel, DAY};
use super::runs::{fail, get, id, present, summon, text, Refused, SummonArgs};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{
    access, being_deleted, device_for, in_workspace, require_member, seen_member, unique, viewer_for, Feature, Level,
    Place,
};
use crate::rpc::{Ctx, Reply};
use crate::scheduler::run_after;
use crate::App;

pub const FUNCTIONS: Functions =
    &[("runRequests:list", Run::Query(list)), ("runRequests:decide", Run::Mutation(decide))];
pub const JOBS: Jobs = &[("runRequests:expire", Job::Mutation(expire))];

pub(super) const LIFE: f64 = 7.0 * DAY;
const PER_PERSON: usize = 5;
const PER_DEVICE: usize = 25;

pub(super) enum Outcome {
    Queued(String),
    Waiting(String),
    Refused(Refused),
}

/// Suppress the separate agent inbox delivery for a request that needs the owner's decision.
/// A live session with its own explicit push permission is handled by the session route.
pub(super) fn needs_owner(ctx: &Ctx, r: &Read, agent: &Doc, by: &Doc) -> AppResult<bool> {
    if str_of(by, "kind") != "human" || str_of(agent, "kind") != "agent" {
        return Ok(false);
    }
    let Some(device) = device_for(ctx, r, agent)? else { return Ok(false) };
    if id(&device.owner) == id(by) || ids_in(settings_of(&device.key), "allowed").contains(&id(by)) {
        return Ok(false);
    }
    let host = agent.get("agent").and_then(|a| a.get("hostId")).and_then(Value::as_str).unwrap_or(id(agent));
    Ok(unique(r, Table::AgentStatus, &[("memberId", json!(host))])?.is_some_and(|s| truthy(s.get("runner"))))
}

pub(super) fn matching(r: &Read, field: &str, value: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::RunRequests, &format!("by_{field}"))?.eq(field, value);
    Ok(rows_of(r.walk(&range, Order::Asc, None)?, usize::MAX))
}

pub(super) fn pending_message(ctx: &Ctx, r: &Read, message: &str) -> AppResult<bool> {
    for q in matching(r, "messageId", message)? {
        if live(ctx, r, &q)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A restore or rejoin must never bring back an old question.
pub(super) fn end_for(w: &Write, field: &str, value: &str) -> AppResult<()> {
    for row in matching(w, field, value)? {
        w.delete(Table::RunRequests, id(&row))?;
    }
    Ok(())
}

/// A connection may no longer do anything in this group, so it stops asking to.
pub(super) fn end_group(w: &Write, connection_id: &str, group: Group) -> AppResult<()> {
    for row in matching(w, "connectionId", connection_id)? {
        if text(&row, "group") == Some(group.key()) && text(&row, "state") == Some("waiting") {
            w.delete(Table::RunRequests, id(&row))?;
        }
    }
    Ok(())
}

pub(super) fn expired(q: &Doc) -> bool {
    q.get("expiresAt").and_then(Value::as_f64).is_none_or(|at| at <= now_ms())
}

fn expire(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let request = a["requestId"].as_str().unwrap_or_default();
    if let Some(q) = w.get(Table::RunRequests, request)? {
        if expired(&q) {
            w.delete(Table::RunRequests, request)?;
        } else {
            run_after(w, (q["expiresAt"].as_f64().unwrap() - now_ms()).max(1.0), "runRequests:expire", a)?;
        }
    }
    Ok(Value::Null)
}

fn source_files(r: &Read, q: &Doc) -> AppResult<Value> {
    if let Some(message) = get(r, Table::Messages, text(q, "messageId"))? {
        return Ok(message.get("files").cloned().unwrap_or(json!([])));
    }
    let Some(issue) = text(q, "issueId") else { return Ok(json!([])) };
    let range = Index::get(Table::IssueMedia, "by_issueId")?.eq("issueId", issue);
    let files = rows_of(
        r.walk(&range, Order::Asc, None)?.filter(|m| {
            str_of(m, "role") == "attachment"
                && (text(m, "activityId").is_none() || text(m, "activityId") == text(q, "activityId"))
        }),
        200,
    );
    Ok(Value::Array(
        files
            .into_iter()
            .map(|mut m| {
                m.retain(|k, _| matches!(k.as_str(), "name" | "contentType" | "storageId" | "size"));
                Value::Object(m)
            })
            .collect(),
    ))
}

/// Check both readers and the binding to this very device on every read and again inside Send.
fn live(ctx: &Ctx, r: &Read, q: &Doc) -> AppResult<bool> {
    if expired(q) {
        return Ok(false);
    }
    let Some(agent) = r.get(Table::Members, str_of(q, "agentId"))? else { return Ok(false) };
    let Some(device) = device_for(ctx, r, &agent)? else { return Ok(false) };
    if id(&device.key) != str_of(q, "deviceKeyId")
        || id(&device.owner) != str_of(q, "ownerId")
        || agent.get("workspaceId") != q.get("workspaceId")
        || truthy(agent.get("archivedAt"))
    {
        return Ok(false);
    }
    for (field, table) in [
        ("projectId", Table::Projects),
        ("issueId", Table::Issues),
        ("channelId", Table::Channels),
        ("threadId", Table::Messages),
        ("messageId", Table::Messages),
    ] {
        let Some(source) = text(q, field) else { continue };
        let Some(row) = r.get(table, source)? else { return Ok(false) };
        if row.get("workspaceId") != q.get("workspaceId")
            || truthy(row.get("archivedAt"))
            || truthy(row.get("archived"))
            || truthy(row.get("deletedAt"))
            || str_of(&row, "status") == "archived"
            || being_deleted(r, str_of(q, "workspaceId"), source)?
            || (table == Table::Messages && (is_deleted(&row) || row.get("channelId") != q.get("channelId")))
        {
            return Ok(false);
        }
    }
    // Removing a file ends the question. A later upload cannot take the place of a reviewed file.
    if let Some(files) = q.get("files").and_then(Value::as_array).filter(|files| !files.is_empty()) {
        let current = source_files(r, q)?;
        if !files.iter().all(|file| current.as_array().is_some_and(|now| now.contains(file))) {
            return Ok(false);
        }
    }
    let Some(asker) = r.get(Table::Members, str_of(q, "askerId"))? else { return Ok(false) };
    if asker.get("workspaceId") != q.get("workspaceId")
        || truthy(asker.get("removed"))
        || str_of(&asker, "kind") != "human"
    {
        return Ok(false);
    }
    for person in [&asker, &device.owner] {
        let ac = access(ctx, r, person);
        if !ac.run_visible(q)? || !ac.can(&Place::project(text(q, "projectId")), Feature::Agents, Level::Edit)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The normal run path checks the caller, agent, source and policy first. Only missing standing
/// permission for a person is a question. A quota, an agent hand-off or a missing device stays refused.
pub(super) fn ask(
    ctx: &Ctx,
    w: &Write,
    by: &Doc,
    a: &SummonArgs,
    join: Option<(&Doc, &str)>,
    message: Option<&str>,
    activity: Option<&str>,
) -> AppResult<Outcome> {
    match summon(ctx, w, by, a, join)? {
        Ok(run) => return Ok(Outcome::Queued(run)),
        Err(e) if !e.can_request => return Ok(Outcome::Refused(e)),
        Err(_) => {}
    }
    let agent = w.get(Table::Members, &a.agent_id)?.expect("summon checked the agent");
    let device = device_for(ctx, w, &agent)?.expect("summon checked the device");
    let owner = &device.owner;
    let key = id(&device.key);
    let refuse = |reason| Ok(Outcome::Refused(Refused::new("rate_limited", reason)));
    let mut total = 0;
    let mut mine = 0;
    for q in matching(w, "deviceKeyId", key)? {
        if !live(ctx, w, &q)? {
            w.delete(Table::RunRequests, id(&q))?;
            continue;
        }
        total += 1;
        mine += usize::from(text(&q, "askerId") == Some(id(by)));
    }
    if mine >= PER_PERSON {
        return refuse("You have five requests waiting on this device. Withdraw one or wait for a decision.");
    }
    if total >= PER_DEVICE {
        return refuse("This device has 25 requests waiting. Try again after its owner answers one.");
    }
    let project = get(w, Table::Projects, a.project_id.as_deref())?;
    let channel = get(w, Table::Channels, a.channel_id.as_deref())?;
    let issue = get(w, Table::Issues, a.issue_id.as_deref())?;
    let place = if let Some(issue) = &issue {
        let project = w.get(Table::Projects, str_of(issue, "projectId"))?.unwrap_or_default();
        super::runs::issue_key(&project, issue)
    } else if let Some(c) = &channel {
        format!("#{}", str_of(c, "name"))
    } else {
        project.as_ref().map_or("Agents", |p| str_of(p, "name")).to_owned()
    };
    let mut q = fields(json!({
        "workspaceId": by["workspaceId"], "askerId": id(by), "ownerId": id(owner),
        "deviceKeyId": key, "agentId": id(&agent), "prompt": a.prompt, "place": place,
        "asker": by["name"], "owner": owner["name"], "agent": agent["name"], "device": device.key["label"],
        "expiresAt": js_number(now_ms() + LIFE)
    }));
    q.extend(present(vec![
        ("channelId", channel.as_ref().map(|c| json!(id(c)))),
        ("issueId", issue.as_ref().map(|i| json!(id(i)))),
        (
            "projectId",
            a.project_id
                .as_deref()
                .or_else(|| issue.as_ref().and_then(|i| text(i, "projectId")))
                .or_else(|| channel.as_ref().and_then(|c| text(c, "projectId")))
                .map(|v| json!(v)),
        ),
        ("messageId", message.map(|v| json!(v))),
        ("threadId", a.thread_id.as_ref().map(|v| json!(v))),
        ("activityId", activity.map(|v| json!(v))),
    ]));
    if !live(ctx, w, &q)? {
        return Ok(Outcome::Refused(Refused::new(
            "forbidden",
            "Both you and the device owner need access here to send this request.",
        )));
    }
    q.insert("files".into(), source_files(w, &q)?);
    let request = w.insert(Table::RunRequests, q)?;
    run_after(w, LIFE, "runRequests:expire", json!({"requestId":request}))?;
    Ok(Outcome::Waiting(request))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
}

pub(super) fn waiting(ctx: &Ctx, r: &Read, me: &Doc, field: &str) -> AppResult<Vec<Doc>> {
    let mut rows = Vec::new();
    for q in matching(r, field, id(me))? {
        // A call an AI asks to make (approvals.rs) is no run.
        if q.contains_key("connectionId") {
            continue;
        }
        if q.get("workspaceId") == me.get("workspaceId") && live(ctx, r, &q)? {
            rows.push(q);
        }
    }
    Ok(rows)
}

fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::<Vec<Value>>::empty().map(Value::Array));
    };
    let mut out = Vec::new();
    for field in ["ownerId", "askerId"] {
        for q in waiting(ctx, r, me.get(), field)? {
            if let Some(row) = check(&viewer, q, &in_workspace) {
                out.push(row.map(|mut q| {
                    q.insert("mine".into(), json!(field == "askerId"));
                    q.retain(|k, _| !matches!(k.as_str(), "deviceKeyId" | "ownerId" | "askerId" | "activityId"));
                    Value::Object(q)
                }));
            }
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Send,
    Dismiss,
    Withdraw,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecideArgs {
    request_id: String,
    decision: Decision,
    #[serde(default, deserialize_with = "optional")]
    level: Option<RunLevel>,
    #[serde(default, deserialize_with = "optional")]
    reason: Option<String>,
}

fn decide(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DecideArgs { request_id, decision, level, reason } = args(a)?;
    id_arg(&request_id, Table::RunRequests, "requestId")?;
    let gone = || fail("not_found", "This request is no longer waiting.");
    let q = w.get(Table::RunRequests, &request_id)?.ok_or_else(gone)?;
    let me = require_member(ctx, w, str_of(&q, "workspaceId"))?;
    let required = if decision == Decision::Withdraw { "askerId" } else { "ownerId" };
    if str_of(&q, required) != id(&me) || str_of(&me, "kind") != "human" {
        return Err(gone());
    }
    if !live(ctx, w, &q)? {
        return Err(gone());
    }
    let mut reply = Value::Null;
    if decision == Decision::Send {
        reply = json!(send(ctx, w, &me, &q, level.unwrap_or(RunLevel::Chat))?);
    } else if decision == Decision::Dismiss {
        let reason = reason.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        if reason.as_ref().is_some_and(|s| js_len(s) > 500) {
            return Err(fail("bad_request", "Keep the reason to 500 characters."));
        }
        notify(
            w,
            &viewer_for(&me),
            str_of(&q, "askerId"),
            Notice {
                workspace_id: str_of(&q, "workspaceId").into(),
                kind: "run",
                actor_id: Some(id(&me).into()),
                title: format!("{} dismissed your request for {}", str_of(&me, "name"), str_of(&q, "agent")),
                preview: reason,
                issue_id: text(&q, "issueId").map(str::to_owned),
                message_id: text(&q, "messageId").map(str::to_owned),
                channel_id: text(&q, "channelId").map(str::to_owned),
                ..Notice::default()
            },
        )?;
    }
    w.delete(Table::RunRequests, &request_id)?;
    Ok(reply)
}

fn send(ctx: &Ctx, w: &Write, me: &Doc, q: &Doc, level: RunLevel) -> AppResult<String> {
    let own = |field| text(q, field).map(str::to_owned);
    let asker = str_of(q, "askerId");
    let credit = format!("Asked by {}, sent by {}", str_of(q, "asker"), str_of(me, "name"));
    // Rebuild a fresh request from the approved text and its source. No session, options, mentions,
    // command parser or join with a previous run. The normal path still checks the owner's rights.
    let a = SummonArgs {
        agent_id: str_of(q, "agentId").into(),
        prompt: str_of(q, "prompt").into(),
        issue_id: own("issueId"),
        project_id: own("projectId"),
        channel_id: own("channelId"),
        thread_id: own("threadId"),
        message_id: own("messageId"),
        fresh: true,
        ..Default::default()
    };
    let run = summon(ctx, w, me, &a, None)?.map_err(Refused::into_error)?;
    let queued = w.get(Table::Runs, &run)?.expect("just queued");
    // One asked for in chat is told how to answer when it is handed over.
    let route =
        a.thread_id.as_ref().filter(|_| !super::run_chat::in_chat(&queued)).map_or_else(String::new, |root| {
            format!("Reply in the original thread with post {{reply_to: \"{root}\"}}.\n")
        });
    let level = if level == RunLevel::Edit { "edit" } else { "chat" };
    w.patch(
        Table::Runs,
        &run,
        fields(json!({
            "requestedBy":asker,"sentBy":id(me),"attribution":credit,"approvedLevel":level,
            "accountableStarterIds":[id(me),asker],"conversation":null,"audience":null,
            "preamble":format!("{credit}.\n{route}{}",str_of(&queued,"preamble")),
            "prompt":a.prompt
        })),
    )?;
    if let Some(root) = get(w, Table::Messages, a.thread_id.as_deref())? {
        w.insert(
            Table::Messages,
            fields(json!({"workspaceId":q["workspaceId"],"channelId":root["channelId"],
            "parentId":id(&root),"authorId":id(me),"mentions":[],"kind":"system","body":credit,"runId":run})),
        )?;
        note_reply(w, &viewer_for(me), &root, id(me), now_ms() as i64)?;
    }
    Ok(run)
}
