//! Who may reach what: hub/convex/lib/access.ts, with `deviceFor` from lib/runPolicy.ts and
//! `deciderFor` from deleteForever.ts, ported as written. A member is their `members` row; an agent
//! is a member too, and reaches no more than every party behind it (`runs.rs`).
//!
//! - `perms.rs`: a member's own access, grants, projects, and the refusals.
//! - `runs.rs`: the parties behind an agent (its device's owner, the starters of runs held on it),
//!   and who decides for it.
//! - `folders.rs`: who a folder lets in.
//! - `reach.rs`: `access(ctx, r, m)`, everything one member may reach for the length of one call.
//! - `directory.rs`: who a guest may see in the workspace's directory (lib/directory.ts).
//! - `proof.rs`: those answers as the proofs a reply is made of.
//!
//! What a call reads here it keeps for the rest of the call and never reads again (`Memo`), as
//! today's backend does (`perRequest`, keyed on `ctx.db`), so a mutation that changes access sees the
//! access it began with, on both backends.

mod directory;
mod folders;
mod perms;
mod proof;
mod reach;
mod runs;
#[cfg(test)]
mod tests;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use directory::*;
pub use folders::*;
pub use perms::*;
pub use proof::*;
pub use reach::*;
pub use runs::*;

/// An access level (schema.ts `level`). Each allows what the ones before it do, so `>=` is
/// lib/access.ts `atLeast`.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    None,
    View,
    Comment,
    Edit,
}

impl Level {
    pub fn name(self) -> &'static str {
        match self {
            Level::None => "none",
            Level::View => "view",
            Level::Comment => "comment",
            Level::Edit => "edit",
        }
    }
}

/// An area of a workspace with its own level (schema.ts `perms`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Feature {
    Chat,
    Issues,
    Docs,
    Boards,
    Agents,
}

impl Feature {
    pub const ALL: [Feature; 5] = [Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards, Feature::Agents];

    pub(crate) fn label(self) -> &'static str {
        match self {
            Feature::Boards => "canvases",
            _ => self.name(),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Feature::Chat => "chat",
            Feature::Issues => "issues",
            Feature::Docs => "docs",
            Feature::Boards => "boards",
            Feature::Agents => "agents",
        }
    }
}

/// A level in each area (schema.ts `perms`), as grants and keys store it and the UI reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Perms {
    pub agents: Level,
    pub boards: Level,
    pub chat: Level,
    pub docs: Level,
    pub issues: Level,
}

impl Perms {
    pub const fn all(level: Level) -> Perms {
        Perms { agents: level, boards: level, chat: level, docs: level, issues: level }
    }

    pub const ALL_EDIT: Perms = Perms::all(Level::Edit);
    pub const NONE: Perms = Perms::all(Level::None);
    pub const VIEW: Perms = Perms::all(Level::View);

    pub fn get(&self, f: Feature) -> Level {
        match f {
            Feature::Chat => self.chat,
            Feature::Issues => self.issues,
            Feature::Docs => self.docs,
            Feature::Boards => self.boards,
            Feature::Agents => self.agents,
        }
    }

    fn each(self, other: Perms, pick: fn(Level, Level) -> Level) -> Perms {
        Perms {
            agents: pick(self.agents, other.agents),
            boards: pick(self.boards, other.boards),
            chat: pick(self.chat, other.chat),
            docs: pick(self.docs, other.docs),
            issues: pick(self.issues, other.issues),
        }
    }

    /// The higher level in each area (`maxPerms`).
    pub fn max(self, other: Perms) -> Perms {
        self.each(other, Level::max)
    }

    /// The lower level in each area (`minPerms`).
    pub fn min(self, other: Perms) -> Perms {
        self.each(other, Level::min)
    }

    /// Any area above none.
    pub fn any(&self) -> bool {
        Feature::ALL.iter().any(|f| self.get(*f) != Level::None)
    }

    /// A stored `perms` object.
    pub fn of(v: &Value) -> AppResult<Perms> {
        serde_json::from_value(v.clone()).map_err(|e| AppError::Internal(anyhow::anyhow!("a stored perms object: {e}")))
    }
}

/// What a workspace API key's agent may do in each of its key's projects (KOB-144). It sees agents
/// and runs and starts none: it has no device, and nobody it answers to. TS: `KEY_LEVELS`.
pub fn key_levels(level: &str) -> Perms {
    match level {
        "read" => Perms::VIEW,
        "write" => Perms { agents: Level::View, ..Perms::ALL_EDIT },
        _ => Perms::NONE,
    }
}

/// Said when an agent's OAuth connection was revoked while it was acting (mcpOAuth.agentGrantLive).
pub const REVOKED_CONNECTION: &str = "This connection was revoked or changed; reconnect the agent";
pub const WORKSPACE_KEY_DECIDES: &str =
    "key: an agent on a workspace API key decides nothing an owner or admin decides. Ask a person.";
pub const WORKSPACE_KEY_NO_DEVICE: &str = "key: a workspace API key has no device, so it runs no work";

/// What one call has read about access, kept for the rest of the call (TS: `perRequest` in
/// lib/runPolicy.ts and `SEALED` in lib/access.ts, both keyed on `ctx.db`). Never cleared, so writes
/// later in the same mutation are not seen, as today.
#[derive(Default)]
pub struct Memo {
    devices: RefCell<HashMap<String, Option<Arc<Device>>>>,
    held: RefCell<HashMap<String, Option<Arc<Vec<Doc>>>>>,
    owner_runs: RefCell<HashMap<String, Option<Arc<Vec<Doc>>>>>,
    foreign: RefCell<HashMap<String, Arc<Vec<Option<Doc>>>>>,
    parties: RefCell<HashMap<String, Arc<Parties>>>,
    folders: RefCell<HashMap<String, Arc<Folders>>>,
    sealed: RefCell<HashMap<String, Doc>>,
}

/// `perRequest`: the value under `key`, loaded once per call.
fn once<T: Clone>(
    memo: &RefCell<HashMap<String, T>>,
    key: String,
    load: impl FnOnce() -> AppResult<T>,
) -> AppResult<T> {
    if let Some(v) = memo.borrow().get(&key) {
        return Ok(v.clone());
    }
    let v = load()?;
    memo.borrow_mut().insert(key, v.clone());
    Ok(v)
}

/// Up to `n` rows of a walk that `keep` keeps, checked as it walks (TS `.filter(...).take(n)`). For
/// the access model's own decisions, never a reply.
pub(crate) fn take(walk: Walk<impl Iterator<Item = Doc>>, n: usize, keep: impl Fn(&Doc) -> bool) -> Vec<Doc> {
    let decides = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_take(&decides, &|_: &Viewer, d: &Doc| keep(d), n).into_iter().map(Visible::into_inner).collect()
}

/// The one row whose fields equal `eq`, as Convex's `.unique()` reads it: a second row is an error,
/// not a choice between them.
pub(crate) fn unique(r: &Read, table: Table, eq: &[(&str, Value)]) -> AppResult<Option<Doc>> {
    let mut rows = take(r.scan(table, eq, Order::Asc, None)?, 2, |_| true);
    if rows.len() > 1 {
        let ids: Vec<&str> = rows.iter().map(id).collect();
        return Err(AppError::Internal(anyhow::anyhow!(
            "unique() query returned more than one result from table {}: [{}, ...]",
            table.name(),
            ids.join(", ")
        )));
    }
    Ok(rows.pop())
}

/// A field as a JavaScript template literal writes it (`${m.removed}`), for the memo's keys: a field
/// that is missing is "undefined", not "false".
fn template(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(v) => v.to_string(),
    }
}

/// A string field, as TS reads one where a missing or empty string is falsy.
fn text<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// A field of a member's `agent` object (`m.agent?.keyId`).
fn agent_text<'d>(m: &'d Doc, field: &str) -> Option<&'d str> {
    m.get("agent").and_then(|a| a.get(field)).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn id(d: &Doc) -> &str {
    text(d, "_id").unwrap_or_default()
}

/// Whether a field is truthy as JavaScript reads it.
fn truthy(d: &Doc, field: &str) -> bool {
    match d.get(field) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(_) => true,
    }
}

fn kind(m: &Doc) -> &str {
    text(m, "kind").unwrap_or_default()
}

fn workspace(d: &Doc) -> &str {
    text(d, "workspaceId").unwrap_or_default()
}

fn removed(m: &Doc) -> bool {
    truthy(m, "removed")
}

fn forbidden(message: impl Into<String>) -> AppError {
    AppError::app("forbidden", message)
}
