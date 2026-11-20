//! Events from what's true? (TS: hub/convex/http.ts:387-412, whatsTrue.ts:566-668, docs/whats-true.md): a
//! project's doc went stale, or its stale record was cleared or dismissed. Signed with WHATS_TRUE_SECRET over
//! "<timestamp>.<body>" and good for five minutes. `receive` acts once per event and answers a repeat as it
//! answered the first.
//!
//! The desktop sets neither WHATS_TRUE_ORIGIN nor WHATS_TRUE_SECRET, so the route answers 404 `not_configured`,
//! as today's backend does with them unset. Delivery from a real what's true? needs an address it can reach.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::Router;
use http_body_util::{BodyExt, LengthLimitError, Limited};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Write};
use serde_json::{json, Value};

use super::lib;
use super::link_of;
use crate::access::{access, live_project, take, unique, Level};
use crate::functions::issues::{add_activity_by, create_issue, move_from_service, By, CreateIssueArgs};
use crate::functions::js::{js_len, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::{Ctx, Identity};
use crate::App;

// TS: lib/whatsTrue.ts:15 EVENTS_PATH.
pub(crate) const EVENTS_PATH: &str = "/api/integration/whats-true/events";
// TS: http.ts:391.
const EVENT_MAX_BYTES: usize = 1_000_000;
// TS: whatsTrue.ts:43. The name issues and their activity give what's true?.
const SERVICE: &str = "what's true?";

/// The route. Today's server drops every trailing slash before it routes (hub/server/handler.ts:247), and
/// answers any other method, or any other path under it, as no route (handler.ts:482).
pub(crate) fn router() -> Router<Arc<App>> {
    let no_route = || async { crate::no_route() };
    Router::new()
        .route(EVENTS_PATH, post(events).fallback(no_route))
        .route(&format!("{EVENTS_PATH}/"), post(events).fallback(no_route))
        .route(&format!("{EVENTS_PATH}/{{*rest}}"), any(slashes))
}

async fn slashes(state: State<Arc<App>>, req: Request) -> Response {
    if req.uri().path().trim_end_matches('/') != EVENTS_PATH || req.method() != Method::POST {
        return crate::no_route();
    }
    events(state, req).await
}

// TS: http.ts:26 json.
fn json_reply(status: u16, body: &Value, no_store: bool) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut res = (status, [(header::CONTENT_TYPE, "application/json")], krnl_mcp::js_text(body)).into_response();
    if no_store {
        res.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    }
    res
}

fn refused(status: u16, code: &str, message: &str) -> Response {
    json_reply(status, &json!({ "ok": false, "error": { "code": code, "message": message } }), false)
}

/// A request that failed for a reason that is not the route's, as a thrown http action is answered.
fn server_error(why: impl std::fmt::Display) -> Response {
    tracing::error!("what's true? events: {why}");
    (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response()
}

// TS: http.ts:392-412, the route.
async fn events(State(app): State<Arc<App>>, req: Request) -> Response {
    let Some(secrets) = lib::whats_true_hand_off(&app) else {
        return refused(404, "not_configured", "what's true? is not set up here");
    };
    // `Number(req.headers.get('content-length') ?? 0)`: the server lets only a number through.
    let length = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok());
    if length.and_then(|v| v.trim().parse::<f64>().ok()).is_some_and(|n| n > EVENT_MAX_BYTES as f64) {
        return refused(413, "too_large", "Too large");
    }
    let timestamp = header_text(req.headers(), "x-whats-true-timestamp");
    let signature = header_text(req.headers(), "x-whats-true-signature");
    // `await req.text()`, which today's server reads once to hand the route a body and the route reads again:
    // UTF-8, less a byte order mark each time. A body past four million bytes is past a million UTF-16 units
    // whatever it holds, so nothing past that is read.
    let bytes = match Limited::new(req.into_body(), 4 * EVENT_MAX_BYTES).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(e) if e.downcast_ref::<LengthLimitError>().is_some() => return refused(413, "too_large", "Too large"),
        Err(e) => return server_error(e),
    };
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes[..]);
    let text = String::from_utf8_lossy(bytes);
    let body = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if js_len(body) > EVENT_MAX_BYTES {
        return refused(413, "too_large", "Too large");
    }
    if !lib::verify_event(&secrets, timestamp.as_deref(), signature.as_deref(), body, now_ms()) {
        return refused(401, "unauthorized", "Bad signature");
    }
    let Ok(event) = serde_json::from_str::<Value>(body) else {
        return refused(400, "bad_request", "Body must be JSON");
    };
    let ran = tokio::task::spawn_blocking(move || {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&app, &nobody);
        let (result, writes) = app
            .store
            .write_tracked(|w| receive(&ctx, w, &event).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)?;
        crate::scheduler::announce(&app, &writes);
        Ok::<_, AppError>(result)
    })
    .await;
    match ran {
        Ok(Ok((status, body))) => json_reply(status, &body, true),
        Ok(Err(e)) => server_error(e),
        Err(e) => server_error(e),
    }
}

/// TS: http.ts:402. Fetch joins repeated headers with a comma, which verifyEvent refuses.
fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    value.to_str().ok().map(str::to_owned)
}

/// The status and body an event is answered with (TS `Result`).
type Answer = (u16, Value);

fn refuse(status: u16, code: &str, message: &str) -> Answer {
    (status, json!({ "ok": false, "error": { "code": code, "message": message } }))
}

// TS: whatsTrue.ts:571 text. Text of 1 to `max` UTF-16 units, or none.
fn text(x: Option<&Value>, max: usize) -> Option<&str> {
    x.and_then(Value::as_str).filter(|s| !s.is_empty() && js_len(s) <= max)
}

/// A person here, still in the project's workspace: `!!m && m.kind === 'human' && !m.removed`.
fn person(m: &Doc) -> bool {
    str_of(m, "kind") == "human" && !truthy(m.get("removed"))
}

// TS: whatsTrue.ts:573-591 filer. Who files the issues what's true? opens: whoever linked it while they may file
// issues here, otherwise the first owner or admin who may. Never an agent.
fn filer(ctx: &Ctx, w: &Write, project: &Doc, link: &Doc) -> AppResult<Option<Doc>> {
    let workspace = str_of(project, "workspaceId");
    let project_id = str_of(project, "_id");
    let may = |m: &Doc| -> AppResult<bool> {
        Ok(person(m)
            && str_of(m, "workspaceId") == workspace
            && access(ctx, w, m).perms(Some(project_id))?.issues >= Level::Edit)
    };
    let enabled_by = str_of(link, "enabledBy");
    let first = if is_id_of(enabled_by, Table::Members) { w.get(Table::Members, enabled_by)? } else { None };
    if let Some(first) = first {
        if may(&first)? {
            return Ok(Some(first));
        }
    }
    // A person let back in with a room code is marked `removed: false`; one who never left has no mark. Read
    // by `by_workspaceId_and_role_and_kind_and_removed`, 50 at a time, as `owners_of` (notify.rs) reads it.
    for role in ["owner", "admin"] {
        for removed in [None, Some(json!(false))] {
            let eq = [("workspaceId", json!(workspace)), ("role", json!(role)), ("kind", json!("human"))];
            let rows =
                take(w.scan(Table::Members, &eq, Order::Asc, None)?, 50, |m| m.get("removed") == removed.as_ref());
            for m in rows {
                if may(&m)? {
                    return Ok(Some(m));
                }
            }
        }
    }
    Ok(None)
}

// TS: whatsTrue.ts:593-605 legalAssignee. The first member, in the order what's true? lists them, who may
// approve legal docs there and can see this project's issues here. People only: a legal question never goes to
// an agent.
fn legal_assignee(ctx: &Ctx, w: &Write, project: &Doc, approvers: &[&str]) -> AppResult<Option<Doc>> {
    let (workspace, project_id) = (str_of(project, "workspaceId"), str_of(project, "_id"));
    for email in approvers.iter().take(50) {
        let users = take(w.scan(Table::Users, &[("email", json!(email))], Order::Asc, None)?, 5, |_| true);
        for user in users {
            let eq = [("userId", json!(str_of(&user, "_id"))), ("workspaceId", json!(workspace))];
            let Some(m) = unique(w, Table::Members, &eq)? else { continue };
            if person(&m) && access(ctx, w, &m).perms(Some(project_id))?.issues >= Level::View {
                return Ok(Some(m));
            }
        }
    }
    Ok(None)
}

// TS: whatsTrue.ts:607-668 receive. Acts once on one event that has been checked as signed and recent. A repeat
// is answered as the first was.
fn receive(ctx: &Ctx, w: &Write, e: &Value) -> AppResult<Answer> {
    // `e.record` and `e.project?.id` read nothing from what is not an object, as here.
    let event_id = text(e.get("id"), 300);
    let kind = e.get("type").and_then(Value::as_str);
    let record = e.get("record");
    let field = |name: &str| record.and_then(|r| r.get(name));
    let record_id = text(field("id"), 200);
    let record_url = text(field("url"), 2000);
    let (Some(event_id), Some(record_id), Some(record_url), Some(kind)) = (event_id, record_id, record_url, kind)
    else {
        return Ok(refuse(400, "bad_request", "Not an event KRNL OS reads"));
    };
    let local = ["http://localhost:", "http://localhost/", "http://127.0.0.1:", "http://127.0.0.1/"]
        .iter()
        .any(|p| record_url.starts_with(p));
    if !record_url.starts_with("https://") && !local
        || !matches!(kind, "stale.opened" | "stale.cleared" | "stale.dismissed")
        || event_id != format!("{kind}:{record_id}")
    {
        return Ok(refuse(400, "bad_request", "Not an event KRNL OS reads"));
    }
    // `ctx.db.normalizeId('projects', ...)`: an id of another table names no project.
    let named = text(e.get("project").and_then(|p| p.get("id")), 100).unwrap_or_default();
    let project = if is_id_of(named, Table::Projects) { live_project(w, named)? } else { None };
    let Some(project) = project else { return Ok(refuse(404, "not_found", "No such project")) };
    let project_id = named;
    let link = link_of(w, str_of(&project, "workspaceId"), project_id)?;
    let product = e.get("product").and_then(|p| p.get("id"));
    let Some(link) = link.filter(|l| l.get("productId") == product) else {
        return Ok(refuse(404, "not_linked", "That product is not linked to this project"));
    };

    let seen = [("projectId", json!(project_id)), ("eventId", json!(event_id))];
    if let Some(seen) = unique(w, Table::WhatsTrueEvents, &seen)? {
        return Ok((200, seen.get("result").cloned().unwrap_or(Value::Null)));
    }
    let keep = |result: Value, issue_id: Option<&str>| -> AppResult<Answer> {
        let mut row =
            fields(json!({ "projectId": project_id, "eventId": event_id, "result": result.clone(), "at": now_ms() }));
        if let Some(issue_id) = issue_id {
            row.insert("issueId".into(), json!(issue_id));
        }
        w.insert(Table::WhatsTrueEvents, row)?;
        Ok((200, result))
    };

    if kind == "stale.opened" {
        let Some(title) = text(field("title"), 2000) else {
            return Ok(refuse(400, "bad_request", "An opened record needs a title"));
        };
        let body = field("body").and_then(Value::as_str).unwrap_or_default();
        let legal = field("tier").and_then(Value::as_str) == Some("legal");
        let Some(by) = filer(ctx, w, &project, &link)? else {
            return Ok(refuse(409, "no_member", "No one in this project can file issues for it"));
        };
        let approvers: Vec<&str> =
            field("approvers").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        let assignee = if legal { legal_assignee(ctx, w, &project, &approvers)? } else { None };
        let labels = if legal { vec!["docs".to_owned(), "legal".to_owned()] } else { vec!["docs".to_owned()] };
        let made = create_issue(
            ctx,
            w,
            &by,
            &CreateIssueArgs {
                project_id: project_id.to_owned(),
                title: title.to_owned(),
                description: Some(body.to_owned()),
                status: Some("todo".to_owned()),
                priority: Some(if legal { 2.0 } else { 3.0 }),
                assignee_id: assignee.as_ref().map(|m| str_of(m, "_id").to_owned()),
                labels: Some(labels),
                ..CreateIssueArgs::default()
            },
        )?;
        let said =
            if legal { "opened it: a legal doc may need an answer" } else { "opened it: a doc may no longer be true" };
        add_activity_by(w, &made.id, By::Service { name: SERVICE, url: record_url }, "change", said)?;
        // `new URL(path, ATLAS_PUBLIC_URL).href` when one is set.
        let origin = ctx.app.outbound.env("ATLAS_PUBLIC_URL").filter(|o| !o.is_empty());
        let path = format!("/w/{}/p/{project_id}/issues/{}", str_of(&project, "workspaceId"), made.id);
        let mut issue = json!({ "key": made.key });
        if let Some(origin) = origin {
            let url = url::Url::parse(&origin)
                .and_then(|o| o.join(&path))
                .map_err(|e| AppError::Internal(anyhow::anyhow!("TypeError: Invalid URL: {e}")))?;
            issue["url"] = json!(url.as_str());
        }
        return keep(json!({ "ok": true, "data": { "issue": issue } }), Some(&made.id));
    }

    // A close moves the issue its record opened, if that issue is still open.
    let opened = [("projectId", json!(project_id)), ("eventId", json!(format!("stale.opened:{record_id}")))];
    let opened = unique(w, Table::WhatsTrueEvents, &opened)?;
    let issue = match opened.as_ref().and_then(|o| o.get("issueId")).and_then(Value::as_str) {
        Some(id) => w.get(Table::Issues, id)?,
        None => None,
    };
    let Some(issue) = issue.filter(|i| !matches!(str_of(i, "status"), "done" | "canceled")) else {
        return keep(json!({ "ok": true, "data": { "moved": false } }), None);
    };
    let cleared = kind == "stale.cleared";
    let (status, what) =
        if cleared { ("done", "the doc is true again") } else { ("canceled", "the stale record was dismissed") };
    move_from_service(w, &issue, status, SERVICE, record_url, what)?;
    keep(json!({ "ok": true, "data": { "moved": true } }), None)
}

#[cfg(test)]
mod tests;
