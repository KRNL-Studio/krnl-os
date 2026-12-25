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

mod about_me;
pub(crate) mod account_deletion;
pub(crate) use account_deletion::deletes_login;
pub(crate) mod agent_api;
mod agent_boards;
mod agent_caller;
pub(crate) mod agent_dispatch;
mod agent_hooks;
#[cfg(test)]
mod agent_hooks_tests;
mod agent_limits;
mod agent_live;
mod agent_wakes;
mod agents;
mod appearance;
pub use appearance::model::preference as appearance_preference;
mod approvals;
mod archive;
pub(crate) mod attached_files;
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
pub(crate) mod config_check;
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
pub(crate) mod database_query;
mod database_relations;
mod database_row_copies;
mod database_runtime;
mod database_shared;
mod database_sheets;
mod database_subitems;
mod database_templates;
mod database_values;
mod databases;
mod decisions;
mod delete_forever;
mod deletions;
pub(crate) mod devmode;
mod devmode_http;
mod doc_content;
mod doc_mentions;
mod doc_move_in;
mod docs;
mod docs_node;
mod export_format;
mod export_map;
mod export_rows;
mod export_walk;
mod exports;
pub(crate) mod file_move_in;
mod file_sweep;
pub(crate) mod files_access;
mod folders;
mod form_turnstile;
mod github;
mod github_actions;
pub(crate) mod github_device;
pub(crate) mod github_http;
mod github_ingest;
mod github_issue_links;
mod github_lib;
mod github_management;
mod github_move_in;
pub(crate) mod github_poll;
mod github_read;
mod github_store;
mod google_sheets;
mod history;
mod history_web;
mod knowledge;
mod knowledge_restore;
mod knowledge_transport;
mod library;
mod many;
pub(crate) mod mcp_config;
pub(crate) mod mcp_oauth;
mod notify;
pub(crate) mod project_keys;
mod projects;
mod purge;
mod release_feeds;
mod run_chat;
mod run_limits;
mod run_policy;
mod run_requests;
mod runs;
mod scan;
mod search;
mod session_route;
mod sessions;
pub(crate) mod support;
mod text_merge;
mod ui_blocks;
mod ui_data;
mod ui_guide;
mod ui_pages;
#[cfg(test)]
mod ui_pages_tests;
mod ui_shows;
mod ui_spec;
mod ui_templates;
pub(crate) mod users;
#[cfg(test)]
mod wakes_tests;
mod what_changed;
pub(crate) mod whats_true;
mod whats_true_move_in;
mod work_queue;
mod work_queue_move_in;
mod work_queue_state;
mod working_rules;
#[cfg(test)]
mod working_rules_tests;
mod workspace_deletion;
pub(crate) mod workspace_import;
pub(crate) mod workspaces;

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
#[cfg(test)]
mod hub_contract_tests;
pub(crate) mod inbox;
mod issue_aging;
mod issue_bulk;
mod issue_bulk_move;
#[cfg(test)]
mod issue_bulk_move_tests;
#[cfg(test)]
mod issue_bulk_tests;
mod issue_views;
mod issues;
#[cfg(test)]
mod issues_tests;
pub(crate) mod keys;
mod link_preview;
mod live_sessions;
pub(crate) mod members;
#[cfg(test)]
mod messages_tests;
mod move_knowledge;
pub(crate) mod permissions;
mod presence;
mod prosemirror;
mod reviews;
#[cfg(test)]
mod reviews_tests;
mod revision_maintenance;
mod rooms;
pub mod sharing;
#[cfg(test)]
mod sharing_tests;
pub(crate) mod spaces;
mod thread_answers;
#[cfg(test)]
mod threads;
mod today;
#[cfg(test)]
pub(crate) mod world;

use krnl_core::{AppResult, Table};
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
    about_me::FUNCTIONS,
    account_deletion::FUNCTIONS,
    agent_live::FUNCTIONS,
    agents::FUNCTIONS,
    approvals::FUNCTIONS,
    archive::FUNCTIONS,
    attached_files::FUNCTIONS,
    board_comments::FUNCTIONS,
    boards::FUNCTIONS,
    channels::FUNCTIONS,
    chat::FUNCTIONS,
    thread_answers::FUNCTIONS,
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
    decisions::FUNCTIONS,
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
    agent_api::brief::FUNCTIONS,
    agent_api::handoffs::FUNCTIONS,
    issue_bulk::FUNCTIONS,
    issue_bulk_move::FUNCTIONS,
    issue_views::FUNCTIONS,
    issues::FUNCTIONS,
    keys::FUNCTIONS,
    knowledge::FUNCTIONS,
    library::FUNCTIONS,
    link_preview::FUNCTIONS,
    live_sessions::FUNCTIONS,
    mcp_oauth::FUNCTIONS,
    members::FUNCTIONS,
    move_knowledge::FUNCTIONS,
    permissions::FUNCTIONS,
    presence::FUNCTIONS,
    projects::FUNCTIONS,
    prosemirror::FUNCTIONS,
    release_feeds::FUNCTIONS,
    reviews::FUNCTIONS,
    rooms::FUNCTIONS,
    sharing::FUNCTIONS,
    spaces::FUNCTIONS,
    run_limits::FUNCTIONS,
    runs::FUNCTIONS,
    run_requests::FUNCTIONS,
    appearance::FUNCTIONS,
    search::FUNCTIONS,
    today::FUNCTIONS,
    ui_data::FUNCTIONS,
    ui_pages::FUNCTIONS,
    ui_templates::FUNCTIONS,
    users::FUNCTIONS,
    what_changed::FUNCTIONS,
    whats_true::FUNCTIONS,
    work_queue::FUNCTIONS,
    working_rules::FUNCTIONS,
    workspace_deletion::FUNCTIONS,
    support::FUNCTIONS,
    workspaces::FUNCTIONS,
    crate::scheduler::TEST_FUNCTIONS,
];

const MODULE_JOBS: &[Jobs] = &[
    account_deletion::JOBS,
    agent_wakes::JOBS,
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
    run_requests::JOBS,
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

fn all() -> impl Iterator<Item = &'static (&'static str, Run)> {
    MODULES.iter().flat_map(|m| m.iter())
}

pub fn find(path: &str, kind: &str) -> Option<Run> {
    let (_, run) = all().find(|(p, _)| *p == path)?;
    match (run, kind) {
        (Run::Query(_), "query") | (Run::Mutation(_), "mutation") | (Run::Action(_), "action") => Some(*run),
        _ => None,
    }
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

/// The hub's tests call the same functions as the server.
#[cfg(feature = "test-identities")]
pub mod hub_tests {
    pub use super::board_ops::{apply_board_op, replay_board, Node, BOARD_OP_TYPES};
    pub use super::boards::board_summary;
    pub use super::github_lib::issue_keys;
    pub use super::text_merge::merge_text;

    use serde_json::{Map, Value};
    type Fields = Map<String, Value>;

    pub fn form_page(form: &Value, feedback: Option<(Fields, Fields)>) -> String {
        use super::database_form_html::{form_html, Feedback};
        let feedback = feedback.map(|(answers, errors)| Feedback { answers, errors, notice: None });
        form_html(Some(form), &"a".repeat(64), false, feedback.as_ref(), None)
    }
}
