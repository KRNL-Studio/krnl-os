//! Calls an AI may make only when its person says so (permissions.rs `Ask`). The call is stored exactly
//! as it was made and waits in the person's Inbox. Allow once makes that call, once, as if the AI had
//! just made it, so access is checked again at that moment. Always also turns the asking off for that
//! group on that connection. The AI reads the answer with its `approval` tool.
//!
//! These are `runRequests` rows with a `connectionId`, so they expire and end with the other questions
//! a person is asked (run_requests.rs). An answered one stays a day for the AI to read.

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_mcp::{write_action, Group, Permissions, Setting};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) use self::names::seen;
use self::names::{named, names_in, shown_args, table_of};
use super::agent_api::caller_for;
use super::agent_dispatch::{self, Session};
use super::args::{args, id_arg};
use super::js::{js_number, to_iso_string, truthy};
use super::keys::sha256;
use super::run_policy::DAY;
use super::run_requests::{expired, matching, LIFE};
use super::runs::{fail, id, present, text};
use super::{fields, mcp_oauth, now_ms, permissions, str_of, Functions, Run};
use crate::access::{in_workspace, require_member, seen_member, REVOKED_CONNECTION};
use crate::rpc::{ActionCtx, Ctx, Reply};
use crate::scheduler::run_after;

mod names;

pub const FUNCTIONS: Functions = &[("approvals:list", Run::Query(list)), ("approvals:decide", Run::Action(decide))];

/// The most questions one connection may have waiting.
const WAITING_MAX: usize = 25;
/// The most one stored call may hold, as JSON.
const ARGS_MAX: usize = 1 << 20;
/// The most of an allowed call's result that is kept for the AI.
const RESULT_MAX: usize = 64 * 1024;
/// A call still marked as running after this was cut short: its token no longer works.
const RUNNING_MAX: f64 = 10.0 * 60_000.0;

/// The credential of a call: the person's own connection, or an agent's key with the OAuth connection it
/// came through, if it did.
#[derive(Clone)]
pub(super) enum By {
    Person { token_hash: String },
    Agent { token_hash: String, name: String, grant: Option<String> },
}

/// The way a call came in, so an allowed one is made the same way.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Route {
    /// A person's own connection.
    Person,
    /// `post` on the MCP server, which both kinds of connection share.
    Chat,
    /// The agent API.
    Agent,
}

/// A call, before it is stored.
pub(super) struct Asked<'a> {
    pub by: &'a By,
    pub route: Route,
    pub action: &'a str,
    pub args: &'a Value,
    pub session: Option<&'a Session>,
}

/// A stored call its person has just allowed.
pub(super) struct Allowed {
    request: String,
    pub by: By,
    pub route: Route,
    pub action: String,
    pub args: Value,
    pub session: Option<Session>,
    pub permissions: Permissions,
    /// The names a personal connection's changes carry, and the connection itself.
    pub client_id: String,
    pub person: Doc,
    pub connection_id: String,
}

/* ------------------------------------------------------------------ asking */

struct Connected {
    row: Doc,
    owner: Option<Doc>,
    /// Whose access the call has. None for an agent name that has made no change yet.
    me: Option<Doc>,
    asker: String,
}

/// The live connection a credential leads to. None for a run's token, which is no connection.
fn connected(ctx: &Ctx, r: &Read, by: &By) -> AppResult<Option<Connected>> {
    let revoked = || AppError::app("forbidden", REVOKED_CONNECTION);
    let owned = match by {
        By::Person { token_hash } => {
            let p = mcp_oauth::principal_for(ctx.app, r, token_hash)?.ok_or_else(revoked)?;
            let row = r.get(Table::McpGrants, &p.grant_id)?.ok_or_else(revoked)?;
            let asker = mcp_oauth::client_label(r, &p.client_id)?;
            return Ok(Some(Connected { row, owner: Some(p.member.clone()), me: Some(p.member), asker }));
        }
        By::Agent { token_hash, name, grant } => {
            let caller = caller_for(ctx, r, token_hash, name, false)?;
            if caller.run.is_some() {
                return Ok(None);
            }
            let (row, owner) = match grant {
                Some(grant) => {
                    let row = mcp_oauth::agent_grant(ctx.app, r, grant, token_hash)?.ok_or_else(revoked)?;
                    let owner = mcp_oauth::current_grant_member(r, &row)?;
                    (row, owner)
                }
                None => {
                    let owner = r.get(Table::Members, str_of(&caller.key, "createdBy"))?;
                    (caller.key, owner)
                }
            };
            Connected { row, owner, me: caller.me, asker: caller.clean }
        }
    };
    let stands = |m: &Doc| {
        !truthy(m.get("removed"))
            && str_of(m, "kind") == "human"
            && m.get("workspaceId") == owned.row.get("workspaceId")
    };
    Ok(Some(Connected { owner: owned.owner.clone().filter(stands), ..owned }))
}

/// Store the call for its person to answer, and say so to the AI. The same call asked again while it
/// waits is the same question.
pub(super) fn ask(ctx: &Ctx, w: &Write, asked: &Asked, group: Group) -> AppResult<Value> {
    let Some(c) = connected(ctx, w, asked.by)? else { return Err(AppError::app("forbidden", "A run asks nobody")) };
    if permissions::read_only(&c.row) {
        return Err(AppError::app("forbidden", "This connection is read-only"));
    }
    let owner = c.owner.as_ref().ok_or_else(|| {
        let message =
            "The person who connected this has left, so nobody can allow it. Someone here must connect it again.";
        AppError::app("forbidden", message)
    })?;
    let call = json!([asked.route.key(), agent_name(asked.by), asked.action, asked.args, group.key()]);
    let call = serde_json::to_string(&call).map_err(anyhow::Error::from)?;
    if call.len() > ARGS_MAX {
        return Err(AppError::app("bad_request", "This is too large to ask about. Send it in smaller parts."));
    }
    let digest = sha256(&call);
    let connection = id(&c.row);
    let open: Vec<Doc> = matching(w, "connectionId", connection)?.into_iter().filter(waits).collect();
    if let Some(same) = open.iter().find(|q| text(q, "digest") == Some(&digest)) {
        return Ok(waiting_reply(same));
    }
    if open.len() >= WAITING_MAX {
        let message =
            format!("{WAITING_MAX} requests already wait for {}. Wait for an answer first.", str_of(owner, "name"));
        return Err(AppError::app("rate_limited", message));
    }
    let me = c.me.as_ref().unwrap_or(owner);
    let mut q = fields(json!({
        "workspaceId": c.row["workspaceId"], "connectionId": connection, "ownerId": id(owner),
        "owner": owner["name"], "asker": c.asker, "route": asked.route.key(), "action": asked.action,
        "args": asked.args, "group": group.key(), "digest": digest, "state": "waiting",
        "named": named(ctx, w, me, group, asked.action, asked.args)?,
        "expiresAt": js_number(now_ms() + LIFE),
    }));
    let session = asked.session.map(|s| json!({ "cli": s.cli, "id": s.id, "cwd": s.cwd }));
    q.extend(present(vec![
        ("askerId", c.me.as_ref().map(|m| json!(id(m)))),
        ("agent", agent_name(asked.by).map(|name| json!(name))),
        ("session", session),
    ]));
    let request = w.insert(Table::RunRequests, q.clone())?;
    run_after(w, LIFE, "runRequests:expire", json!({ "requestId": request }))?;
    q.insert("_id".into(), json!(request));
    Ok(waiting_reply(&q))
}

impl Route {
    const ALL: [Route; 3] = [Route::Person, Route::Chat, Route::Agent];

    fn key(self) -> &'static str {
        match self {
            Route::Person => "person",
            Route::Chat => "chat",
            Route::Agent => "agent",
        }
    }
}

fn agent_name(by: &By) -> Option<&str> {
    match by {
        By::Person { .. } => None,
        By::Agent { name, .. } => Some(name),
    }
}

fn waits(q: &Doc) -> bool {
    text(q, "state") == Some("waiting") && !expired(q)
}

fn group_of(q: &Doc) -> Group {
    // A group the core no longer knows cannot be allowed for good, only this once (`claim`).
    text(q, "group").and_then(Group::from_key).unwrap_or(Group::Delete)
}

/* ---------------------------------------------------------------- the Inbox */

/// Whether the connection could still make its call: a question for one that has ended is over.
fn connection_stands(r: &Read, q: &Doc) -> AppResult<bool> {
    let connection = str_of(q, "connectionId");
    let Some(table) = permissions::table_of(connection) else { return Ok(false) };
    let row = r.get(table, connection)?;
    Ok(row.is_some_and(|c| !c.contains_key("revokedAt") && !truthy(c.get("revoked"))))
}

/// The calls waiting for this person's answer.
pub(super) fn waiting(r: &Read, me: &Doc) -> AppResult<Vec<Doc>> {
    let mut rows = Vec::new();
    for q in matching(r, "ownerId", id(me))? {
        if q.contains_key("connectionId")
            && q.get("workspaceId") == me.get("workspaceId")
            && waits(&q)
            && connection_stands(r, &q)?
        {
            rows.push(q);
        }
    }
    Ok(rows)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
}

fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::<Vec<Value>>::empty().map(Value::Array));
    };
    let mut out = Vec::new();
    for q in waiting(r, me.get())? {
        let mut about = Vec::new();
        for n in q["named"].as_array().into_iter().flatten() {
            let row_id = n["id"].as_str().unwrap_or_default();
            if let Some(mut thing) = seen(ctx, r, me.get(), row_id)? {
                thing["id"] = json!(row_id);
                about.push(thing);
            }
        }
        let names = names_in(ctx, r, me.get(), &q, &about)?;
        let Some(row) = check(&viewer, q, &in_workspace) else { continue };
        out.push(row.map(|q| {
            let action = str_of(&q, "action");
            json!({
                "_id": q["_id"], "_creationTime": q["_creationTime"], "asker": q["asker"], "action": action,
                "does": write_action(action).map_or("use a tool", |a| a.does),
                "group": q["group"], "groupName": group_of(&q).label(), "about": about,
                "names": names, "args": shown_args(&q["args"]), "expiresAt": q["expiresAt"],
            })
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/* --------------------------------------------------------------- the answer */

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Once,
    Always,
    No,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecideArgs {
    request_id: String,
    decision: Decision,
}

/// The person answers. Yes makes the stored call now and says how it went: `{ status, message? }`.
fn decide(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: DecideArgs = args(a)?;
    id_arg(&a.request_id, Table::RunRequests, "requestId")?;
    // Only one answer takes the question: a second finds it no longer waiting.
    let allowed = match ctx.mutation(|ctx, w| claim(ctx, w, &a))? {
        Ok(Some(allowed)) => allowed,
        Ok(None) => return Ok(json!({ "status": "refused" })),
        Err(message) => return Ok(json!({ "status": "failed", "message": message })),
    };
    let ran = agent_dispatch::run_allowed(ctx.app, &allowed);
    ctx.mutation(|_, w| record(w, &allowed, &ran))?;
    Ok(match ran {
        Ok(_) => json!({ "status": "done" }),
        Err((_, message)) => json!({ "status": "failed", "message": message }),
    })
}

/// Take the question for this answer: the call to make, None for a no, or why it can no longer be made.
fn claim(ctx: &Ctx, w: &Write, a: &DecideArgs) -> AppResult<Result<Option<Allowed>, String>> {
    let gone = || fail("not_found", "This request is no longer waiting.");
    let q = w.get(Table::RunRequests, &a.request_id)?.filter(|q| q.contains_key("connectionId")).ok_or_else(gone)?;
    let me = require_member(ctx, w, str_of(&q, "workspaceId"))?;
    if str_of(&q, "ownerId") != id(&me) || str_of(&me, "kind") != "human" || !waits(&q) {
        return Err(gone());
    }
    if a.decision == Decision::No {
        answered(w, &a.request_id, json!({ "state": "refused" }))?;
        return Ok(Ok(None));
    }
    let failed = |message: &str| {
        answered(w, &a.request_id, json!({ "state": "failed", "error": { "code": "conflict", "message": message } }))?;
        Ok(Err(message.to_owned()))
    };
    let connection_id = str_of(&q, "connectionId");
    let table = permissions::table_of(connection_id).ok_or_else(gone)?;
    let Some(row) = w.get(table, connection_id)?.filter(|c| c.get("workspaceId") == q.get("workspaceId")) else {
        return failed("This connection has ended. Nothing ran.");
    };
    let name = text(&q, "agent").unwrap_or_default().to_owned();
    // The connection must still work by itself. Its stored credential is checked again as the call runs.
    let by = if table == Table::McpGrants {
        match mcp_oauth::token_for_allowed(ctx.app, w, &row)? {
            Some((token_hash, None)) => Some(By::Person { token_hash }),
            Some((grant, Some(key))) => {
                Some(By::Agent { token_hash: str_of(&key, "tokenHash").to_owned(), name, grant: Some(grant) })
            }
            None => None,
        }
    } else {
        let live = !truthy(row.get("revoked")) && row.get("createdBy") == me.get("_id");
        live.then(|| By::Agent { token_hash: str_of(&row, "tokenHash").to_owned(), name, grant: None })
    };
    let Some(by) = by.filter(|_| !permissions::read_only(&row)) else {
        return failed("This connection has ended. Nothing ran.");
    };
    let Some(route) = Route::ALL.into_iter().find(|r| text(&q, "route") == Some(r.key())) else { return Err(gone()) };
    let action = str_of(&q, "action").to_owned();
    // Still about the same things, and, for a delete, the same content.
    let asker = w.get(Table::Members, text(&q, "askerId").unwrap_or(id(&me)))?.unwrap_or_default();
    let now = named(ctx, w, &asker, group_of(&q), &action, &q["args"])?;
    if q.get("named") != Some(&Value::Array(now)) {
        if let By::Person { token_hash } | By::Agent { grant: Some(token_hash), .. } = &by {
            mcp_oauth::drop_token(w, token_hash)?;
        }
        return failed("What this is about has changed since it was asked. Nothing ran.");
    }
    if let (Decision::Always, Some(group)) = (a.decision, text(&q, "group").and_then(Group::from_key)) {
        permissions::change(w, &row, group, Setting::Allow)?;
    }
    w.patch(
        Table::RunRequests,
        &a.request_id,
        fields(json!({ "state": "running", "decidedAt": js_number(now_ms()) })),
    )?;
    Ok(Ok(Some(Allowed {
        request: a.request_id.clone(),
        by,
        route,
        action,
        args: q["args"].clone(),
        session: q.get("session").map(|s| Session {
            cli: s["cli"].as_str().unwrap_or_default().to_owned(),
            id: s["id"].as_str().unwrap_or_default().to_owned(),
            cwd: s["cwd"].as_str().map(str::to_owned),
        }),
        permissions: permissions::stored(&row),
        client_id: str_of(&row, "clientId").to_owned(),
        person: me,
        connection_id: connection_id.to_owned(),
    })))
}

/// Keep the answer a day, so an AI that was away can read it.
fn answered(w: &Write, request: &str, mut change: Value) -> AppResult<()> {
    change["expiresAt"] = js_number(now_ms() + DAY);
    w.patch(Table::RunRequests, request, fields(change))?;
    Ok(())
}

fn record(w: &Write, allowed: &Allowed, ran: &Result<Value, (String, String)>) -> AppResult<()> {
    if let By::Person { token_hash } | By::Agent { grant: Some(token_hash), .. } = &allowed.by {
        mcp_oauth::drop_token(w, token_hash)?;
    }
    // The connection, or its person, can go while the call runs, and its questions with it.
    if w.get(Table::RunRequests, &allowed.request)?.is_none() {
        return Ok(());
    }
    let change = match ran {
        Ok(value) if serde_json::to_string(value).map_err(anyhow::Error::from)?.len() > RESULT_MAX => {
            json!({ "state": "done", "result": { "note": "It ran. Its answer is too long to keep: read it with the tool for it." } })
        }
        Ok(value) => json!({ "state": "done", "result": value }),
        Err((code, message)) => json!({ "state": "failed", "error": { "code": code, "message": message } }),
    };
    answered(w, &allowed.request, change)
}

/* ------------------------------------------------------------- what the AI sees */

fn waiting_reply(q: &Doc) -> Value {
    let owner = str_of(q, "owner");
    json!({
        "status": "waiting", "request": q["_id"], "asked": owner, "permission": group_of(q).label(),
        "expires": q["expiresAt"].as_f64().and_then(to_iso_string),
        "note": format!("Nothing has changed yet. {owner} was asked in KRNL OS. Use approval with this request id to wait for the answer. Do not send the call again."),
    })
}

/// The answer to one of this connection's own requests, as it stands now.
pub(super) fn answer(ctx: &Ctx, r: &Read, by: &By, request: &str) -> AppResult<Value> {
    if table_of(request) != Some(Table::RunRequests) {
        return Err(AppError::app("bad_request", "Give the request id the waiting call answered with"));
    }
    let ended = json!({
        "status": "ended",
        "note": "No such request waits for this connection. If it was yours it expired, or what it needed has gone. Check before you ask again.",
    });
    let Some(c) = connected(ctx, r, by)? else { return Ok(ended) };
    let q = r.get(Table::RunRequests, request)?;
    let Some(q) = q.filter(|q| text(q, "connectionId") == Some(id(&c.row)) && !expired(q)) else { return Ok(ended) };
    let owner = str_of(&q, "owner");
    let over = q.get("decidedAt").and_then(Value::as_f64).is_some_and(|at| now_ms() - at > RUNNING_MAX);
    Ok(match text(&q, "state") {
        Some("waiting") => waiting_reply(&q),
        Some("running") if !over => {
            json!({ "status": "waiting", "request": request, "note": "Allowed. It is running now." })
        }
        Some("running") => json!({
            "status": "failed", "request": request,
            "error": "KRNL OS stopped while this ran, so it may have happened. Check before you try again.",
        }),
        Some("done") => json!({ "status": "allowed", "request": request, "result": q["result"] }),
        Some("refused") => json!({
            "status": "refused", "request": request,
            "note": format!("{owner} said no. Nothing changed. Do not ask again unless they tell you to."),
        }),
        _ => json!({ "status": "failed", "request": request, "error": q["error"]["message"] }),
    })
}

/// What the connection may do, for the AI itself.
pub(super) fn settings(ctx: &Ctx, r: &Read, by: &By) -> AppResult<Value> {
    let Some(c) = connected(ctx, r, by)? else {
        return Ok(json!({ "note": "This is a run. The owner of its device decides what its runs may do." }));
    };
    if permissions::read_only(&c.row) {
        return Ok(json!({ "access": "read", "note": "This connection can only read." }));
    }
    let owner = c.owner.as_ref().map_or("the person who connected it", |o| str_of(o, "name"));
    Ok(json!({
        "access": "edit",
        "permissions": permissions::stored(&c.row).listed(),
        "note": format!("Only {owner} changes these, in KRNL OS. With ask, the call answers with a request id and waits for them."),
    }))
}
