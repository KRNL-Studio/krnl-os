//! The access model's answers as the proofs a reply is made of (`krnl_core::access`). Today's
//! backend has no such step: a query returns what it read. Here a reply can only carry rows that
//! passed a check, so each function first asks the model above, then shows the rows it allowed
//! through a `Viewer`.

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Membership, Role, Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read};
use serde_json::json;

use super::{id, member_of, removed, take, text, truthy};
use crate::rpc::Ctx;

fn role_of(m: &Doc) -> Role {
    match text(m, "role") {
        Some("owner") => Role::Owner,
        Some("admin") => Role::Admin,
        Some("guest") => Role::Guest,
        _ => Role::Member,
    }
}

fn membership(m: &Doc) -> (String, Membership) {
    let workspace = text(m, "workspaceId").unwrap_or_default().to_owned();
    (workspace, Membership { member_id: id(m).to_owned(), role: role_of(m) })
}

/// A user and every workspace they are in (not removed), for the live topics they may hear. An
/// account waiting to be deleted is in none, as `member_of` lets it into none.
pub fn viewer_of(r: &Read, user: &Doc) -> AppResult<Viewer> {
    let user_id = id(user).to_owned();
    if truthy(user, "deletion") {
        return Ok(Viewer { user_id, memberships: HashMap::new() });
    }
    // Every membership of one person: the walk is bounded by how many workspaces they are in.
    let rows = take(r.scan(Table::Members, &[("userId", json!(user_id))], Order::Asc, None)?, 1000, |m| !removed(m));
    Ok(Viewer { user_id, memberships: rows.iter().map(membership).collect() })
}

/// `viewer_of` for the caller of `ctx`, with only the workspace their sign-in is limited to, if it is.
pub fn scoped_viewer_of(ctx: &Ctx, r: &Read, user: &Doc) -> AppResult<Viewer> {
    let mut viewer = viewer_of(r, user)?;
    if let Some(scope) = super::perms::workspace_scope(ctx) {
        viewer.memberships.retain(|w, _| w == scope);
    }
    Ok(viewer)
}

/// The viewer one member's call is shown as: that member, in their workspace.
pub fn viewer_for(me: &Doc) -> Viewer {
    Viewer { user_id: text(me, "userId").unwrap_or_default().to_owned(), memberships: HashMap::from([membership(me)]) }
}

/// A row is in a workspace the viewer is in. Each function checks more than this before it shows a
/// row; this is what every row it shows must at least pass.
pub fn in_workspace(v: &Viewer, d: &Doc) -> bool {
    v.membership(text(d, "workspaceId").unwrap_or_default()).is_some()
}

/// `memberOf`, with its row shown to the member it is.
pub fn seen_member(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Option<(Viewer, Visible<Doc>)>> {
    let Some(me) = member_of(ctx, r, workspace_id)? else { return Ok(None) };
    let viewer = viewer_for(&me);
    Ok(check(&viewer, me, &in_workspace).map(|me| (viewer, me)))
}

/// A page of a walk, each row shown only if it is in the viewer's workspace and `ask` says yes.
/// `ask` asks the access model, which can fail: then the call fails with it, as an `await` in
/// today's `takeVisible` would, and no row is shown on a check that did not finish.
pub fn ask_page(
    walk: Walk<impl Iterator<Item = Doc>>,
    viewer: &Viewer,
    ask: impl Fn(&Doc) -> AppResult<bool>,
    n: usize,
) -> AppResult<(Vec<Visible<Doc>>, bool)> {
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    // The walk ends at the first check that fails, as a thrown error ends `takeVisible`.
    let page = walk.take_while(|_| failed.borrow().is_none()).visible_page(
        viewer,
        &|v: &Viewer, d: &Doc| {
            if !in_workspace(v, d) {
                return false;
            }
            ask(d).unwrap_or_else(|e| {
                *failed.borrow_mut() = Some(e);
                false
            })
        },
        n,
    );
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(page),
    }
}
