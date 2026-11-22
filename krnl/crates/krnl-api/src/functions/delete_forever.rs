//! hub/convex/deleteForever.ts: how a person, or an agent outside a run, removes something for good
//! (KOB-35). Each kind has its rule for who may (`right_to`), and the person types its name to confirm.
//! The walk that removes it, and everything beneath it, is purge.rs, with the census the confirm dialog
//! reads. Archiving stays the step that can be undone. `channels:remove` deletes a channel through
//! `delete_forever_for` here, and the agent API's delete_forever through it and `remove_many_for`.
//!
//! Two things a project's rule reads: its what's true? link (`whatsTrueLinks`, read by `link_of`) and the
//! changes on their way to what changed? (`releaseSends`, read by github_store.rs `sending`). A project's own
//! what changed? fields are read as today's backend reads them.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, AuthorityPin, AuthorityReceipt, Command, Phase, Refusal, Reservation};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg};
use super::database_relations::random_uuid;
use super::database_runtime::database_descendants;
use super::database_shared::display_value;
use super::databases::{update_for, RowEdit};
use super::issues::{assert_may_leave_family, leave_family};
use super::js::{js_number, js_number_text, js_trim, truthy};
use super::many::{each_once, MANY_MAX};
use super::purge::{census, purge_from, Census, Options, Root, RootKind, CENSUS_ROWS, PURGE_BATCH};
use super::what_changed::links_of;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, active_deletion, assert_can_at, decider_for, is_admin, require_member, seen_member, visible_project_ids,
    Access, Decision, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("deleteForever:whatGoes", Run::Query(what_goes)),
    ("deleteForever:remove", Run::Mutation(remove)),
    ("deleteForever:removeMany", Run::Mutation(remove_many)),
    ("deleteForever:whatGoesMany", Run::Query(what_goes_many)),
];

/// What can be deleted for good. TS: deleteForever.ts:37 target
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Target {
    Doc(String),
    Database(String),
    Row(String),
    Board(String),
    Channel(String),
    Issue(String),
    Project(String),
}

impl Target {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Target::Doc(_) => "doc",
            Target::Database(_) => "database",
            Target::Row(_) => "row",
            Target::Board(_) => "board",
            Target::Channel(_) => "channel",
            Target::Issue(_) => "issue",
            Target::Project(_) => "project",
        }
    }

    pub(crate) fn id(&self) -> &str {
        match self {
            Target::Doc(id)
            | Target::Database(id)
            | Target::Row(id)
            | Target::Board(id)
            | Target::Channel(id)
            | Target::Issue(id)
            | Target::Project(id) => id,
        }
    }

    fn root_kind(&self) -> RootKind {
        match self {
            Target::Doc(_) => RootKind::Doc,
            Target::Database(_) => RootKind::Database,
            Target::Row(_) => RootKind::Row,
            Target::Board(_) => RootKind::Board,
            Target::Channel(_) => RootKind::Channel,
            Target::Issue(_) => RootKind::Issue,
            Target::Project(_) => RootKind::Project,
        }
    }

    fn root(&self) -> Root {
        Root { kind: self.root_kind(), id: self.id().to_owned() }
    }

    /// `v.id(table)` for the id its kind names.
    fn check_id(&self, field: &str) -> AppResult<()> {
        id_arg(self.id(), self.root_kind().table(), field)
    }
}

/// The thing a target names, and the name a person types to confirm. TS: deleteForever.ts:58 Item
pub(crate) struct Item {
    row: Doc,
    name: String,
    workspace_id: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn id_of(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// None when it is gone. TS: deleteForever.ts:61 itemOf
pub(crate) fn item_of(r: &Read, t: &Target) -> AppResult<Option<Item>> {
    let item = |row: Doc, name: String| Item { workspace_id: str_of(&row, "workspaceId").to_owned(), name, row };
    Ok(match t {
        Target::Doc(id) => r.get(Table::Docs, id)?.map(|row| {
            let name = str_of(&row, "title").to_owned();
            item(row, name)
        }),
        Target::Database(id) => r.get(Table::Databases, id)?.map(|row| {
            let name = str_of(&row, "name").to_owned();
            item(row, name)
        }),
        Target::Row(id) => {
            let Some(row) = r.get(Table::DatabaseRows, id)? else { return Ok(None) };
            let Some(database) = r.get(Table::Databases, str_of(&row, "databaseId"))? else { return Ok(None) };
            let title = database
                .get("properties")
                .and_then(Value::as_array)
                .and_then(|ps| ps.iter().find(|p| p.get("type").and_then(Value::as_str) == Some("title")));
            let shown = match title {
                Some(title) => {
                    let value = title
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|id| row.get("values").and_then(|v| v.get(id)));
                    display_value(value, None)
                }
                None => String::new(),
            };
            let name = if shown.is_empty() { "Untitled".to_owned() } else { shown };
            Some(item(row, name))
        }
        Target::Board(id) => r.get(Table::Boards, id)?.map(|row| {
            let name = str_of(&row, "name").to_owned();
            item(row, name)
        }),
        Target::Channel(id) => r.get(Table::Channels, id)?.map(|row| {
            let name = format!("#{}", str_of(&row, "name"));
            item(row, name)
        }),
        Target::Issue(id) => {
            let Some(row) = r.get(Table::Issues, id)? else { return Ok(None) };
            let name = match r.get(Table::Projects, str_of(&row, "projectId"))? {
                Some(project) => format!(
                    "{}-{}",
                    str_of(&project, "key"),
                    js_number_text(row.get("number").and_then(Value::as_f64).unwrap_or(0.0))
                ),
                None => str_of(&row, "title").to_owned(),
            };
            Some(item(row, name))
        }
        Target::Project(id) => r.get(Table::Projects, id)?.map(|row| {
            let name = str_of(&row, "name").to_owned();
            item(row, name)
        }),
    })
}

/// TS: deleteForever.ts:114 FEATURE. A project's rule asks no feature: it is never read for one.
fn feature(t: &Target) -> Feature {
    match t {
        Target::Doc(_) | Target::Database(_) | Target::Row(_) => Feature::Docs,
        Target::Board(_) => Feature::Boards,
        Target::Channel(_) => Feature::Chat,
        Target::Issue(_) | Target::Project(_) => Feature::Issues,
    }
}

/// Where the thing is filed, for access. A page inherits its parent's folder, and a row its database's.
/// TS: deleteForever.ts:124 placeOf
fn place_of(ctx: &Ctx, r: &Read, me: &Doc, t: &Target, item: &Item) -> AppResult<Place> {
    let mut place = match t {
        Target::Doc(_) => access(ctx, r, me).doc_place(&item.row, None),
        Target::Row(_) => match r.get(Table::Databases, str_of(&item.row, "databaseId"))? {
            Some(database) if !truthy(database.get("archived")) => Ok(Place::of(&database)),
            _ => Err(fail("not_found", "No such row")),
        },
        Target::Project(id) => Ok(Place::project(Some(id))),
        _ => Ok(Place::of(&item.row)),
    }?;
    if place.row_id.as_deref() == Some(t.id()) {
        place.row_id = None;
    }
    Ok(place)
}

/// Whether `me` can see the thing at all. Something they cannot see is not there for them.
/// TS: deleteForever.ts:140 sees
fn sees(ctx: &Ctx, r: &Read, me: &Doc, t: &Target, item: &Item) -> AppResult<bool> {
    if let Target::Project(id) = t {
        return Ok(visible_project_ids(ctx, r, me)?.has(id));
    }
    let place = place_of(ctx, r, me, t, item)?;
    Ok(assert_can_at(ctx, r, me, &place, feature(t), Level::View, t.kind()).is_ok())
}

/// Whether a job that was to carry on a batched deletion has stopped: it failed, was cancelled, or is
/// gone. TS: lib/moves.ts:11 stalled
pub(super) fn stalled(r: &Read, job: Option<&Value>) -> AppResult<bool> {
    let job = match job.and_then(Value::as_str) {
        Some(id) => r.get(Table::ScheduledFunctions, id)?,
        None => None,
    };
    let state = job.as_ref().and_then(|j| j.get("state")).and_then(|s| s.get("kind")).and_then(Value::as_str);
    Ok(!matches!(state, Some("pending" | "inProgress")))
}

/// The project's what's true? link (TS: whatsTrue.ts:45 linkOf).
fn link_of(r: &Read, project: &Doc) -> AppResult<Option<Doc>> {
    super::whats_true::link_of(r, str_of(project, "workspaceId"), id_of(project))
}

/// A lease (`{ until }`) that has not run out.
fn leased(project: &Doc, field: &str) -> bool {
    project.get(field).and_then(|l| l.get("until")).and_then(Value::as_f64).is_some_and(|until| until > now_ms())
}

/// The app ledger is installed from the accepted signed policy. A v2 profile
/// holds one workspace, so the single app workspace is the pin's row.
pub(super) fn release_authority(r: &Read, workspace: &str) -> AppResult<Option<AuthorityPin>> {
    release_authority_pin(r, workspace, false)
}

pub(super) fn release_authority_for_finish(r: &Read, workspace: &str) -> AppResult<Option<AuthorityPin>> {
    release_authority_pin(r, workspace, true)
}

fn release_authority_pin(r: &Read, workspace: &str, finishing: bool) -> AppResult<Option<AuthorityPin>> {
    let Some(local) = r.sync_capture_device_v2()? else { return Ok(None) };
    let unavailable = || fail("unavailable", "This change needs the workspace authority");
    let ledger: bool = r
        .conn()
        .query_row("select exists(select 1 from sqlite_schema where name = 'sync_authority_epochs_v2')", [], |row| {
            row.get(0)
        })
        .map_err(anyhow::Error::from)?;
    if !ledger
        || !r.baseline_progress_v2()?.is_some_and(|baseline| baseline.complete())
        || r.get(Table::Workspaces, workspace)?.is_none()
    {
        return Err(unavailable());
    }
    let pinned: String = r
        .conn()
        .query_row("select manifest ->> '$.workspace.id' from sync_baseline_v2 where singleton = 1", [], |row| {
            row.get(0)
        })
        .map_err(anyhow::Error::from)?;
    if pinned != workspace {
        return Err(unavailable());
    }
    let pin = r
        .conn()
        .query_row(
            "select workspace, epoch from sync_authority_epochs_v2
         where device = ?1 and (state = 'active' or (?2 and state = 'draining')) order by epoch desc limit 1",
            (local, finishing),
            |row| Ok(AuthorityPin { workspace: row.get(0)?, epoch: row.get(1)?, device: local }),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    pin.map(Some).ok_or_else(unavailable)
}

pub(super) fn release_resource(project: &str) -> Vec<u8> {
    format!("release-project/2/{project}").into_bytes()
}

/// The ordinary API rights are checked by callers in this same transaction.
pub(super) fn release_authority_step(
    w: &Write,
    pin: AuthorityPin,
    resource: &[u8],
    nonce: &str,
    action: Action,
    effect: impl FnOnce(&Write, Option<Reservation>) -> AppResult<Value>,
) -> AppResult<AuthorityReceipt> {
    let intent: [u8; 32] =
        Sha256::digest(serde_json::to_vec(&(resource, nonce, action)).map_err(anyhow::Error::from)?).into();
    let request = intent[..16].try_into().expect("authority request has 16 bytes");
    let command = Command { request, intent, claimant: pin.device, resource, action };
    w.execute_authority(pin, &command, |w, reservation| Ok(effect(w, reservation)?)).map_err(|e| {
        match e.downcast_ref::<Refusal>() {
            Some(Refusal::Unavailable) => fail("unavailable", "This change needs the workspace authority"),
            Some(Refusal::Busy | Refusal::StaleFence) => fail("conflict", "A release change is still in progress"),
            _ => crate::rpc::app_error(e),
        }
    })
}

pub(super) fn release_project_idle(r: &Read, pin: AuthorityPin, project: &str) -> AppResult<()> {
    let busy = r
        .authority_reservation(pin.workspace, &release_resource(project))?
        .is_some_and(|reservation| reservation.phase != Phase::Finished);
    let sends = krnl_store::Index::get(Table::ReleaseSends, "by_projectId_and_until")?.eq("projectId", project);
    // Legacy sends have no definitive receipt. Keep their hold even after the
    // old timer expires until the authority can reconcile them.
    if busy || !super::github_store::take(r, &sends, krnl_store::Order::Asc, 1)?.is_empty() {
        return Err(fail("conflict", "A release change may still be in flight. Reconcile it before deleting."));
    }
    Ok(())
}

/// The project reservation excludes a new send while this feed is removed.
pub(super) fn drop_release_feed_at_authority(w: &Write, feed: &Doc) -> AppResult<()> {
    let feed = str_of(feed, "_id");
    for state in ["waiting", "stopped"] {
        for row in super::github_store::queued(w, feed, state)? {
            w.project_locally(|w| w.delete(Table::ReleaseFeedQueue, str_of(&row, "_id")))?;
        }
    }
    w.delete(Table::ReleaseFeeds, feed)?;
    Ok(())
}

/// Refuses unless `me` may delete this for good. TS: deleteForever.ts:157 rightTo
/// - Docs, databases, boards and issues: whoever made it, or an owner or admin, with edit access where it is.
/// - Channels: owners and admins. Every room keeps its general channel.
/// - Projects: owners and admins, once the project is archived and nothing in what changed? is linked to it.
fn right_to(ctx: &Ctx, r: &Read, me: &Doc, t: &Target, item: &Item) -> AppResult<()> {
    let person = decider_for(ctx, r, me, Decision::Delete)?;
    let admin = is_admin(&person);
    if let Target::Project(_) = t {
        let project = &item.row;
        if !admin {
            return Err(fail("forbidden", "Only an owner or admin can delete a project"));
        }
        let log = active_deletion(r, t.id())?;
        if truthy(project.get("deletingAt")) || log.is_some() {
            // Asking again carries on a deletion whose next batch failed; one still going is left to finish.
            if let Some(log) = log {
                if !stalled(r, log.get("next"))? {
                    return Err(fail("bad_request", "It is being deleted for good already"));
                }
            }
            return Ok(());
        }
        if str_of(project, "status") != "archived" {
            return Err(fail("bad_request", "Archive the project first. Archiving can be undone."));
        }
        if truthy(project.get("moving")) {
            return Err(fail(
                "bad_request",
                "Its docs, databases and boards are still moving to another project. Try again once they are there.",
            ));
        }
        if truthy(project.get("movingIn")) {
            return Err(fail(
                "bad_request",
                "Docs, databases and boards are still moving into this project. Try again once they are there.",
            ));
        }
        if !links_of(project).is_empty() {
            return Err(fail(
                "bad_request",
                "Unlink the project’s what changed? products first, so their tokens are revoked",
            ));
        }
        if leased(project, "whatChangedLease") {
            return Err(fail(
                "bad_request",
                "A change to its what changed? products is still going. Try again in a minute.",
            ));
        }
        if project.get("whatChangedOpen").and_then(Value::as_array).is_some_and(|open| !open.is_empty()) {
            return Err(fail(
                "bad_request",
                "An Enable releases did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later.",
            ));
        }
        if link_of(r, project)?.is_some() {
            return Err(fail(
                "bad_request",
                "Unlink the project’s docs first, on its Docs page, so the token is revoked",
            ));
        }
        if leased(project, "whatsTrueLease") {
            return Err(fail("bad_request", "A change to its docs link is still going. Try again in a minute."));
        }
        return Ok(());
    }
    let place = place_of(ctx, r, me, t, item)?;
    assert_can_at(ctx, r, me, &place, feature(t), Level::Edit, t.kind())?;
    if let Target::Channel(_) = t {
        if !admin {
            return Err(fail("forbidden", "Only an owner or admin can delete a channel"));
        }
        if str_of(&item.row, "name") == "general" {
            return Err(fail("bad_request", "Every room keeps its general channel"));
        }
    } else if let Target::Doc(_) = t {
        if truthy(item.row.get("databaseRowId")) || truthy(item.row.get("databaseTemplateId")) {
            return Err(fail("bad_request", "A database page goes with its row or template, not on its own"));
        }
    }
    if let Target::Row(_) = t {
        let database = r.get(Table::Databases, str_of(&item.row, "databaseId"))?;
        if database.is_some_and(|d| truthy(d.get("conversion"))) {
            return Err(fail("conflict", "A property is being converted. Try again when it finishes."));
        }
    }
    let made = match t {
        Target::Issue(_) => item.row.get("creatorId"),
        _ => item.row.get("createdBy"),
    };
    if !admin && made != me.get("_id") && made != person.get("_id") {
        return Err(fail(
            "forbidden",
            format!("Only whoever made this {}, or an owner or admin, can delete it for good", t.kind()),
        ));
    }
    if let Some(log) = active_deletion(r, t.id())? {
        if !stalled(r, log.get("next"))? {
            return Err(fail("bad_request", "It is being deleted for good already"));
        }
    }
    Ok(())
}

/// How a table's rows are named in "what goes": today's words, by table name, in their order, the tables the core
/// does not have yet included, so a table that lands is named without an edit here. A table with no words is
/// counted as other records. TS: deleteForever.ts:217 WORDS (its tests read that list and compare).
pub(crate) const WORDS: &[(&str, &str, &str)] = &[
    ("docs", "page", "pages"),
    ("docRevisions", "revision", "revisions"),
    ("databases", "database", "databases"),
    ("databaseRows", "row", "rows"),
    ("databaseComments", "comment", "comments"),
    ("databaseViews", "view", "views"),
    ("databaseForms", "form", "forms"),
    ("boards", "board", "boards"),
    ("boardComments", "comment", "comments"),
    ("channels", "channel", "channels"),
    ("messages", "message", "messages"),
    ("issues", "issue", "issues"),
    ("issueActivity", "comment or change", "comments and changes"),
    ("folders", "folder", "folders"),
    ("pins", "pin", "pins"),
    ("runs", "run", "runs"),
    ("sites", "site", "sites"),
    ("githubRepos", "GitHub repository link", "GitHub repository links"),
    ("githubLinks", "GitHub pull request link", "GitHub pull request links"),
    ("changelogEntries", "changelog entry", "changelog entries"),
    ("grants", "project access grant", "project access grants"),
    ("roomCodes", "room code", "room codes"),
];

/// A table's words, one and many, from WORDS.
fn words(table: &str) -> Option<(&'static str, &'static str)> {
    WORDS.iter().find(|(name, ..)| *name == table).map(|&(_, one, many)| (one, many))
}

/// What stays, said plainly. TS: deleteForever.ts:266 STAYS
fn stays(t: &Target) -> Vec<&'static str> {
    match t {
        Target::Issue(_) => vec!["Chat messages about it stay in their channels."],
        Target::Project(_) => vec![
            "The GitHub installation stays with the workspace. Only this project’s repository links go.",
            "Any what changed? product stays in what changed?. Its link to this project was removed when it was unlinked.",
        ],
        _ => Vec::new(),
    }
}

/// A refusal's own words, as `(e as { data?: { message } }).data?.message ?? 'You cannot delete this for
/// good'` reads them. What the core has not ported still fails the call.
fn refusal_of(e: AppError) -> AppResult<String> {
    match e {
        AppError::App { message, .. } | AppError::AppWithData { message, .. } => Ok(message),
        e @ AppError::Unported(_) => Err(e),
        _ => Ok("You cannot delete this for good".to_owned()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WhatGoesArgs {
    target: Target,
}

/// What deleting this for good would take, for the confirm dialog. Null when it is gone or out of reach.
/// TS: deleteForever.ts:275 whatGoes
fn what_goes(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let WhatGoesArgs { target: t } = args(a)?;
    t.check_id("target.id")?;
    let Some(item) = item_of(r, &t)? else { return Ok(Visible::empty()) };
    let Some((_, seen)) = seen_member(ctx, r, &item.workspace_id)? else { return Ok(Visible::empty()) };
    let me = seen.get().clone();
    if !sees(ctx, r, &me, &t, &item)? {
        return Ok(Visible::empty());
    }
    let refused = match right_to(ctx, r, &me, &t, &item) {
        Ok(()) => None,
        Err(e) => Some(refusal_of(e)?),
    };
    // A project's dialog settles its links first, and stops offering to once it is going. It reads them here,
    // from a query that says so rather than failing when another tab starts the deletion. Only an owner or
    // admin, who may delete a project, is told either.
    let settle = match t {
        Target::Project(_) if is_admin(&decider_for(ctx, r, &me, Decision::Delete)?) => {
            let links: Vec<Value> = links_of(&item.row)
                .iter()
                .map(|l| {
                    let mut out = json!({
                        "name": l.get("name").cloned().unwrap_or(Value::Null),
                        "slug": l.get("slug").cloned().unwrap_or(Value::Null),
                    });
                    if let Some(product) = l.get("productId") {
                        out["productId"] = product.clone();
                    }
                    out
                })
                .collect();
            let deleting = item.row.contains_key("deletingAt") || active_deletion(r, id_of(&item.row))?.is_some();
            Some(json!({ "deleting": deleting, "links": links }))
        }
        _ => None,
    };
    // The count walks beneath the thing whatever folders shut the reader out of, so only someone who may
    // delete it is told what it holds: an owner or admin for a project, who sees every folder; edit access
    // where it is for the rest, whose contents are filed where it is.
    let mut out = match refused {
        Some(refused) => json!({
            "kind": t.kind(), "name": item.name, "refused": refused, "goes": [], "files": 0, "more": false,
            "pages": [], "stays": [],
        }),
        None => {
            let counted = count_for(r, &t, CENSUS_ROWS)?;
            json!({
                "kind": t.kind(), "name": item.name, "goes": in_words(&counted.rows), "files": counted.files,
                "more": counted.more, "pages": counted.pages, "stays": stays(&t),
            })
        }
    };
    if let Some(Value::Object(settle)) = settle {
        out.as_object_mut().expect("an object").extend(settle);
    }
    Ok(seen.map(|_| out))
}

/// What deleting `t` takes, read as the purge walks. A row's sub-items go with it, as pages beneath a page
/// do. TS: deleteForever.ts:334 countFor
fn count_for(r: &Read, t: &Target, limit: i64) -> AppResult<Census> {
    let mut counted = census(r, &t.root(), limit)?;
    if let Target::Row(id) = t {
        let row = r.get(Table::DatabaseRows, id)?.ok_or_else(|| fail("not_found", "No such row"))?;
        let below = database_descendants(r, str_of(&row, "databaseId"), id)?;
        if !below.is_empty() {
            counted.add(Table::DatabaseRows.name(), below.len() as i64);
        }
    }
    Ok(counted)
}

/// Counts by table, largest first, in words. A table with no words of its own is counted as other records.
/// TS: deleteForever.ts:345 inWords
fn in_words(rows: &[(&str, i64)]) -> Vec<Value> {
    let mut other = 0;
    let mut goes: Vec<(i64, &str)> = Vec::new();
    for (table, count) in rows {
        match words(table) {
            Some((one, many)) => goes.push((*count, if *count == 1 { one } else { many })),
            None => other += count,
        }
    }
    // Stable, as Array.prototype.sort is: equal counts keep the order they were found in.
    goes.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out: Vec<Value> =
        goes.into_iter().map(|(count, words)| json!({ "count": count, "words": words })).collect();
    if other != 0 {
        out.push(json!({ "count": other, "words": if other == 1 { "other record" } else { "other records" } }));
    }
    out
}

/// The thing, once `me` can see it and may delete it for good. TS: deleteForever.ts:359 allowed
fn allowed(ctx: &Ctx, r: &Read, me: &Doc, t: &Target) -> AppResult<Item> {
    let item = match item_of(r, t)? {
        Some(item) if item.workspace_id == str_of(me, "workspaceId") && sees(ctx, r, me, t, &item)? => item,
        _ => return Err(fail("not_found", format!("No such {}", t.kind()))),
    };
    right_to(ctx, r, me, t, &item)?;
    if let Target::Issue(_) = t {
        assert_may_leave_family(ctx, r, me, &item.row)?;
    }
    Ok(item)
}

/// Shared by the app and the agent API: checks the rule and the typed name, then starts the purge. True
/// when it has all gone in this call; the rest carries on in the background. TS: deleteForever.ts:368
/// deleteForeverFor
pub(crate) fn delete_forever_for(ctx: &Ctx, w: &Write, me: &Doc, t: &Target, confirm: &str) -> AppResult<bool> {
    let item = allowed(ctx, w, me, t)?;
    if js_trim(confirm) != js_trim(&item.name) {
        return Err(fail("bad_request", format!("Type {} to delete it for good", item.name)));
    }
    delete_allowed(ctx, w, me, t, &item, None)
}

/// Starts the purge of something `me` may delete, within `budget` when one call deletes several.
/// TS: deleteForever.ts:375 deleteAllowed
fn delete_allowed(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    t: &Target,
    item: &Item,
    budget: Option<&mut i64>,
) -> AppResult<bool> {
    if let Target::Project(project_id) = t {
        if let Some(pin) = release_authority(w, &item.workspace_id)? {
            release_project_idle(w, pin, project_id)?;
            let receipt = release_authority_step(
                w,
                pin,
                &release_resource(project_id),
                &random_uuid(),
                Action::Control,
                |w, _| Ok(json!(delete_allowed_inner(ctx, w, me, t, item, budget)?)),
            )?;
            return Ok(receipt.reply.result == Value::Bool(true));
        }
    }
    delete_allowed_inner(ctx, w, me, t, item, budget)
}

fn delete_allowed_inner(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    t: &Target,
    item: &Item,
    budget: Option<&mut i64>,
) -> AppResult<bool> {
    let log = active_deletion(w, t.id())?;
    let options = Options { by: Some(id_of(me).to_owned()), deletion_id: log.as_ref().map(|l| id_of(l).to_owned()) };
    let origin = crate::storage::file_origin(ctx.app);
    if let Target::Project(project_id) = t {
        // A project can take more than one call to go. Until it has, it is closed to everyone (access) and
        // nothing restores it or moves into it. Asked again after a batch failed, it carries on from its log.
        let project = &item.row;
        // Unlinking a product does not stop a change GitHub sent it a moment before, and it must not reach
        // what changed? once the project is going. Its links are gone by now, so nothing new starts.
        let until = if truthy(project.get("deletingAt")) || log.is_some() {
            None
        } else {
            super::github_store::sending(w, project_id)?
        };
        let left = until.map_or(0.0, |until| until - now_ms());
        if left > 0.0 {
            let minutes = (left / 60_000.0).ceil();
            let minutes =
                if minutes == 1.0 { "a minute".to_owned() } else { format!("{} minutes", js_number_text(minutes)) };
            return Err(fail(
                "bad_request",
                format!("A change from GitHub may still be on its way to what changed?. Try again in {minutes}."),
            ));
        }
        let progress = purge_from(w, &t.root(), options, budget, None, Some(&origin))?;
        if !progress.done {
            let deleting_at = project.get("deletingAt").filter(|v| !v.is_null()).cloned();
            w.patch(
                Table::Projects,
                project_id,
                fields(json!({
                    "deletingAt": deleting_at.unwrap_or_else(|| js_number(now_ms())),
                    "deletionId": progress.deletion_id,
                })),
            )?;
        }
        return Ok(progress.done);
    }
    // Its parent counts one fewer, and its sub-issues stay as issues of their own.
    if matches!(t, Target::Issue(_)) && log.is_none() {
        leave_family(ctx, w, &item.row, me, "deleted for good")?;
    }
    if let Target::Row(_) = t {
        return delete_row(ctx, w, me, &item.row, budget);
    }
    Ok(purge_from(w, &t.root(), options, budget, None, Some(&origin))?.done)
}

/// A row goes with its sub-items. Each is archived first, as Archive does it, so other rows' relations to it
/// are taken out and the database counts one fewer; then the deepest go first, each a purge of its own.
/// TS: deleteForever.ts:411 deleteRow
fn delete_row(ctx: &Ctx, w: &Write, me: &Doc, row: &Doc, mut budget: Option<&mut i64>) -> AppResult<bool> {
    let database_id = str_of(row, "databaseId");
    let database =
        Value::Object(w.get(Table::Databases, database_id)?.ok_or_else(|| fail("not_found", "No such row"))?);
    let batch_id = random_uuid();
    let archive = RowEdit { order: None, archived: Some(true), archive_children: Some(true) };
    let mut below = database_descendants(w, database_id, id_of(row))?;
    let depth = |r: &Value| r.get("ancestors").and_then(Value::as_array).map_or(0, Vec::len);
    below.sort_by_key(|r| std::cmp::Reverse(depth(r)));
    let ids: Vec<&str> = below.iter().filter_map(|r| r["_id"].as_str()).chain([id_of(row)]).collect();
    let mut places = std::collections::HashMap::new();
    for &id in &ids {
        let Some(before) = w.get(Table::DatabaseRows, id)?.filter(|r| !truthy(r.get("archived"))) else { continue };
        let Some(page_id) = before.get("pageId").and_then(Value::as_str) else { continue };
        let Some(page) = w.get(Table::Docs, page_id)? else { continue };
        if !truthy(page.get("parentId"))
            && !truthy(page.get("databaseTemplateId"))
            && str_of(&page, "databaseRowId") == id
            && page.get("workspaceId") == database.get("workspaceId")
            && page.get("projectId") == database.get("projectId")
            && !truthy(database.get("archived"))
        {
            let place = Access::resolve_doc_place(w, &page, None)?;
            let mut scope = fields(json!({ "docId": page_id }));
            scope.extend(place.project_id.map(|id| ("projectId".into(), json!(id))));
            scope.extend(place.folder_id.map(|id| ("folderId".into(), json!(id))));
            places.insert(id, scope);
        }
    }
    if !truthy(row.get("archived")) {
        update_for(ctx, w, me, &database, id_of(row), &json!({}), &batch_id, archive)?;
    }
    for id in &ids[..ids.len() - 1] {
        if !w.get(Table::DatabaseRows, id)?.is_some_and(|r| truthy(r.get("archived"))) {
            update_for(ctx, w, me, &database, id, &json!({}), &batch_id, archive)?;
        }
    }
    let origin = crate::storage::file_origin(ctx.app);
    let mut done = true;
    for id in ids {
        let root = Root { kind: RootKind::Row, id: id.to_owned() };
        let by = Options { by: Some(id_of(me).to_owned()), deletion_id: None };
        done = purge_from(w, &root, by, budget.as_deref_mut(), places.remove(id), Some(&origin))?.done && done;
    }
    Ok(done)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoveArgs {
    target: Target,
    confirm: String,
}

/// Deletes a doc, database, database row, board, channel, issue or archived project for good, with
/// everything in it. TS: deleteForever.ts:428 remove
fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveArgs { target: t, confirm } = args(a)?;
    t.check_id("target.id")?;
    let item = item_of(w, &t)?.ok_or_else(|| fail("not_found", format!("No such {}", t.kind())))?;
    let me = require_member(ctx, w, &item.workspace_id)?;
    let done = delete_forever_for(ctx, w, &me, &t, &confirm)?;
    Ok(json!({ "done": done }))
}

/// Each target once, by id, in the order first named, as the kind it was last named with (a `Map` set
/// again keeps its place).
fn by_id(targets: Vec<Target>) -> Vec<Target> {
    let mut out: Vec<Target> = Vec::new();
    for t in targets {
        match out.iter_mut().find(|x| x.id() == t.id()) {
            Some(x) => *x = t,
            None => out.push(t),
        }
    }
    out
}

/// Deletes several things for good at once (KOB-146), each by its own rule; one that may not go is skipped,
/// saying why, and the rest still go. The person types how many, not each name. They share one call's worth
/// of deleting, and what does not fit carries on in the background. Something that went with another of
/// them, a page beneath a page, counts as gone. TS: deleteForever.ts:444 removeManyFor
pub(crate) fn remove_many_for(ctx: &Ctx, w: &Write, me: &Doc, targets: Vec<Target>, confirm: &str) -> AppResult<Value> {
    decider_for(ctx, w, me, Decision::Delete)?;
    let targets = by_id(targets);
    let n = targets.len();
    if js_trim(confirm) != n.to_string() {
        let them = if n == 1 { "it".to_owned() } else { format!("all {n}") };
        return Err(fail("bad_request", format!("Type {n} to delete {them} for good")));
    }
    let mut there = Vec::new();
    if n <= MANY_MAX {
        for t in &targets {
            if item_of(w, t)?.is_some() {
                there.push(t.id().to_owned());
            }
        }
    }
    let mut budget = PURGE_BATCH;
    let mut going = 0;
    let ids: Vec<String> = targets.iter().map(|t| t.id().to_owned()).collect();
    let mut r = each_once(&ids, "things", |id| {
        let t = targets.iter().find(|t| t.id() == id).expect("each id is a target's");
        if there.iter().any(|x| x == id) && item_of(w, t)?.is_none() {
            return Ok(None);
        }
        let item = allowed(ctx, w, me, t)?;
        if !delete_allowed(ctx, w, me, t, &item, Some(&mut budget))? {
            going += 1;
        }
        Ok(None)
    })?;
    r["going"] = json!(going);
    Ok(r)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveManyArgs {
    workspace_id: String,
    targets: Vec<Target>,
    confirm: String,
}

/// TS: deleteForever.ts:462 removeMany
fn remove_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveManyArgs { workspace_id, targets, confirm } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for t in &targets {
        t.check_id("targets.id")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    remove_many_for(ctx, w, &me, targets, &confirm)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WhatGoesManyArgs {
    workspace_id: String,
    targets: Vec<Target>,
}

/// What deleting several for good would take, for the confirm dialog: each one's name and, when it may not
/// go, why; then what goes with those that may, counted together up to CENSUS_ROWS. Something gone or out of
/// sight is left out. TS: deleteForever.ts:471 whatGoesMany
fn what_goes_many(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let WhatGoesManyArgs { workspace_id, targets } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for t in &targets {
        t.check_id("targets.id")?;
    }
    let Some((_, seen)) = seen_member(ctx, r, &workspace_id)? else { return Ok(Visible::empty()) };
    if targets.len() > MANY_MAX {
        return Ok(Visible::empty());
    }
    let me = seen.get().clone();
    let mut items = Vec::new();
    let mut rows = Census::default();
    let mut left = CENSUS_ROWS;
    for t in by_id(targets) {
        let Some(item) = item_of(r, &t)? else { continue };
        if item.workspace_id != workspace_id || !sees(ctx, r, &me, &t, &item)? {
            continue;
        }
        if let Err(e) = right_to(ctx, r, &me, &t, &item) {
            items.push(json!({ "id": t.id(), "name": item.name, "refused": refusal_of(e)? }));
            continue;
        }
        items.push(json!({ "id": t.id(), "name": item.name }));
        if left <= 0 {
            rows.more = true;
            continue;
        }
        let counted = count_for(r, &t, left)?;
        for &(table, count) in &counted.rows {
            rows.add(table, count);
            left -= count;
        }
        rows.files += counted.files;
        rows.more |= counted.more;
    }
    let out = json!({ "items": items, "goes": in_words(&rows.rows), "files": rows.files, "more": rows.more });
    Ok(seen.map(|_| out))
}

#[cfg(test)]
pub(crate) mod tests;

#[cfg(test)]
pub(super) fn test_activate_release_authority(w: &Write, workspace: &str, local: bool) -> anyhow::Result<()> {
    use krnl_core::sync_types::TypedRowId;
    use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineTargetV2};

    let hash = |bytes: &[u8]| Sha256::digest(bytes).into();
    let row = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
    let baseline = w.baseline_row_v2(row.clone(), BaselineOriginV2::Legacy, |_| true)?.expect("workspace baseline");
    let page = BaselinePageV2::new(0, vec![baseline]);
    let manifest = BaselineManifestV2::new(row, None, vec![page.digest(hash)?]);
    let digest = manifest.digest(hash)?;
    w.begin_baseline_v2(
        digest,
        &manifest,
        BaselineTargetV2::Source { legacy_head: w.baseline_legacy_head_v2()? },
        hash,
    )?;
    w.install_baseline_page_v2(digest, &page, hash)?;
    let pin = AuthorityPin { workspace: [43; 32], device: [44; 32], epoch: 1 };
    w.activate_baseline_v2(digest, if local { pin.device } else { [45; 32] })?;
    if local {
        w.activate_authority(pin, pin.device)?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn a_shared_project_purge_waits_for_an_indeterminate_send() {
    use super::world::World;
    let owner = World::new("release-project-purge");
    let project = owner
        .app
        .store
        .write(|w| {
            test_activate_release_authority(w, &owner.ws, true)?;
            let project = w.insert(
                Table::Projects,
                fields(json!({
                    "workspaceId":owner.ws,"name":"Release","key":"REL","status":"archived","order":0
                })),
            )?;
            let pin = release_authority(w, &owner.ws)?.unwrap();
            let resource = release_resource(&project);
            let reservation = release_authority_step(
                w,
                pin,
                &resource,
                "send",
                Action::Reserve { expected_generation: 0 },
                |_, _| Ok(Value::Null),
            )?
            .reply
            .reservation
            .unwrap();
            release_authority_step(w, pin, &resource, "send", Action::Start(reservation.fence), |_, _| {
                Ok(Value::Null)
            })?;
            Ok(project)
        })
        .unwrap();
    let error = owner.refused(
        &owner.owner,
        "deleteForever:remove",
        json!({"target":{"kind":"project","id":project},"confirm":"Release"}),
    );
    assert!(error.contains("Reconcile it before deleting"), "{error}");
}

#[cfg(test)]
#[test]
fn an_expired_legacy_send_still_blocks_shared_project_purge() {
    use super::world::World;
    let owner = World::new("release-project-legacy-send");
    let project = owner
        .app
        .store
        .write(|w| {
            test_activate_release_authority(w, &owner.ws, true)?;
            let project = w.insert(
                Table::Projects,
                fields(json!({"workspaceId":owner.ws,"name":"Release","key":"REL","status":"archived","order":0})),
            )?;
            w.insert(Table::ReleaseSends, fields(json!({"workspaceId":owner.ws,"projectId":project,"until":1})))?;
            Ok(project)
        })
        .unwrap();
    let error = owner.refused(
        &owner.owner,
        "deleteForever:remove",
        json!({"target":{"kind":"project","id":project},"confirm":"Release"}),
    );
    assert!(error.contains("Reconcile it before deleting"), "{error}");
}
