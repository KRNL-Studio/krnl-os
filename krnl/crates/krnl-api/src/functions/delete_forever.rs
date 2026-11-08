//! hub/convex/deleteForever.ts, the part `channels:remove` takes: who may delete a channel for good,
//! the name typed to confirm, and the purge that removes it with everything in it (purge.rs).
//! Archiving stays the step that can be undone.
//!
//! The other kinds (docs, databases, rows, boards, issues, projects), `deleteForever:remove`,
//! `removeMany`, `whatGoes` and `whatGoesMany`, and the agent API's delete_forever, come with the rest of
//! deleteForever.ts's port.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};

use super::js::js_trim;
use super::purge::{purge, Options, Root, RootKind};
use super::str_of;
use crate::access::{assert_can_at, decider_for, is_admin, Decision, Feature, Level, Place};
use crate::rpc::Ctx;

/// What can be deleted for good here. TS: deleteForever.ts:35 target
pub(crate) enum Target {
    Channel(String),
}

impl Target {
    fn kind(&self) -> &'static str {
        match self {
            Target::Channel(_) => "channel",
        }
    }

    fn root(&self) -> Root {
        match self {
            Target::Channel(id) => Root { kind: RootKind::Channel, id: id.clone() },
        }
    }
}

/// The thing a target names, and the name a person types to confirm. TS: deleteForever.ts:57 Item
struct Item {
    row: Doc,
    name: String,
    workspace_id: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

/// None when it is gone. TS: deleteForever.ts:60 itemOf
fn item_of(r: &Read, t: &Target) -> AppResult<Option<Item>> {
    Ok(match t {
        Target::Channel(id) => r.get(Table::Channels, id)?.map(|row| Item {
            name: format!("#{}", str_of(&row, "name")),
            workspace_id: str_of(&row, "workspaceId").to_owned(),
            row,
        }),
    })
}

/// Where the thing is filed, for access, and the part of the product it is in. TS: deleteForever.ts:113
/// FEATURE and :123 placeOf
fn place_of(t: &Target, item: &Item) -> (Place, Feature) {
    match t {
        Target::Channel(_) => (Place::of(&item.row), Feature::Chat),
    }
}

/// Whether `me` can see the thing at all. Something they cannot see is not there for them.
/// TS: deleteForever.ts:135 sees
fn sees(ctx: &Ctx, r: &Read, me: &Doc, t: &Target, item: &Item) -> bool {
    let (place, feature) = place_of(t, item);
    assert_can_at(ctx, r, me, &place, feature, Level::View, t.kind()).is_ok()
}

/// Refuses unless `me` may delete this for good. A channel: owners and admins, with edit access where
/// it is. Every room keeps its general channel. TS: deleteForever.ts:153 rightTo
fn right_to(ctx: &Ctx, r: &Read, me: &Doc, t: &Target, item: &Item) -> AppResult<()> {
    let person = decider_for(ctx, r, me, Decision::Delete)?;
    let admin = is_admin(&person);
    let (place, feature) = place_of(t, item);
    assert_can_at(ctx, r, me, &place, feature, Level::Edit, t.kind())?;
    match t {
        Target::Channel(_) => {
            if !admin {
                return Err(fail("forbidden", "Only an owner or admin can delete a channel"));
            }
            if str_of(&item.row, "name") == "general" {
                return Err(fail("bad_request", "Every room keeps its general channel"));
            }
        }
    }
    Ok(())
}

/// The thing, once `me` can see it and may delete it for good. TS: deleteForever.ts:356 allowed
fn allowed(ctx: &Ctx, r: &Read, me: &Doc, t: &Target) -> AppResult<Item> {
    let item = item_of(r, t)?
        .filter(|item| item.workspace_id == str_of(me, "workspaceId") && sees(ctx, r, me, t, item))
        .ok_or_else(|| fail("not_found", format!("No such {}", t.kind())))?;
    right_to(ctx, r, me, t, &item)?;
    Ok(item)
}

/// Checks the rule and the typed name, then starts the purge. True when it has all gone in this call;
/// the rest carries on in the background. TS: deleteForever.ts:365 deleteForeverFor
pub(crate) fn delete_forever_for(ctx: &Ctx, w: &Write, me: &Doc, t: &Target, confirm: &str) -> AppResult<bool> {
    let item = allowed(ctx, w, me, t)?;
    if js_trim(confirm) != js_trim(&item.name) {
        return Err(fail("bad_request", format!("Type {} to delete it for good", item.name)));
    }
    // TS: deleteForever.ts:372 deleteAllowed, for the kinds that are a purge and nothing more.
    let done = purge(w, &t.root(), Options { by: Some(str_of(me, "_id").to_owned()), deletion_id: None })?.done;
    Ok(done)
}
