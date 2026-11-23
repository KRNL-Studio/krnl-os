//! A project's links to what changed? products (hub/convex/whatChanged.ts:118-760): linking one by
//! hand, unlinking, the commands sent through a link, and capturing a finished issue. A change to the
//! links holds the project's lease while it asks what changed?, so one goes at a time.
//!
//! Enable releases (products, enable) is ported up to its configuration checks: provisioning is off
//! on the desktop (D4), so lib/provision.ts `provisioning()` is null here and they answer
//! `not_configured` as today's backend does when it is not set up.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, AuthorityPin, Command, Fence, Refusal};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::attempts::{self, Operation, Start};
use super::lib::{
    bound_args, carries_krnl_source, permitted, remote, remote_with_attempt, seal, service_origin, unseal,
    NOT_WHAT_CHANGED, TOKEN_MORE_PRODUCTS, TOKEN_OTHER_PRODUCT, TOKEN_REJECTED,
};
use super::{links_of, rights, Rights};
use crate::access::{access, decider_for, live_project, Decision, Feature, Level, Place};
use crate::functions::agent_caller::{agent_member, Caller};
use crate::functions::agents::authority_digest;
use crate::functions::args::{args, id_arg, optional};
use crate::functions::database_relations::random_uuid;
use crate::functions::delete_forever::{
    drop_release_feed_at_authority, release_authority, release_authority_for_finish, release_authority_step,
    release_resource,
};
use crate::functions::github_store::drop_product_feeds;
use crate::functions::js::{js_len, js_number, js_number_text, js_slice, js_trim, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::{ActionCtx, Ctx};

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}

/// TS: whatChanged.ts:69-71 MAX_PRODUCTS: a project links at most this many products.
pub(crate) const MAX_PRODUCTS: usize = 20;
const TOO_MANY: &str = "A project can link at most 20 products. Unlink one first.";
/// TS: whatChanged.ts:122
pub(crate) const MANAGE: &str = "Only an owner or admin can link a product";
/// TS: whatChanged.ts:142-148: how long one change may hold the project's links, what it must have
/// left of that to ask what changed? to change something, and what another change hears meanwhile.
const LEASE_MS: f64 = 3.0 * 60_000.0;
const CALLS_MS: f64 = 60_000.0;
const BUSY: &str = "Another change to this project\u{2019}s products is still going. Try again in a minute.";
/// TS: lib/provision.ts:297-298 PROVISION_MESSAGES.notRevoked
const NOT_REVOKED: &str = "The link is removed, but its token could not be revoked. Open what changed?, go to Agents and revoke it there, or it stays valid.";

// TS: whatChanged.ts:62-66 mustManage: an agent in a run hears that a run cannot decide, not that
// its device's owner may not.
pub(crate) fn must_manage(ctx: &Ctx, r: &Read, rights: &Rights, refused: &str) -> AppResult<()> {
    if rights.can_manage {
        return Ok(());
    }
    if str_of(rights.member.get(), "kind") != "human" {
        decider_for(ctx, r, rights.member.get(), Decision::Decide)?;
    }
    Err(fail("forbidden", refused))
}

// TS: whatChanged.ts:118-121 authority
pub(super) fn authority(ctx: &ActionCtx, project_id: &str, by: Option<&Caller>) -> AppResult<Rights> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, by)?;
        rights(ctx, r, project_id, me.as_ref())
    })
}

// TS: whatChanged.ts:123-132 managing: the rights of whoever the action runs for, refused unless they
// may manage the project's links. An agent's refusal is asked again strictly, so a run hears that it
// cannot decide.
pub(super) fn managing(ctx: &ActionCtx, project_id: &str, by: Option<&Caller>) -> AppResult<Rights> {
    let r = authority(ctx, project_id, by)?;
    if !r.can_manage {
        if let Some(by) = by {
            decides(ctx, by)?;
        }
        return Err(fail("forbidden", MANAGE));
    }
    Ok(r)
}

// TS: whatChanged.ts:134-141 decides
fn decides(ctx: &ActionCtx, by: &Caller) -> AppResult<()> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, Some(by))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("a caller with no agent")))?;
        decider_for(ctx, r, &me, Decision::Decide).map(|_| ())
    })
}

/// `whatChangedLease.until`, where it is a number.
fn until(lease: Option<&Value>) -> Option<f64> {
    lease.and_then(|l| l.get("until")).and_then(Value::as_f64)
}

/// `l.productId === productId`, where an absent product is `undefined`.
fn is_product(link: &Value, product_id: Option<&str>) -> bool {
    match product_id {
        Some(p) => link.get("productId").and_then(Value::as_str) == Some(p),
        None => link.get("productId").is_none(),
    }
}

// TS: schema.ts:147-158 whatChangedLink, as claim's returns validator (whatChanged.ts:156) checks the
// links it hands back.
fn check_links(links: &[Value], shared: bool) -> AppResult<()> {
    const REQUIRED: [&str; 3] = ["origin", "productId", "credential"];
    const OPTIONAL: [&str; 5] = ["tokenId", "workspaceId", "name", "slug", "change"];
    let valid = |link: &Value| {
        link.as_object().is_some_and(|l| {
            REQUIRED.iter().all(|k| (shared && *k == "credential") || l.get(*k).is_some_and(Value::is_string))
                && l.iter()
                    .all(|(k, v)| REQUIRED.contains(&k.as_str()) || (OPTIONAL.contains(&k.as_str()) && v.is_string()))
        })
    };
    if links.iter().all(valid) {
        Ok(())
    } else {
        Err(AppError::Internal(anyhow::anyhow!("a saved what changed? link does not match whatChangedLink")))
    }
}

fn shared_lease_key(project: &str) -> String {
    format!("whatChanged:lease:{project}")
}

fn current_lease(r: &Read, project: &Doc) -> AppResult<Option<Value>> {
    let local: Option<String> = r
        .conn()
        .query_row("select value from meta where key = ?1", [shared_lease_key(str_of(project, "_id"))], |row| {
            row.get(0)
        })
        .optional()
        .map_err(anyhow::Error::from)?;
    if let Some(local) = local {
        return Ok(Some(serde_json::from_str(&local).map_err(anyhow::Error::from)?));
    }
    Ok(project.get("whatChangedLease").cloned())
}

/// The receipt shares the transaction that edits the link.
pub(crate) enum LinkOperation<'a> {
    Signed { pin: AuthorityPin, command: Command<'a> },
    Local { key: String, intent: [u8; 32] },
}

impl LinkOperation<'_> {
    pub(super) fn replay(&self, read: &Read) -> AppResult<Option<Value>> {
        match self {
            Self::Signed { pin, command } => Ok(read
                .authority_receipt(pin.workspace, command)
                .map_err(link_receipt_error)?
                .map(|receipt| receipt.reply.result)),
            Self::Local { key, intent } => {
                let saved: Option<String> = read
                    .conn()
                    .query_row("select value from meta where key = ?1", [key], |row| row.get(0))
                    .optional()
                    .map_err(anyhow::Error::from)?;
                let Some(saved) = saved else { return Ok(None) };
                let (prior, reply): ([u8; 32], Value) = serde_json::from_str(&saved)?;
                if intent != &prior {
                    return Err(bad("This operation id was already used for a different change."));
                }
                Ok(Some(reply))
            }
        }
    }

    fn finish(&self, w: &Write, effect: impl FnOnce(&Write) -> AppResult<Value>) -> AppResult<Value> {
        match self {
            Self::Signed { pin, command } => {
                Ok(w.execute_authority(*pin, command, |w, _| Ok(effect(w)?)).map_err(link_receipt_error)?.reply.result)
            }
            Self::Local { key, intent } => {
                if let Some(reply) = self.replay(w)? {
                    return Ok(reply);
                }
                let reply = effect(w)?;
                let saved = serde_json::to_string(&(intent, &reply))?;
                w.conn()
                    .execute("insert into meta (key, value) values (?1, ?2)", (key, saved))
                    .map_err(anyhow::Error::from)?;
                Ok(reply)
            }
        }
    }
}

fn link_receipt_error(error: anyhow::Error) -> AppError {
    match error.downcast_ref::<Refusal>() {
        Some(Refusal::RequestConflict) => bad("This operation id was already used for a different change."),
        Some(Refusal::Unavailable) => fail("unavailable", "This change needs the workspace authority"),
        _ => crate::rpc::app_error(error),
    }
}

enum Claim {
    Held(Vec<Value>),
    Replayed(Value),
}

// TS: whatChanged.ts:154-167 claim: starts a change to the project's links. One goes at a time per
// project, and a product being added is counted before what changed? is asked to make it.
fn claim(
    ctx: &ActionCtx,
    project_id: &str,
    lease: &str,
    adds: bool,
    product_id: Option<&str>,
    by: Option<&Caller>,
    operation: Option<&LinkOperation<'_>>,
) -> AppResult<Claim> {
    ctx.mutation(|ctx, w| {
        let me = agent_member(ctx, w, by)?;
        let r = rights(ctx, w, project_id, me.as_ref())?;
        must_manage(ctx, w, &r, MANAGE)?;
        if let Some(operation) = operation {
            if let Some(reply) = operation.replay(w)? {
                return Ok(Claim::Replayed(reply));
            }
        }
        let now = now_ms();
        let held = current_lease(w, &r.project)?;
        let held = held.as_ref();
        if truthy(held) && until(held).is_some_and(|u| u > now) {
            return Err(fail("conflict", BUSY));
        }
        let links = links_of(&r.project).to_vec();
        if adds && links.len() >= MAX_PRODUCTS && !links.iter().any(|l| is_product(l, product_id)) {
            return Err(bad(TOO_MANY));
        }
        let pin = release_authority(w, str_of(&r.project, "workspaceId"))?;
        if pin.is_some() {
            if let Some(expired) = held.filter(|held| held.get("fence").is_some()).and_then(|held| held["id"].as_str()) {
                release(w, project_id, expired)?;
            }
        }
        check_links(&links, pin.is_some())?;
        let mut lease = json!({ "id": lease, "until": js_number(now + LEASE_MS) });
        if let Some(p) = product_id {
            lease["productId"] = json!(p);
        }
        if let Some(pin) = pin {
            let resource = release_resource(project_id);
            let generation = w.authority_reservation(pin.workspace, &resource)?.map_or(0, |r| r.fence.generation);
            release_authority_step(
                w,
                pin,
                &resource,
                lease["id"].as_str().expect("lease ID"),
                Action::Reserve { expected_generation: generation },
                |w, reservation| {
                    let mut row = lease.clone();
                    row["fence"] = json!(reservation.expect("reserved project").fence);
                    w.conn().execute(
                        "insert into meta (key,value) values (?1,?2) on conflict(key) do update set value = excluded.value",
                        (shared_lease_key(project_id), row.to_string()),
                    ).map_err(anyhow::Error::from)?;
                    Ok(Value::Null)
                },
            )?;
        } else {
            w.patch(Table::Projects, project_id, fields(json!({ "whatChangedLease": lease })))?;
        }
        Ok(Claim::Held(links))
    })
}

// TS: whatChanged.ts:172-182 proceed: checked just before what changed? is asked to make or revoke a
// token. The person must still manage the project, and the lease must still be theirs with time for
// what comes next.
pub(super) fn proceed(ctx: &ActionCtx, project_id: &str, lease: &str, by: Option<&Caller>) -> AppResult<()> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, by)?;
        let rights = rights(ctx, r, project_id, me.as_ref())?;
        must_manage(ctx, r, &rights, MANAGE)?;
        let held = current_lease(r, &rights.project)?;
        let held = held.as_ref();
        let ours = held.and_then(|h| h.get("id")).and_then(Value::as_str) == Some(lease);
        if !ours || until(held).is_some_and(|u| u < now_ms() + CALLS_MS) {
            return Err(fail("conflict", BUSY));
        }
        Ok(())
    })
}

// TS: whatChanged.ts:183-191 release
pub(crate) fn release(w: &Write, project_id: &str, lease: &str) -> AppResult<()> {
    let project = w.get(Table::Projects, project_id)?;
    let Some(project) = project else { return Ok(()) };
    let held = current_lease(w, &project)?;
    let held = held.as_ref();
    if held.and_then(|l| l["id"].as_str()) == Some(lease) {
        if let Some(fence) = held.and_then(|l| l.get("fence")) {
            let pin = release_authority_for_finish(w, str_of(&project, "workspaceId"))?
                .ok_or_else(|| fail("unavailable", "This change needs the workspace authority"))?;
            let fence: Fence = serde_json::from_value(fence.clone()).map_err(anyhow::Error::from)?;
            release_authority_step(
                w,
                pin,
                &release_resource(project_id),
                lease,
                Action::CancelUnstarted(fence),
                |w, _| {
                    w.conn()
                        .execute("delete from meta where key = ?1", [shared_lease_key(project_id)])
                        .map_err(anyhow::Error::from)?;
                    Ok(Value::Null)
                },
            )?;
        } else {
            w.patch(Table::Projects, project_id, fields(json!({ "whatChangedLease": null })))?;
        }
    }
    Ok(())
}

// TS: whatChanged.ts:194-207 leased: runs one change to the project's links under its lease, and
// gives the lease back. The change's own answer or error is what the caller hears: a lease that
// could not be given back runs out instead.
fn leased(
    ctx: &ActionCtx,
    project_id: &str,
    adds: bool,
    product_id: Option<&str>,
    by: Option<&Caller>,
    operation: Option<&LinkOperation<'_>>,
    change: impl FnOnce(Vec<Value>, &str) -> AppResult<Value>,
) -> AppResult<Value> {
    let lease = random_uuid();
    let links = match claim(ctx, project_id, &lease, adds, product_id, by, operation)? {
        Claim::Held(links) => links,
        Claim::Replayed(reply) => return Ok(reply),
    };
    let out = change(links, &lease);
    if operation.is_none() || out.is_err() {
        if let Err(e) = ctx.write(|w| release(w, project_id, &lease)) {
            tracing::error!("[whatChanged] lease: {e:#}");
        }
    }
    out
}

/// One write to a project's links, for the change holding `lease` (TS `save`'s arguments).
pub(crate) struct Save<'a> {
    pub project_id: &'a str,
    pub lease: &'a str,
    /// What changed? has already made or revoked a token for this save.
    pub changed_there: bool,
    pub put: Option<Value>,
    pub drop: Option<&'a str>,
    /// The enable whose token `put` holds, settled in the same write (KOB-119).
    pub settles: Option<&'a str>,
}

// TS: whatChanged.ts:214-243 save: puts one link in (in place of the one for the same product, so
// the switcher keeps its order), takes one out, or both. A change whose lease ran out and was taken
// by another saves nothing. Unless what changed? already made or revoked a token for it, the
// person's rights are checked again here, in the write.
#[cfg(test)]
pub(crate) fn save(ctx: &ActionCtx, s: Save, by: Option<&Caller>) -> AppResult<()> {
    save_reply(ctx, s, by, None, Value::Null).map(drop)
}

fn save_reply(
    ctx: &ActionCtx,
    s: Save,
    by: Option<&Caller>,
    operation: Option<&LinkOperation<'_>>,
    reply: Value,
) -> AppResult<Value> {
    ctx.mutation(|ctx, w| {
        if let Some(operation) = operation {
            let project = s.project_id;
            let lease = s.lease;
            return operation.finish(w, |w| {
                save_in_write(ctx, w, s, by)?;
                release(w, project, lease)?;
                Ok(reply)
            });
        }
        save_in_write(ctx, w, s, by)?;
        Ok(reply)
    })
}

fn save_in_write(ctx: &Ctx, w: &Write, s: Save, by: Option<&Caller>) -> AppResult<()> {
    let r = if s.changed_there {
        None
    } else {
        let me = agent_member(ctx, w, by)?;
        Some(rights(ctx, w, s.project_id, me.as_ref())?)
    };
    if let Some(r) = &r {
        must_manage(ctx, w, r, MANAGE)?;
    }
    // A project being deleted takes no link, so a token made for it is revoked.
    let project = match r {
        Some(r) => r.project,
        None => live_project(w, s.project_id)?.ok_or_else(|| fail("not_found", "No such project"))?,
    };
    let held = current_lease(w, &project)?;
    let held = held.as_ref();
    let ours = held.and_then(|h| h.get("id")).and_then(Value::as_str) == Some(s.lease);
    if !ours || until(held).is_some_and(|u| u <= now_ms()) {
        return Err(fail("conflict", BUSY));
    }
    let pin = release_authority(w, str_of(&project, "workspaceId"))?;
    if let Some(pin) = pin {
        let active = w.authority_reservation(pin.workspace, &release_resource(s.project_id))?;
        let fence = held.and_then(|l| l.get("fence"));
        if active.is_none_or(|r| {
            r.phase != krnl_store::sync_authority_store::Phase::Reserved || fence != Some(&json!(r.fence))
        }) {
            return Err(fail("conflict", BUSY));
        }
    }
    let mut links: Vec<Value> = links_of(&project).iter().filter(|l| !is_product(l, s.drop)).cloned().collect();
    if let Some(mut saved) = s.put {
        saved["change"] = json!(s.lease);
        if pin.is_some() {
            store_release_credential(w, s.project_id, &mut saved)?;
        }
        let same = |l: &Value| l.get("productId") == saved.get("productId");
        match links.iter().position(same) {
            Some(_) => links = links.iter().map(|l| if same(l) { saved.clone() } else { l.clone() }).collect(),
            None => links.push(saved),
        }
    }
    if links.len() > MAX_PRODUCTS {
        return Err(bad(TOO_MANY));
    }
    if pin.is_some() {
        for link in &mut links {
            store_release_credential(w, s.project_id, link)?;
        }
    }
    let mut change = fields(json!({ "whatChanged": if links.is_empty() { Value::Null } else { json!(links) } }));
    if let Some(settles) = s.settles {
        let open: Vec<Value> = project
            .get("whatChangedOpen")
            .and_then(Value::as_array)
            .map(|o| o.iter().filter(|o| o.get("id").and_then(Value::as_str) != Some(settles)).cloned().collect())
            .unwrap_or_default();
        change.insert("whatChangedOpen".into(), if open.is_empty() { Value::Null } else { json!(open) });
    }
    w.patch(Table::Projects, s.project_id, change)?;
    if let Some(drop) = s.drop.filter(|d| !links.iter().any(|l| is_product(l, Some(d)))) {
        if pin.is_some() {
            w.conn()
                .execute(
                    "delete from productCredentials where integration = 'releases' and ownerId = ?1 and productId = ?2",
                    (s.project_id, drop),
                )
                .map_err(anyhow::Error::from)?;
            let feeds = krnl_store::Index::get(Table::ReleaseFeeds, "by_projectId_and_productId")?
                .eq("projectId", s.project_id)
                .eq("productId", drop);
            let feeds = crate::functions::github_store::take(w, &feeds, krnl_store::Order::Asc, usize::MAX)?;
            for feed in feeds {
                drop_release_feed_at_authority(w, &feed)?;
            }
        } else {
            drop_product_feeds(w, s.project_id, drop)?;
        }
    }
    Ok(())
}

fn seal_release_local(r: &Read, token: &str, project: &str) -> AppResult<String> {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use base64::prelude::{Engine, BASE64_STANDARD};
    use rand::RngCore;
    let secret: [u8; 32] = r
        .conn()
        .query_row("select secret from productSealingKey where singleton = 1", [], |row| row.get(0))
        .map_err(anyhow::Error::from)?;
    let cipher = aes_gcm::Aes256Gcm::new((&secret).into());
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let sealed = cipher
        .encrypt((&nonce).into(), Payload { msg: token.as_bytes(), aad: project.as_bytes() })
        .map_err(|_| AppError::Internal(anyhow::anyhow!("sealing a what changed? token failed")))?;
    let (body, tag) = sealed.split_at(sealed.len() - 16);
    Ok(format!("local:{}", [&nonce[..], tag, body].map(|part| BASE64_STANDARD.encode(part)).join(".")))
}

fn store_release_credential(w: &Write, project: &str, link: &mut Value) -> AppResult<()> {
    let Some(link) = link.as_object_mut() else { return Ok(()) };
    let credential = link.remove("credential");
    let token_id = link.remove("tokenId");
    if let Some(credential) = credential.as_ref().and_then(Value::as_str) {
        w.conn()
            .execute(
                "insert into productCredentials values ('releases', ?1, ?2, ?3, ?4, ?5, ?6)
             on conflict(integration, ownerId, productId, origin) do update set
               credential = excluded.credential, tokenId = excluded.tokenId, legacy = excluded.legacy",
                (
                    project,
                    str_of(link, "productId"),
                    str_of(link, "origin"),
                    credential,
                    token_id.as_ref().and_then(Value::as_str),
                    i64::from(!credential.starts_with("local:")),
                ),
            )
            .map_err(anyhow::Error::from)?;
    }
    Ok(())
}

fn read_release_credential(r: &Read, project: &str, link: &Value) -> AppResult<String> {
    if let Some(credential) = link.get("credential").and_then(Value::as_str) {
        return Ok(credential.to_owned());
    }
    let sealed = r
        .conn()
        .query_row(
            "select credential from productCredentials where integration = 'releases'
         and ownerId = ?1 and productId = ?2 and origin = ?3",
            (project, link["productId"].as_str(), link["origin"].as_str()),
            |row| row.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    sealed.ok_or_else(|| fail("not_configured", "Configure this what changed? link on this device"))
}

// TS: whatChanged.ts:246-257 named: keeps a link's name and address as what changed? last gave them.
// A link that has gone since is left gone.
fn named(w: &Write, project_id: &str, product_id: &str, name: &str, slug: &str) -> AppResult<()> {
    let Some(project) = w.get(Table::Projects, project_id)? else { return Ok(()) };
    if w.sync_capture_device_v2()?.is_some() {
        // A command response may have come from a replica or from an older
        // link incarnation. Shared metadata changes through the link writer.
        return Ok(());
    }
    let links = links_of(&project);
    let ours = |l: &Value| l.get("productId").and_then(Value::as_str) == Some(product_id);
    let stale = |l: &Value| {
        l.get("name").and_then(Value::as_str) != Some(name) || l.get("slug").and_then(Value::as_str) != Some(slug)
    };
    if !links.iter().any(|l| ours(l) && stale(l)) {
        return Ok(());
    }
    let renamed: Vec<Value> = links
        .iter()
        .map(|l| {
            let mut l = l.clone();
            if ours(&l) {
                l["name"] = json!(name);
                l["slug"] = json!(slug);
            }
            l
        })
        .collect();
    w.patch(Table::Projects, project_id, fields(json!({ "whatChanged": renamed })))?;
    Ok(())
}

// TS: whatChanged.ts:80-89 linkFor: the link a request names. One that names none means the only one,
// and is refused when there are several, so it never reaches a product nobody chose.
pub(super) fn link_for<'a>(links: &'a [Value], product_id: Option<&str>) -> AppResult<&'a Value> {
    let Some(product_id) = product_id else {
        if links.len() > 1 {
            return Err(bad("Choose which product first"));
        }
        return links.first().filter(|l| truthy(Some(l))).ok_or_else(|| bad("Link a product first"));
    };
    links
        .iter()
        .find(|l| is_product(l, Some(product_id)))
        .ok_or_else(|| fail("not_found", "That product is not linked to this project"))
}

/// TS: lib/provision.ts:31 SLUG, `/^[a-z0-9][a-z0-9-]{1,70}$/`.
fn is_slug(s: &str) -> bool {
    let b = s.as_bytes();
    (2..=71).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b[1..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `replace(/\s+/g, ' ')`: each run of JavaScript whitespace as one space.
fn one_line(s: &str) -> String {
    let space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if !space(c) {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space(c);
    }
    out
}

// TS: whatChanged.ts:563-570 fit: as much of `value` as fits in `units` UTF-16 units, never half of an
// emoji, trimmed.
fn fit(value: &str, units: usize) -> String {
    js_trim(js_slice(value, units)).to_owned()
}

/// `value.replace(/\s+/g, ' ').trim()`, then `fit(.., 200)`.
fn tidy(value: &str) -> String {
    fit(js_trim(&one_line(value)), 200)
}

// TS: whatChanged.ts:318-326 nameOf: a product's name and address from what changed?'s answer, when it
// gave them in a shape KRNL OS keeps.
fn name_of(data: Option<&Value>, product_id: &str) -> Option<(String, String)> {
    let products = data.and_then(|d| d.get("products")).and_then(Value::as_array)?;
    let p = products.iter().find(|x| x.get("id").and_then(Value::as_str) == Some(product_id))?;
    let (Some(Value::String(name)), Some(Value::String(slug))) = (p.get("name"), p.get("slug")) else { return None };
    if !is_slug(slug) {
        return None;
    }
    let kept = tidy(name);
    (!kept.is_empty()).then(|| (kept, slug.clone()))
}

/// `${value}`, as a template literal writes it.
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map(js_number_text).unwrap_or_default(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        Value::Array(a) => {
            a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `${row.field}`, which is "undefined" for a field that is not there.
fn js_field(row: &Doc, field: &str) -> String {
    row.get(field).map(js_string).unwrap_or_else(|| "undefined".into())
}

/// `{ id: member._id, name: member.name }`, as JSON.stringify writes it.
fn actor(member: &Doc) -> Value {
    let mut actor = json!({});
    for (to, from) in [("id", "_id"), ("name", "name")] {
        if let Some(v) = member.get(from) {
            actor[to] = v.clone();
        }
    }
    actor
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LinkArgs {
    project_id: String,
    origin: String,
    product_id: String,
    token: String,
}

// TS: whatChanged.ts:327-363 link: a product linked by hand with a scoped token.
pub(super) fn link(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    link_with_operation(ctx, a, None)
}

pub(super) fn link_with_operation(
    ctx: &ActionCtx,
    a: Value,
    operation: Option<&LinkOperation<'_>>,
) -> AppResult<Value> {
    let a: LinkArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let r = managing(ctx, &a.project_id, None)?;
    if js_trim(&a.product_id).is_empty() || js_len(&a.product_id) > 200 || a.token.is_empty() || js_len(&a.token) > 4096
    {
        return Err(bad("Enter a product and its scoped integration credential"));
    }
    let origin = service_origin(ctx.app, &a.origin)?;
    let workspace = str_of(&r.project, "workspaceId").to_owned();
    leased(ctx, &a.project_id, true, Some(&a.product_id), None, operation, |_links, lease| {
        let body = json!({ "command": "workspace.get", "args": { "productId": a.product_id }, "productId": a.product_id,
            "maxRole": "viewer", "actor": actor(r.member.get()) });
        let result = remote(ctx.app, &origin, &a.token, &body)?;
        if result.get("ok") != Some(&Value::Bool(true)) {
            // what changed? answers 401 for a token it does not know or has revoked, and 403 for one made for
            // another product.
            let error = result.get("error");
            let code = error.and_then(|e| e.get("code")).and_then(Value::as_str);
            if code == Some("unauthorized") {
                return Err(fail("token_rejected", TOKEN_REJECTED));
            }
            if code == Some("forbidden") {
                return Err(fail("token_scope", TOKEN_OTHER_PRODUCT));
            }
            let message = error.and_then(|e| e.get("message")).filter(|m| !m.is_null());
            let message = message.map(js_string).unwrap_or_else(|| "no reason given".into());
            return Err(fail("service_error", format!("what changed? could not link this product: {message}")));
        }
        let Some(Value::Array(products)) = result.get("data").and_then(|d| d.get("products")) else {
            return Err(fail("service_unreachable", NOT_WHAT_CHANGED));
        };
        if products.len() > 1 {
            return Err(fail("token_scope", TOKEN_MORE_PRODUCTS));
        }
        if products.len() != 1 {
            return Err(fail("token_scope", TOKEN_OTHER_PRODUCT));
        }
        // `products[0].id`: reading a field of null throws.
        if products[0].is_null() {
            return Err(AppError::Internal(anyhow::anyhow!("what changed? listed a null product")));
        }
        if products[0].get("id").and_then(Value::as_str) != Some(a.product_id.as_str()) {
            return Err(fail("token_scope", TOKEN_OTHER_PRODUCT));
        }
        // Nothing was changed in what changed?, so the person's rights are checked again in the write.
        let credential = ctx.query(|_, r| {
            if r.sync_capture_device_v2()?.is_some() {
                seal_release_local(r, &a.token, &a.project_id)
            } else {
                seal(ctx.app, &workspace, &a.token, &a.project_id)
            }
        })?;
        let mut put = json!({ "origin": origin, "productId": a.product_id, "credential": credential });
        if let Some((name, slug)) = name_of(result.get("data"), &a.product_id) {
            put["name"] = json!(name);
            put["slug"] = json!(slug);
        }
        let s =
            Save { project_id: &a.project_id, lease, changed_there: false, put: Some(put), drop: None, settles: None };
        save_reply(ctx, s, None, operation, Value::Null)
    })
}

/// TS: whatChanged.ts:399-401 openSession, to its first check. lib/provision.ts `provisioning()` is
/// null on the desktop (D4), so Enable releases is not set up here and nothing after it runs.
pub(super) fn not_set_up() -> AppError {
    fail("not_configured", "Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

// TS: whatChanged.ts:513-523 products
pub(super) fn products(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: ProjectArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    products_for(ctx, &a.project_id, None)
}

// TS: whatChanged.ts:526-541 productsFor, to openSession (D4).
pub(super) fn products_for(ctx: &ActionCtx, project_id: &str, by: Option<&Caller>) -> AppResult<Value> {
    managing(ctx, project_id, by)?;
    Err(not_set_up())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EnableArgs {
    pub project_id: String,
    pub workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub product_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub slug: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub name: Option<String>,
    /// Read by knownZone, whose answer is first used after openSession (D4, R5).
    #[allow(dead_code)]
    #[serde(default, deserialize_with = "optional")]
    pub timezone: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub operation_id: Option<String>,
}

// TS: whatChanged.ts:572-585 enable
pub(super) fn enable(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: EnableArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    enable_for(ctx, &a, None)
}

// TS: whatChanged.ts:590-606 enableFor, to openSession (D4): rights, then the arguments, then the
// encryption key, then the lease.
pub(super) fn enable_for(ctx: &ActionCtx, a: &EnableArgs, by: Option<&Caller>) -> AppResult<Value> {
    let r = managing(ctx, &a.project_id, by)?;
    let blank_or_long = |s: &str| js_trim(s).is_empty() || js_len(s) > 200;
    if blank_or_long(&a.workspace_id) || a.product_id.as_deref().is_some_and(blank_or_long) {
        return Err(bad("Choose a what changed? workspace and product"));
    }
    if a.slug.as_deref().is_some_and(|s| !is_slug(s)) {
        return Err(bad(
            "An address is 2 to 71 lowercase letters, numbers and hyphens, and starts with a letter or number",
        ));
    }
    if tidy(str_of(&r.project, "name")).is_empty() {
        return Err(bad("Name the project first"));
    }
    if a.name.as_deref().is_some_and(|n| tidy(n).is_empty()) {
        return Err(bad("Name the product"));
    }
    attempts::validate_operation_id(a.operation_id.as_deref())?;
    // knownZone (:602) refuses nothing, and the zone is first read after openSession.
    // A token that cannot be stored must not be made: the encryption key is checked before anything is sent.
    seal(ctx.app, str_of(&r.project, "workspaceId"), "check", &a.project_id)?;
    leased(ctx, &a.project_id, true, a.product_id.as_deref(), by, None, |_links, _lease| Err(not_set_up()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnlinkArgs {
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    product_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    operation_id: Option<String>,
}

// TS: whatChanged.ts:673-677 unlink
pub(super) fn unlink(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    unlink_with_operation(ctx, a, None)
}

pub(super) fn unlink_with_operation(
    ctx: &ActionCtx,
    a: Value,
    operation: Option<&LinkOperation<'_>>,
) -> AppResult<Value> {
    let a: UnlinkArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    attempts::validate_operation_id(a.operation_id.as_deref())?;
    let local = match (operation, a.operation_id) {
        (None, Some(id)) => {
            let rights = managing(ctx, &a.project_id, None)?;
            let owner = str_of(rights.member.get(), "_id");
            let key = hex::encode(authority_digest((owner, id))?);
            Some(LinkOperation::Local {
                key: format!("release-unlink-reply/1:{key}"),
                intent: authority_digest((&a.project_id, &a.product_id))?,
            })
        }
        _ => None,
    };
    unlink_project(ctx, &a.project_id, a.product_id.as_deref(), None, operation.or(local.as_ref()))
}

// TS: whatChanged.ts:680-697 unlinkFor: unlinks one product. The project's other products keep theirs.
pub(super) fn unlink_for(
    ctx: &ActionCtx,
    project_id: &str,
    product_id: Option<&str>,
    by: Option<&Caller>,
) -> AppResult<Value> {
    unlink_project(ctx, project_id, product_id, by, None)
}

fn unlink_project(
    ctx: &ActionCtx,
    project_id: &str,
    product_id: Option<&str>,
    by: Option<&Caller>,
    operation: Option<&LinkOperation<'_>>,
) -> AppResult<Value> {
    let r = managing(ctx, project_id, by)?;
    let nothing = || json!({ "revoked": false, "notice": null });
    if operation.is_none() && links_of(&r.project).is_empty() {
        return Ok(nothing());
    }
    leased(ctx, project_id, false, None, by, operation, |links, lease| {
        if links.is_empty() {
            if let Some(operation) = operation {
                return ctx.mutation(|_, w| {
                    operation.finish(w, |w| {
                        release(w, project_id, lease)?;
                        Ok(nothing())
                    })
                });
            }
            return Ok(nothing());
        }
        let link = link_for(&links, product_id)?;
        // tryOpen (:688) gives no session: openSession refuses first that Enable releases is not set up here
        // (D4), and tryOpen keeps that to itself.
        proceed(ctx, project_id, lease, by)?;
        // revokeLinkToken (:432-433) with no session keeps the token: `kept`. So nothing was revoked, and the
        // person's rights are checked again in the write.
        let drop = link.get("productId").and_then(Value::as_str);
        let save = Save { project_id, lease, changed_there: false, put: None, drop, settles: None };
        save_reply(ctx, save, by, operation, json!({ "revoked": false, "notice": NOT_REVOKED }))
    })
}

// TS: whatChanged.ts:698-718 dispatch: the one way a command reaches a linked product: live project
// rights, the product it names (bound into the arguments) and that product's sealed credential.
pub(super) fn dispatch(
    ctx: &ActionCtx,
    project_id: &str,
    product_id: Option<&str>,
    command: &str,
    a: &Value,
    by: Option<&Caller>,
    operation: Option<Operation>,
) -> AppResult<Value> {
    let r = authority(ctx, project_id, by)?;
    let link = link_for(links_of(&r.project), product_id)?.clone();
    if !permitted(command, r.role) {
        return Err(fail("forbidden", "This operation is not available with your current project access"));
    }
    let Value::Object(given) = a else { return Err(bad("Invalid command arguments")) };
    if js_len(&krnl_mcp::js_text(a)) > 1_000_000 {
        return Err(bad("Invalid command arguments"));
    }
    let origin = link.get("origin").and_then(Value::as_str).unwrap_or_default();
    let credential = ctx.query(|_, r| read_release_credential(r, project_id, &link))?;
    let token = unseal(ctx.app, str_of(&r.project, "workspaceId"), &credential, project_id)?;
    let linked = link.get("productId").and_then(Value::as_str).unwrap_or_default();
    let body = json!({ "command": command, "args": bound_args(given, linked)?, "productId": linked,
        "maxRole": r.role, "actor": actor(r.member.get()) });
    let result = if let Some(operation) = operation {
        let attempt = match operation.begin(ctx, project_id, command, by, &r)? {
            Start::Replay(reply) => return Ok(reply),
            Start::Send(attempt) => attempt,
        };
        let reply = remote_with_attempt(ctx.app, origin, &token, &body, true).map_err(|_| attempts::unknown())?;
        attempt.finish(ctx, reply).map_err(|e| {
            tracing::warn!("[whatChanged] could not settle provider command: {e}");
            attempts::unknown()
        })?
    } else {
        remote(ctx.app, origin, &token, &body)?
    };
    let called = (command == "workspace.get" && result.get("ok") == Some(&Value::Bool(true)))
        .then(|| name_of(result.get("data"), linked))
        .flatten();
    if let Some((name, slug)) = called {
        let kept = |k: &str| link.get(k).and_then(Value::as_str);
        if kept("name") != Some(name.as_str()) || kept("slug") != Some(slug.as_str()) {
            // Only the switcher reads it, so a name that could not be kept never fails the read.
            if let Err(e) = ctx.write(|w| named(w, project_id, linked, &name, &slug)) {
                tracing::error!("[whatChanged] name: {e:#}");
            }
        }
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommandArgs {
    #[serde(default, deserialize_with = "optional")]
    operation_id: Option<String>,
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    product_id: Option<String>,
    command: String,
    args: Value,
}

// TS: whatChanged.ts:719-727 command
pub(super) fn command(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: CommandArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    if let Value::Object(given) = &a.args {
        if carries_krnl_source(&a.command, given) {
            return Err(bad("Use Capture completed issues for KRNL OS issues, so the server checks them first"));
        }
    }
    let operation = if attempts::read_only(&a.command) {
        None
    } else {
        Some(Operation::new(a.operation_id, (&a.project_id, &a.product_id, &a.command, &a.args))?)
    };
    dispatch(ctx, &a.project_id, a.product_id.as_deref(), &a.command, &a.args, None, operation)
}

// TS: whatChanged.ts:729-750 issueCapture: the issue read again at capture time, folder visibility
// included. Never the browser's copy.
pub(super) fn issue_capture(
    ctx: &ActionCtx,
    project_id: &str,
    issue_id: &str,
    by: Option<&Caller>,
) -> AppResult<Value> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, by)?;
        let rights = rights(ctx, r, project_id, me.as_ref())?;
        if rights.role == "viewer" {
            return Err(fail("forbidden", "You need edit access to capture an issue"));
        }
        let issue = r.get(Table::Issues, issue_id)?;
        let seen = match &issue {
            Some(i) if str_of(i, "projectId") == project_id => {
                access(ctx, r, rights.member.get()).can(&Place::of(i), Feature::Issues, Level::View)?
            }
            _ => false,
        };
        let Some(issue) = issue.filter(|_| seen) else {
            return Err(fail("not_found", "No such issue in this project"));
        };
        if str_of(&issue, "status") != "done" {
            return Err(bad("Complete the issue before capturing it"));
        }
        let key = format!("{}-{}", js_field(&rights.project, "key"), js_field(&issue, "number"));
        let Some(origin) = ctx.app.outbound.env("ATLAS_PUBLIC_URL").filter(|o| !o.is_empty()) else {
            return Err(bad("Set the KRNL OS public URL before capturing issue sources"));
        };
        let path = format!("/w/{}/p/{project_id}/issues/{issue_id}", str_of(&rights.project, "workspaceId"));
        let url = Url::parse(&origin).and_then(|o| o.join(&path)).map_err(|e| AppError::Internal(e.into()))?;
        let body = match issue.get("description") {
            None | Some(Value::Null) => json!(""),
            Some(d) => d.clone(),
        };
        Ok(json!({ "title": issue.get("title"), "body": body, "kind": "improvement",
            "sources": [{ "type": "krnl", "id": format!("issue:{issue_id}"), "url": url.as_str(), "label": key }] }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CaptureArgs {
    #[serde(default, deserialize_with = "optional")]
    operation_id: Option<String>,
    project_id: String,
    issue_id: String,
    #[serde(default, deserialize_with = "optional")]
    product_id: Option<String>,
}

// TS: whatChanged.ts:752-760 captureIssue: the same dispatcher as every other command, with the source
// built here. Capture never approves or publishes.
pub(super) fn capture_issue(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: CaptureArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    let entry = issue_capture(ctx, &a.project_id, &a.issue_id, None)?;
    let operation = Operation::new(a.operation_id, (&a.project_id, &a.product_id, "captureIssue", &a.issue_id))?;
    dispatch(ctx, &a.project_id, a.product_id.as_deref(), "entry.create", &entry, None, Some(operation))
}

#[cfg(test)]
#[test]
fn concurrent_unlinks_remove_the_shared_link_once() {
    use crate::functions::{delete_forever::test_activate_release_authority, world::World};
    let world = World::new("release-link-unlink");
    world.app.store.write(|w| test_activate_release_authority(w, &world.ws, true)).unwrap();
    let project = world.put(
        Table::Projects,
        json!({
            "workspaceId":world.ws,"name":"Release","key":"REL","status":"active","order":0,
            "whatChanged":[{"productId":"p","origin":"https://changes.example.test"}]
        }),
    );
    let unlink = || world.call(&world.owner, "whatChanged:unlink", json!({"projectId":project,"productId":"p"}));
    let (a, b) = std::thread::scope(|scope| {
        let a = scope.spawn(unlink);
        let b = unlink();
        (a.join().unwrap(), b)
    });
    assert_eq!([a, b].iter().filter(|result| result.as_ref().is_ok_and(|v| v["notice"].is_string())).count(), 1);
    world
        .app
        .store
        .read(|r| {
            assert!(links_of(&r.get(Table::Projects, &project)?.unwrap()).is_empty());
            Ok(())
        })
        .unwrap();
}
