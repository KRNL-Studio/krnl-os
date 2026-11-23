//! The functions the UI calls, by the names it calls them (`module:function`). Each is a port of
//! the TypeScript function of the same name in hub/convex, returning the same shapes.
//!
//! A query returns `Reply`, which can only be made from rows that passed an access check
//! (`krnl_core::access`): there is no way to answer with a row nobody checked.
//!
//! Each module lists its own functions in `FUNCTIONS`; a new module adds itself to `MODULES`. The
//! functions only the app runs (Convex's internal mutations and actions, which the scheduler runs)
//! are listed the same way, in a module's `JOBS` and `MODULE_JOBS`. What modules share lives in the
//! helper modules: `args` (validators), `js` (JavaScript's values), `access` (membership and
//! levels), `people` (authors and mentions) and `paging`.

pub mod args;
pub mod js;
pub mod paging;
pub mod people;

pub(crate) mod account_deletion;
pub(crate) mod agent_api;
mod agent_boards;
mod agent_caller;
pub(crate) mod agent_dispatch;
mod agent_hooks;
#[cfg(test)]
mod agent_hooks_tests;
mod agent_limits;
mod agent_live;
pub(crate) mod agents;
mod archive;
mod board_comments;
mod board_ops;
mod boards;
mod boot;
mod branch_name;
mod channels;
mod chat;
mod claims;
pub(crate) mod client_errors;
mod colors;
mod database_agent;
pub(crate) mod database_computed;
mod database_csv;
mod database_export;
mod database_form_html;
mod database_form_http;
mod database_form_limits;
mod database_forms;
mod database_formula;
mod database_formulas;
mod database_imports;
mod database_linked;
pub(crate) mod database_move_in;
mod database_pages;
mod database_query;
mod database_relations;
mod database_row_copies;
mod database_runtime;
pub(crate) mod database_shared;
mod database_sheets;
mod database_subitems;
mod database_templates;
mod database_values;
mod databases;
pub(crate) mod delete_forever;
mod deletions;
pub(crate) mod devmode;
pub(crate) mod devmode_http;
pub(crate) mod doc_content;
mod doc_mentions;
pub(crate) mod doc_move_in;
mod docs;
mod docs_node;
mod export_format;
mod export_map;
mod export_rows;
mod export_walk;
mod exports;
mod file_move_in;
mod file_sweep;
pub(crate) mod files_access;
mod folders;
pub(crate) use folders::validate_shared_folder_access;
mod form_turnstile;
pub(crate) mod github;
pub(crate) mod github_actions;
mod github_connection;
pub(crate) mod github_device;
pub(crate) mod github_http;
pub(crate) mod github_ingest;
mod github_issue_links;
pub(crate) mod github_lib;
mod github_management;
mod github_move_in;
mod github_read;
mod github_store;
mod google_sheets;
#[cfg(feature = "test-identities")]
pub(crate) mod h4_clock;
mod history;
mod history_web;
pub(crate) mod knowledge;
mod knowledge_restore;
mod knowledge_transport;
mod many;
pub(crate) mod mcp_config;
pub(crate) mod mcp_oauth;
mod notify;
mod project_keys;
mod projects;
pub(crate) use projects::create_reserved_project;
mod purge;
pub(crate) mod release_feeds;
mod run_limits;
mod run_policy;
mod runs;
pub(crate) use runs::{authorize_signed_release, release_from_signed_member};
mod scan;
mod search;
mod session_route;
mod sessions;
mod text_merge;
mod users;
pub(crate) mod what_changed;
pub(crate) mod whats_true;
mod whats_true_move_in;
mod work_queue;
pub(crate) use work_queue::QueueIntent;
mod work_queue_move_in;
mod work_queue_state;
mod working_rules;
#[cfg(test)]
mod working_rules_tests;
mod workspace_deletion;
mod workspaces;

/// A live agent key by its hash, as the agent API reads it (keys.ts keyFor), for its realtime pass.
pub(crate) use agent_api::key_for as live_key;
/// `/api/agent` and the local MCP server.
pub use agent_dispatch::router as agent_router;
/// How the agent API reads a key from a request, and hashes it, for the live updates an agent key
/// may have (rpc.rs, lib.rs).
pub(crate) use agent_dispatch::{bearer_token, sha256_hex};
/// lib/threads.ts `isDeleted`, which the access model asks of an inbox item's message.
pub(crate) use chat::is_deleted;
#[cfg(unix)]
pub(crate) use database_form_html::FORM_BODY_LIMIT;
pub(crate) use database_form_http::router as form_router;
#[cfg(unix)]
pub(crate) use database_form_http::serve_public_form;
#[cfg(unix)]
pub(crate) use database_forms::valid_form_token;
pub(crate) use devmode_http::router as devmode_router;
mod duplicates;
mod inbox;
mod issue_aging;
mod issue_bulk;
mod issue_bulk_move;
#[cfg(test)]
mod issue_bulk_move_tests;
#[cfg(test)]
mod issue_bulk_tests;
mod issue_views;
mod issues;
pub(crate) use issues::{settle_issue_numbers, ISSUE_NUMBER_SETTLEMENT_PAGE};
#[cfg(test)]
mod issues_tests;
pub(crate) mod keys;
pub(crate) use keys::RUNNER_BINDING;
mod link_preview;
mod live_sessions;
mod members;
pub(crate) use members::{
    prepare_signed_agent_merge, project_retired_run, project_signed_agent_alias, project_signed_agent_retirement,
    project_signed_device_revocation, project_signed_removal, redact_removed_account, validate_leave,
    validate_member_access, validate_member_remove, validate_member_role, validate_removal_batch, validate_role_batch,
    DELETED_USER,
};
#[cfg(test)]
mod messages_tests;
mod move_knowledge;
mod presence;
mod prosemirror;
mod reviews;
#[cfg(test)]
mod reviews_tests;
mod revision_maintenance;
mod rooms;
#[cfg(test)]
mod threads;
#[cfg(test)]
pub(crate) mod world;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::Value;

use crate::rpc::{ActionCtx, Ctx, Reply};
use crate::App;

pub type Query = fn(&Ctx, &Read, Value) -> Reply;
pub type Mutation = fn(&Ctx, &Write, Value) -> AppResult<Value>;
/// An action runs outside any transaction, and may wait on the network. Each query or mutation it
/// runs is a transaction of its own (`ActionCtx`).
pub type Action = fn(&ActionCtx, Value) -> AppResult<Value>;
/// A mutation only the app runs (Convex's `internalMutation`). It runs as no one.
pub type Internal = fn(&App, &Write, Value) -> AppResult<Value>;

#[derive(Clone, Copy)]
pub enum Run {
    Query(Query),
    Mutation(Mutation),
    Action(Action),
}

/// Structural validation for the mutations whose operation receipts store only a marker.
pub(crate) fn one_time_args(path: &str) -> Option<fn(Value) -> AppResult<()>> {
    match path {
        "devmode:connect" => Some(|v| devmode::ConnectArgs::checked(v).map(drop)),
        "keys:create" => Some(|v| keys::CreateArgs::checked(v).map(drop)),
        "keys:createWorkspaceKey" => Some(|v| keys::CreateWorkspaceKeyArgs::checked(v).map(drop)),
        "keys:startPairing" => Some(|v| keys::StartPairingArgs::checked(v).map(drop)),
        "mcpOAuth:consent" => Some(|v| mcp_oauth::ConsentArgs::checked(v).map(drop)),
        _ => None,
    }
}

/// A function only the app runs, which the scheduler runs by its path.
#[derive(Clone, Copy)]
pub enum Job {
    Mutation(Internal),
    Action(Action),
}

/// A module's functions, by path.
pub type Functions = &'static [(&'static str, Run)];
/// A module's jobs, by path.
pub type Jobs = &'static [(&'static str, Job)];

const MODULES: &[Functions] = &[
    account_deletion::FUNCTIONS,
    agent_live::FUNCTIONS,
    agents::FUNCTIONS,
    archive::FUNCTIONS,
    board_comments::FUNCTIONS,
    boards::FUNCTIONS,
    channels::FUNCTIONS,
    chat::FUNCTIONS,
    database_export::FUNCTIONS,
    database_forms::FUNCTIONS,
    database_imports::FUNCTIONS,
    database_formulas::FUNCTIONS,
    database_linked::FUNCTIONS,
    database_pages::FUNCTIONS,
    database_relations::FUNCTIONS,
    database_subitems::FUNCTIONS,
    database_templates::FUNCTIONS,
    database_row_copies::FUNCTIONS,
    database_sheets::FUNCTIONS,
    databases::FUNCTIONS,
    delete_forever::FUNCTIONS,
    devmode::FUNCTIONS,
    docs::FUNCTIONS,
    exports::FUNCTIONS,
    files_access::FUNCTIONS,
    folders::FUNCTIONS,
    github::FUNCTIONS,
    github_actions::FUNCTIONS,
    github_http::FUNCTIONS,
    github_issue_links::FUNCTIONS,
    github_management::FUNCTIONS,
    github_read::FUNCTIONS,
    history::FUNCTIONS,
    history_web::FUNCTIONS,
    inbox::FUNCTIONS,
    issue_bulk::FUNCTIONS,
    issue_bulk_move::FUNCTIONS,
    issue_views::FUNCTIONS,
    issues::FUNCTIONS,
    keys::FUNCTIONS,
    knowledge::FUNCTIONS,
    link_preview::FUNCTIONS,
    live_sessions::FUNCTIONS,
    mcp_oauth::FUNCTIONS,
    members::FUNCTIONS,
    move_knowledge::FUNCTIONS,
    presence::FUNCTIONS,
    projects::FUNCTIONS,
    prosemirror::FUNCTIONS,
    release_feeds::FUNCTIONS,
    reviews::FUNCTIONS,
    rooms::FUNCTIONS,
    run_limits::FUNCTIONS,
    runs::FUNCTIONS,
    search::FUNCTIONS,
    users::FUNCTIONS,
    what_changed::FUNCTIONS,
    whats_true::FUNCTIONS,
    work_queue::FUNCTIONS,
    working_rules::FUNCTIONS,
    workspace_deletion::FUNCTIONS,
    workspaces::FUNCTIONS,
    crate::scheduler::TEST_FUNCTIONS,
];

const MODULE_JOBS: &[Jobs] = &[
    account_deletion::JOBS,
    members::JOBS,
    agents::JOBS,
    client_errors::JOBS,
    database_agent::JOBS,
    database_imports::JOBS,
    database_move_in::JOBS,
    databases::JOBS,
    deletions::JOBS,
    doc_move_in::JOBS,
    docs_node::JOBS,
    file_move_in::JOBS,
    file_sweep::JOBS,
    folders::JOBS,
    github_move_in::JOBS,
    history::JOBS,
    inbox::JOBS,
    issue_aging::JOBS,
    issue_bulk::JOBS,
    mcp_oauth::JOBS,
    move_knowledge::JOBS,
    prosemirror::JOBS,
    release_feeds::JOBS,
    revision_maintenance::JOBS,
    runs::JOBS,
    whats_true_move_in::JOBS,
    work_queue_move_in::JOBS,
    workspace_deletion::JOBS,
    crate::scheduler::TEST_JOBS,
];

/// The jobs today's /api/jobs runs on its five-minute cron besides the due ones
/// (hub/server/handler.ts:415), by path, in its order, then the core's own that run the same way.
/// Each is in a module's `JOBS`, added by that module's owner.
/// - `files:sweep` (handler.ts:421 `sweepFiles`, its steps 1 and 4): first, as it runs before the due jobs.
/// - `docContent:moveIn` (core only): imported pages' content into `docUpdates` (doc_move_in.rs).
/// - `databases:moveIn` (core only): database rows an earlier import kept aside, into their tables
///   (database_move_in.rs).
/// - `files:moveIn` (core only): attachments an earlier import kept aside, into file storage
///   (file_move_in.rs).
/// - `github:moveIn` (core only): GitHub and release rows an earlier import kept aside, into their tables
///   (github_move_in.rs).
/// - `whatsTrue:moveIn` (core only): project docs links an earlier import kept aside (whats_true_move_in.rs).
/// - `workQueue:moveIn` (core only): open work queue jobs an import kept aside, back onto their issues
///   (work_queue_move_in.rs).
pub const PERIODIC: &[&str] = &[
    "files:sweep",
    "runs:repairLegacyQueue",
    "releaseFeeds:sweep",
    "clientErrors:digest",
    "issueAging:digest",
    "docContent:moveIn",
    "databases:moveIn",
    "files:moveIn",
    "github:moveIn",
    "whatsTrue:moveIn",
    "workQueue:moveIn",
];

/// The job at `path`, for the scheduler.
pub fn job(path: &str) -> Option<Job> {
    MODULE_JOBS.iter().flat_map(|m| m.iter()).find(|(p, _)| *p == path).map(|(_, j)| *j)
}

/// The paths of the jobs that are mutations, for the scheduler.
pub fn mutation_jobs() -> impl Iterator<Item = &'static str> {
    MODULE_JOBS.iter().flat_map(|m| m.iter()).filter(|(_, j)| matches!(j, Job::Mutation(_))).map(|(p, _)| *p)
}

pub(crate) fn all() -> impl Iterator<Item = &'static (&'static str, Run)> {
    MODULES.iter().flat_map(|m| m.iter())
}

pub fn find(path: &str, kind: &str) -> Option<Run> {
    let (_, run) = all().find(|(p, _)| *p == path)?;
    match (run, kind) {
        (Run::Mutation(_), "mutation") => Some(Run::Mutation(match path {
            "members:setRole" => |ctx, w, a| shared_control_guard(ctx, w, a, members::set_role),
            "members:setRoleMany" => |ctx, w, a| shared_control_guard(ctx, w, a, members::set_role_many),
            "members:setAccess" => |ctx, w, a| shared_control_guard(ctx, w, a, members::set_access),
            "members:remove" => |ctx, w, a| shared_control_guard(ctx, w, a, members::remove),
            "members:removeMany" => |ctx, w, a| shared_control_guard(ctx, w, a, members::remove_many),
            "members:leave" => |ctx, w, a| shared_control_guard(ctx, w, a, members::leave),
            "folders:setAccess" => |ctx, w, a| shared_control_guard(ctx, w, a, folders::set_access),
            "knowledge:move" => crate::sync_host::move_document,
            _ => return Some(*run),
        })),
        (Run::Query(_), "query") | (Run::Action(_), "action") => Some(*run),
        _ => None,
    }
}

pub(crate) fn reconcile_run_mentions(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    agents::reconcile_run_mentions(ctx, w, run)
}

fn shared_control_guard(ctx: &Ctx, w: &Write, args: Value, standalone: Mutation) -> AppResult<Value> {
    if crate::sync_host::is_hosted(ctx.app, w)? {
        return Err(AppError::app("unavailable", "Changing shared access requires a signed control"));
    }
    standalone(ctx, w, args)
}

pub(crate) fn standalone_document_move(ctx: &Ctx, w: &Write, args: Value) -> AppResult<Value> {
    let Some((_, Run::Mutation(move_doc))) = knowledge::FUNCTIONS.iter().find(|(path, _)| *path == "knowledge:move")
    else {
        unreachable!("knowledge:move is registered as a mutation")
    };
    move_doc(ctx, w, args)
}

pub fn paths() -> impl Iterator<Item = &'static str> {
    all().map(|(p, _)| *p)
}

/// A table name from a stored receipt, as the static name the notices use.
pub fn table_name(name: &str) -> &'static str {
    Table::ALL.into_iter().map(Table::name).find(|n| *n == name).unwrap_or("unknown")
}

/// A JSON object literal as a row's fields.
pub fn fields(v: Value) -> Doc {
    match v {
        Value::Object(m) => m,
        _ => Doc::new(),
    }
}

pub fn str_of<'d>(d: &'d Doc, field: &str) -> &'d str {
    d.get(field).and_then(Value::as_str).unwrap_or_default()
}

/// `Date.now()`.
pub fn now_ms() -> f64 {
    #[cfg(feature = "test-identities")]
    if let Some(now) = h4_clock::injected() {
        return now;
    }
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_path_is_registered_twice() {
        let mut seen = std::collections::HashSet::new();
        for path in paths() {
            assert!(seen.insert(path), "{path} is registered twice");
        }
    }

    #[test]
    fn every_path_is_a_module_and_a_function() {
        let jobs = MODULE_JOBS.iter().flat_map(|m| m.iter()).map(|(p, _)| *p);
        for path in paths().chain(jobs) {
            let parts: Vec<&str> = path.split(':').collect();
            assert!(parts.len() == 2 && parts.iter().all(|p| !p.is_empty()), "{path}");
        }
    }

    #[test]
    fn a_job_is_registered_once_and_is_not_also_public() {
        let mut seen = std::collections::HashSet::new();
        for (path, _) in MODULE_JOBS.iter().flat_map(|m| m.iter()) {
            assert!(seen.insert(*path), "{path} is registered twice");
            assert!(!paths().any(|p| p == *path), "{path} is both a job and a public function");
        }
        for path in PERIODIC {
            assert!(job(path).is_some(), "{path} runs every five minutes but is not a job");
        }
    }
}
