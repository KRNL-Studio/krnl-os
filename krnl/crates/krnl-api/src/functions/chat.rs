//! Chat: a channel, its messages newest first, a thread, posting, editing, resolving and deleting.
//! Ports of hub/convex/messages.ts, with the thread bookkeeping of lib/threads.ts, the mention parsing
//! of lib/mentions.ts and what lib/purge.ts does to one message.
//!
//! What posting and editing do for other people (their inbox, agents starting work) is left for the
//! module's full port, and marked where it would go.

use std::collections::HashSet;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::{js_len, js_number, js_trim, truthy};
use super::paging::{page_desc, paginated, PageOpts};
use super::people::{mention_ids, People};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, device_for, folders_of, in_workspace, is_admin, lets, perms_at, require_member, seen_member,
    sees_own, viewer_for, Feature, Folders, Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("messages:channel", Run::Query(channel)),
    ("messages:list", Run::Query(list)),
    ("messages:thread", Run::Query(thread)),
    ("messages:deliver", Run::Mutation(deliver)),
    ("messages:send", Run::Mutation(send)),
    ("messages:edit", Run::Mutation(edit)),
    ("messages:resolve", Run::Mutation(resolve)),
    ("messages:remove", Run::Mutation(remove)),
    ("messages:removeMany", Run::Mutation(remove_many)),
];

/// Replies shown at first, and added each time "load earlier replies" is pressed.
const THREAD_PAGE: f64 = 200.0;

/// The longest message, in UTF-16 units as JavaScript counts a string's length.
const MAX_BODY: usize = 20_000;

/// How stale a channel's `lastMessageAt` may get before a post touches it. Every open workspace and
/// channel view reads the channel, so touching it on every message would wake them all.
const LAST_MESSAGE_PRECISION_MS: i64 = 60_000;

/// What a deleted root keeps in place of its words, so its thread stays (lib/threads.ts).
const DELETED_BODY: &str = "_This message was deleted._";

/// The most messages one `removeMany` takes: more than a person selects by hand, and few enough for one request.
const DELETE_MANY_MAX: usize = 100;

/// How many live runs a refused purge counts before it says "or more" (lib/purge.ts `LIVE_RUNS_SHOWN`).
const LIVE_RUNS_SHOWN: usize = 100;

/// A member's chat level in a channel, where it is filed (`permsAt`).
fn chat_level(ctx: &Ctx, r: &Read, member: &Doc, channel: &Doc) -> AppResult<Level> {
    Ok(perms_at(ctx, r, member, &Place::of(channel))?.chat)
}

/// What a channel's reader holds: the channel, the caller's membership and their chat level there.
struct Readable {
    channel: Visible<Doc>,
    viewer: Viewer,
    chat: Level,
}

/// Read access to a channel for the caller (`readable`), or None.
fn readable(ctx: &Ctx, r: &Read, channel_id: &str) -> AppResult<Option<Readable>> {
    let Some(channel) = r.get(Table::Channels, channel_id)? else { return Ok(None) };
    let Some((viewer, me)) = seen_member(ctx, r, str_of(&channel, "workspaceId"))? else { return Ok(None) };
    let chat = chat_level(ctx, r, me.get(), &channel)?;
    let may_read = |v: &Viewer, c: &Doc| in_workspace(v, c) && chat >= Level::View;
    let Some(channel) = check(&viewer, channel, &may_read) else { return Ok(None) };
    Ok(Some(Readable { channel, viewer, chat }))
}

/// A message as a page item (`enrich`): `{author, message, names}`, where `names` holds the name of
/// each member it mentions who is still there.
fn enrich(message: Visible<Doc>, people: &mut People) -> AppResult<Visible<Value>> {
    let author = people.author(str_of(message.get(), "authorId"))?;
    let mentions =
        message.get().get("mentions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    let names = people.names(mentions)?;
    Ok(message.map(|message| json!({ "author": author, "message": message, "names": names })))
}

// Arguments are checked as their validators check them: a field the validator does not name is refused.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelArgs {
    channel_id: String,
}

pub fn channel(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ChannelArgs { channel_id } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let Some(Readable { channel, chat, .. }) = readable(ctx, r, &channel_id)? else { return Ok(Visible::empty()) };
    let can_post = !truthy(channel.get().get("archivedAt")) && chat >= Level::Comment;
    Ok(channel.map(|c| json!({ "canPost": can_post, "channel": c })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    channel_id: String,
    pagination_opts: PageOpts,
}

/// Top-level messages, newest first, a page at a time.
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { channel_id, pagination_opts } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let Some(Readable { channel, viewer, .. }) = readable(ctx, r, &channel_id)? else {
        // Today's own answer for a channel the caller cannot read, not the engine's page shape.
        return Ok(Visible::empty().map(|_: Value| json!({ "continueCursor": "", "isDone": true, "page": [] })));
    };
    let in_channel = |v: &Viewer, m: &Doc| in_workspace(v, m) && str_of(m, "channelId") == channel_id;
    let top_level = [("channelId", json!(channel_id)), ("parentId", Value::Null)];
    let (rows, done, cursor) = page_desc(r, &viewer, Table::Messages, &top_level, &pagination_opts, &in_channel)?;
    let mut people = People::new(r);
    let page = rows.into_iter().map(|m| enrich(m, &mut people)).collect::<AppResult<Vec<_>>>()?;
    Ok(channel.zip(Visible::from_rows(page).flatten()).map(|(_, page)| paginated(page, done, cursor)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadArgs {
    root_id: String,
    #[serde(default, deserialize_with = "optional")]
    limit: Option<f64>,
}

/// A thread: the root and its newest replies, oldest first. `hasEarlier` says older replies exist.
pub fn thread(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ThreadArgs { root_id, limit } = args(a)?;
    id_arg(&root_id, Table::Messages, "rootId")?;
    let Some(root) = r.get(Table::Messages, &root_id)? else { return Ok(Visible::empty()) };
    let channel_id = str_of(&root, "channelId").to_owned();
    let Some(Readable { viewer, .. }) = readable(ctx, r, &channel_id)? else { return Ok(Visible::empty()) };
    let in_channel = |v: &Viewer, m: &Doc| in_workspace(v, m) && str_of(m, "channelId") == channel_id;
    let Some(root) = check(&viewer, root, &in_channel) else { return Ok(Visible::empty()) };
    let size = (limit.unwrap_or(THREAD_PAGE).floor().clamp(1.0, 2000.0) as usize).max(1);
    // The newest `size` replies, and whether one older than them exists.
    let (mut rows, has_earlier) = r
        .scan(Table::Messages, &[("parentId", json!(root_id))], Order::Desc, None)?
        .visible_page(&viewer, &in_channel, size);
    rows.reverse();
    let mut people = People::new(r);
    let replies = rows.into_iter().map(|m| enrich(m, &mut people)).collect::<AppResult<Vec<_>>>()?;
    let root = enrich(root, &mut people)?;
    Ok(root
        .zip(Visible::from_rows(replies).flatten())
        .map(|(root, replies)| json!({ "hasEarlier": has_earlier, "replies": replies, "root": root })))
}

/// A message's kind (schema.ts messageKind).
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Note,
    Question,
    Result,
    Status,
    System,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Note => "note",
            Kind::Question => "question",
            Kind::Result => "result",
            Kind::Status => "status",
            Kind::System => "system",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendArgs {
    channel_id: String,
    body: String,
    #[serde(default, deserialize_with = "optional")]
    parent_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<Kind>,
    #[serde(default, deserialize_with = "optional")]
    needs_reply: Option<bool>,
}

/// What a post did not reach (`Reach`): mentioned members who cannot see the channel, and whether a
/// question reached anyone at all.
struct Posted {
    id: String,
    not_told: Vec<Value>,
    nobody_told: bool,
}

/// Whether a member can see a channel on their own, with no runs counted, so a mention there reaches
/// them (`hears`). An agent's device owner must be let into its folders too, as when it is handed work.
fn hears(ctx: &Ctx, r: &Read, folders: &Folders, member: &Doc, channel: &Doc) -> AppResult<bool> {
    if !sees_own(r, folders, member, &Place::of(channel), Some(Feature::Chat))? {
        return Ok(false);
    }
    Ok(str_of(member, "kind") != "agent" || lets(ctx, r, folders, Place::of(channel).folder_id.as_deref(), member)?)
}

/// Only an owner or admin chooses who sees what, and only a person can be let into a project's
/// channel from a message.
fn can_share(me: &Doc, m: &Doc, channel: &Doc) -> bool {
    is_admin(me) && str_of(m, "kind") == "human" && truthy(channel.get("projectId"))
}

/// Who a body mentions (`mentionsIn`): members of this workspace who are still in it. Of those,
/// `hear` can see the channel and are told; `not_told` cannot, and are reported to the sender.
#[derive(Default)]
struct Found {
    mentions: Vec<String>,
    hear: Vec<Doc>,
    not_told: Vec<Value>,
}

fn mentions_in(ctx: &Ctx, w: &Write, me: &Doc, channel: &Doc, body: &str) -> AppResult<Found> {
    let folders = folders_of(ctx, w, str_of(me, "workspaceId"))?;
    let mut out = Found::default();
    for raw in mention_ids(body) {
        let Some(m) = w.get(Table::Members, &raw)? else { continue };
        if str_of(&m, "workspaceId") != str_of(me, "workspaceId") || truthy(m.get("removed")) {
            continue;
        }
        out.mentions.push(str_of(&m, "_id").to_owned());
        // An agent mentioned with one of its sessions (`<@id>#7f3a`) reaches that session: left for the agents port.
        // An archived agent keeps its name in the text and is told nothing.
        if truthy(m.get("archivedAt")) {
            continue;
        }
        if hears(ctx, w, &folders, &m, channel)? {
            out.hear.push(m);
        } else {
            out.not_told.push(json!({ "canShare": can_share(me, &m, channel), "id": m["_id"], "name": m["name"] }));
        }
    }
    Ok(out)
}

fn push_once(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|x| x == id) {
        list.push(id.to_owned());
    }
}

/// Record a reply in its thread (`noteReply`): the count, when it was last replied to, and everyone
/// who has spoken in it. Returns those voices. A root from before `voices` existed is read once,
/// from its first 200 replies, and kept from then on.
fn note_reply(w: &Write, viewer: &Viewer, root: &Doc, author_id: &str, at: i64) -> AppResult<Vec<String>> {
    let root_id = str_of(root, "_id");
    let mut voices: Vec<String> = Vec::new();
    match root.get("voices").and_then(Value::as_array) {
        Some(kept) => kept.iter().filter_map(Value::as_str).for_each(|id| push_once(&mut voices, id)),
        None => {
            push_once(&mut voices, str_of(root, "authorId"));
            let channel_id = str_of(root, "channelId");
            let in_thread = |v: &Viewer, m: &Doc| in_workspace(v, m) && str_of(m, "channelId") == channel_id;
            let (earlier, _) = w
                .scan(Table::Messages, &[("parentId", json!(root_id))], Order::Asc, None)?
                .visible_page(viewer, &in_thread, 200);
            for m in &earlier {
                push_once(&mut voices, str_of(m.get(), "authorId"));
            }
        }
    }
    push_once(&mut voices, author_id);
    let count = root.get("replyCount").and_then(Value::as_f64).unwrap_or(0.0) + 1.0;
    w.patch(
        Table::Messages,
        root_id,
        fields(json!({ "replyCount": js_number(count), "lastReplyAt": at, "voices": voices })),
    )?;
    Ok(voices)
}

/// Who hears a question that mentions nobody who can see it (`askees`): everyone else in the thread
/// it was asked in. An agent asking outside a thread asks the person it works for: whoever started
/// its run, or else its device's owner. A person asking the room is told that nobody heard.
fn askees(ctx: &Ctx, w: &Write, me: &Doc, channel: &Doc, voices: &[String]) -> AppResult<Vec<Doc>> {
    let folders = folders_of(ctx, w, str_of(me, "workspaceId"))?;
    let mut out = Vec::new();
    for id in voices.iter().filter(|id| id.as_str() != str_of(me, "_id")) {
        let Some(x) = w.get(Table::Members, id)? else { continue };
        if !truthy(x.get("removed")) && !truthy(x.get("archivedAt")) && hears(ctx, w, &folders, &x, channel)? {
            out.push(x);
        }
    }
    if !out.is_empty() || str_of(me, "kind") != "agent" {
        return Ok(out);
    }
    // `send` names no run, so the person is the device's owner.
    let Some(device) = device_for(ctx, w, me)? else { return Ok(out) };
    if !truthy(device.owner.get("removed")) && hears(ctx, w, &folders, &device.owner, channel)? {
        out.push(device.owner.clone());
    }
    Ok(out)
}

/// Comment access to chat where a channel is filed (`assertCanAt(..., 'chat', 'comment', noun)`),
/// which posting, editing, resolving and deleting all need.
fn need_comment(ctx: &Ctx, w: &Write, me: &Doc, channel: &Doc, noun: &str) -> AppResult<()> {
    assert_can_at(ctx, w, me, &Place::of(channel), Feature::Chat, Level::Comment, noun)
}

/// Nothing changes in an archived channel (`archivedText`). Its messages can still be deleted.
fn not_archived(channel: &Doc) -> AppResult<()> {
    if truthy(channel.get("archivedAt")) {
        return Err(AppError::app(
            "bad_request",
            format!("#{} is archived. An owner or admin can restore it.", str_of(channel, "name")),
        ));
    }
    Ok(())
}

/// Post as a member (`postMessage`), and say what the post did not reach. Permission is checked here.
fn post_message(ctx: &Ctx, w: &Write, viewer: &Viewer, me: &Doc, channel: &Doc, a: SendArgs) -> AppResult<Posted> {
    need_comment(ctx, w, me, channel, "channel")?;
    not_archived(channel)?;
    let body = js_trim(&a.body);
    if body.is_empty() {
        return Err(AppError::app("bad_request", "Say something first"));
    }
    if js_len(body) > MAX_BODY {
        return Err(AppError::app("bad_request", "That message is too long"));
    }
    let channel_id = str_of(channel, "_id");

    let mut root = None;
    if let Some(parent) = &a.parent_id {
        let found = w.get(Table::Messages, parent)?.filter(|m| str_of(m, "channelId") == channel_id);
        let Some(found) = found else { return Err(AppError::app("not_found", "No such thread")) };
        // Threads are one level deep: a reply to a reply goes to its root.
        root = match found.get("parentId").and_then(Value::as_str) {
            Some(up) => w.get(Table::Messages, up)?,
            None => Some(found),
        };
    }

    let found = mentions_in(ctx, w, me, channel, body)?;
    let now = now_ms() as i64;
    let me_id = str_of(me, "_id");
    let kind = match a.kind {
        None | Some(Kind::System) => Kind::Note,
        Some(k) => k,
    };
    let mut doc = fields(json!({
        "workspaceId": me["workspaceId"],
        "channelId": channel_id,
        "authorId": me_id,
        "body": body,
        "kind": kind.name(),
        "mentions": found.mentions,
    }));
    if let Some(root) = &root {
        doc.insert("parentId".into(), root["_id"].clone());
    }
    if a.needs_reply == Some(true) {
        doc.insert("needsReply".into(), json!(true));
    }
    let id = w.insert(Table::Messages, doc)?;
    let last = channel.get("lastMessageAt").and_then(Value::as_f64);
    if !truthy(channel.get("lastMessageAt")) || last.is_some_and(|t| now as f64 - t > LAST_MESSAGE_PRECISION_MS as f64)
    {
        w.patch(Table::Channels, channel_id, fields(json!({ "lastMessageAt": now })))?;
    }
    // A reply tells the thread's author and whoever else has spoken in it.
    let voices = match &root {
        Some(root) => note_reply(w, viewer, root, me_id, now)?,
        None => Vec::new(),
    };

    // Everyone who heard: the sender, and the mentioned who can see the channel. Their inbox entries
    // (`tellMentioned`) are left for the inbox port; one person alone is never notified of their own post.
    let mut told = vec![me_id.to_owned()];
    for m in &found.hear {
        push_once(&mut told, str_of(m, "_id"));
    }
    let mut nobody_told = false;
    if a.needs_reply == Some(true) && told.len() == 1 {
        let asked = askees(ctx, w, me, channel, &voices)?;
        for x in &asked {
            // Their "asked a question" entry is left for the inbox port.
            push_once(&mut told, str_of(x, "_id"));
        }
        nobody_told = asked.is_empty();
        // Say so on the question itself, so it does not sit in the channel as "Needs a reply" for no one.
        if nobody_told {
            w.patch(Table::Messages, &id, fields(json!({ "noOneAsked": true })))?;
        }
    }
    // Voices not yet told get a "replied in a thread" entry, and agents in `found.hear` start work
    // (`addressAgents`): both are left for the inbox and agents ports.
    Ok(Posted { id, not_told: found.not_told, nobody_told })
}

/// Post as a member (`post`), a person from the browser or an agent over the API, and return the
/// message's id. `a` is `PostArgs`. Permission is checked here, so every caller gets the same rules.
#[allow(dead_code, reason = "T4's runs port is its first caller")]
pub(crate) fn post(ctx: &Ctx, w: &Write, viewer: &Viewer, me: &Doc, a: Value) -> AppResult<String> {
    let a: SendArgs = args(a)?;
    let channel = w.get(Table::Channels, &a.channel_id)?.filter(|c| c.get("workspaceId") == me.get("workspaceId"));
    let Some(channel) = channel else { return Err(AppError::app("not_found", "No such channel")) };
    Ok(post_message(ctx, w, viewer, me, &channel, a)?.id)
}

/// The shared start of `send` and `deliver` (`sendAs`): the caller must be in the channel's workspace,
/// and a system message is posted as a note.
fn send_as(ctx: &Ctx, w: &Write, a: SendArgs) -> AppResult<Posted> {
    id_arg(&a.channel_id, Table::Channels, "channelId")?;
    if let Some(p) = &a.parent_id {
        id_arg(p, Table::Messages, "parentId")?;
    }
    let channel =
        w.get(Table::Channels, &a.channel_id)?.ok_or_else(|| AppError::app("not_found", "No such channel"))?;
    let me = require_member(ctx, w, str_of(&channel, "workspaceId"))?;
    post_message(ctx, w, &viewer_for(&me), &me, &channel, a)
}

/// Send a message: its id. The app uses `deliver`; the seed script and tests use this.
pub fn send(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    Ok(json!(send_as(ctx, w, args(a)?)?.id))
}

/// Send a message, and say who it did not reach, so the app can tell the sender.
pub fn deliver(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Posted { id, not_told, nobody_told } = send_as(ctx, w, args(a)?)?;
    Ok(json!({ "id": id, "nobodyTold": nobody_told, "notTold": not_told }))
}

/// A message the caller can see (`own`): the message, the caller's membership and its channel. One
/// they cannot see is gone, before anything says whose it is.
struct Own {
    m: Doc,
    viewer: Viewer,
    me: Doc,
    channel: Doc,
}

fn own(ctx: &Ctx, w: &Write, id: &str) -> AppResult<Own> {
    let gone = || AppError::app("not_found", "That message is gone");
    let m = w.get(Table::Messages, id)?.ok_or_else(gone)?;
    let me = require_member(ctx, w, str_of(&m, "workspaceId"))?;
    let channel = match w.get(Table::Channels, str_of(&m, "channelId"))? {
        Some(c) if chat_level(ctx, w, &me, &c)? >= Level::View => c,
        _ => return Err(gone()),
    };
    Ok(Own { m, viewer: viewer_for(&me), me, channel })
}

/// Whether a message was deleted (`isDeleted`). A root deleted before `deletedAt` existed is known by its words.
pub(crate) fn is_deleted(m: &Doc) -> bool {
    m.contains_key("deletedAt") || (str_of(m, "body") == DELETED_BODY && m.contains_key("editedAt"))
}

fn mentions_of(m: &Doc) -> Vec<&str> {
    m.get("mentions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditArgs {
    id: String,
    body: String,
}

/// Edit your own message (`edit`, `editMessage`), while you may still write in its channel. Mentions
/// follow the same rules as a post. Returns who the new mentions did not reach.
pub fn edit(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let EditArgs { id, body } = args(a)?;
    id_arg(&id, Table::Messages, "id")?;
    let Own { m, me, channel, .. } = own(ctx, w, &id)?;
    if str_of(&m, "authorId") != str_of(&me, "_id") {
        return Err(AppError::app("forbidden", "You can only edit your own messages"));
    }
    if is_deleted(&m) {
        return Err(AppError::app("bad_request", "That message was deleted, so it cannot be edited"));
    }
    need_comment(ctx, w, &me, &channel, "message")?;
    not_archived(&channel)?;
    let clean = js_trim(&body);
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "A message cannot be empty; delete it instead"));
    }
    if js_len(clean) > MAX_BODY {
        return Err(AppError::app("bad_request", "That message is too long"));
    }
    let found = mentions_in(ctx, w, &me, &channel, clean)?;
    w.patch(
        Table::Messages,
        &id,
        fields(json!({ "body": clean, "mentions": found.mentions, "editedAt": now_ms() as i64 })),
    )?;
    let before = mentions_of(&m);
    // Telling the newly mentioned (`tellMentioned`) and starting agents among them (`addressAgents`) are left for the inbox and agents ports.
    let fresh = found.hear.iter().filter(|x| !before.contains(&str_of(x, "_id"))).count();
    if truthy(m.get("noOneAsked")) && fresh > 0 {
        w.patch(Table::Messages, &id, fields(json!({ "noOneAsked": null })))?;
    }
    let not_told: Vec<Value> =
        found.not_told.into_iter().filter(|x| !before.contains(&x["id"].as_str().unwrap_or_default())).collect();
    Ok(json!({ "nobodyTold": false, "notTold": not_told }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveArgs {
    id: String,
    resolved: bool,
}

/// Close a question, or reopen it. A reopened one keeps `resolved: false`.
pub fn resolve(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ResolveArgs { id, resolved } = args(a)?;
    id_arg(&id, Table::Messages, "id")?;
    let Own { me, channel, .. } = own(ctx, w, &id)?;
    need_comment(ctx, w, &me, &channel, "message")?;
    not_archived(&channel)?;
    w.patch(Table::Messages, &id, fields(json!({ "resolved": resolved })))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    id: String,
}

/// Delete a message: your own, or anyone's for an owner or admin.
pub fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveArgs { id } = args(a)?;
    id_arg(&id, Table::Messages, "id")?;
    let Own { m, viewer, me, channel } = own(ctx, w, &id)?;
    if str_of(&m, "authorId") != str_of(&me, "_id") && !is_admin(&me) {
        return Err(AppError::app("forbidden", "You can only delete your own messages"));
    }
    need_comment(ctx, w, &me, &channel, "message")?;
    remove_message(w, &viewer, &m)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveManyArgs {
    workspace_id: String,
    ids: Vec<String>,
}

/// Delete several messages at once (`removeMany`, `removeManyFor`), each checked as one delete is.
/// One that cannot go is skipped, saying why, and the rest still go.
pub fn remove_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveManyArgs { workspace_id, ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &ids {
        id_arg(id, Table::Messages, "ids")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    let viewer = viewer_for(&me);
    if ids.len() > DELETE_MANY_MAX {
        return Err(AppError::app("bad_request", format!("ids: delete at most {DELETE_MANY_MAX} messages at once")));
    }
    let anyones = is_admin(&me);
    let can = access(ctx, w, &me);
    let mut deleted = 0;
    let mut skipped = Vec::new();
    let mut seen = HashSet::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        let m = w.get(Table::Messages, id)?.filter(|m| str_of(m, "workspaceId") == str_of(&me, "workspaceId"));
        let channel = match &m {
            Some(m) => w.get(Table::Channels, str_of(m, "channelId"))?,
            None => None,
        };
        let chat = match &channel {
            Some(c) => can.at(&Place::of(c))?.chat,
            None => Level::None,
        };
        let skip = match &m {
            Some(_) if chat < Level::View => Some("gone"),
            None => Some("gone"),
            Some(m) if is_deleted(m) => Some("already deleted"),
            Some(m) if str_of(m, "authorId") != str_of(&me, "_id") && !anyones => Some("not yours"),
            Some(_) if chat < Level::Comment => Some("you cannot write in its channel"),
            Some(m) => {
                remove_message(w, &viewer, m)?;
                deleted += 1;
                None
            }
        };
        if let Some(reason) = skip {
            skipped.push(json!({ "id": id, "reason": reason }));
        }
    }
    Ok(json!({ "deleted": deleted, "skipped": skipped }))
}

/// Delete a message for good (`removeMessage`). A reply goes and its thread counts one fewer. A root
/// with replies keeps its place, marked deleted so nobody can edit it back, until its last reply goes.
fn remove_message(w: &Write, viewer: &Viewer, m: &Doc) -> AppResult<()> {
    let id = str_of(m, "_id");
    if truthy(m.get("parentId")) || !has_replies(w, viewer, id)? {
        return purge_message(w, viewer, m);
    }
    let deleted = json!({
        "body": DELETED_BODY,
        "mentions": [],
        "deletedAt": now_ms() as i64,
        "editedAt": null,
        "needsReply": null,
        "noOneAsked": null,
        "resolved": null,
    });
    w.patch(Table::Messages, id, fields(deleted))?;
    Ok(())
}

fn has_replies(w: &Write, viewer: &Viewer, id: &str) -> AppResult<bool> {
    let (first, _) =
        w.scan(Table::Messages, &[("parentId", json!(id))], Order::Asc, None)?.visible_page(viewer, &in_workspace, 1);
    Ok(!first.is_empty())
}

/// The ids of the rows in `table` whose `field` names `id`, for a purge to remove.
fn rows_naming(w: &Write, viewer: &Viewer, table: Table, field: &str, id: &str) -> AppResult<Vec<String>> {
    let (rows, _) =
        w.scan(table, &[(field, json!(id))], Order::Asc, None)?.visible_page(viewer, &in_workspace, usize::MAX);
    Ok(rows.iter().map(|r| str_of(r.get(), "_id").to_owned()).collect())
}

/// Why a message cannot be purged now (`refusalFor`), checked before anything is written: its
/// replies are other people's, and a run still working in its thread would vanish under its runner.
fn refusal_for(w: &Write, viewer: &Viewer, id: &str) -> AppResult<Option<String>> {
    if has_replies(w, viewer, id)? {
        return Ok(Some("This message has replies; step 2 replaces it with a deleted line instead".into()));
    }
    let live = |v: &Viewer, run: &Doc| in_workspace(v, run) && matches!(str_of(run, "status"), "queued" | "running");
    let (runs, _) = w.scan(Table::Runs, &[("threadId", json!(id))], Order::Asc, None)?.visible_page(
        viewer,
        &live,
        LIVE_RUNS_SHOWN + 1,
    );
    if runs.is_empty() {
        return Ok(None);
    }
    let more = if runs.len() > LIVE_RUNS_SHOWN { "+" } else { "" };
    Ok(Some(format!("Stop the runs on this first ({}{more} running or queued)", runs.len().min(LIVE_RUNS_SHOWN))))
}

/// Remove a message and everything beneath it (lib/purge.ts `purge`, from a message): the inbox items
/// about it, then the runs started in its thread with their own items, then the message. A reply's
/// thread is seen to once the reply has gone.
fn purge_message(w: &Write, viewer: &Viewer, m: &Doc) -> AppResult<()> {
    let id = str_of(m, "_id");
    if let Some(why) = refusal_for(w, viewer, id)? {
        return Err(AppError::app("conflict", why));
    }
    // Today's backend also logs the purge in `deletions` (kind, id, who, counts): the store has no such table yet.
    for n in rows_naming(w, viewer, Table::Notifications, "messageId", id)? {
        w.delete(Table::Notifications, &n)?;
    }
    for run in rows_naming(w, viewer, Table::Runs, "threadId", id)? {
        for n in rows_naming(w, viewer, Table::Notifications, "runId", &run)? {
            w.delete(Table::Notifications, &n)?;
        }
        // A run's `runIssues` go with it in today's backend: the store has no such table yet.
        w.delete(Table::Runs, &run)?;
    }
    w.delete(Table::Messages, id)?;
    match m.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        Some(root) => reply_gone(w, viewer, root),
        None => Ok(()),
    }
}

/// A reply has gone for good (`replyGone`): its thread counts one fewer, and a deleted root left with
/// no replies goes too.
fn reply_gone(w: &Write, viewer: &Viewer, root_id: &str) -> AppResult<()> {
    let Some(root) = w.get(Table::Messages, root_id)? else { return Ok(()) };
    let empty = is_deleted(&root) && !has_replies(w, viewer, root_id)?;
    if empty && refusal_for(w, viewer, root_id)?.is_none() {
        return purge_message(w, viewer, &root);
    }
    let count = root.get("replyCount").and_then(Value::as_f64).unwrap_or(1.0);
    w.patch(Table::Messages, root_id, fields(json!({ "replyCount": js_number((count - 1.0).max(0.0)) })))?;
    Ok(())
}
