//! The read-only account deletion preview (hub/convex/accountDeletion.ts:35-90).

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde_json::{json, Value};

use super::args::no_args;
use super::js::truthy;
use super::scan::take_visible;
use super::{str_of, Functions, Run};
use crate::access::{current_members, take};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("accountDeletion:preview", Run::Query(preview))];

struct Plan {
    blockers: Vec<Visible<Value>>,
    alone: Vec<Visible<Value>>,
}

/// TS: accountDeletion.ts:35-65. Removed memberships and missing workspaces do not use up the
/// 200 visible places. A workspace awaiting deletion still exists and remains in the plan.
fn plan(r: &Read, viewer: &Viewer) -> AppResult<Plan> {
    let range = Index::get(Table::Members, "by_userId_and_workspaceId")?.eq("userId", viewer.user_id.as_str());
    let places = RefCell::new(HashMap::new());
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    let walk = r
        .walk(&range, Order::Asc, None)?
        .filter(|m| m.get("removed") != Some(&Value::Bool(true)))
        .take_while(|_| failed.borrow().is_none());
    let (mine, _) = take_visible(
        walk,
        viewer,
        200,
        &|v: &Viewer, m: &Doc| {
            if str_of(m, "userId") != v.user_id {
                return false;
            }
            match r.get(Table::Workspaces, str_of(m, "workspaceId")) {
                Ok(Some(ws)) => {
                    places.borrow_mut().insert(str_of(m, "_id").to_owned(), ws);
                    true
                }
                Ok(None) => false,
                Err(e) => {
                    *failed.borrow_mut() = Some(e.into());
                    false
                }
            }
        },
        None,
    );
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let mut places = places.into_inner();
    let mut out = Plan { blockers: Vec::new(), alone: Vec::new() };
    for row in mine {
        let m = row.get();
        let ws = places.remove(str_of(m, "_id")).expect("a visible membership has a live workspace");
        let other = |other: &Doc| str_of(other, "_id") != str_of(m, "_id");
        let alone = take(current_members(r, str_of(&ws, "_id"), "human", false)?, 1, other).is_empty();
        let blocked = !alone
            && str_of(m, "role") == "owner"
            && take(current_members(r, str_of(&ws, "_id"), "human", false)?, 1, |d| {
                other(d) && str_of(d, "role") == "owner"
            })
            .is_empty();
        // The membership's check joined the existing workspace, so its place is visible too.
        let place = row.map(|_| json!({ "workspaceId": ws["_id"], "name": ws["name"] }));
        if alone {
            out.alone.push(place);
        } else if blocked {
            out.blockers.push(place);
        }
    }
    Ok(out)
}

fn preview(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty()) };
    // Pending account deletion removes workspace access, but not this account's own preview.
    let viewer = Viewer { user_id: str_of(&user, "_id").to_owned(), memberships: HashMap::new() };
    let Plan { blockers, alone } = plan(r, &viewer)?;
    let user = check(&viewer, user, &|v: &Viewer, u: &Doc| str_of(u, "_id") == v.user_id)
        .expect("currentUser is the caller's own account");
    Ok(user.zip(Visible::from_rows(blockers).flatten()).zip(Visible::from_rows(alone).flatten()).map(
        |((user, blockers), alone)| {
            let mut out = json!({ "email": str_of(&user, "email"), "blockers": blockers, "alone": alone });
            if truthy(user.get("deletion")) {
                out["deletion"] = json!({ "at": user["deletion"]["at"] });
            }
            out
        },
    ))
}

#[cfg(test)]
mod tests;
