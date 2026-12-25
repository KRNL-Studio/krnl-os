//! The gateway's normal handoff issues a WorkOS session. A visitor must never get one.
//! Only a digest is stored. No code or session is accepted in a URL or by the normal RPC,
//! file, realtime, device or agent handlers.
use super::*;
use crate::functions::{find, sha256_hex};
use crate::{hosted::provisioning::WORKSPACE_ROW, json_answer, App, Identity};
use axum::{body::Bytes, extract::State, http::StatusCode, response::Response};
use std::sync::Arc;
use uuid::Uuid;

fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    workspace: Uuid,
    reason: String,
}

pub(super) fn begin(w: &Write, ws: &str, reason: &str, now: f64) -> AppResult<Value> {
    if reason.trim().is_empty() || reason.chars().count() > 200 {
        return Err(denied());
    }
    let g = latest(w, ws)?.filter(|g| active(g, now)).ok_or_else(denied)?;
    let code = secret();
    let visit = w.insert(
        TABLE,
        fields(json!({
            "workspaceId":ws, "permission":id(&g), "kind":"visit", "when":now,
            "reason":reason, "until":g["until"], "link":sha256_hex(&code), "changes":[]
        })),
    )?;
    notify(w, ws, "KRNL Studio support started a visit", reason)?;
    Ok(json!({"code":format!("{visit}.{code}")}))
}
pub(super) fn write(app: &App, run: impl FnOnce(&Write) -> AppResult<Value>) -> AppResult<Value> {
    let _permit = app.shutdown.try_write_permit().ok_or_else(denied)?;
    if app.read_only() {
        return Err(denied());
    }
    let (result, writes) = app.store.write_tracked(|w| Ok(run(w)?)).map_err(crate::rpc::app_error)?;
    crate::scheduler::announce(app, &writes);
    Ok(result)
}
pub(crate) async fn issue(State(app): State<Arc<App>>, axum::Json(input): axum::Json<Request>) -> Response {
    if app.provisioned_workspace != Some(input.workspace) {
        return crate::no_route();
    }
    let result = tokio::task::spawn_blocking(move || {
        write(&app, |w| {
            let ws: String = w
                .conn()
                .query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))
                .map_err(anyhow::Error::from)?;
            begin(w, &ws, &input.reason, now_ms())
        })
    })
    .await;
    match result {
        Ok(Ok(v)) => json_answer(StatusCode::OK, v),
        _ => json_answer(StatusCode::CONFLICT, json!({})),
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Command {
    Open { code: String },
    Workspace { session: String },
    Project { session: String, project: String },
    Read { session: String, kind: String, id: String },
    Change { session: String, kind: String, id: String, title: String, description: Option<String> },
}
pub(crate) async fn visit(State(app): State<Arc<App>>, body: Bytes) -> Response {
    // Do not include malformed input in a rejection or a diagnostic.
    let rejected = || json_answer(StatusCode::FORBIDDEN, json!({}));
    if body.len() > 65536 || app.provisioned_workspace.is_none() {
        return rejected();
    }
    let Ok(cmd) = serde_json::from_slice::<Command>(&body) else { return rejected() };
    let result = tokio::task::spawn_blocking(move || dispatch(&app, cmd)).await;
    match result {
        Ok(Ok(v)) => json_answer(StatusCode::OK, v),
        _ => rejected(),
    }
}
fn authorise(r: &Read, credential: &str, opening: bool, now: f64) -> AppResult<(Doc, Doc, Identity)> {
    let (key, token) = credential.split_once('.').ok_or_else(denied)?;
    id_arg(key, TABLE, "visit")?;
    let v = r.get(TABLE, key)?.ok_or_else(denied)?;
    let field = if opening { "link" } else { "session" };
    if str_of(&v, "kind") != "visit"
        || v.get(field) != Some(&json!(sha256_hex(token)))
        || (opening && !v.get("when").and_then(Value::as_f64).is_some_and(|t| now < t + 300_000.0))
    {
        return Err(denied());
    }
    let g = r
        .get(TABLE, str_of(&v, "permission"))?
        .filter(|g| active(g, now) && g["workspaceId"] == v["workspaceId"])
        .ok_or_else(denied)?;
    let who = Identity { token_identifier: format!("support|{}", id(&g)), name: NAME.into(), email: String::new() };
    Ok((v, g, who))
}
pub(super) fn redeem(w: &Write, code: &str, now: f64) -> AppResult<Value> {
    let (v, _, _) = authorise(w, code, true, now)?;
    let session = secret();
    w.patch(TABLE, id(&v), fields(json!({"link":null,"session":sha256_hex(&session)})))?;
    Ok(json!({"session":format!("{}.{session}",id(&v))}))
}
pub(super) fn dispatch(app: &App, cmd: Command) -> AppResult<Value> {
    if app.provisioned_workspace.is_none() || app.read_only() {
        return Err(denied());
    }
    match cmd {
        Command::Open { code } => write(app, |w| redeem(w, &code, now_ms())),
        Command::Change { session, kind, id: record, title, description } => write(app, |w| {
            let (v, g, who) = authorise(w, &session, false, now_ms())?;
            if g["edit"] != true || title.trim().is_empty() {
                return Err(denied());
            }
            let ctx = Ctx::new(app, &who);
            let (path, mut args) = match kind.as_str() {
                "issue" => ("issues:update", json!({"issueId":record,"title":title})),
                "doc" => ("docs:update", json!({"docId":record,"title":title})),
                "board" => ("boards:update", json!({"boardId":record,"name":title})),
                "database" => ("databases:update", json!({"databaseId":record,"name":title})),
                _ => return Err(denied()),
            };
            if let Some(body) = description {
                if !matches!(kind.as_str(), "issue" | "database") {
                    return Err(denied());
                }
                args["description"] = json!(body);
            }
            let Some(Run::Mutation(change)) = find(path, "mutation") else { return Err(denied()) };
            let (table, _, field) = record_type(&kind).ok_or_else(denied)?;
            id_arg(&record, table, "record")?;
            let before = w.get(table, &record)?.ok_or_else(denied)?;
            change(&ctx, w, args)?;
            let after = w.get(table, &record)?.ok_or_else(denied)?;
            let renamed = before.get(field) != after.get(field);
            let body = before.get("description") != after.get("description");
            if !renamed && !body {
                return Ok(Value::Null);
            }
            let mut changes = v["changes"].clone();
            changes
                .as_array_mut()
                .ok_or_else(denied)?
                .push(json!({"when":now_ms(),"kind":kind,"id":record,"renamed":renamed,"description":body}));
            w.patch(TABLE, id(&v), fields(json!({"changes":changes})))?;
            Ok(Value::Null)
        }),
        _ => app.store.read(|r| Ok(read(app, r, cmd)))?,
    }
}
fn read(app: &App, r: &Read, cmd: Command) -> AppResult<Value> {
    let session = match &cmd {
        Command::Workspace { session } | Command::Project { session, .. } | Command::Read { session, .. } => session,
        _ => return Err(denied()),
    };
    let (_, g, who) = authorise(r, session, false, now_ms())?;
    let ctx = Ctx::new(app, &who);
    let ws = str_of(&g, "workspaceId");
    let me = require_member(&ctx, r, ws)?;
    if me.get("supportId") != g.get("_id") {
        return Err(denied());
    }
    let query = |path: &str, a: Value| -> AppResult<Value> {
        let Some(Run::Query(q)) = find(path, "query") else { return Err(denied()) };
        Ok(q(&ctx, r, a)?.into_inner())
    };
    match cmd {
        Command::Workspace { .. } => {
            let data = query("workspaces:get", json!({"workspaceId":ws}))?;
            let projects: Vec<_> = rows(&data["projects"])
                .map(|item| {
                    let p = &item["project"];
                    json!({"id":p["_id"],"name":p["name"]})
                })
                .collect();
            Ok(
                json!({"name":data["workspace"]["name"],"visitor":NAME,"projects":projects,"edit":g["edit"],"until":g["until"]}),
            )
        }
        Command::Project { project, .. } => {
            id_arg(&project, Table::Projects, "project")?;
            let perms = ceiling(r, &me, Some(&project))?;
            if !perms.any() {
                return Err(denied());
            }
            let mut items = vec![];
            let args = json!({"workspaceId":ws,"projectId":project});
            let mut item =
                |kind: &str, d: &Value, title: &str| items.push(json!({"kind":kind,"id":d["_id"],"title":d[title]}));
            if perms.issues >= Level::View {
                for row in rows(&query("issues:list", json!({"projectId":project}))?["rows"]) {
                    item("issue", &row["issue"], "title")
                }
            }
            if perms.docs >= Level::View {
                for d in rows(&query("docs:list", args.clone())?["docs"]) {
                    item("doc", d, "title")
                }
                for d in rows(&query("databases:list", args.clone())?) {
                    item("database", d, "name")
                }
            }
            if perms.boards >= Level::View {
                for b in rows(&query("boards:list", args)?["boards"]) {
                    item("board", b, "name")
                }
            }
            // Only public, top-level project channels. No workspace chat, DMs or restricted channels.
            if perms.chat >= Level::View {
                for c in rows(&query("workspaces:get", json!({"workspaceId":ws}))?["channels"]) {
                    if c["projectId"] == project && public_channel(c) {
                        item("channel", c, "name")
                    }
                }
            }
            Ok(json!(items))
        }
        Command::Read { kind, id, .. } => {
            let (data, title, body) = match kind.as_str() {
                "issue" => (query("issues:get", json!({"issueId":id}))?["issue"].clone(), "title", "description"),
                "doc" => {
                    // The page's facts come without its words, and only for a page this visitor may see.
                    let mut page = query("docs:get", json!({"docId":id}))?["doc"].clone();
                    if page.is_object() {
                        page["markdown"] = json!(r.page_words(&id)?.map(|words| words.markdown));
                    }
                    (page, "title", "markdown")
                }
                "database" => {
                    (query("databases:open", json!({"databaseId":id}))?["database"].clone(), "name", "description")
                }
                "board" => (query("boards:load", json!({"boardId":id}))?, "name", "board"),
                "channel" => {
                    let data = query("workspaces:get", json!({"workspaceId":ws}))?;
                    let c = rows(&data["channels"]).find(|c| c["_id"] == id && public_channel(c)).ok_or_else(denied)?;
                    let page = query(
                        "messages:list",
                        json!({"channelId":id,"paginationOpts":{"numItems":100,"cursor":null}}),
                    )?;
                    let lines: Vec<_> = rows(&page["page"]).filter_map(|m| m["message"]["body"].as_str()).collect();
                    return Ok(json!({"title":c["name"],"body":lines.join("\n\n")}));
                }
                _ => return Err(denied()),
            };
            if !data[title].is_string() {
                return Err(denied());
            }
            let text = data[body].as_str().unwrap_or_default();
            if kind == "board" {
                // Show the words on the canvas. Media references and embedded objects stay here.
                let board: Value = serde_json::from_str(text).map_err(|_| denied())?;
                let labels: Vec<_> = rows(&board["cards"])
                    .flat_map(|card| rows(&card["components"]))
                    .filter_map(|part| part["text"].as_str().or_else(|| part["title"].as_str()))
                    .collect();
                return Ok(json!({"title":data[title],"body":labels.join("\n\n")}));
            }
            Ok(json!({"title":data[title],"body":text}))
        }
        _ => Err(denied()),
    }
}
fn public_channel(c: &Value) -> bool {
    // A new kind of conversation must be reviewed before a visitor can see it.
    c["projectId"].is_string()
        && c.as_object().is_some_and(|row| {
            row.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "_id" | "_creationTime" | "workspaceId" | "projectId" | "name" | "topic" | "lastMessageAt"
                )
            })
        })
}
fn rows(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
