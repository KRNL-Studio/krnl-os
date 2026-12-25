//! The agent API (hub/convex/agentApi.ts): what an agent can do from outside the app, by action.
//! Every call arrives with a key and an agent name; the key says which workspace and how much access,
//! the name says who is speaking. The first call under a new name makes that agent a member.
//!
//! `/api/agent` and the local MCP server both reach it through `agent_dispatch`. Reads run in a
//! snapshot and write nothing; everything else runs in one write transaction. Every action in `ACTIONS`
//! has its own arm in `action_of` (pinned by `every_registered_agent_action_is_implemented`).

mod admin;
pub(crate) mod args;
mod boards;
#[cfg(test)]
mod boards_tests;
pub(crate) mod brief;
mod bulk;
mod caller;
mod checklist;
mod databases;
pub(crate) use databases::unseen;
mod devmode;
#[cfg(test)]
mod devmode_tests;
mod files;
mod filing;
mod github_management;
#[cfg(test)]
mod github_management_tests;
pub(crate) mod handoffs;
mod history;
mod messages;
pub(crate) mod names;
mod newest;
mod organise;
mod page_spec;
#[cfg(test)]
mod page_spec_tests;
mod reads;
#[cfg(test)]
mod release_tests;
mod releases;
mod remote;
mod removal;
mod reviews;
#[cfg(test)]
mod reviews_tests;
mod runner;
pub(crate) mod shapes;
pub(crate) mod talk;
mod ui;
mod wakes;
mod work;
mod writes;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Map, Value};

pub use args::Args;
pub(crate) use boards::board_names;
pub(crate) use caller::caller_for;
pub(crate) use caller::read_agent_member;
pub(crate) use caller::{agent_for, existing_agent, key_by_hash, key_for, live_agent_key, read_only, HEARTBEAT_MS};
use caller::{refuse, set_status, Status, RUNNER_ACTIONS};
pub(crate) use newest::{latest, made, newest_of, Newest};
pub(crate) use organise::channel_for;
pub(crate) use reads::Take;
pub(crate) use remote::{remote_call, remote_member, remote_read};
pub(crate) use removal::delete_ids;
pub(crate) use runner::{fits_device, still_visible};
pub(crate) use shapes::template;
pub(crate) use writes::link_visible_mentions;

use super::js::{js_number, js_number_text};
use super::knowledge::agent as knowledge;
use crate::access::{in_workspace, viewer_for};
use crate::rpc::Ctx;

/// The run whose own token made a call, and the interactive session it came from: set from the
/// verified credential, never from the arguments (TS `VERIFIED_RUN`, `VERIFIED_SESSION`).
#[derive(Clone, Debug, Default)]
pub struct Verified {
    pub run: Option<String>,
    pub session: Option<String>,
}

/// One agent call (TS `CallArgs`).
pub struct Call<'a> {
    pub token_hash: &'a str,
    pub agent: &'a str,
    pub action: &'a str,
    pub args: &'a Value,
    /// A session reported by the device. A run uses its verified token instead.
    pub session: Option<&'a super::agent_dispatch::Session>,
}

type ReadAction = fn(&Ctx, &Read, &Doc, &Args) -> AppResult<Visible<Value>>;
type WriteAction = fn(&Ctx, &Write, &Doc, &Args, &Verified) -> AppResult<Visible<Value>>;

#[derive(Clone, Copy)]
enum Action {
    Read(ReadAction),
    /// A read that can prepare a query or change a page body in a mutation.
    ReadThatWrites(ReadAction, WriteAction),
    Write(WriteAction),
}

/// TS `Object.keys(ACTIONS)`, in its order, for the refusal that lists them.
#[rustfmt::skip]
const ACTIONS: [&str; 133] = [
    "db_list", "db_create", "db_templates", "db_forms", "db_schema", "db_query", "db_update", "db_rows_add",
    "db_rows_duplicate", "db_rows_update", "db_row_move", "db_row_page", "db_property_add", "db_property_update",
    "db_properties_update", "db_property_remove", "db_properties_order", "db_property_convert",
    "db_property_convert_cancel", "db_row_files", "db_form_save", "db_form_delete", "db_view_save", "db_view_delete",
    "db_template_save", "db_template_duplicate", "db_template_delete", "db_templates_set", "knowledge_search",
    "knowledge_fetch", "docs_page", "doc_details", "doc_metadata", "doc_file_remove", "doc_move", "doc_revisions",
    "file_read", "heartbeat", "session_waiting", "session_end", "checkin", "done", "post", "messages", "thread",
    "delete_message", "delete_forever", "archive", "resolve", "issues", "issue", "issue_add", "issue_update",
    "issue_move", "issue_undo", "issue_check", "work_queue", "work_result", "review_add", "review_list",
    "issue_comment", "projects", "project_update", "project_add", "members", "docs", "doc_read", "history_search",
    "history_session", "summon", "runs", "folders", "folder_add", "db_row_comments", "db_row_comment",
    "db_row_comment_delete", "folder_update", "folder_delete", "file", "channel_add", "channel_update",
    "mention_share", "folder_access", "invites", "invite_create", "invite_revoke", "member_role", "member_access",
    "member_remove", "workspace_update", "devmode_sites", "devmode_site_save", "devmode_site_remove",
    "release_status", "release_feeds", "release_feed_set", "release_feed_retry", "github_status", "github_unlink",
    "github_automation", "github_no_repository", "github_dismiss_stray", "github_proposals",
    "github_proposals_decide", "boards", "board_create", "board_add", "board_edit", "board_upload_url",
    "board_image", "board_read", "board_comments", "board_comment", "board_comment_delete", "runner_poll",
    "run_claim", "run_update", "message_edit", "run_cancel", "board_update",
    // The core's own: the Intelligent UI (ui.rs). Before doc_update, so the list still ends as today's does.
    "ui_guide", "ui_page_create", "ui_page_update", "ui_page_get", "ui_page_list", "ui_widget_save",
    "ui_widget_get", "ui_widget_list", "template_install",
    // The core's own too: a cloud agent's doorbell (wakes.rs).
    "agent_wake", "agent_wake_set", "agent_wake_clear", "doc_update",
];

/// The actions that only read (TS `READ_ACTIONS`). They run as a query: no writes, nothing for live
/// queries to re-run. The first call under a new name still goes through `call`, which creates the member.
pub const READ_ACTIONS: [&str; 43] = [
    "heartbeat",
    "work_queue",
    "invites",
    "devmode_sites",
    "github_status",
    "github_proposals",
    "release_status",
    "release_feeds",
    "messages",
    "thread",
    "issues",
    "issue",
    "review_list",
    "projects",
    "members",
    "docs",
    "doc_read",
    "history_search",
    "history_session",
    "runs",
    "boards",
    "board_read",
    "folders",
    "knowledge_search",
    "knowledge_fetch",
    "docs_page",
    "doc_details",
    "doc_revisions",
    "file_read",
    "db_list",
    "db_templates",
    "db_forms",
    "db_schema",
    "db_query",
    "db_row_page",
    "db_row_comments",
    "board_comments",
    "ui_guide",
    "ui_page_get",
    "ui_page_list",
    "ui_widget_get",
    "ui_widget_list",
    "agent_wake",
];

/// A read action whose call writes, so it goes the write path: a row page's new body, or a query that
/// stores formula and rollup values first. TS: agentApi.ts:3148
pub fn read_that_writes(action: &str, args: &Value) -> bool {
    let Value::Object(a) = args else { return false };
    if action == "db_row_page" {
        return a.contains_key("markdown") || a.contains_key("blocks");
    }
    action == "db_query" && a.get("prepare") == Some(&Value::Bool(true))
}

pub fn known(action: &str) -> bool {
    action_of(action).is_some()
}

#[cfg(test)]
pub(crate) fn actions() -> impl Iterator<Item = &'static str> {
    ACTIONS.into_iter()
}

fn action_of(name: &str) -> Option<Action> {
    Some(match name {
        "heartbeat" => Action::Read(reads::heartbeat),
        "checkin" => Action::Write(reads::checkin),
        "done" => Action::Write(writes::done),
        "post" => Action::Write(writes::post),
        "messages" => Action::Read(reads::messages),
        "thread" => Action::Read(reads::thread),
        "delete_message" => Action::Write(messages::delete_message),
        "delete_forever" => Action::Write(removal::delete_forever),
        "archive" => Action::Write(removal::archive),
        "resolve" => Action::Write(messages::resolve),
        "mention_share" => Action::Write(messages::mention_share),
        "message_edit" => Action::Write(messages::message_edit),
        "issues" => Action::Read(reads::issues),
        "issue" => Action::Read(reads::issue),
        "issue_update" => Action::Write(writes::issue_update),
        "issue_add" => Action::Write(filing::issue_add),
        "issue_check" => Action::Write(filing::issue_check),
        "issue_comment" => Action::Write(writes::issue_comment),
        "issue_move" => Action::Write(bulk::issue_move),
        "review_add" => Action::Write(reviews::review_add),
        "review_list" => Action::Read(reviews::review_list),
        "issue_undo" => Action::Write(bulk::issue_undo),
        "summon" => Action::Write(writes::summon),
        "work_queue" => Action::Read(work::work_queue),
        "work_result" => Action::Write(work::work_result),
        "runs" => Action::Read(work::runs),
        "run_cancel" => Action::Write(work::run_cancel),
        "projects" => Action::Read(reads::projects),
        "members" => Action::Read(reads::members),
        "project_update" => Action::Write(admin::project_update),
        "project_add" => Action::Write(admin::project_add),
        "invites" => Action::Read(admin::invites),
        "invite_create" => Action::Write(admin::invite_create),
        "invite_revoke" => Action::Write(admin::invite_revoke),
        "member_role" => Action::Write(admin::member_role),
        "member_access" => Action::Write(admin::member_access),
        "member_remove" => Action::Write(admin::member_remove),
        "workspace_update" => Action::Write(admin::workspace_update),
        "devmode_sites" => Action::Read(devmode::devmode_sites),
        "devmode_site_save" => Action::Write(devmode::devmode_site_save),
        "devmode_site_remove" => Action::Write(devmode::devmode_site_remove),
        "release_status" => Action::Read(releases::release_status),
        "release_feeds" => Action::Read(releases::release_feeds),
        "release_feed_set" => Action::Write(releases::release_feed_set),
        "release_feed_retry" => Action::Write(releases::release_feed_retry),
        "github_no_repository" => Action::Write(github_management::github_no_repository),
        "github_status" => Action::Read(github_management::github_status),
        "github_proposals" => Action::Read(github_management::github_proposals),
        "github_unlink" => Action::Write(github_management::github_unlink),
        "github_automation" => Action::Write(github_management::github_automation),
        "github_dismiss_stray" => Action::Write(github_management::github_dismiss_stray),
        "github_proposals_decide" => Action::Write(github_management::github_proposals_decide),
        "folders" => Action::Read(reads::folders),
        "folder_add" => Action::Write(organise::folder_add),
        "folder_update" => Action::Write(organise::folder_update),
        "folder_delete" => Action::Write(organise::folder_delete),
        "channel_add" => Action::Write(organise::channel_add),
        "channel_update" => Action::Write(organise::channel_update),
        "folder_access" => Action::Write(organise::folder_access),
        "knowledge_search" => Action::Read(knowledge::knowledge_search),
        "knowledge_fetch" => Action::Read(knowledge::knowledge_fetch),
        "docs_page" => Action::Read(knowledge::docs_page),
        "docs" => Action::Read(knowledge::docs),
        // The dispatcher sends doc_read to knowledgeTransport, as today; this answers a read of it here.
        "doc_read" => Action::Read(knowledge::doc_read),
        "doc_details" => Action::Read(knowledge::doc_details),
        "doc_revisions" => Action::Read(knowledge::doc_revisions),
        "doc_metadata" => Action::Write(knowledge::doc_metadata),
        "doc_move" => Action::Write(knowledge::doc_move),
        "doc_file_remove" => Action::Write(files::doc_file_remove),
        "doc_update" => Action::Write(files::doc_update),
        "file_read" => Action::Read(files::file_read),
        "session_waiting" => Action::Write(files::session_waiting),
        "session_end" => Action::Write(files::session_end),
        "file" => Action::Write(files::file),
        "history_search" => Action::Read(history::history_search),
        "history_session" => Action::Read(history::history_session),
        "boards" => Action::Read(boards::boards),
        "board_create" => Action::Write(boards::board_create),
        "board_add" => Action::Write(boards::board_add),
        "board_edit" => Action::Write(boards::board_edit),
        "board_upload_url" => Action::Write(boards::board_upload_url),
        "board_image" => Action::Write(boards::board_image),
        "board_read" => Action::Read(boards::board_read),
        "board_comments" => Action::Read(boards::board_comments),
        "board_comment" => Action::Write(boards::board_comment),
        "board_comment_delete" => Action::Write(boards::board_comment_delete),
        "runner_poll" => Action::Write(runner::runner_poll),
        "run_claim" => Action::Write(runner::run_claim),
        "run_update" => Action::Write(runner::run_update),
        "board_update" => Action::Write(boards::board_update),
        "db_list" => Action::Read(databases::db_list),
        "db_create" => Action::Write(databases::db_create),
        "db_templates" => Action::Read(databases::db_templates),
        "db_forms" => Action::Read(databases::db_forms),
        "db_schema" => Action::Read(databases::db_schema),
        "db_query" => Action::ReadThatWrites(databases::db_query, databases::db_query_write),
        "db_update" => Action::Write(databases::db_update),
        "db_rows_add" => Action::Write(databases::db_rows_add),
        "db_rows_duplicate" => Action::Write(databases::db_rows_duplicate),
        "db_rows_update" => Action::Write(databases::db_rows_update),
        "db_row_move" => Action::Write(databases::db_row_move),
        "db_row_page" => Action::ReadThatWrites(databases::db_row_page, databases::db_row_page_write),
        "db_property_add" => Action::Write(databases::db_property_add),
        "db_property_update" => Action::Write(databases::db_property_update),
        "db_properties_update" => Action::Write(databases::db_properties_update),
        "db_property_remove" => Action::Write(databases::db_property_remove),
        "db_properties_order" => Action::Write(databases::db_properties_order),
        "db_property_convert" => Action::Write(databases::db_property_convert),
        "db_property_convert_cancel" => Action::Write(databases::db_property_convert_cancel),
        "db_row_files" => Action::Write(databases::db_row_files),
        "db_form_save" => Action::Write(databases::db_form_save),
        "db_form_delete" => Action::Write(databases::db_form_delete),
        "db_view_save" => Action::Write(databases::db_view_save),
        "db_view_delete" => Action::Write(databases::db_view_delete),
        "db_template_save" => Action::Write(databases::db_template_save),
        "db_template_duplicate" => Action::Write(databases::db_template_duplicate),
        "db_template_delete" => Action::Write(databases::db_template_delete),
        "db_templates_set" => Action::Write(databases::db_templates_set),
        "db_row_comments" => Action::Read(databases::db_row_comments),
        "db_row_comment" => Action::Write(databases::db_row_comment),
        "db_row_comment_delete" => Action::Write(databases::db_row_comment_delete),
        "ui_guide" => Action::Read(ui::ui_guide),
        "ui_page_create" => Action::Write(ui::ui_page_create),
        "ui_page_update" => Action::Write(ui::ui_page_update),
        "ui_page_get" => Action::Read(ui::ui_page_get),
        "ui_page_list" => Action::Read(ui::ui_page_list),
        "ui_widget_save" => Action::Write(ui::ui_widget_save),
        "ui_widget_get" => Action::Read(ui::ui_widget_get),
        "ui_widget_list" => Action::Read(ui::ui_widget_list),
        "template_install" => Action::Write(ui::template_install),
        "agent_wake" => Action::Read(wakes::agent_wake),
        "agent_wake_set" => Action::Write(wakes::agent_wake_set),
        "agent_wake_clear" => Action::Write(wakes::agent_wake_clear),
        _ => return None,
    })
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// The args object a call carries: `(args ?? {}) as Args`. Anything but an object reads as having no fields.
fn args_of(v: &Value) -> Args {
    match v {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    }
}

/// What `read` answered: the agent has not called before, so `call` must make it a member first.
pub enum Answered {
    NeedsMember,
    Done(Visible<Value>),
}

/// The body of `read`. TS: agentApi.ts:3185
pub fn handle_read(ctx: &Ctx, r: &Read, call: &Call) -> AppResult<Answered> {
    if !READ_ACTIONS.contains(&call.action) || read_that_writes(call.action, call.args) {
        return Err(bad(format!("\"{}\" is not a read", call.action)));
    }
    let caller = caller_for(ctx, r, call.token_hash, call.agent, false)?;
    let Some(me) = caller.me.clone() else { return Ok(Answered::NeedsMember) };
    refuse(&caller, call.action)?;
    // The read actions share code with the writes but never write.
    let args = args_of(call.args);
    match action_of(call.action) {
        Some(Action::Read(f) | Action::ReadThatWrites(f, _)) => Ok(Answered::Done(f(ctx, r, &me, &args)?)),
        // Every read action reads; a write here would be a mistake in the tables above.
        Some(Action::Write(_)) | None => {
            Err(AppError::Internal(anyhow::anyhow!("{} is listed as a read", call.action)))
        }
    }
}

/// The body of `call`: the limit, the caller (made a member on its first call), its status, then the
/// action. `limit` takes one call from the key's budget; the dispatcher gives it back if this fails,
/// as today's mutation rolls its own back. TS: agentApi.ts:3120
pub fn handle_call(
    ctx: &Ctx,
    w: &Write,
    call: &Call,
    limit: impl FnOnce() -> AppResult<()>,
) -> AppResult<Visible<Value>> {
    let Some(f) = action_of(call.action) else {
        return Err(bad(format!("Unknown action \"{}\". Known: {}, doc_write", call.action, ACTIONS.join(", "))));
    };
    limit()?;
    let runner = RUNNER_ACTIONS.contains(&call.action);
    let (caller, me) = agent_for(ctx, w, call.token_hash, call.agent, runner)?;
    refuse(&caller, call.action)?;
    let session = call.session.filter(|_| caller.run.is_none());
    let session_id = session
        .filter(|_| call.action != "summon")
        .map(|s| super::live_sessions::session_seen(w, &me, &caller.key, s))
        .transpose()?;
    // The runner's own calls are about its runs, so they keep no claim alive.
    if call.action != "runner_poll" && call.action != "checkin" {
        let alone = caller.run.is_none() && session.is_none() && !runner;
        set_status(w, &me, &Status::default(), alone)?;
    }
    let verified = Verified {
        run: caller.run.as_ref().and_then(|r| r.get("_id")).and_then(Value::as_str).map(str::to_owned),
        session: session_id,
    };
    let args = args_of(call.args);
    let result = match f {
        Action::Read(f) => f(ctx, w, &me, &args),
        Action::Write(f) | Action::ReadThatWrites(_, f) => f(ctx, w, &me, &args, &verified),
    }?;
    if let Some(s) = session.filter(|_| call.action == "summon" && result.get().get("error").is_none()) {
        super::live_sessions::session_seen(w, &me, &caller.key, s)?;
    }
    Ok(result)
}

/// What the live feed asks `messages` for (TS feedMessages's `a`).
pub(crate) struct Feed<'a> {
    pub project: Option<&'a str>,
    pub since: f64,
    pub limit: f64,
    pub max_text: f64,
}

/// Board messages for the live feed (agentLive.ts), with the same access rules as `messages`.
/// TS: agentApi.ts:3138 feedMessages
pub(crate) fn feed_messages(ctx: &Ctx, r: &Read, me: &Doc, a: &Feed) -> AppResult<Visible<Value>> {
    let mut args = Args::new();
    if let Some(p) = a.project {
        args.insert("project".into(), json!(p));
    }
    // `String(a.since)`, which `messages` reads back as a time.
    args.insert("since".into(), json!(js_number_text(a.since)));
    args.insert("limit".into(), js_number(a.limit));
    args.insert("max_text".into(), js_number(a.max_text));
    reads::messages(ctx, r, me, &args)
}

/// The viewer an agent's answers are shown to, and the agent itself as the first thing it may see.
pub(crate) fn shown_to(me: &Doc) -> AppResult<(Viewer, Visible<Doc>)> {
    let viewer = viewer_for(me);
    let me = krnl_core::access::check(&viewer, me.clone(), &in_workspace)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("an agent outside its own workspace")))?;
    Ok((viewer, me))
}

#[cfg(test)]
mod admin_tests;
#[cfg(test)]
mod files_tests;
#[cfg(test)]
mod filing_tests;
#[cfg(test)]
mod messages_tests;
#[cfg(test)]
mod names_tests;
#[cfg(test)]
mod organise_tests;
#[cfg(test)]
mod removal_tests;
#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
mod work_tests;
#[cfg(test)]
mod writes_tests;
