//! The Docs page's actions (TS: hub/convex/whatsTrue.ts:42-512): who may change a project's link, one
//! change at a time under a lease on the project, Enable docs, linking with a token, unlinking, and the
//! overview read with the project's token.
//!
//! The desktop stores manually configured credentials locally. Provisioning stays off (D4).

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::js::is_js_space;
use krnl_docs::pm::model::js_string;
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::lib::{self, messages, Answer};
use super::{app_url, link_of, link_text, links};
use crate::access::{access, is_admin, live_project, require_member, Level};
use crate::functions::args::{args, id_arg, optional};
use crate::functions::database_relations::random_uuid;
use crate::functions::js::{js_len, js_number, js_slice, js_trim, to_iso_string, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::{ActionCtx, Ctx};
use crate::App;

// TS: whatsTrue.ts:42
const MANAGE: &str = "Only an owner or admin can link docs";
// TS: whatsTrue.ts:89-93. Longer than the calls a change makes, so it runs out only for a change whose
// function was stopped.
const LEASE_MS: f64 = 3.0 * 60_000.0;
const CALLS_MS: f64 = 60_000.0;
const BUSY: &str = "Another change to this project’s docs link is still going. Try again in a minute.";
const LINKED: &str = "This project already has docs linked. Unlink them first.";

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// TS: whatsTrue.ts:50-58 rights. A person who can see the project's knowledge. Agents use the docs tools,
/// never a person's page.
pub(super) struct Rights {
    pub(super) project: Doc,
    pub(super) member: Doc,
    pub(super) can_manage: bool,
    pub(super) link: Option<Doc>,
}

pub(super) fn rights(ctx: &Ctx, r: &Read, project_id: &str) -> AppResult<Rights> {
    let project = live_project(r, project_id)?.ok_or_else(|| fail("not_found", "No such project"))?;
    let workspace = str_of(&project, "workspaceId");
    let member = require_member(ctx, r, workspace)?;
    if str_of(&member, "kind") != "human" {
        return Err(fail("forbidden", "Use a human session"));
    }
    if access(ctx, r, &member).perms(Some(project_id))?.docs < Level::View {
        return Err(fail("forbidden", "You need access to knowledge in this project"));
    }
    Ok(Rights { can_manage: is_admin(&member), link: link_of(r, workspace, project_id)?, project, member })
}

/* ---- one change to the link at a time (as whatChanged.ts) ---- */

/// A project's `whatsTrueLease` (schema.ts:434, `{ id, until }`), when it has one.
fn lease_of(project: &Doc) -> Option<(&str, f64)> {
    let lease = project.get("whatsTrueLease")?;
    Some((lease.get("id")?.as_str()?, lease.get("until")?.as_f64()?))
}

/// TS: whatsTrue.ts:97 claim's returns, :108 Held: the link a change found. The rest of what claim returns
/// (origin, tokenId, remoteWorkspaceId) is read only to revoke a token, which needs a session the desktop
/// never opens (D4); it is checked as the returns validator checks it. A link an import brought has no
/// credential (D6), which that validator would refuse.
pub(super) struct Held {
    id: String,
    product_id: String,
}

fn held(link: &Doc) -> AppResult<Held> {
    let invalid = || AppError::Internal(anyhow::anyhow!("Invalid product docs link"));
    let optional_text = |field: &str| link.get(field).is_none_or(Value::is_string);
    if !(link.get("origin").is_some_and(Value::is_string)
        && optional_text("credential")
        && optional_text("tokenId")
        && optional_text("remoteWorkspaceId"))
    {
        return Err(invalid());
    }
    Ok(Held {
        id: str_of(link, "_id").to_owned(),
        product_id: link.get("productId").and_then(Value::as_str).ok_or_else(invalid)?.to_owned(),
    })
}

// TS: whatsTrue.ts:95-107 claim.
fn claim(ctx: &Ctx, w: &Write, project_id: &str, lease: &str) -> AppResult<Option<Held>> {
    let r = rights(ctx, w, project_id)?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    let now = now_ms();
    if lease_of(&r.project).is_some_and(|(_, until)| until > now) {
        return Err(fail("conflict", BUSY));
    }
    w.patch(
        Table::Projects,
        project_id,
        fields(json!({ "whatsTrueLease": { "id": lease, "until": js_number(now + LEASE_MS) } })),
    )?;
    r.link.as_ref().map(held).transpose()
}

// TS: whatsTrue.ts:110-122 proceed. Checked just before what's true? is asked to make or revoke a token: the
// person still manages the project, and the lease is still theirs with time for what comes next.
fn proceed(ctx: &Ctx, r: &Read, project_id: &str, lease: &str) -> AppResult<()> {
    let r = rights(ctx, r, project_id)?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    match lease_of(&r.project) {
        Some((id, until)) if id == lease && until >= now_ms() + CALLS_MS => Ok(()),
        _ => Err(fail("conflict", BUSY)),
    }
}

// TS: whatsTrue.ts:123-131 release.
fn release(w: &Write, project_id: &str, lease: &str) -> AppResult<()> {
    let project = w.get(Table::Projects, project_id)?;
    let held = project.as_ref().and_then(|p| p.get("whatsTrueLease")).and_then(|l| l.get("id"));
    if held.and_then(Value::as_str) == Some(lease) {
        w.patch(Table::Projects, project_id, fields(json!({ "whatsTrueLease": null })))?;
    }
    Ok(())
}

// TS: whatsTrue.ts:132-140 leased.
fn leased<T>(
    ctx: &ActionCtx,
    project_id: &str,
    change: impl FnOnce(Option<Held>, &str) -> AppResult<T>,
) -> AppResult<T> {
    let lease = random_uuid();
    let held = ctx.mutation(|c, w| claim(c, w, project_id, &lease))?;
    let done = change(held, &lease);
    if let Err(e) = ctx.write(|w| release(w, project_id, &lease)) {
        tracing::error!("[whatsTrue] lease {e:?}");
    }
    done
}

/// TS: whatsTrue.ts:142-178 save. Puts the project's link in place of the one it had (`put`, the new link's
/// own fields), or takes it away, for the change holding `lease`. `changed_there`: what's true? has already
/// made or revoked a token for this save, so the person's rights are not checked again.
fn save(
    ctx: &Ctx,
    w: &Write,
    project_id: &str,
    lease: &str,
    changed_there: bool,
    put: Option<(Doc, &str)>,
) -> AppResult<()> {
    let r = if changed_there { None } else { Some(rights(ctx, w, project_id)?) };
    if r.as_ref().is_some_and(|r| !r.can_manage) {
        return Err(fail("forbidden", MANAGE));
    }
    let project = match &r {
        Some(r) => r.project.clone(),
        None => live_project(w, project_id)?.ok_or_else(|| fail("not_found", "No such project"))?,
    };
    match lease_of(&project) {
        Some((id, until)) if id == lease && until > now_ms() => {}
        _ => return Err(fail("conflict", BUSY)),
    }
    // TS: whatsTrue.ts:170-171. Take 10 across both stores so move-in cannot bring an unlinked row back.
    let workspace = str_of(&project, "workspaceId");
    for (old, kept) in links(w, workspace, Some(project_id), 10)? {
        let id = str_of(&old, "_id");
        if kept {
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = 'whatsTrueLinks'", [id])
                .map_err(anyhow::Error::from)?;
        } else {
            w.delete(Table::WhatsTrueLinks, id)?;
        }
    }
    if let Some((mut put, token)) = put {
        let me = match r {
            Some(r) => r.member,
            None => require_member(ctx, w, workspace)?,
        };
        put.insert("workspaceId".into(), json!(workspace));
        put.insert("projectId".into(), json!(project_id));
        put.insert("enabledBy".into(), json!(str_of(&me, "_id")));
        let id = w.insert(Table::WhatsTrueLinks, put.clone())?;
        put.insert("_id".into(), json!(id));
        lib::save_local(w, &put, token, None)?;
    }
    Ok(())
}

/* ---- Enable docs: KRNL OS makes the product and the token, as the person ---- */

/// TS: whatsTrue.ts:196-198 openSession. `docsProvisioning()` is null on the desktop, which provisions
/// nothing (D4), so no session opens; the rate limit (`spend`) comes after this and is never reached.
fn open_session() -> AppError {
    fail("not_configured", messages::NOT_CONFIGURED)
}

/// TS: whatsTrue.ts:245-253 fit. As much of `value` as fits in `units` UTF-16 units, its runs of white
/// space made one space, never half of a character.
fn fit(value: &str, units: usize) -> String {
    let mut spaced = String::with_capacity(value.len());
    let mut gap = false;
    for c in value.chars() {
        if is_js_space(c) {
            if !gap {
                spaced.push(' ');
            }
            gap = true;
        } else {
            spaced.push(c);
            gap = false;
        }
    }
    let mut out = String::new();
    let mut used = 0;
    for c in js_trim(&spaced).chars() {
        if used + c.len_utf16() > units {
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    js_trim(&out).to_owned()
}

// TS: whatsTrue.ts:261-280 products. The what's true? workspaces the person owns, for Enable docs.
pub(super) fn products(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: ProjectArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let r = ctx.query(|c, r| rights(c, r, &a.project_id))?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    Err(open_session())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnableArgs {
    project_id: String,
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    product_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    slug: Option<String>,
}

fn require_sealing(ctx: &ActionCtx, rights: &Rights) -> AppResult<()> {
    let workspace = str_of(&rights.project, "workspaceId");
    if !ctx.query(|c, r| lib::can_seal(c.app, r, workspace, rights.link.as_ref()))? {
        return Err(lib::no_sealing_key());
    }
    Ok(())
}

// TS: whatsTrue.ts:282-343 enable, to its configuration checks (D4).
pub(super) fn enable(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: EnableArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let r = ctx.query(|c, r| rights(c, r, &a.project_id))?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    let product_id = a.product_id.as_deref();
    if js_trim(&a.workspace_id).is_empty()
        || js_len(&a.workspace_id) > 200
        || product_id.is_some_and(|p| js_trim(p).is_empty() || js_len(p) > 200)
    {
        return Err(fail("bad_request", "Choose a what's true? workspace and product"));
    }
    let slug = a.slug.as_deref();
    if slug.is_some_and(|s| !lib::is_slug(s)) || slug.map_or(0, js_len) > 60 {
        return Err(fail(
            "bad_request",
            "An address is 2 to 60 lowercase letters, numbers and hyphens, and starts with a letter or number",
        ));
    }
    if fit(str_of(&r.project, "name"), 100).is_empty() {
        return Err(fail("bad_request", "Name the project first"));
    }
    if a.name.as_deref().map(|n| fit(n, 100)).as_deref() == Some("") {
        return Err(fail("bad_request", "Name the product"));
    }
    require_sealing(ctx, &r)?;
    leased(ctx, &a.project_id, |held, _| {
        // Enabling again for the linked product replaces its token. Another product means unlinking this
        // one first, so its token is revoked by someone who can see it go.
        if let Some(held) = held {
            if product_id.filter(|p| !p.is_empty()).is_none_or(|p| p != held.product_id) {
                return Err(fail("conflict", LINKED));
            }
        }
        Err(open_session())
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LinkArgs {
    project_id: String,
    origin: String,
    token: String,
}

// TS: whatsTrue.ts:345-378 link. Links a self-hosted what's true? (or any approved one) with a product token
// someone made there.
pub(super) fn link(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: LinkArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let r = ctx.query(|c, r| rights(c, r, &a.project_id))?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    let token = js_trim(&a.token);
    if !lib::is_product_token(token) {
        return Err(fail("bad_request", "Paste a what's true? product token. It starts with wt_."));
    }
    let approved = lib::approved_origins(ctx.app.outbound.env("WHATS_TRUE_ORIGINS").as_deref());
    let origin = lib::service_origin(js_trim(&a.origin), &approved)?;
    require_sealing(ctx, &r)?;
    leased(ctx, &a.project_id, |held, lease| {
        if let Some(link) = &r.link {
            if str_of(link, "credentialMode") != "device"
                || origin != str_of(link, "origin")
                || ctx.query(|c, r| lib::is_configured(c.app, r, link))?
            {
                return Err(fail("conflict", LINKED));
            }
        }
        let data = match lib::remote(ctx.app, &origin, token, "workspace.get", Map::new())? {
            Answer::Ok(data) => data,
            Answer::Refused { code, .. } if code == "unauthorized" => {
                return Err(fail("token_rejected", messages::TOKEN_REJECTED))
            }
            Answer::Refused { message, .. } => {
                return Err(fail("service_error", format!("what's true? could not link this product: {message}")))
            }
        };
        let product = match data.as_ref().and_then(|d| d.get("products")) {
            Some(Value::Array(listed)) if listed.len() == 1 => Some(&listed[0]),
            _ => None,
        };
        let text = |field: &str| product.and_then(|p| p.get(field)).and_then(Value::as_str);
        let (Some(id), Some(name), Some(slug)) = (text("id"), text("name"), text("slug")) else {
            return Err(fail("token_scope", messages::TOKEN_OTHER_PRODUCT));
        };
        if !lib::is_slug(slug) {
            return Err(fail("token_scope", messages::TOKEN_OTHER_PRODUCT));
        }
        let name = Some(fit(name, 100)).filter(|n| !n.is_empty()).unwrap_or_else(|| slug.to_owned());
        // Nothing was changed in what's true?, so the person's rights are checked again in the write.
        let product_id = js_slice(id, 200);
        ctx.mutation(|c, w| {
            let current = rights(c, w, &a.project_id)?;
            if let Some(held) = &held {
                let Some(link) = current.link.filter(|link| str_of(link, "_id") == held.id) else {
                    return Err(fail("conflict", BUSY));
                };
                if !current.can_manage
                    || lease_of(&current.project).is_none_or(|(held, until)| held != lease || until <= now_ms())
                {
                    return Err(fail("conflict", BUSY));
                }
                if product_id != held.product_id
                    || product_id != str_of(&link, "productId")
                    || origin != str_of(&link, "origin")
                    || str_of(&link, "credentialMode") != "device"
                    || lib::is_configured(c.app, w, &link)?
                {
                    return Err(fail("conflict", LINKED));
                }
                return lib::save_local(w, &link, token, None);
            }
            if !current.can_manage {
                return Err(fail("forbidden", MANAGE));
            }
            if lease_of(&current.project).is_none_or(|(held, until)| held != lease || until <= now_ms()) {
                return Err(fail("conflict", BUSY));
            }
            if current.link.is_some() {
                return Err(fail("conflict", LINKED));
            }
            let put = fields(json!({
                "origin": origin, "productId": product_id, "name": name, "slug": slug, "credentialMode": "device"
            }));
            save(c, w, &a.project_id, lease, false, Some((put, token)))
        })?;
        Ok(json!({ "name": name, "appUrl": app_url(&origin, slug) }))
    })
}

// TS: whatsTrue.ts:380-397 unlink. Unlinks the project's docs. Issues already opened stay.
pub(super) fn unlink(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: ProjectArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let r = ctx.query(|c, r| rights(c, r, &a.project_id))?;
    if !r.can_manage {
        return Err(fail("forbidden", MANAGE));
    }
    leased(ctx, &a.project_id, |held, lease| {
        if held.is_none() {
            return Ok(json!({ "revoked": false, "notice": null }));
        }
        // TS :389-392: tryOpen opens no session on the desktop (D4), and revokeLinkToken with none keeps the
        // token (`'kept'`, :223), so the link goes as one removed with nothing changed in what's true?.
        ctx.query(|c, r| proceed(c, r, &a.project_id, lease))?;
        ctx.mutation(|c, w| save(c, w, &a.project_id, lease, false, None))?;
        Ok(json!({ "revoked": false, "notice": messages::NOT_REVOKED }))
    })
}

/* ---- the Docs page ---- */

/// TS: whatsTrue.ts:401-408 credential, with the project's workspace, whose key opens the seal (D5).
struct Credential {
    origin: String,
    token: String,
    name: String,
    slug: String,
}

fn credential(ctx: &Ctx, r: &Write, project_id: &str) -> AppResult<Credential> {
    let rights = rights(ctx, r, project_id)?;
    let Some(link) = rights.link else { return Err(fail("not_found", "Docs are not linked to this project")) };
    Ok(Credential {
        origin: link_text(&link, "origin")?.to_owned(),
        token: lib::open_and_upgrade(ctx.app, r, &link)?,
        name: link_text(&link, "name")?.to_owned(),
        slug: link_text(&link, "slug")?.to_owned(),
    })
}

/// What a value of what's true?'s answer that today's code cannot read throws: a TypeError, which the
/// caller sees as a server error.
fn thrown(what: &str) -> AppError {
    AppError::Internal(anyhow::anyhow!("what's true? answered with {what} that does not read"))
}

/// `Array.prototype.join`: null items are empty.
fn join(items: &[Value], separator: &str) -> String {
    items
        .iter()
        .map(|i| if i.is_null() { String::new() } else { js_string(Some(i)) })
        .collect::<Vec<_>>()
        .join(separator)
}

/// A reason's `files` or `labels`, which `.join` throws on unless they are a list.
fn list_of<'a>(r: &'a Value, field: &str) -> AppResult<&'a [Value]> {
    match r.get(field) {
        Some(Value::Array(items)) => Ok(items.as_slice()),
        _ => Err(thrown("a reason's list")),
    }
}

/// TS: whatsTrue.ts:416-424 reasonLine. Why a doc may no longer be true, in a line.
fn reason_line(r: &Value) -> AppResult<String> {
    if r.is_null() {
        return Err(thrown("a null reason"));
    }
    let s = |field: &str| js_string(r.get(field));
    Ok(match r.get("kind").and_then(Value::as_str) {
        Some("paths") => {
            let files = list_of(r, "files")?;
            let more = if files.len() > 5 { format!(" and {} more", files.len() - 5) } else { String::new() };
            format!("PR {}, \"{}\", changed {}{more}", s("pr"), s("title"), join(&files[..files.len().min(5)], ", "))
        }
        Some("features") => {
            format!("PR {}, \"{}\", is labelled {}", s("pr"), s("title"), join(list_of(r, "labels")?, ", "))
        }
        Some("fact") => {
            let (was, now) = (r.get("was"), r.get("now"));
            let mut line = format!("{} changed", s("key"));
            if truthy(was) {
                line += &format!(" from \"{}\"", js_string(was.and_then(|w| w.get("value"))));
            }
            match now {
                Some(now) if truthy(Some(now)) => {
                    line += &format!(" to \"{}\"", js_string(now.get("value")));
                    if now.get("status").and_then(Value::as_str) == Some("retired") {
                        line += " (retired)";
                    }
                }
                _ => line += " and was removed",
            }
            if truthy(r.get("pr")) {
                line += &format!(" in PR {}", s("pr"));
            }
            line
        }
        Some("age") => format!("It was due for review on {}", s("due")),
        _ => "Something it depends on changed".into(),
    })
}

// TS: whatsTrue.ts:452-454
const TIERS: [&str; 4] = ["legal", "support", "changelog", "internal"];
const DUE_SOON_DAYS: f64 = 30.0;

/// `Promise.all` of reads sent with the project's token: sent together, and the first to fail, in the order
/// they finish, is the error; otherwise each answer is in its place.
fn all<const N: usize>(
    app: &App,
    origin: &str,
    token: &str,
    reads: [(&'static str, Map<String, Value>); N],
) -> AppResult<[Answer; N]> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|s| {
        for (i, (command, args)) in reads.into_iter().enumerate() {
            let tx = tx.clone();
            s.spawn(move || {
                let _ = tx.send((i, lib::remote(app, origin, token, command, args)));
            });
        }
    });
    drop(tx);
    let mut answers: [Option<Answer>; N] = std::array::from_fn(|_| None);
    for (i, answer) in rx.try_iter() {
        answers[i] = Some(answer?);
    }
    Ok(answers.map(|a| a.expect("every read answers")))
}

/// `d.due`, which what's true? sends as a date (YYYY-MM-DD) or null.
fn due_of(d: &Value) -> Option<&str> {
    d.get("due").and_then(Value::as_str)
}

/// SameValueZero, as a `Set` of what's true?'s ids finds one. Objects and arrays read from JSON are each their
/// own, so none is the same as another.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(x @ (Value::Null | Value::Bool(_) | Value::String(_))), Some(y)) => x == y,
        _ => false,
    }
}

/// The overview's returns validator (TS: whatsTrue.ts:427-450) on what what's true? passed through as it
/// was: a field of another type is a server error.
fn shaped(stale: &[Value], due: &[Value]) -> bool {
    let texts = |row: &Value, keys: &[&str]| keys.iter().all(|k| row.get(*k).is_some_and(Value::is_string));
    let issue = |v: Option<&Value>| match v {
        Some(Value::Null) => true,
        Some(v @ Value::Object(o)) => o.len() == 2 && texts(v, &["key", "url"]),
        _ => false,
    };
    stale
        .iter()
        .all(|s| texts(s, &["id", "docTitle", "tier", "status"]) && s["openedAt"].is_number() && issue(s.get("issue")))
        && due.iter().all(|d| texts(d, &["docId", "title", "tier"]))
}

// TS: whatsTrue.ts:459-512 overview. What the Docs page shows: health by tier, open stale records and why,
// docs due for review, and whether the repository requires the check. Read with the project's token; every
// link goes to what's true?.
pub(super) fn overview(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: ProjectArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let c = ctx.mutation(|ctx, w| credential(ctx, w, &a.project_id))?;
    let stale_args = fields(json!({ "status": "active", "limit": 100 }));
    let answers = all(
        ctx.app,
        &c.origin,
        &c.token,
        [("workspace.get", Map::new()), ("docs.list", Map::new()), ("stale.list", stale_args)],
    )?;
    let mut data = Vec::with_capacity(3);
    for answer in answers {
        match answer {
            Answer::Ok(d) => data.push(d),
            Answer::Refused { code, .. } if code == "unauthorized" => {
                return Err(fail(
                    "token_rejected",
                    "what's true? no longer accepts this project's token. An admin can enable docs again.",
                ))
            }
            Answer::Refused { message, .. } => return Err(fail("service_error", format!("what's true?: {message}"))),
        }
    }
    // `(x as { data }).data.products`: an answer with no data, or null, throws.
    let field = |i: usize, key: &str| match &data[i] {
        None | Some(Value::Null) => Err(thrown("no data")),
        Some(d) => Ok(d.get(key)),
    };
    // `(products ?? [])[0] ?? {}`: any field of what is not an object reads as undefined.
    let product = match field(0, "products")? {
        Some(Value::Array(p)) => p.first(),
        Some(Value::Object(p)) => p.get("0"),
        _ => None,
    };
    let list = |i: usize, key: &str| match field(i, key)? {
        None | Some(Value::Null) => Ok(&[][..]),
        Some(Value::Array(items)) if items.iter().all(|x| !x.is_null()) => Ok(items.as_slice()),
        Some(_) => Err(thrown(key)),
    };
    let doc_rows: Vec<&Value> =
        list(1, "docs")?.iter().filter(|d| d.get("status").and_then(Value::as_str) == Some("published")).collect();
    let records = list(2, "records")?;
    let base = app_url(&c.origin, &c.slug);
    let now = now_ms();
    let day = |ms: f64| to_iso_string(ms).map(|iso| iso[..10].to_owned()).ok_or_else(|| thrown("a time"));
    let (today, soon) = (day(now)?, day(now + DUE_SOON_DAYS * 86_400_000.0)?);
    let stale_docs: Vec<Option<&Value>> = records.iter().map(|s| s.get("docId")).collect();
    let product_field = |key: &str| product.and_then(|p| p.get(key));
    let product_text = |key: &str| product_field(key).and_then(Value::as_str);
    let tiers: Vec<Value> = TIERS
        .iter()
        .filter_map(|&tier| {
            let mine: Vec<&Value> =
                doc_rows.iter().copied().filter(|d| d.get("tier").and_then(Value::as_str) == Some(tier)).collect();
            let stale = mine.iter().filter(|d| stale_docs.iter().any(|s| same(*s, d.get("docId")))).count();
            let overdue = mine.iter().filter(|d| due_of(d).is_some_and(|due| due < today.as_str())).count();
            let published = mine.len();
            (published > 0).then(|| json!({ "tier": tier, "published": published, "stale": stale, "overdue": overdue }))
        })
        .collect();
    let mut stale = Vec::new();
    for s in records.iter().take(50) {
        let reasons = match s.get("reasons") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(r)) => r.as_slice(),
            Some(_) => return Err(thrown("a record's reasons")),
        };
        let reasons: Vec<String> =
            reasons[reasons.len().saturating_sub(5)..].iter().map(reason_line).collect::<AppResult<_>>()?;
        let issue = s.get("krnlIssue").cloned().unwrap_or(Value::Null);
        stale.push(json!({ "id": s.get("id"), "docTitle": s.get("docTitle"), "tier": s.get("tier"),
            "status": s.get("status"), "reasons": reasons, "openedAt": s.get("openedAt"),
            "url": format!("{base}/stale/{}", lib::encode_uri_component(&js_string(s.get("id")))), "issue": issue }));
    }
    let mut due: Vec<&Value> =
        doc_rows.iter().copied().filter(|d| due_of(d).is_some_and(|due| due <= soon.as_str())).collect();
    // `localeCompare`: dates as what's true? writes them sort the same by their characters.
    due.sort_by(|a, b| due_of(a).cmp(&due_of(b)));
    let due: Vec<Value> = due
        .into_iter()
        .take(50)
        .map(|d| {
            let page = if d.get("tier").and_then(Value::as_str) == Some("legal") { "legal" } else { "docs" };
            let url = format!("{base}/{page}/{}", lib::encode_uri_component(&js_string(d.get("docId"))));
            json!({ "docId": d.get("docId"), "title": d.get("title"), "tier": d.get("tier"), "due": due_of(d), "url": url })
        })
        .collect();
    if !shaped(&stale, &due) {
        return Err(AppError::Internal(anyhow::anyhow!(
            "whatsTrue:overview: what's true?'s answer has the wrong shape"
        )));
    }
    Ok(json!({
        "product": {
            "name": product_text("name").unwrap_or(&c.name),
            "appUrl": base,
            "repo": product_text("repo").unwrap_or(""),
            "enforced": product_field("enforced").filter(|v| v.is_boolean()),
            "indexedAt": product_field("indexedAt").filter(|v| v.is_number()),
            "indexError": product_text("indexError"),
        },
        "tiers": tiers,
        "stale": stale,
        "due": due,
    }))
}

#[cfg(test)]
mod tests;
