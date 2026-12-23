//! What each AI connection may do. A connection is the row an AI's credential leads to: an OAuth grant
//! (`mcpGrants`) or an agent key (`apiKeys`). Its `permissions` field holds what its person changed, one
//! setting for each group of actions (krnl-mcp `groups`). The rest is the default.
//!
//! Every write an AI makes passes the gate here. A setting only refuses or asks. The call still goes
//! through every access check, so no setting gives an AI more than the person or agent has. The settings
//! come with rows the call reads anyway to check the credential.
//!
//! Only the person who owns the connection changes a setting, and only through the app's own functions,
//! which take a signed-in person and no AI credential.

use std::rc::Rc;

use krnl_core::access::{check, Viewer};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_mcp::{groups_of_call, write_action, Group, Permissions, Setting, PERMISSION_OFF};
use krnl_store::{Acting, Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::truthy;
use super::{fields, mcp_oauth, run_requests, spaces, str_of, Functions, Run};
use crate::access::{in_workspace, member_of, require_user, viewer_of};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("permissions:get", Run::Query(get)), ("permissions:set", Run::Mutation(set))];

/// What came of a call that passed the gate.
pub(super) enum Ran {
    Done(Value),
    /// Nothing changed: the person is asked about this group first.
    Held(Group),
}

/// How one call may go ahead.
pub(super) struct Gate {
    pub acting: Rc<Acting>,
    asks: Option<Group>,
    starts: Setting,
}

impl Gate {
    /// For a caller with no connection: a run's own token. Its device's owner decides what a run may do.
    pub fn open() -> Gate {
        Gate { acting: Rc::new(Acting { may_start: true, ..Acting::default() }), asks: None, starts: Setting::Allow }
    }

    /// `operator` is the app and person of a call made as that person. `allowed` is a call its person has
    /// just answered yes to: it asks nothing again, and a group turned off since still refuses it.
    pub fn of(
        permissions: &Permissions,
        action: &str,
        args: &Value,
        operator: Option<(String, String)>,
        allowed: bool,
    ) -> AppResult<Gate> {
        // A write no group lists has no setting anybody could have agreed to (a test keeps this from shipping).
        let write = write_action(action).ok_or_else(|| {
            AppError::app("forbidden", format!("{action} belongs to no permission group, so no connection may use it"))
        })?;
        let groups = groups_of_call(write, args);
        if groups.is_empty() {
            return Ok(Gate::open());
        }
        let setting = |g: Group| match permissions.of(g) {
            Setting::Ask if allowed => Setting::Allow,
            s => s,
        };
        let first = |s: Setting| groups.iter().copied().find(|g| setting(*g) == s);
        if let Some(group) = first(Setting::Off) {
            return Err(off(group));
        }
        let asks = first(Setting::Ask);
        let starts = setting(Group::Agents);
        let acting =
            Acting { operator, may_start: starts == Setting::Allow, trial: asks.is_some(), ..Acting::default() };
        Ok(Gate { acting: Rc::new(acting), asks, starts })
    }

    /// Make the call, if it may be made now. One its person is asked about is tried as far as its first
    /// change, which is undone, so the AI hears at once what is wrong with it. `tries` is false for a call
    /// that changes something outside this app before it changes anything here: that is not tried at all.
    pub fn run(&self, tries: bool, call: impl FnOnce() -> AppResult<Value>) -> AppResult<Ran> {
        if let (Some(group), false) = (self.asks, tries) {
            return Ok(Ran::Held(group));
        }
        let ran = call();
        if self.acting.tried_to_start.get() {
            return match (self.asks, self.starts) {
                (_, Setting::Off) => Err(off(Group::Agents)),
                (asks, _) => Ok(Ran::Held(asks.unwrap_or(Group::Agents))),
            };
        }
        match self.asks.filter(|_| self.acting.undone.get()) {
            Some(group) => Ok(Ran::Held(group)),
            None => ran.map(Ran::Done),
        }
    }
}

/// Keep what a call wrote, or undo it: one that is only being tried, or would start an agent nobody has
/// allowed. The last step of every write transaction an AI's call makes.
pub(crate) fn kept<T>(w: &Write, value: T) -> AppResult<T> {
    match w.acting() {
        Some(a) if a.trial || a.tried_to_start.get() => {
            a.undone.set(true);
            Err(AppError::app("forbidden", "The person is asked first"))
        }
        _ => Ok(value),
    }
}

fn off(group: Group) -> AppError {
    let name = group.label();
    AppError::app(
        PERMISSION_OFF,
        format!(
            "\"{name}\" is turned off for this connection. Only the person who owns it can turn it on, in KRNL OS."
        ),
    )
}

/// The settings on a connection's row.
pub(super) fn stored(row: &Doc) -> Permissions {
    Permissions::stored(row.get("permissions"))
}

pub(super) fn table_of(connection_id: &str) -> Option<Table> {
    [Table::McpGrants, Table::ApiKeys].into_iter().find(|t| is_id_of(connection_id, *t))
}

/// A setting changes. Turning a group off ends what it was still asking for.
pub(super) fn change(w: &Write, connection: &Doc, group: Group, setting: Setting) -> AppResult<()> {
    let id = str_of(connection, "_id");
    let table = table_of(id).ok_or_else(not_yours)?;
    if setting == Setting::Off {
        run_requests::end_group(w, id, group)?;
    }
    w.patch(table, id, fields(json!({ "permissions": stored(connection).with(group, setting) })))?;
    Ok(())
}

fn not_yours() -> AppError {
    AppError::app("forbidden", "Not your connection")
}

/// The caller's own live connection. One that is somebody else's answers as one that is not there.
fn mine(ctx: &Ctx, r: &Read, connection_id: &str) -> AppResult<Doc> {
    let table = table_of(connection_id).ok_or_else(not_yours)?;
    let user = require_user(ctx, r)?;
    let row = r.get(table, connection_id)?.ok_or_else(not_yours)?;
    let live = match table {
        Table::McpGrants => mcp_oauth::mine(ctx, &user, &row) && !row.contains_key("revokedAt"),
        _ => {
            !truthy(row.get("revoked"))
                && member_of(ctx, r, str_of(&row, "workspaceId"))?
                    .is_some_and(|me| row.get("createdBy") == me.get("_id"))
        }
    };
    if live {
        Ok(row)
    } else {
        Err(not_yours())
    }
}

/// Whether the connection can change nothing, whatever its settings say.
pub(super) fn read_only(connection: &Doc) -> bool {
    let scope = connection.get("scope");
    scope == Some(&json!("read")) || scope.and_then(|s| s.get("level")) == Some(&json!("read"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetArgs {
    connection_id: String,
    /// The space, for a connection to all of a person's spaces: each has its own settings.
    #[serde(default, deserialize_with = "optional")]
    workspace_id: Option<String>,
}

/// One connection's groups and settings, for its owner.
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let GetArgs { connection_id, workspace_id } = args(a)?;
    let row = mine(ctx, r, &connection_id)?;
    let set = match one_space(&row, workspace_id.as_deref())? {
        Some(ws) => spaces::part_seen(ctx, r, &row, ws)?,
        None => stored(&row),
    };
    let viewer = viewer_of(r, &require_user(ctx, r)?)?;
    // `mine` checked it: the grant is the caller's, or the key is one they made in this workspace.
    let own = |v: &Viewer, c: &Doc| str_of(c, "userId") == v.user_id || in_workspace(v, c);
    let shown = check(&viewer, row, &own).ok_or_else(not_yours)?;
    Ok(shown.map(|row| {
        let groups: Vec<Value> = Group::ALL
            .into_iter()
            .map(|g| {
                json!({
                    "group": g.key(), "name": g.label(), "setting": set.of(g).key(),
                    "default": g.default_setting().key(),
                })
            })
            .collect();
        json!({ "connectionId": row["_id"], "readOnly": read_only(&row), "groups": groups })
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetArgs {
    connection_id: String,
    #[serde(default, deserialize_with = "optional")]
    workspace_id: Option<String>,
    group: String,
    setting: String,
}

fn set(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SetArgs { connection_id, workspace_id, group, setting } = args(a)?;
    let mut row = mine(ctx, w, &connection_id)?;
    let group = Group::from_key(&group).ok_or_else(|| AppError::app("bad_request", "No such permission group"))?;
    let setting =
        Setting::from_key(&setting).ok_or_else(|| AppError::app("bad_request", "A permission is allow, ask or off"))?;
    if let Some(ws) = one_space(&row, workspace_id.as_deref())? {
        row = spaces::part_to_set(ctx, w, &row, ws)?;
    }
    change(w, &row, group, setting)?;
    Ok(Value::Null)
}

/// The one space a question about an all-spaces connection's settings is for. Every other connection has
/// one set of them.
fn one_space<'a>(row: &Doc, workspace_id: Option<&'a str>) -> AppResult<Option<&'a str>> {
    match (spaces::covers_all(row), workspace_id) {
        (true, None) => Err(AppError::app("bad_request", "Say which space these settings are for")),
        (true, Some(ws)) => {
            id_arg(ws, Table::Workspaces, "workspaceId")?;
            Ok(Some(ws))
        }
        (false, Some(ws)) if str_of(row, "workspaceId") != ws => Err(not_yours()),
        (false, _) => Ok(None),
    }
}
