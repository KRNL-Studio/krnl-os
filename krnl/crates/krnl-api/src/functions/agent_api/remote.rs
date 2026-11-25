//! A person's MCP connection (agentApi.ts:3144-3182). Remote OAuth calls carry the current human's grants.
//! They never create a device or agent, read private history, drive a runner, or get a person's review
//! authority through MCP.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::{action_of, read_that_writes, Action, Args, Verified};
use crate::functions::mcp_oauth::principal_with;
use crate::rpc::Ctx;

// TS: agentApi.ts:3154 REMOTE_READ_ACTIONS
const REMOTE_READ_ACTIONS: [&str; 23] = [
    "knowledge_search",
    "knowledge_fetch",
    "docs_page",
    "docs",
    "doc_details",
    "doc_revisions",
    "file_read",
    "projects",
    "folders",
    "issues",
    "issue",
    "boards",
    "board_read",
    "db_list",
    "db_templates",
    "db_forms",
    "db_schema",
    "db_query",
    "db_row_page",
    "ui_page_get",
    "ui_page_list",
    "ui_widget_get",
    "ui_widget_list",
];

// TS: agentApi.ts:3155 REMOTE_WRITE_ACTIONS
const REMOTE_WRITE_ACTIONS: [&str; 15] = [
    "doc_metadata",
    "doc_move",
    "db_create",
    "db_property_add",
    "db_rows_add",
    "db_rows_update",
    "db_row_page",
    "db_import_sheet",
    "board_create",
    "board_add",
    "board_edit",
    "ui_page_create",
    "ui_page_update",
    "ui_widget_save",
    "template_install",
];

fn forbidden(message: &str) -> AppError {
    AppError::app("forbidden", message)
}

/// A tool's arguments: none, or an object. TS: agentApi.ts:1203 knowledgeRecord
fn knowledge_record(args: &Value) -> AppResult<Args> {
    match args {
        Value::Null => Ok(Args::new()),
        Value::Object(a) => Ok(a.clone()),
        _ => Err(AppError::app("bad_request", "Tool arguments must be an object")),
    }
}

/// The person a live connection speaks for, if it may take this action. `resource` is mcpResource(), from
/// the configuration the request was served with. TS: agentApi.ts:3156 remoteMember
pub(crate) fn remote_member(
    r: &Read,
    token_hash: &str,
    action: &str,
    args: &Args,
    edit: bool,
    resource: &str,
) -> AppResult<Doc> {
    let Some(principal) = principal_with(r, token_hash, resource)? else {
        return Err(AppError::app("unauthorized", "OAuth access token is invalid or expired"));
    };
    if args.get("workspaceId").is_some_and(|ws| *ws != json!(principal.workspace_id)) {
        return Err(forbidden("This OAuth token belongs to another workspace"));
    }
    if !edit && read_that_writes(action, &Value::Object(args.clone())) {
        return Err(forbidden(if action == "db_query" {
            "Remote MCP cannot prepare a query. Save a view with this filter in the app."
        } else {
            "Page writes require the write path"
        }));
    }
    if !(if edit { &REMOTE_WRITE_ACTIONS[..] } else { &REMOTE_READ_ACTIONS[..] }).contains(&action) {
        return Err(forbidden("This operation is unavailable through remote MCP"));
    }
    if edit && principal.scope != "write" {
        return Err(forbidden("OAuth write scope is required"));
    }
    if action == "doc_metadata" && args.get("status") == Some(&json!("approved")) {
        return Err(forbidden("A person must approve knowledge in KRNL OS"));
    }
    Ok(principal.member)
}

/// One read as the person. TS: agentApi.ts:3167 remoteRead
pub(crate) fn remote_read(
    ctx: &Ctx,
    r: &Read,
    token_hash: &str,
    action: &str,
    args: &Value,
    resource: &str,
) -> AppResult<Visible<Value>> {
    let args = knowledge_record(args)?;
    let me = remote_member(r, token_hash, action, &args, false, resource)?;
    match action_of(action) {
        Some(Action::Read(f) | Action::ReadThatWrites(f, _)) => f(ctx, r, &me, &args),
        Some(Action::Unported(what)) => Err(AppError::Unported(what)),
        // Every remote read is a read action; a write here would be a mistake in the lists above.
        Some(Action::Write(_)) | None => {
            Err(AppError::Internal(anyhow::anyhow!("{action} is listed as a remote read")))
        }
    }
}

/// One write as the person. TS: agentApi.ts:3175 remoteCall
pub(crate) fn remote_call(
    ctx: &Ctx,
    w: &Write,
    token_hash: &str,
    action: &str,
    args: &Value,
    resource: &str,
) -> AppResult<Visible<Value>> {
    let args = knowledge_record(args)?;
    let me = remote_member(w, token_hash, action, &args, true, resource)?;
    match action_of(action) {
        Some(Action::Read(f)) => f(ctx, w, &me, &args),
        // No run or session speaks through a person's connection.
        Some(Action::Write(f) | Action::ReadThatWrites(_, f)) => f(ctx, w, &me, &args, &Verified::default()),
        Some(Action::Unported(what)) => Err(AppError::Unported(what)),
        None => Err(AppError::Internal(anyhow::anyhow!("{action} is listed as a remote write"))),
    }
}
