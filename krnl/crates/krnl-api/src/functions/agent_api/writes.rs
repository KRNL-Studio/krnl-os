//! The agent API's writes about work in hand (agentApi.ts:1454 done, :1479 post, :1818 issue_update,
//! :2008 issue_comment, :2130 summon): what a run or a session uses to answer, take an issue, report,
//! hand work on and finish.
//!
//! Who may write where is the access model's answer, as for the reads: `access` already narrows a run
//! to the folders its starters can see, and a device key to the starters of someone else's runs held
//! on it, so a run writes only inside its folders and its workspace. The run and session a write is
//! recorded against come from the verified credential (`Verified`), never from the arguments.

use krnl_core::access::{check, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Map, Value};

use super::args::{flag, given, issue_ref, need, need_max, optional_ref, shown, status_arg, str, Args, TEXT_MAX};
use super::bulk::update_many;
use super::caller::{set_status, Status};
use super::names::{decide, issue_for, member_for, project_for};
use super::shapes::{after_merge, issue_out, key_text};
use super::{shown_to, Verified};
use crate::access::{access, current_members, in_workspace, sealed_run, unique, Feature, Level, Place};
use crate::functions::branch_name::branch_name;
use crate::functions::chat::{may_post, Kind, PostArgs};
use crate::functions::claims::{assert_may_move, holds, CLAIM_LAPSE_MS};
use crate::functions::doc_content::shared_workspace;
use crate::functions::folders::channel_within;
use crate::functions::github::merges_move;
use crate::functions::inbox::{mark_many_done_for, notice_visibility, reopen_many_for};
use crate::functions::issues::{comment_on, move_issue_for, update_issue, valid_priority_of, UpdateIssueArgs};
use crate::functions::js::{js_len, js_number, js_number_text, truthy};
use crate::functions::reviews::{review_rules_of, review_rules_out};
use crate::functions::run_requests::{self, Outcome};
use crate::functions::runs::{self, default_channel, SummonArgs};
use crate::functions::work_queue::{claim_work, claim_work_bound};
use crate::functions::work_queue_state::open_queue_job;
use crate::functions::working_rules::{rules_of, rules_out};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn opt<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Nothing (`{ ok: true }` and the like) reveals nothing, so the agent may always be shown it.
pub(super) fn plain(v: Value) -> Visible<Value> {
    Visible::<Value>::empty().map(|_| v)
}

/// TS `bool`: a true or false a call may leave out. Null is refused, so a field sent empty never
/// reads as its default. TS: agentApi.ts:153
pub(super) fn bool(a: &Args, k: &str) -> AppResult<Option<bool>> {
    match a.get(k) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(x) => Err(bad(format!("{k} must be true or false; got {}", shown(x)))),
    }
}

/// TS `priorityArg`. TS: agentApi.ts:141
pub(super) fn priority_arg(a: &Args) -> AppResult<Option<f64>> {
    if !given(a.get("priority")) {
        return Ok(None);
    }
    Ok(Some(valid_priority_of(&a["priority"])? as f64))
}

/// TS `labelsArg`. TS: agentApi.ts:146
pub(super) fn labels_arg(a: &Args) -> AppResult<Option<Vec<String>>> {
    match a.get("labels") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
            Ok(Some(items.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
        }
        Some(_) => Err(bad("labels must be a list of text")),
    }
}

/// `${project.key}-${issue.number}`. TS: agentApi.ts:394 issueKey
pub(super) fn issue_key(r: &Read, i: &Doc) -> AppResult<String> {
    let project = r.get(Table::Projects, str_of(i, "projectId"))?;
    Ok(key_text(project.as_ref(), i))
}

/// A description is replaced whole, so a write must say which version it was made from; without it,
/// or with an out-of-date one, it is refused with the revision to read against. Returns the revision
/// to hand to `update_issue`. TS: agentApi.ts:401
fn description_guard(a: &Args, i: &Doc, description: Option<&str>, key: &str) -> AppResult<Option<f64>> {
    let sent = a.get("description_revision");
    if given(sent) {
        let whole = sent.and_then(Value::as_f64).is_some_and(|n| n.fract() == 0.0 && n >= 0.0);
        if !whole {
            return Err(bad(format!(
                "description_revision must be a whole number: the description_revision that issue returned; got {}",
                shown(sent.unwrap_or(&Value::Null))
            )));
        }
    }
    if description.is_none() {
        return Ok(None);
    }
    let current = i.get("descriptionRevision").and_then(Value::as_f64).unwrap_or(0.0);
    let at = js_number_text(current);
    let Some(sent) = sent.filter(|s| given(Some(s))) else {
        return Err(bad(format!(
            "Sending a description needs description_revision. {key} is at revision {at}. Read the issue first (issue), put your change into the description you read, then send it with description_revision {at}."
        )));
    };
    if sent.as_f64() != Some(current) {
        return Err(bad(format!(
            "description_revision {} is out of date: the description of {key} is now at revision {at}. Read the issue first, put your change into its current description, then send it with description_revision {at}.",
            shown(sent)
        )));
    }
    Ok(Some(current))
}

/// A character as a JavaScript regex with the `i` flag and no `u` compares it (Canonicalize): its
/// upper case when that is one UTF-16 unit, except that nothing outside ASCII becomes ASCII (`ſ` is
/// not `S`). A character beyond the BMP is two units, which no case mapping changes.
fn canonical(c: char) -> char {
    if u32::from(c) > 0xFFFF {
        return c;
    }
    let mut u = c.to_uppercase();
    match (u.next(), u.next()) {
        (Some(one), None) if u32::from(one) <= 0xFFFF && (c.is_ascii() || !one.is_ascii()) => one,
        _ => c,
    }
}

/// Whether `name` follows `@` at byte `at` of `text`, matched as a JavaScript regex with the `i` flag
/// matches, and the end of the match, when it does.
fn names_at(text: &str, at: usize, name: &str) -> Option<usize> {
    let upper = canonical;
    let mut rest = text[at..].char_indices();
    for want in name.chars() {
        let (_, got) = rest.next()?;
        if upper(got) != upper(want) {
            return None;
        }
    }
    Some(rest.next().map_or(text.len(), |(i, _)| at + i))
}

/// `@name` in `text` as a mention of `member_id`, wherever it is not followed by `[\w@.-]`:
/// `text.replace(new RegExp(`@${escaped}(?![\\w@.-])`, 'gi'), `<@${id}>`)`.
fn link_name(text: &str, name: &str, member_id: &str) -> String {
    let link = format!("<@{member_id}>");
    let mut out = String::with_capacity(text.len());
    let (mut from, mut at) = (0, 0);
    while let Some(found) = text[at..].find('@') {
        let start = at + found;
        let end = names_at(text, start + 1, name);
        // `(?![\w@.-])`: \w without the u flag is ASCII.
        let free = |e: usize| {
            !text[e..].starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '.' | '-'))
        };
        match end {
            Some(end) if free(end) => {
                out.push_str(&text[from..start]);
                out.push_str(&link);
                from = end;
                at = end;
            }
            _ => at = start + 1,
        }
    }
    out.push_str(&text[from..]);
    out
}

/// "@Rohan" and "@codex@rog" in an agent's text become real mentions: each current member's name,
/// longest first. TS: agentApi.ts:558 linkMentions
pub(super) fn link_mentions(r: &Read, me: &Doc, text: &str) -> AppResult<String> {
    link_for(r, me, text, |_| Ok(true))
}

pub(crate) fn link_visible_mentions(ctx: &Ctx, r: &Read, me: &Doc, text: &str) -> AppResult<String> {
    let directory = crate::access::directory_of(ctx, r, me)?;
    link_for(r, me, text, |m| match &directory {
        None => Ok(true),
        Some(d) => d.sees(ctx, r, m),
    })
}

fn link_for(r: &Read, me: &Doc, text: &str, visible: impl Fn(&Doc) -> AppResult<bool>) -> AppResult<String> {
    if !text.contains('@') {
        return Ok(text.to_owned());
    }
    let workspace = str_of(me, "workspaceId");
    let mut all = decide(current_members(r, workspace, "human", false)?, 500);
    all.extend(decide(current_members(r, workspace, "agent", false)?, 500));
    // A stable sort, as Array.prototype.sort is.
    all.sort_by_key(|m| std::cmp::Reverse(js_len(str_of(m, "name"))));
    let mut out = text.to_owned();
    for m in &all {
        if visible(m)? {
            out = link_name(&out, str_of(m, "name"), id(m));
        }
    }
    Ok(out)
}

/* ------------------------------------------------------------------ done */

/// Mark an inbox item handled, or with `done: false` put it back; with `ids`, several of the agent's
/// own still-open items at once, as the app's "mark all done" does. TS: agentApi.ts:1454
pub fn done(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let done = bool(a, "done")?.unwrap_or(true);
    let session = verified.session.as_deref();
    if a.contains_key("ids") {
        if a.contains_key("id") {
            return Err(bad("Give id or ids, not both"));
        }
        let Some(Value::Array(list)) = a.get("ids") else {
            return Err(bad("ids must be a list of inbox item IDs"));
        };
        let ids = list
            .iter()
            .map(|x| match x.as_str() {
                Some(s) if is_id_of(s, Table::Notifications) => Ok(s.to_owned()),
                _ => Err(bad(format!("No such inbox item: {}", shown(x)))),
            })
            .collect::<AppResult<Vec<_>>>()?;
        // done: false puts several handled items back, as ticking them on the app's Done tab does (KOB-52).
        if !done {
            return Ok(plain(json!({ "ok": true, "reopened": reopen_many_for(ctx, w, me, &ids, session)? })));
        }
        let (_, moved) = mark_many_done_for(ctx, w, me, &ids, session)?;
        return Ok(plain(json!({ "ok": true, "done": moved })));
    }
    let asked = need(a, "id")?;
    let n = if is_id_of(asked, Table::Notifications) { w.get(Table::Notifications, asked)? } else { None };
    let n = n.filter(|n| str_of(n, "recipientId") == id(me)).ok_or_else(|| fail("not_found", "No such inbox item"))?;
    if !notice_visibility(ctx, w, me, session)(&n)? {
        return Err(fail("not_found", "No such inbox item"));
    }
    // done: false puts a handled item back in the inbox, as the app's Reopen does.
    let now = js_number(now_ms());
    let change =
        if done { json!({ "doneAt": now, "readAt": now, "snoozedUntil": null }) } else { json!({ "doneAt": null }) };
    w.patch(Table::Notifications, id(&n), fields(change))?;
    Ok(plain(json!({ "ok": true })))
}

/* ------------------------------------------------------------------ post */

/// The most a `dedupe_key` may be, in UTF-16 units as the connectors count it (packages/connectors sinks.ts).
pub(crate) const DEDUPE_KEY_MAX: usize = 200;

/// `post`'s optional `dedupe_key`: text, not blank, at most 200 long. Null is no key.
fn dedupe_key_arg(a: &Args) -> AppResult<Option<&str>> {
    match a.get("dedupe_key") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.trim().is_empty() && js_len(s) <= DEDUPE_KEY_MAX => Ok(Some(s)),
        Some(_) => Err(bad(format!("dedupe_key is text of 1 to {DEDUPE_KEY_MAX} characters"))),
    }
}

/// The record of the message `me` posted under `key` in `channel`, if it has. A key is the caller's own
/// (its member: the agent a device key or run speaks as, the same across its keys and runs) in one
/// channel, so another caller's key is never met: nobody learns of, or squats on, another's alert.
fn alert_key(r: &Read, me: &Doc, channel: &str, key: &str) -> AppResult<Option<Doc>> {
    let range = Index::get(Table::AlertKeys, "by_workspaceId_and_memberId_and_channelId_and_key")?
        .eq("workspaceId", str_of(me, "workspaceId"))
        .eq("memberId", id(me))
        .eq("channelId", channel)
        .eq("key", key);
    let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.walk(&range, Order::Asc, None)?
        .visible_take(&anyone, &|_: &krnl_core::access::Viewer, _: &Doc| true, 1)
        .into_iter()
        .map(Visible::into_inner)
        .next())
}

/// A post answered by the message its key made before, once the caller has been found free to post there
/// now (`may_post`): its id while that message is still there, else no id. Either way `deduped: true`, and
/// nothing new is written.
fn deduped(r: &Read, me: &Doc, earlier: &Doc) -> AppResult<Visible<Value>> {
    let message_id = str_of(earlier, "messageId");
    let message = if is_id_of(message_id, Table::Messages) { r.get(Table::Messages, message_id)? } else { None };
    let (viewer, _) = shown_to(me)?;
    let seen = message
        .filter(|m| str_of(m, "channelId") == str_of(earlier, "channelId"))
        .and_then(|m| check(&viewer, m, &in_workspace));
    Ok(match seen {
        Some(shown) => shown.map(|m| json!({ "id": m["_id"], "deduped": true })),
        None => plain(json!({ "id": Value::Null, "deduped": true })),
    })
}

/// A message in a channel, or a reply in a thread. About an issue, it goes nowhere wider than the
/// issue's folder. TS: agentApi.ts:1479
pub fn post(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    post_from(ctx, w, me, a, verified, None)
}

pub(super) fn post_from(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    verified: &Verified,
    mcp: Option<crate::functions::chat::McpAuthor>,
) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let text = need(a, "text")?;
    let dedupe_key = dedupe_key_arg(a)?;
    let reply_to = str(a, "reply_to", TEXT_MAX)?;
    let ac = access(ctx, r, me);
    let issue = match str(a, "issue", TEXT_MAX)? {
        Some(asked) => Some(issue_for(r, &ac, me, asked)?),
        None => None,
    };
    let workspace = str_of(me, "workspaceId");
    let channel_id: String;
    let mut parent_id: Option<String> = None;
    if let Some(channel) = optional_ref(a, "channel_id", 100)? {
        if reply_to.is_some() || a.contains_key("project") || a.contains_key("channel") {
            return Err(bad("Use channel_id on its own or reply_to a message"));
        }
        if !is_id_of(channel, Table::Channels) {
            return Err(bad("Use a channel_id from channels"));
        }
        channel_id = channel.to_owned();
    } else if let Some(reply_to) = reply_to {
        let parent = if is_id_of(reply_to, Table::Messages) { r.get(Table::Messages, reply_to)? } else { None };
        let place = match &parent {
            Some(p) => r.get(Table::Channels, str_of(p, "channelId"))?,
            None => None,
        };
        let seen = match (&parent, &place) {
            (Some(p), Some(c)) if str_of(p, "workspaceId") == workspace => {
                ac.can(&Place::of(c), Feature::Chat, Level::View)?
            }
            _ => false,
        };
        let Some(parent) = parent.filter(|_| seen) else { return Err(fail("not_found", "No message to reply to")) };
        channel_id = str_of(&parent, "channelId").to_owned();
        parent_id = Some(opt(&parent, "parentId").unwrap_or(id(&parent)).to_owned());
    } else {
        let project = match str(a, "project", TEXT_MAX)? {
            Some(p) => project_for(ctx, r, me, Some(p))?,
            None => match &issue {
                Some(i) => r.get(Table::Projects, str_of(i, "projectId"))?,
                None => None,
            },
        };
        let project_id = project.as_ref().map(id);
        let channel_name = str(a, "channel", 60)?.map(|c| c.strip_prefix('#').unwrap_or(c)).filter(|c| !c.is_empty());
        // An absent project is null to the index, as Convex's `eq('projectId', undefined)`.
        let range = Index::get(Table::Channels, "by_workspaceId_and_projectId")?
            .eq("workspaceId", workspace)
            .eq("projectId", project_id.map_or(Value::Null, |p| json!(p)));
        let mut rows = Vec::new();
        for c in decide(r.walk(&range, Order::Asc, None)?, 100) {
            if ac.open(opt(&c, "folderId"))? {
                rows.push(c);
            }
        }
        let found = if let Some(name) = channel_name {
            let named = rows.iter().find(|c| str_of(c, "name") == name);
            let Some(named) = named else { return Err(fail("not_found", format!("No channel #{name} here"))) };
            Some(id(named).to_owned())
        } else if let Some(i) = &issue {
            // About an issue: the narrowest suitable channel, never one wider than the issue's folder.
            let within = channel_within(ctx, r, workspace, project_id, &[opt(i, "folderId")], None)?;
            if within.is_none() {
                return Err(bad("That issue is in a folder with no channel of its own. Comment on the issue instead (issue_comment), or name a channel in its folder."));
            }
            within
        } else {
            default_channel(r, workspace, project_id)?
        };
        channel_id = found.ok_or_else(|| fail("not_found", "No channel to post in"))?;
    }
    let mut body = link_visible_mentions(ctx, r, me, text)?;
    if let Some(to) = str(a, "to", TEXT_MAX)? {
        if let Some(target) = member_for(r, me, Some(to))? {
            let link = format!("<@{}>", id(&target));
            if !body.contains(&link) {
                body = format!("{link} {body}");
            }
        }
    }
    let kind = match str(a, "kind", 20)? {
        Some("result") => Kind::Result,
        Some("question") => Kind::Question,
        Some("status") => Kind::Status,
        _ => Kind::Note,
    };
    let args = PostArgs {
        channel_id: channel_id.clone(),
        body,
        parent_id: parent_id.clone(),
        kind: Some(kind),
        needs_reply: Some(a.get("needs_reply") == Some(&Value::Bool(true)) || kind == Kind::Question),
        issue_id: issue.as_ref().map(|i| id(i).to_owned()),
        run_id: verified.run.clone(),
        session_id: verified.session.clone(),
        files: Vec::new(),
        ..PostArgs::default()
    };
    // A key the caller has posted under in this channel already: that message, and nothing is posted again.
    // Only once the caller may post here now, refused as a post would be, so a replay says no more than one.
    if let Some(key) = dedupe_key {
        may_post(ctx, w, me, &args)?;
        if let Some(earlier) = alert_key(r, me, &channel_id, key)? {
            return deduped(r, me, &earlier);
        }
    }
    let remote = mcp.is_some();
    if remote && args.body.matches("<@").count() > 10 {
        return Err(bad("Use at most 10 mentions in a message"));
    }
    let posted = crate::functions::chat::post_once(ctx, w, me, args, None, mcp)?;
    crate::functions::run_chat::posted(w, verified.run.as_deref(), kind, parent_id.as_deref())?;
    // A result is the end of the work, so its claim goes (KOB-14).
    if let Some(i) = &issue {
        let held = i.get("claim").is_some_and(|c| holds(c, me, verified.run.as_deref(), verified.session.as_deref()));
        if kind == Kind::Result && held {
            w.patch(Table::Issues, id(i), fields(json!({ "claim": null })))?;
        }
    }
    if let Some(key) = dedupe_key {
        w.insert(
            Table::AlertKeys,
            fields(json!({
                "workspaceId": workspace, "memberId": id(me), "channelId": &channel_id, "key": key,
                "messageId": &posted.id, "createdAt": now_ms(),
            })),
        )?;
    }
    let (viewer, _) = shown_to(me)?;
    let message = w.get(Table::Messages, &posted.id)?.ok_or_else(|| fail("not_found", "That message is gone"))?;
    let shown = check(&viewer, message, &in_workspace).ok_or_else(|| fail("not_found", "That message is gone"))?;
    let waiting = remote && crate::functions::run_requests::pending_message(ctx, w, &posted.id)?;
    let reach = posted.reach;
    Ok(shown.map(|m| {
        let mut o = Map::new();
        o.insert("id".into(), m["_id"].clone());
        o.insert("thread".into(), json!(parent_id.as_deref().unwrap_or(id(&m))));
        if remote {
            o.insert("cursor".into(), json!(super::talk::cursor(&m)));
            if waiting {
                o.insert("status".into(), json!("waiting for owner approval"));
            }
        }
        if dedupe_key.is_some() {
            o.insert("deduped".into(), json!(false));
        }
        // Say who it missed, so the agent can ask someone who can see the channel instead.
        if !reach.not_told.is_empty() {
            let names: Vec<Value> = reach.not_told.iter().map(|x| x.get("name").cloned().unwrap_or(Value::Null)).collect();
            o.insert("notTold".into(), Value::Array(names));
            o.insert("notToldWhy".into(), json!("They cannot see this channel, so they were not told."));
        }
        if reach.nobody_told {
            o.insert("nobodyTold".into(), json!(true));
            o.insert(
                "nobodyToldWhy".into(),
                json!("Nobody who can see this channel was asked. Mention someone (to: name) so the question reaches them."),
            );
        }
        Value::Object(o)
    }))
}

/* ------------------------------------------------------------------ issues */

/// Change an issue, claim it, place it in its column or comment on it. Everything sent is checked
/// before anything is written, and a refused call changes nothing. TS: agentApi.ts:1818
pub fn issue_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    if a.contains_key("ids") {
        return update_many(ctx, w, me, a, verified);
    }
    let i = issue_for(r, &access(ctx, r, me), me, issue_ref(a)?)?;
    let issue_id = id(&i).to_owned();
    let claim = flag(a, "claim", false)?;
    let take_over = flag(a, "take_over", false)?;
    let status = status_arg(a)?;
    let priority = priority_arg(a)?;
    let labels = labels_arg(a)?;
    let description = str(a, "description", TEXT_MAX)?;
    let description_revision = description_guard(a, &i, description, &issue_key(r, &i)?)?;
    // Its place in its column, as a drag on the board sets it: right after one issue there, or right
    // before one. null or "" names no issue, so it is refused.
    let after_ref = optional_ref(a, "after", 200)?;
    let before_ref = optional_ref(a, "before", 200)?;
    let after = after_ref.map(|x| issue_for(r, &access(ctx, r, me), me, x)).transpose()?;
    let before = before_ref.map(|x| issue_for(r, &access(ctx, r, me), me, x)).transpose()?;
    if after.is_some() && before.is_some() {
        return Err(bad("Give after or before, not both"));
    }
    let session_id = verified.session.clone();
    if claim {
        // A claim with a revision still names a queue job if it closed since the agent read it.
        let queue_claim = open_queue_job(&i) || a.contains_key("revision");
        if queue_claim && shared_workspace(w, str_of(&i, "workspaceId"))? {
            if a.keys().any(|key| !matches!(key.as_str(), "id" | "key" | "claim" | "revision")) {
                return Err(bad("Send a shared queue claim separately from other issue changes"));
            }
            let revision = a.get("revision").and_then(Value::as_f64);
            claim_work_bound(ctx, w, me, &issue_id, revision, verified.run.as_deref())?;
        } else if queue_claim {
            let revision = a
                .get("revision")
                .map(|value| {
                    value
                        .as_f64()
                        .filter(|n| n.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(n))
                        .ok_or_else(|| bad("revision must be the current job revision"))
                })
                .transpose()?;
            claim_work(ctx, w, me, &issue_id, revision)?;
        } else {
            // Finished work is not picked up again by accident.
            let was = str_of(&i, "status");
            if (was == "done" || was == "canceled") && !flag(a, "reopen", false)? {
                let what = if was == "done" { "done" } else { "canceled" };
                return Err(fail(
                    "conflict",
                    format!("This issue is {what}. Pass reopen: true to claim it and move it back to In progress."),
                ));
            }
            let holder = match opt(&i, "assigneeId") {
                Some(h) => w.get(Table::Members, h)?,
                None => None,
            };
            let other = holder.as_ref().filter(|h| id(h) != id(me));
            // An agent that claimed before claims were recorded holds it while it is still heard from with
            // no session, as a claim made that way does (KOB-129): its other sessions do not keep it.
            if let Some(h) = other {
                if !truthy(i.get("claim")) && str_of(h, "kind") == "agent" && was == "in_progress" {
                    let status = unique(r, Table::AgentStatus, &[("memberId", h["_id"].clone())])?;
                    let alone_at = status.as_ref().and_then(|s| s.get("aloneAt")).and_then(Value::as_f64);
                    if alone_at.is_some_and(|at| at != 0.0 && now_ms() - at < CLAIM_LAPSE_MS) {
                        return Err(fail("conflict", format!("{} already holds this issue", str_of(h, "name"))));
                    }
                }
                // A person's issue is theirs until they hand it over, or the agent says plainly that it takes it.
                if str_of(h, "kind") == "human" && !truthy(h.get("removed")) && !take_over {
                    return Err(fail(
                        "conflict",
                        format!(
                            "This issue is assigned to {}. Ask them first, or pass take_over: true to take it from them.",
                            str_of(h, "name")
                        ),
                    ));
                }
            }
            // Checked here as well as in update_issue, which sees no change when another session of this
            // agent holds it.
            if let Some(held) = i.get("claim").filter(|c| truthy(Some(c))) {
                assert_may_move(r, me, held, verified.run.as_deref(), session_id.as_deref())?;
            }
            let take = UpdateIssueArgs {
                issue_id: issue_id.clone(),
                assignee_id: Some(Some(id(me).to_owned())),
                status: Some("in_progress".into()),
                session_id: session_id.clone(),
                run_id: verified.run.clone(),
                ..UpdateIssueArgs::default()
            };
            update_issue(ctx, w, me, &take, false, None)?;
            let mut held = Map::new();
            held.insert("memberId".into(), me["_id"].clone());
            if let Some(s) = &session_id {
                held.insert("sessionId".into(), json!(s));
            }
            if let Some(run) = &verified.run {
                held.insert("runId".into(), json!(run));
            }
            held.insert("at".into(), js_number(now_ms()));
            w.patch(Table::Issues, &issue_id, fields(json!({ "claim": Value::Object(held) })))?;
            if let Some(s) = &session_id {
                w.patch(Table::LiveSessions, s, fields(json!({ "issueId": issue_id })))?;
            }
        }
        let doing = format!("working on {}", issue_key(r, &i)?);
        let status = Status { doing: Some(&doing), ..Status::default() };
        set_status(w, me, &status, false)?;
    }
    let assignee_ref = if a.get("assignee") == Some(&Value::Null) { None } else { Some(str(a, "assignee", TEXT_MAX)?) };
    let parent_ref = if a.get("parent") == Some(&Value::Null) { None } else { Some(optional_ref(a, "parent", 200)?) };
    // The fields in the order today's call reads them, so the first refusal is the same one.
    let parent_id = match parent_ref {
        None => Some(None),
        Some(Some(p)) => Some(Some(id(&issue_for(r, &access(ctx, r, me), me, p)?).to_owned())),
        Some(None) => None,
    };
    let close_with_open_children = flag(a, "close_with_open_children", false)?;
    let title = str(a, "title", 300)?;
    let assignee_id = match assignee_ref {
        None => Some(None),
        // memberFor answers a member or refuses; it names none only when given none.
        Some(Some(m)) => member_for(r, me, Some(m))?.map(|m| Some(id(&m).to_owned())),
        Some(None) => None,
    };
    let due_date =
        if a.get("due") == Some(&Value::Null) { Some(None) } else { str(a, "due", 10)?.map(|d| Some(d.to_owned())) };
    let change = UpdateIssueArgs {
        issue_id: issue_id.clone(),
        title: title.map(str::to_owned),
        description: description.map(str::to_owned),
        description_revision,
        status: status.map(str::to_owned),
        priority,
        assignee_id,
        due_date,
        labels,
        parent_id,
        close_with_open_children: Some(close_with_open_children),
        session_id,
        run_id: verified.run.clone(),
    };
    update_issue(ctx, w, me, &change, false, None)?;
    if let Some(beside) = after.as_ref().or(before.as_ref()) {
        let now = w.get(Table::Issues, &issue_id)?.ok_or_else(|| fail("not_found", "No such issue"))?;
        if str_of(beside, "projectId") != str_of(&now, "projectId")
            || str_of(beside, "status") != str_of(&now, "status")
        {
            let key = issue_key(r, beside)?;
            return Err(bad(format!("{key} is in another column. Place an issue beside one with the same status.")));
        }
        // move_issue_for takes the card that ends up above it, or the one below.
        let status = str_of(&now, "status").to_owned();
        move_issue_for(ctx, w, me, &now, &status, after.as_ref().map(id), before.as_ref().map(id))?;
    }
    if let Some(comment) = str(a, "comment", TEXT_MAX)? {
        comment_on(ctx, w, me, &issue_id, &link_mentions(r, me, comment)?)?;
    }
    let now = w.get(Table::Issues, &issue_id)?.ok_or_else(|| fail("not_found", "No such issue"))?;
    let (viewer, _) = shown_to(me)?;
    let shown = check(&viewer, now, &in_workspace).ok_or_else(|| fail("not_found", "No such issue"))?;
    let ac = access(ctx, r, me);
    let mut failed = None;
    let out = shown.map(|i| match issue_out(r, &i, &ac) {
        Ok(o) => o,
        Err(e) => {
            failed = Some(e);
            Value::Null
        }
    });
    if let Some(e) = failed {
        return Err(e);
    }
    // Claiming is the start of the work, which is when a branch gets named. GitHub links a pull request to
    // an issue by its key in the branch, title or body, so give the agent a branch that carries it.
    if a.get("claim") != Some(&Value::Bool(true)) {
        return Ok(out);
    }
    let where_ = r.get(Table::Projects, str_of(&i, "projectId"))?.unwrap_or_default();
    let moves = merges_move(r, str_of(&i, "projectId"))?;
    let workspace = str_of(&i, "workspaceId");
    let project = str_of(&i, "projectId");
    let wr = rules_out(rules_of(r, workspace, None)?.as_ref());
    let mut pr = rules_out(rules_of(r, workspace, Some(project))?.as_ref()).unwrap_or(json!({}));
    pr["review"] = review_rules_out(&review_rules_of(r, workspace, project)?);
    let mut rules = json!({ "project": pr });
    if let Some(wr) = wr {
        rules["workspace"] = wr;
    }
    Ok(out.map(|mut o| {
        let key = o["key"].as_str().unwrap_or_default().to_owned();
        let title = o["title"].as_str().unwrap_or_default().to_owned();
        let reminder = if moves {
            format!("Put {key} at the start of the PR title, so merging it closes the issue. If the PR is only part of it, write \"Part of {key}\" in the title instead.")
        } else {
            format!(
                "Put {key} at the start of the PR title, so the PR links to the issue. {} If the PR is only part of it, write \"Part of {key}\" in the title and leave the status.",
                after_merge(&[str_of(&where_, "name").to_owned()])
            )
        };
        if let Value::Object(m) = &mut o {
            m.insert("suggested_branch".into(), json!(branch_name(&key, &title)));
            m.insert("reminder".into(), json!(reminder));
            m.insert("rules".into(), rules);
        }
        o
    }))
}

/// A comment on an issue's activity. TS: agentApi.ts:2008
pub fn issue_comment(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let i = issue_for(r, &access(ctx, r, me), me, issue_ref(a)?)?;
    let body = link_mentions(r, me, need(a, "text")?)?;
    comment_on(ctx, w, me, id(&i), &body)?;
    Ok(plain(json!({ "ok": true })))
}

/// Hand work to another agent: a run of it, about an issue or a project. From a run, the hand-off stays
/// inside the run's folders (runs.rs `summon`). A refusal that wrote on the way (a notice to the device's
/// owner, say) is answered as `{ error }`, which the dispatcher turns into its status.
/// TS: agentApi.ts:2130
pub fn summon(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let agent = member_for(r, me, Some(need_max(a, "to", 60)?))?;
    let Some(agent) = agent.filter(|m| str_of(m, "kind") == "agent") else {
        return Err(bad("You can only summon an agent"));
    };
    let issue = match str(a, "issue", TEXT_MAX)? {
        Some(asked) => Some(issue_for(r, &access(ctx, r, me), me, asked)?),
        None => None,
    };
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let prompt = need(a, "prompt")?;
    let cwd = str(a, "cwd", 500)?;
    let thread = optional_ref(a, "thread", 200)?;
    let parent = sealed_run(ctx, me);
    let (root, channel) = if let Some(thread) = thread {
        let gone = || fail("not_found", "No such thread");
        let message = if is_id_of(thread, Table::Messages) { w.get(Table::Messages, thread)? } else { None };
        let message = message.ok_or_else(gone)?;
        let root = match opt(&message, "parentId") {
            Some(parent) => w.get(Table::Messages, parent)?.ok_or_else(gone)?,
            None => message.clone(),
        };
        let channel = w.get(Table::Channels, str_of(&root, "channelId"))?.ok_or_else(gone)?;
        if root.get("channelId") != message.get("channelId")
            || channel.get("workspaceId") != me.get("workspaceId")
            || parent.as_ref().is_some_and(|p| p.get("channelId") != channel.get("_id"))
            || !access(ctx, r, me).can(&Place::of(&channel), Feature::Chat, Level::View)?
        {
            return Err(gone());
        }
        (Some(root), Some(channel))
    } else {
        (None, None)
    };
    let project_id = project
        .as_ref()
        .map(id)
        .or_else(|| issue.as_ref().and_then(|i| opt(i, "projectId")))
        .or_else(|| channel.as_ref().and_then(|c| opt(c, "projectId")))
        .map(str::to_owned);
    let asked = SummonArgs {
        agent_id: id(&agent).to_owned(),
        prompt: prompt.to_owned(),
        issue_id: issue.as_ref().map(|i| id(i).to_owned()),
        project_id,
        cwd: cwd.map(str::to_owned),
        thread_id: root.as_ref().map(|m| id(m).to_owned()),
        channel_id: channel.as_ref().filter(|_| parent.is_none()).map(|c| id(c).to_owned()),
        ..SummonArgs::default()
    };
    // A person's own connection asks the device's owner when the person would have to.
    let started = if str_of(me, "kind") == "human" {
        run_requests::ask(ctx, w, me, &asked, None, None, None)?
    } else {
        match runs::summon(ctx, w, me, &asked, None)? {
            Ok(run) => Outcome::Queued(run),
            Err(refused) => Outcome::Refused(refused),
        }
    };
    Ok(plain(match started {
        Outcome::Queued(run) => json!({ "run": run }),
        Outcome::Waiting(_) => {
            json!({ "waiting": "The owner of that device was asked to send this. Nothing runs until they do." })
        }
        // A person's call undoes what it wrote on the way. An agent's keeps the refusal it recorded.
        Outcome::Refused(refused) if str_of(me, "kind") == "human" => return Err(refused.into_error()),
        Outcome::Refused(refused) => json!({ "error": { "code": refused.code, "message": refused.message } }),
    }))
}

#[cfg(test)]
mod tests {
    use super::link_name;

    fn link(text: &str, names: &[(&str, &str)]) -> String {
        // Longest first, as link_mentions orders the members.
        let mut all = names.to_vec();
        all.sort_by_key(|(n, _)| std::cmp::Reverse(n.len()));
        all.into_iter().fold(text.to_owned(), |out, (name, id)| link_name(&out, name, id))
    }

    #[test]
    fn a_name_after_an_at_sign_becomes_a_mention_whatever_its_case_but_not_inside_a_longer_name() {
        let names = [("Rohan", "m1"), ("codex@test", "m2"), ("codex", "m3")];
        assert_eq!(link("@CoDeX@test please reply, @codex@test", &names), "<@m2> please reply, <@m2>");
        assert_eq!(link("@rohan. and @Rohan's", &names), "@rohan. and <@m1>'s");
        assert_eq!(link("mail rohan@x and @codex-bot", &names), "mail rohan@x and @codex-bot");
        assert_eq!(link("@codex, @codex_2 @@codex", &names), "<@m3>, @codex_2 @<@m3>");
        // `/@sam/i` does not match "@ſam" or "@\u{212A}" for K: nothing outside ASCII folds into it.
        let names = [("Sam", "m4"), ("Kai", "m5"), ("Émile", "m6")];
        assert_eq!(link("@ſam @\u{212A}ai @ÉMILE @émile", &names), "@ſam @\u{212A}ai <@m6> <@m6>");
    }
}
