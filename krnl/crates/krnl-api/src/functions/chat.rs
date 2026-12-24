//! Chat: a channel, its messages newest first, a thread, posting, editing, resolving and deleting.
//! Ports of hub/convex/messages.ts, with the thread bookkeeping of lib/threads.ts, the mention parsing
//! of lib/mentions.ts. Deleting one for good is the purge (purge.rs), as lib/purge.ts does it.
//!
//! Posting and editing tell the people they reach through lib/notify.ts, and put the agents they address to work
//! (`addressAgents`, through lib/agentHooks.ts `onAgentAddressed`).
//!
//! The agent API writes through the same member-level helpers as the app (`post_message`, `edit_message`,
//! `assert_can_write`, `remove_message`, `remove_many_for`), each taking the acting member, so an agent gets
//! exactly the rules a person gets.

use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{answered_at, Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::shapes::plain;
use super::agent_hooks::{on_agent_addressed, Addressed};
use super::args::{args, id_arg, optional};
use super::attached_files::{attach_to_message, check_files, drop_message_files, FileArg};
use super::folders::folders_settled;
use super::js::{js_len, js_number, js_trim, truthy};
use super::notify::{acting_runs, notify, signed, Notice};
use super::paging::{page_by, page_desc, paginated, PageOpts};
use super::people::{mention_ids, People};
use super::purge::{purge, Options, Root, RootKind};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, decider_for, device_for, directory_of, folders_of, in_workspace, is_admin, lets, perms_at,
    perms_for, require_member, seen_member, sees_own, unique, viewer_for, widens, Decision, Feature, Folders, Level,
    Perms, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("messages:channel", Run::Query(channel)),
    ("messages:list", Run::Query(list)),
    ("messages:thread", Run::Query(thread)),
    ("messages:threads", Run::Query(threads)),
    ("messages:deliver", Run::Mutation(deliver)),
    ("messages:send", Run::Mutation(send)),
    ("messages:edit", Run::Mutation(edit)),
    ("messages:resolve", Run::Mutation(resolve)),
    ("messages:remove", Run::Mutation(remove)),
    ("messages:removeMany", Run::Mutation(remove_many)),
    ("messages:shareMention", Run::Mutation(share_mention)),
];

/// Replies shown at first, and added each time "load earlier replies" is pressed.
const THREAD_PAGE: f64 = 200.0;

/// The longest message, in UTF-16 units as JavaScript counts a string's length.
const MAX_BODY: usize = 20_000;

/// How stale a channel's `lastMessageAt` may get before a post touches it. Every open workspace and
/// channel view reads the channel, so touching it on every message would wake them all.
const LAST_MESSAGE_PRECISION_MS: i64 = 60_000;

pub(super) use krnl_store::DELETED_BODY;

/// The most messages one `removeMany` takes: more than a person selects by hand, and few enough for one request.
const DELETE_MANY_MAX: usize = 100;

/// A member's chat level in a channel, where it is filed (`permsAt`).
fn chat_level(ctx: &Ctx, r: &Read, member: &Doc, channel: &Doc) -> AppResult<Level> {
    Ok(perms_at(ctx, r, member, &Place::of(channel))?.chat)
}

/// What a channel's reader holds: the channel, the caller's membership and their chat level there.
pub(super) struct Readable {
    pub(super) channel: Visible<Doc>,
    pub(super) viewer: Viewer,
    pub(super) me: Doc,
    chat: Level,
}

/// Read access to a channel for the caller (`readable`), or None. Of the channel, only its place (`Read::place`): each
/// message moves its last message's time, and its messages hear of that by themselves.
fn readable(ctx: &Ctx, r: &Read, channel_id: &str) -> AppResult<Option<Readable>> {
    seen_channel(ctx, r, r.place(Table::Channels, channel_id)?)
}

/// `readable`, with the whole channel.
pub(super) fn whole_channel(ctx: &Ctx, r: &Read, channel_id: &str) -> AppResult<Option<Readable>> {
    seen_channel(ctx, r, r.one(Table::Channels, channel_id)?)
}

fn seen_channel(ctx: &Ctx, r: &Read, channel: Option<Doc>) -> AppResult<Option<Readable>> {
    let Some(channel) = channel else { return Ok(None) };
    let Some((viewer, me)) = seen_member(ctx, r, str_of(&channel, "workspaceId"))? else { return Ok(None) };
    let chat = chat_level(ctx, r, me.get(), &channel)?;
    let may_read = |v: &Viewer, c: &Doc| in_workspace(v, c) && chat >= Level::View;
    let Some(channel) = check(&viewer, channel, &may_read) else { return Ok(None) };
    Ok(Some(Readable { channel, viewer, me: me.into_inner(), chat }))
}

/// A message as a page item (`enrich`): `{author, message, names}`, where `names` holds the name of
/// each member it mentions who is still there.
fn enrich(message: Visible<Doc>, people: &mut People) -> AppResult<Visible<Value>> {
    let author = people.author(str_of(message.get(), "authorId"))?;
    let mentions =
        message.get().get("mentions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    let names = people.names(mentions)?;
    Ok(message.map(|mut message| {
        message.remove("mcpSource");
        let body = message_body(&message);
        if body != str_of(&message, "body") {
            message.insert("body".to_owned(), json!(body));
            message.remove("issueId");
        }
        json!({ "author": author, "message": message, "names": names })
    }))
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
    let Some(Readable { channel, chat, .. }) = whole_channel(ctx, r, &channel_id)? else { return Ok(Visible::empty()) };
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
    in_channel_page(ctx, r, a, |channel_id, viewer, opts, keep| {
        let top_level = [("channelId", json!(channel_id)), ("parentId", Value::Null)];
        page_desc(r, viewer, Table::Messages, &top_level, opts, keep)
    })
}

/// The first message of each thread, the last answered first, a page at a time.
pub fn threads(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    in_channel_page(ctx, r, a, |channel_id, viewer, opts, keep| {
        page_by(&answered_at, viewer, opts, keep, |after| r.threads_in(channel_id, after))
    })
}

type Keep<'a> = &'a dyn Fn(&Viewer, &Doc) -> bool;

/// A page of a channel's messages, for someone who may read the channel.
fn in_channel_page(
    ctx: &Ctx,
    r: &Read,
    a: Value,
    page: impl FnOnce(&str, &Viewer, &PageOpts, Keep) -> AppResult<(Vec<Visible<Doc>>, bool, String)>,
) -> Reply {
    let ListArgs { channel_id, pagination_opts } = args(a)?;
    id_arg(&channel_id, Table::Channels, "channelId")?;
    let Some(Readable { channel, viewer, .. }) = readable(ctx, r, &channel_id)? else {
        // Today's own answer for a channel the caller cannot read, not the engine's page shape.
        return Ok(Visible::empty().map(|_: Value| json!({ "continueCursor": "", "isDone": true, "page": [] })));
    };
    let in_channel = |v: &Viewer, m: &Doc| in_workspace(v, m) && str_of(m, "channelId") == channel_id;
    let (rows, done, cursor) = page(&channel_id, &viewer, &pagination_opts, &in_channel)?;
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
    let Some(root) = r.one(Table::Messages, &root_id)? else { return Ok(Visible::empty()) };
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
pub(crate) enum Kind {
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
    send_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    parent_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<Kind>,
    #[serde(default, deserialize_with = "optional")]
    needs_reply: Option<bool>,
    /// Uploads the message carries (the core's own: today's backend takes no files in chat).
    #[serde(default, deserialize_with = "optional")]
    files: Option<Vec<FileArg>>,
    /// The AI the reply box said will answer this reply, which tags nobody (thread_answers.rs).
    #[serde(default, deserialize_with = "optional")]
    answer_by: Option<String>,
    /// The writer made this reply a note for people, so no AI in the thread is told of it.
    #[serde(default, deserialize_with = "optional")]
    people_only: Option<bool>,
}

/// What a post says (TS `PostArgs`). `send` and `deliver` give the first five; the agent API also names
/// the issue it is about, and the run and the agent session posting it.
#[derive(Default)]
pub(crate) struct PostArgs {
    pub(crate) channel_id: String,
    pub(crate) body: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) kind: Option<Kind>,
    pub(crate) needs_reply: Option<bool>,
    pub(crate) issue_id: Option<String>,
    pub(crate) run_id: Option<String>,
    /// The agent session posting it (KOB-13), so a reply in its thread reaches that session.
    pub(crate) session_id: Option<String>,
    /// Uploads the message carries; with one, the words may be left out.
    pub(crate) files: Vec<FileArg>,
    pub(crate) answer_by: Option<String>,
    pub(crate) people_only: bool,
}

/// What a post or an edit did not do (`Reach`): the mentioned members who cannot see the channel, each
/// `{ canShare, id, name }`, and whether a question reached anyone at all.
pub(crate) struct Reach {
    pub(crate) not_told: Vec<Value>,
    pub(crate) nobody_told: bool,
}

/// What `post_message` answers: the new message's id, and what it did not reach.
pub(crate) struct Posted {
    pub(crate) id: String,
    pub(crate) reach: Reach,
    /// The agents a run has it for: a new one, the one waiting, or one to follow the one going.
    pub(crate) started: Vec<String>,
}

/// Whether a member can see a channel on their own, with no runs counted, so a mention there reaches
/// them (`hears`). An agent's device owner must be let into its folders too, as when it is handed work.
pub(super) fn hears(ctx: &Ctx, r: &Read, folders: &Folders, member: &Doc, channel: &Doc) -> AppResult<bool> {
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
    names: HashMap<String, String>,
    hear: Vec<Doc>,
    not_told: Vec<Value>,
    sessions: HashMap<String, String>,
}

// TS: messages.ts:154
fn session_handle<'b>(body: &'b str, id: &str) -> Option<&'b str> {
    let prefix = format!("<@{id}>#");
    body.match_indices(prefix.as_str()).find_map(|(at, matched)| {
        let after = &body[at + matched.len()..];
        let n = after.bytes().take(40).take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit()).count();
        let word_after = after.as_bytes().get(n).is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
        (n >= 4 && !word_after).then_some(&after[..n])
    })
}

fn mentions_in(ctx: &Ctx, w: &Write, me: &Doc, channel: &Doc, body: &str) -> AppResult<Found> {
    let folders = folders_of(ctx, w, str_of(me, "workspaceId"))?;
    let directory = directory_of(ctx, w, me)?;
    let mut out = Found::default();
    for raw in mention_ids(body) {
        if !is_id_of(&raw, Table::Members) {
            continue;
        }
        let Some(m) = w.get(Table::Members, &raw)? else { continue };
        if str_of(&m, "workspaceId") != str_of(me, "workspaceId") || truthy(m.get("removed")) {
            continue;
        }
        // Someone hidden from a guest stays an id in the text, named to no one.
        if let Some(directory) = &directory {
            if !directory.sees(ctx, w, &m)? {
                continue;
            }
        }
        out.mentions.push(str_of(&m, "_id").to_owned());
        out.names.insert(str_of(&m, "_id").to_owned(), str_of(&m, "name").to_owned());
        // TS: messages.ts:172. A named session is looked up before an archived agent is passed over.
        if str_of(&m, "kind") == "agent" {
            if let Some(handle) = session_handle(body, str_of(&m, "_id")) {
                if let Some(session) =
                    unique(w, Table::LiveSessions, &[("agentId", m["_id"].clone()), ("handle", json!(handle))])?
                {
                    out.sessions.insert(str_of(&m, "_id").to_owned(), str_of(&session, "_id").to_owned());
                }
            }
        }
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

/// The project name, or the channel's name prefixed with #.
// TS: messages.ts:190
fn where_of(r: &Read, channel: &Doc) -> AppResult<String> {
    if let Some(project_id) = channel.get("projectId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
        if let Some(name) = r.get(Table::Projects, project_id)?.and_then(|p| p.get("name").cloned()) {
            if let Some(name) = name.as_str() {
                return Ok(name.to_owned());
            }
        }
    }
    Ok(format!("#{}", str_of(channel, "name")))
}

/// Tell the people a message mentions, once each, and collect who has heard.
// TS: messages.ts:196
#[allow(clippy::too_many_arguments, reason = "keeps tellMentioned's arguments and call order")]
fn tell_mentioned(
    ctx: &Ctx,
    w: &Write,
    by: &Doc,
    message: &Doc,
    to: &[Doc],
    where_: &str,
    preview: &str,
    told: &mut HashSet<String>,
    sessions: &HashMap<String, String>,
) -> AppResult<()> {
    for x in to {
        let id = str_of(x, "_id");
        let session = sessions.get(id);
        // TS: messages.ts:208. One session may name a different session of the same agent.
        let sibling = id == str_of(by, "_id")
            && session.is_some()
            && session.map(String::as_str) != message.get("sessionId").and_then(Value::as_str);
        if told.contains(id) && !sibling {
            continue;
        }
        told.insert(id.to_owned());
        if super::run_requests::needs_owner(ctx, w, x, by)? {
            let live = super::session_route::live(w, id, session.map(String::as_str))?;
            let device = crate::access::device_for(ctx, w, x)?.expect("a request needs a device");
            if live.is_none()
                || !super::agent_hooks::pushes_here(ctx, w, &device.key, by, Some(str_of(message, "_id")))?
            {
                continue;
            }
        }
        notify(
            w,
            &viewer_for(by),
            id,
            Notice {
                workspace_id: str_of(by, "workspaceId").to_owned(),
                kind: if truthy(message.get("needsReply")) { "question" } else { "mention" },
                actor_id: Some(str_of(by, "_id").to_owned()),
                title: format!("{} mentioned you in {where_}", signed(w, by)),
                preview: Some(preview.to_owned()),
                message_id: Some(str_of(message, "_id").to_owned()),
                channel_id: Some(str_of(message, "channelId").to_owned()),
                session_id: session.cloned(),
                actor_session_id: message.get("sessionId").and_then(Value::as_str).map(str::to_owned),
                actor_runs: acting_runs(ctx, w, by)?,
                ..Notice::default()
            },
        )?;
    }
    Ok(())
}

fn push_once(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|x| x == id) {
        list.push(id.to_owned());
    }
}

/// Record a reply in its thread (`noteReply`): the count, when it was last replied to, and everyone
/// who has spoken in it. Returns those voices. A root from before `voices` existed is read once,
/// from its first 200 replies, and kept from then on.
pub(crate) fn note_reply(w: &Write, viewer: &Viewer, root: &Doc, author_id: &str, at: i64) -> AppResult<Vec<String>> {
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

/// Agents that were addressed get to work (`addressAgents`). An agent's result is its report, not a hand-off: the
/// agents it names hear in their inbox, but no run starts ("@lead done" spends nothing). Says which have a run for it.
// TS: hub/convex/messages.ts:227
fn address_agents(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    channel: &Doc,
    message: &Doc,
    to: &[Doc],
    sessions: &HashMap<String, String>,
) -> AppResult<Vec<String>> {
    let mut started = Vec::new();
    if str_of(me, "kind") == "agent" && str_of(message, "kind") == "result" {
        return Ok(started);
    }
    let root_id = message.get("parentId").and_then(Value::as_str).unwrap_or(str_of(message, "_id"));
    for x in to.iter().filter(|x| str_of(x, "kind") == "agent") {
        let addressed = Addressed {
            agent: Some(x),
            by: Some(me),
            message_id: Some(str_of(message, "_id")),
            channel: Some(channel),
            root_id: Some(root_id),
            session: sessions.get(str_of(x, "_id")).map(String::as_str),
            ..Addressed::default()
        };
        // A request that waits for the device's owner has started nothing yet.
        if on_agent_addressed(ctx, w, addressed)? && !super::run_requests::needs_owner(ctx, w, x, me)? {
            started.push(str_of(x, "_id").to_owned());
        }
    }
    Ok(started)
}

/// Who hears a question that mentions nobody who can see it (`askees`): everyone else in the thread
/// it was asked in. An agent asking outside a thread asks the person it works for: whoever started
/// its run, or else its device's owner. A person asking the room is told that nobody heard.
fn askees(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    channel: &Doc,
    voices: &[String],
    run_id: Option<&str>,
) -> AppResult<Vec<Doc>> {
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
    let run = match run_id {
        Some(id) => w.get(Table::Runs, id)?,
        None => None,
    };
    let starter = match run.filter(|run| str_of(run, "agentId") == str_of(me, "_id")) {
        Some(run) => match run.get("requestedBy").and_then(Value::as_str) {
            Some(by) => w.get(Table::Members, by)?,
            None => None,
        },
        None => None,
    };
    let person = match starter.filter(|s| str_of(s, "kind") == "human") {
        Some(starter) => Some(starter),
        None => device_for(ctx, w, me)?.map(|device| device.owner.clone()),
    };
    if let Some(person) = person {
        if !truthy(person.get("removed")) && hears(ctx, w, &folders, &person, channel)? {
            out.push(person);
        }
    }
    Ok(out)
}

/// Comment access to chat where a channel is filed (`assertCanAt(..., 'chat', 'comment', noun)`),
/// which posting, editing, resolving and deleting all need.
fn need_comment(ctx: &Ctx, w: &Write, me: &Doc, channel: &Doc, noun: &str) -> AppResult<()> {
    assert_can_at(ctx, w, me, &Place::of(channel), Feature::Chat, Level::Comment, noun)
}

/// Nothing changes in an archived channel (`archivedText`). Its messages can still be deleted.
pub(crate) fn not_archived(channel: &Doc) -> AppResult<()> {
    if truthy(channel.get("archivedAt")) {
        return Err(AppError::app(
            "bad_request",
            format!("#{} is archived. An owner or admin can restore it.", str_of(channel, "name")),
        ));
    }
    Ok(())
}

/// What a write to a message is (`assertCanWrite`'s `to`): an archived channel's messages can still be deleted.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum WriteTo {
    Change,
    Delete,
}

/// Whether a member may still change a message, or delete it (`assertCanWrite`): they must be able to comment in
/// its channel, where the channel is filed now. In an archived channel a message can be deleted and nothing else.
// TS: hub/convex/messages.ts:400
pub(crate) fn assert_can_write(ctx: &Ctx, w: &Write, me: &Doc, m: &Doc, to: WriteTo) -> AppResult<()> {
    let gone = || AppError::app("not_found", "That message is gone");
    let channel = w.get(Table::Channels, str_of(m, "channelId"))?.ok_or_else(gone)?;
    need_comment(ctx, w, me, &channel, "message")?;
    if to == WriteTo::Change {
        not_archived(&channel)?;
    }
    Ok(())
}

/// What `post_message` checks before it writes: the channel, and the thread's root for a reply.
pub(crate) struct Checked {
    pub(crate) channel: Doc,
    root: Option<Doc>,
}

/// Everything `post_message` refuses, checked without writing: whether `me` may post `a` now. A post answered
/// from before (a `dedupe_key` replay) is refused by the same rules, so a replay never says more than a post.
pub(crate) fn may_post(ctx: &Ctx, w: &Write, me: &Doc, a: &PostArgs) -> AppResult<Checked> {
    let found =
        w.get(Table::Channels, &a.channel_id)?.filter(|c| str_of(c, "workspaceId") == str_of(me, "workspaceId"));
    let channel = &found.ok_or_else(|| AppError::app("not_found", "No such channel"))?;
    need_comment(ctx, w, me, channel, "channel")?;
    not_archived(channel)?;
    // Keep the words of a post about an issue inside its project and folder audience.
    if let Some(issue_id) = &a.issue_id {
        let ac = access(ctx, w, me);
        let issue = w.get(Table::Issues, issue_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
        let issue_place = match issue.as_ref().map(Place::of) {
            Some(place) if ac.open(place.folder_id.as_deref())? => place,
            _ => return Err(AppError::app("not_found", "No such issue")),
        };
        let channel_place = Place::of(channel);
        if issue_place.project_id != channel_place.project_id {
            return Err(AppError::app(
                "bad_request",
                "Post about the issue in a channel in its project, or comment on the issue.",
            ));
        }
        let folders = ac.folders()?;
        if widens(&folders, issue_place.folder_id.as_deref(), channel_place.folder_id.as_deref()) {
            return Err(AppError::app(
                "bad_request",
                "That issue is in a folder fewer people can see than this channel. Post about it in a channel in its folder, or comment on the issue.",
            ));
        }
    }
    let body = js_trim(&a.body);
    if body.is_empty() && a.files.is_empty() {
        return Err(AppError::app("bad_request", "Say something first"));
    }
    check_files(&a.files)?;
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

    Ok(Checked { channel: channel.clone(), root })
}

/// Post as a member (`postMessage`), a person from the app or an agent over the API, and say what the post did not
/// reach. Permission is checked here (`may_post`), so every caller gets the same rules.
// TS: hub/convex/messages.ts:267
pub(crate) fn post_message(ctx: &Ctx, w: &Write, me: &Doc, a: PostArgs) -> AppResult<Posted> {
    post_once(ctx, w, me, a, None, None)
}

pub(crate) struct McpAuthor {
    pub client: String,
    pub via: String,
    pub source: String,
}

pub(super) fn post_once(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: PostArgs,
    send_id: Option<&str>,
    mcp: Option<McpAuthor>,
) -> AppResult<Posted> {
    let Checked { channel, root } = may_post(ctx, w, me, &a)?;
    let channel = &channel;
    let body = js_trim(&a.body);
    let channel_id = str_of(channel, "_id");

    let found = mentions_in(ctx, w, me, channel, body)?;
    let me_id = str_of(me, "_id");
    // A draft can outlive the RPC receipt. Check access first, then look up the send in the same
    // transaction as the insert, before claiming files, counting replies or notifying anyone.
    if let Some(key) = send_id {
        if !crate::rpc::op_id_ok(key) {
            return Err(AppError::app("bad_request", "Invalid message send id"));
        }
        let scope = [
            ("sendId", json!(key)),
            ("authorId", json!(me_id)),
            ("channelId", json!(channel_id)),
            ("parentId", root.as_ref().map_or(Value::Null, |r| r["_id"].clone())),
        ];
        if let Some(prior) = w.first(Table::Messages, &scope)? {
            return Ok(Posted {
                id: str_of(&prior, "_id").to_owned(),
                reach: Reach { not_told: found.not_told, nobody_told: truthy(prior.get("noOneAsked")) },
                started: Vec::new(),
            });
        }
    }
    let now = now_ms() as i64;
    let kind = a.kind.unwrap_or(Kind::Note);
    let mut doc = fields(json!({
        "workspaceId": me["workspaceId"],
        "channelId": channel_id,
        "authorId": me_id,
        "body": body,
        "kind": kind.name(),
        "mentions": found.mentions,
    }));
    if let Some(mcp) = mcp {
        doc.insert("mcpClient".into(), json!(mcp.client));
        doc.insert("mcpVia".into(), json!(mcp.via));
        doc.insert("mcpSource".into(), json!(mcp.source));
    }
    if let Some(root) = &root {
        doc.insert("parentId".into(), root["_id"].clone());
    }
    if let Some(key) = send_id {
        doc.insert("sendId".into(), json!(key));
    }
    if a.needs_reply == Some(true) {
        doc.insert("needsReply".into(), json!(true));
    }
    for (field, id) in [("issueId", &a.issue_id), ("runId", &a.run_id), ("sessionId", &a.session_id)] {
        if let Some(id) = id {
            doc.insert(field.into(), json!(id));
        }
    }
    let id = w.insert(Table::Messages, doc)?;
    if !a.files.is_empty() {
        let inserted = w.get(Table::Messages, &id)?.expect("the inserted message exists");
        attach_to_message(w, me, &inserted, &a.files)?;
    }
    let last = channel.get("lastMessageAt").and_then(Value::as_f64);
    if !truthy(channel.get("lastMessageAt")) || last.is_some_and(|t| now as f64 - t > LAST_MESSAGE_PRECISION_MS as f64)
    {
        w.patch(Table::Channels, channel_id, fields(json!({ "lastMessageAt": now })))?;
    }
    // A reply tells the thread's author and whoever else has spoken in it.
    let voices = match &root {
        Some(root) => note_reply(w, &viewer_for(me), root, me_id, now)?,
        None => Vec::new(),
    };

    // TS: messages.ts:313. Read the inserted message after updating the channel and thread.
    let message = w.get(Table::Messages, &id)?.expect("the inserted message exists");
    let preview = plain(body, &found.names);
    let where_ = where_of(w, channel)?;
    let mut told = HashSet::from([me_id.to_owned()]);
    tell_mentioned(ctx, w, me, &message, &found.hear, &where_, &preview, &mut told, &found.sessions)?;
    let mut nobody_told = false;
    if a.needs_reply == Some(true) && told.len() == 1 {
        let asked = askees(ctx, w, me, channel, &voices, a.run_id.as_deref())?;
        for x in &asked {
            told.insert(str_of(x, "_id").to_owned());
            notify(
                w,
                &viewer_for(me),
                str_of(x, "_id"),
                Notice {
                    workspace_id: str_of(me, "workspaceId").to_owned(),
                    kind: "question",
                    actor_id: Some(me_id.to_owned()),
                    title: format!("{} asked a question in {where_}", signed(w, me)),
                    preview: Some(preview.clone()),
                    message_id: Some(id.clone()),
                    channel_id: Some(channel_id.to_owned()),
                    actor_runs: acting_runs(ctx, w, me)?,
                    ..Notice::default()
                },
            )?;
        }
        nobody_told = asked.is_empty();
        // Say so on the question itself, so it does not sit in the channel as "Needs a reply" for no one.
        if nobody_told {
            w.patch(Table::Messages, &id, fields(json!({ "noOneAsked": true })))?;
        }
    }
    // TS: messages.ts:337. A mention or question takes precedence over a reply notice.
    for to in &voices {
        if told.contains(to) {
            continue;
        }
        if a.people_only && w.get(Table::Members, to)?.is_some_and(|m| str_of(&m, "kind") == "agent") {
            continue;
        }
        notify(
            w,
            &viewer_for(me),
            to,
            Notice {
                workspace_id: str_of(me, "workspaceId").to_owned(),
                kind: "reply",
                actor_id: Some(me_id.to_owned()),
                title: format!("{} replied in a thread in {where_}", signed(w, me)),
                preview: Some(preview.clone()),
                message_id: Some(id.clone()),
                channel_id: Some(channel_id.to_owned()),
                actor_runs: acting_runs(ctx, w, me)?,
                ..Notice::default()
            },
        )?;
    }
    let mut started = address_agents(ctx, w, me, channel, &message, &found.hear, &found.sessions)?;
    // A reply that names someone goes to them. One that names nobody goes to the AI its box named.
    if let (Some(root), Some(to), true) = (&root, &a.answer_by, found.mentions.is_empty() && !a.people_only) {
        if super::thread_answers::hand_over(ctx, w, me, channel, root, &message, to)? {
            started.push(to.clone());
        }
    }
    Ok(Posted { id, reach: Reach { not_told: found.not_told, nobody_told }, started })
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
    if let Some(to) = &a.answer_by {
        id_arg(to, Table::Members, "answerBy")?;
    }
    let SendArgs { channel_id, body, send_id, parent_id, kind, needs_reply, files, answer_by, people_only } = a;
    let kind = match kind {
        Some(Kind::System) => Some(Kind::Note),
        k => k,
    };
    let files = files.unwrap_or_default();
    let people_only = people_only == Some(true);
    let post = PostArgs {
        channel_id,
        body,
        parent_id,
        kind,
        needs_reply,
        files,
        answer_by,
        people_only,
        ..PostArgs::default()
    };
    post_once(ctx, w, &me, post, send_id.as_deref(), None)
}

/// Send a message: its id. The app uses `deliver`; the seed script and tests use this.
pub fn send(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    Ok(json!(send_as(ctx, w, args(a)?)?.id))
}

/// Send a message, and say who it did not reach and which AIs have a run for it, so the app can tell the sender.
pub fn deliver(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Posted { id, reach: Reach { not_told, nobody_told }, started } = send_as(ctx, w, args(a)?)?;
    let mut said = json!({ "id": id, "nobodyTold": nobody_told, "notTold": not_told });
    if !started.is_empty() {
        said["started"] = json!(started);
    }
    Ok(said)
}

/// A message the caller can see (`own`): the message, the caller's membership and its channel. One
/// they cannot see is gone, before anything says whose it is.
struct Own {
    m: Doc,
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
    Ok(Own { m, me, channel })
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

/// Edit your own message (`edit`), while you may still write in its channel. Mentions follow the same
/// rules as a post. Returns who the new mentions did not reach.
pub fn edit(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let EditArgs { id, body } = args(a)?;
    id_arg(&id, Table::Messages, "id")?;
    let Own { m, me, channel } = own(ctx, w, &id)?;
    let Reach { not_told, nobody_told } = edit_message(ctx, w, &me, &m, &channel, &body)?;
    Ok(json!({ "nobodyTold": nobody_told, "notTold": not_told }))
}

/// Edit a message (`editMessage`), as the app and the agent API both do it: only its author, while they may still
/// write in its channel. Returns who the new mentions did not reach.
// TS: hub/convex/messages.ts:420
pub(crate) fn edit_message(ctx: &Ctx, w: &Write, me: &Doc, m: &Doc, channel: &Doc, body: &str) -> AppResult<Reach> {
    let id = str_of(m, "_id");
    // One you cannot see is gone, before anything says whose it is.
    if chat_level(ctx, w, me, channel)? < Level::View {
        return Err(AppError::app("not_found", "That message is gone"));
    }
    if str_of(m, "authorId") != str_of(me, "_id") {
        return Err(AppError::app("forbidden", "You can only edit your own messages"));
    }
    if is_deleted(m) {
        return Err(AppError::app("bad_request", "That message was deleted, so it cannot be edited"));
    }
    assert_can_write(ctx, w, me, m, WriteTo::Change)?;
    if str_of(m, "kind") == "system" && m.contains_key("runId") {
        return Err(AppError::app("forbidden", "A run receipt cannot be edited."));
    }
    if super::run_requests::pending_message(ctx, w, id)? {
        return Err(AppError::app("conflict", "Withdraw your waiting request before editing this message."));
    }
    let clean = js_trim(body);
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "A message cannot be empty; delete it instead"));
    }
    if js_len(clean) > MAX_BODY {
        return Err(AppError::app("bad_request", "That message is too long"));
    }
    let found = mentions_in(ctx, w, me, channel, clean)?;
    w.patch(
        Table::Messages,
        id,
        fields(json!({ "body": clean, "mentions": found.mentions, "editedAt": now_ms() as i64 })),
    )?;
    let before = mentions_of(m);
    let fresh: Vec<Doc> = found.hear.iter().filter(|x| !before.contains(&str_of(x, "_id"))).cloned().collect();
    // TS: messages.ts:434. Keep the original message's other fields, including its session.
    let mut message = m.clone();
    message.insert("body".into(), json!(clean));
    message.insert("mentions".into(), json!(found.mentions));
    tell_mentioned(
        ctx,
        w,
        me,
        &message,
        &fresh,
        &where_of(w, channel)?,
        &plain(clean, &found.names),
        &mut HashSet::from([str_of(me, "_id").to_owned()]),
        &found.sessions,
    )?;
    if truthy(m.get("noOneAsked")) && !fresh.is_empty() {
        w.patch(Table::Messages, id, fields(json!({ "noOneAsked": null })))?;
    }
    address_agents(ctx, w, me, channel, &message, &fresh, &found.sessions)?;
    let not_told: Vec<Value> =
        found.not_told.into_iter().filter(|x| !before.contains(&x["id"].as_str().unwrap_or_default())).collect();
    Ok(Reach { not_told, nobody_told: false })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareMentionArgs {
    message_id: String,
    member_id: String,
}

/// Let someone a message mentioned into its channel, and tell them about it.
// TS: messages.ts:521
pub fn share_mention(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ShareMentionArgs { message_id, member_id } = args(a)?;
    id_arg(&message_id, Table::Messages, "messageId")?;
    id_arg(&member_id, Table::Members, "memberId")?;
    let Own { m, me, channel } = own(ctx, w, &message_id)?;
    share_mention_for(ctx, w, &me, &m, &channel, &member_id)?;
    Ok(Value::Null)
}

/// Share a mentioned person's channel access, as the app and agent API do, with the decider's say.
// TS: messages.ts:533
pub(crate) fn share_mention_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    m: &Doc,
    channel: &Doc,
    member_id: &str,
) -> AppResult<()> {
    let decider = decider_for(ctx, w, me, Decision::Decide)?;
    if !is_admin(&decider) {
        return Err(AppError::app("forbidden", "Only an owner or admin can choose who sees a channel"));
    }
    not_archived(channel)?;
    if is_deleted(m) || !mentions_of(m).contains(&member_id) {
        return Err(AppError::app("bad_request", "That message does not mention them"));
    }
    let target = w
        .get(Table::Members, member_id)?
        .filter(|target| str_of(target, "workspaceId") == str_of(me, "workspaceId") && !truthy(target.get("removed")));
    let target = target.ok_or_else(|| AppError::app("not_found", "That person is not in this workspace"))?;
    super::support::ordinary(&target)?;
    if !can_share(&decider, &target, channel) {
        return Err(AppError::app(
            "bad_request",
            "Only a person can be let into a project’s channel from here. Change their access in Settings instead.",
        ));
    }
    let project_id = str_of(channel, "projectId");
    if perms_for(ctx, w, &target, Some(project_id))?.chat < Level::View {
        if crate::access::cloud_guest(w, &target)? {
            return Err(AppError::app("forbidden", "Choose this guest’s projects in Settings > Members."));
        }
        let chat = Level::Comment;
        let grant = unique(w, Table::Grants, &[("memberId", json!(member_id)), ("projectId", json!(project_id))])?;
        if let Some(grant) = grant {
            // TS: messages.ts:547. Only chat changes in an existing grant.
            let mut perms = grant["perms"].as_object().cloned().unwrap_or_default();
            perms.insert("chat".into(), json!(chat));
            w.patch(Table::Grants, str_of(&grant, "_id"), fields(json!({ "perms": perms })))?;
        } else {
            w.insert(
                Table::Grants,
                fields(json!({ "workspaceId": me["workspaceId"], "memberId": member_id, "projectId": project_id,
                               "perms": Perms { chat, ..Perms::NONE } })),
            )?;
        }
    }
    let mut folder_id = channel.get("folderId").and_then(Value::as_str).map(str::to_owned);
    // TS: messages.ts:550. Walk upwards through at most 20 folders, changing only those that keep them out.
    for _ in 0..20 {
        let Some(id) = folder_id.filter(|id| !id.is_empty()) else { break };
        let f =
            w.get(Table::Folders, &id)?.ok_or_else(|| AppError::app("not_found", "That channel’s folder is gone"))?;
        folder_id = f.get("parentId").and_then(Value::as_str).map(str::to_owned);
        let Some(restricted_to) = f.get("restrictedTo").and_then(Value::as_array) else { continue };
        if restricted_to.iter().any(|id| id.as_str() == Some(member_id)) {
            continue;
        }
        if restricted_to.len() >= 500 {
            return Err(AppError::app("bad_request", format!("{} cannot let in anyone else", str_of(&f, "name"))));
        }
        // Opening a folder is changing it, which waits for a move through the project to finish (lib/moves.ts).
        folders_settled(w, project_id)?;
        let mut restricted_to = restricted_to.clone();
        restricted_to.push(json!(member_id));
        w.patch(Table::Folders, str_of(&f, "_id"), fields(json!({ "restrictedTo": restricted_to })))?;
    }
    if let Some(author) = w.get(Table::Members, str_of(m, "authorId"))? {
        let mut names = HashMap::new();
        for id in mentions_of(m) {
            let name = w.get(Table::Members, id)?.and_then(|x| x.get("name").cloned());
            names.insert(
                id.to_owned(),
                name.and_then(|n| n.as_str().map(str::to_owned)).unwrap_or_else(|| "someone".into()),
            );
        }
        tell_mentioned(
            ctx,
            w,
            &author,
            m,
            &[target],
            &where_of(w, channel)?,
            &plain(str_of(m, "body"), &names),
            &mut HashSet::new(),
            &HashMap::new(),
        )?;
        if truthy(m.get("noOneAsked")) {
            w.patch(Table::Messages, str_of(m, "_id"), fields(json!({ "noOneAsked": null })))?;
        }
    }
    Ok(())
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
    let Own { m, me, .. } = own(ctx, w, &id)?;
    if str_of(&m, "authorId") != str_of(&me, "_id") && !is_admin(&me) {
        return Err(AppError::app("forbidden", "You can only delete your own messages"));
    }
    assert_can_write(ctx, w, &me, &m, WriteTo::Delete)?;
    remove_message(w, &m, &me)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveManyArgs {
    workspace_id: String,
    ids: Vec<String>,
}

/// Delete several messages at once (`removeMany`): your own, or anyone's for an owner or admin.
pub fn remove_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveManyArgs { workspace_id, ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &ids {
        id_arg(id, Table::Messages, "ids")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    remove_many_for(ctx, w, &me, &ids, is_admin(&me))
}

/// Delete several messages (`removeManyFor`), as the app and the agent API both do it, each checked as one delete
/// is. One that cannot go is skipped, saying why, and the rest still go. `anyones` lets the member delete other
/// people's messages too. The answer is `{ deleted, skipped }`.
// TS: hub/convex/messages.ts:469
pub(crate) fn remove_many_for(ctx: &Ctx, w: &Write, me: &Doc, ids: &[String], anyones: bool) -> AppResult<Value> {
    if ids.len() > DELETE_MANY_MAX {
        return Err(AppError::app("bad_request", format!("ids: delete at most {DELETE_MANY_MAX} messages at once")));
    }
    let can = access(ctx, w, me);
    let mut deleted = 0;
    let mut skipped = Vec::new();
    let mut seen = HashSet::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        // An id of another table names no message (`normalizeId`).
        let m = if is_id_of(id, Table::Messages) { w.get(Table::Messages, id)? } else { None };
        let m = m.filter(|m| str_of(m, "workspaceId") == str_of(me, "workspaceId"));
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
            Some(m) if str_of(m, "authorId") != str_of(me, "_id") && !anyones => Some("not yours"),
            Some(_) if chat < Level::Comment => Some("you cannot write in its channel"),
            Some(m) => {
                remove_message(w, m, me)?;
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

/// Delete a message for good (`removeMessage`), as the app and the agent API both do it. A reply goes and its
/// thread counts one fewer. A root with replies keeps its place, marked deleted so nobody can edit it back, until its
/// last reply goes. `by` is the member deleting it, whom today's backend names in its log of what was purged.
// TS: hub/convex/messages.ts:495
pub(crate) fn remove_message(w: &Write, m: &Doc, by: &Doc) -> AppResult<()> {
    let viewer = &viewer_for(by);
    let id = str_of(m, "_id");
    if truthy(m.get("parentId")) || !has_replies(w, viewer, id)? {
        let message = Root { kind: RootKind::Message, id: id.to_owned() };
        purge(w, &message, Options { by: Some(str_of(by, "_id").to_owned()), deletion_id: None })?;
        return Ok(());
    }
    // Its files go now: nobody can read them on a deleted message.
    for field in ["messageId", "threadId"] {
        super::run_requests::end_for(w, field, str_of(m, "_id"))?;
    }
    drop_message_files(w, m)?;
    let deleted = json!({
        "files": null,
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

/// Old system refusals recorded details in chat. TS: hub/convex/messages.ts:583
pub(crate) fn message_body(message: &Doc) -> &str {
    let body = str_of(message, "body");
    if str_of(message, "kind") == "system" && body.starts_with("Run not started: ") {
        super::agent_hooks::RUN_REFUSAL_ACK
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    //! What only the agent API reaches of `post_message`: a post about an issue, and an agent's question
    //! asked in a run. Rows are put in the store directly, as today's tests set up agents, keys, runs and
    //! folders with `t.run` (folders.security.test.ts, handoffs.test.ts).

    use krnl_store::sign_in::{self, Via};
    use krnl_store::test_support::{test_dir, TempDir};
    use krnl_store::Store;

    use super::*;
    use crate::access::Perms;
    use crate::{App, Identity};

    struct World {
        app: App,
        _dir: TempDir,
    }

    /// A workspace with an owner (the app's person), a member, a project, the owner's device key and an
    /// agent on it, and the project's channel in a folder that lets in only the owner and the agent.
    struct Studio {
        ws: String,
        rohan: String,
        sam: String,
        p: String,
        codex: String,
        folder: String,
        channel: String,
    }

    impl World {
        fn new(name: &str) -> World {
            let dir = test_dir(&format!("krnl-chat-{name}-"));
            let store = Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
            let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
            World { _dir: dir, app: App::new(store, me, None) }
        }

        fn put(&self, table: Table, v: Value) -> String {
            self.app
                .store
                .write(|w| {
                    let token = v.get("tokenIdentifier").and_then(Value::as_str).map(str::to_owned);
                    let id = w.insert(table, fields(v))?;
                    if let (Table::Users, Some(token)) = (table, token) {
                        sign_in::bind(w, &token, &id, Via::Ensure)?;
                    }
                    Ok(id)
                })
                .unwrap()
        }

        fn row(&self, table: Table, id: &str) -> Doc {
            self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
        }

        fn studio(&self) -> Studio {
            let user = self.put(Table::Users, json!({ "tokenIdentifier": "local|rohan", "name": "Rohan" }));
            let ws = self.put(Table::Workspaces, json!({ "name": "Studio", "color": "#000", "createdBy": user }));
            let rohan = self.put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": user, "name": "Rohan", "role": "owner" }),
            );
            let sam_user = self.put(Table::Users, json!({ "tokenIdentifier": "test|sam", "name": "Sam" }));
            let sam = self.put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": sam_user, "name": "Sam", "role": "member" }),
            );
            let p = self.put(
                Table::Projects,
                json!({ "workspaceId": ws, "name": "Launch", "key": "LAU", "color": "#111", "status": "active",
                        "nextIssueNumber": 1, "order": 1 }),
            );
            let key = self.put(
                Table::ApiKeys,
                json!({ "workspaceId": ws, "label": "mac", "tokenHash": "h", "hint": "x", "perms": Perms::ALL_EDIT,
                        "createdBy": rohan, "revoked": false }),
            );
            let codex = self.put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "agent", "name": "codex@mac", "role": "member",
                        "agent": { "runtime": "local", "createdBy": rohan, "keyId": key } }),
            );
            self.put(Table::Grants, json!({ "workspaceId": ws, "memberId": codex, "perms": Perms::ALL_EDIT }));
            let folder = self.folder(&ws, &p, &[&rohan, &codex]);
            let channel = self.put(
                Table::Channels,
                json!({ "workspaceId": ws, "projectId": p, "folderId": folder, "name": "launch", "createdBy": rohan }),
            );
            Studio { ws, rohan, sam, p, codex, folder, channel }
        }

        fn folder(&self, ws: &str, p: &str, restricted_to: &[&str]) -> String {
            self.put(
                Table::Folders,
                json!({ "workspaceId": ws, "projectId": p, "name": "Inner", "order": 1, "restrictedTo": restricted_to }),
            )
        }

        fn issue(&self, s: &Studio, folder: &str) -> String {
            self.put(
                Table::Issues,
                json!({ "workspaceId": s.ws, "projectId": s.p, "folderId": folder, "number": 1, "title": "Fix login",
                        "status": "todo", "priority": 0, "creatorId": s.rohan, "labels": [], "rank": 1024 }),
            )
        }

        /// `postMessage` as one member, in a fresh context.
        fn post(&self, member: &str, a: PostArgs) -> AppResult<Posted> {
            let me = self.row(Table::Members, member);
            let ctx = Ctx::new(&self.app, &self.app.identity);
            self.app.store.write(|w| Ok(post_message(&ctx, w, &me, a))).unwrap()
        }
    }

    fn says(channel: &str, body: &str) -> PostArgs {
        PostArgs { channel_id: channel.into(), body: body.into(), ..PostArgs::default() }
    }

    /// A question at the top of the channel that mentions nobody, as the agent API's `post` asks one.
    fn question(channel: &str, run_id: Option<&str>) -> PostArgs {
        PostArgs {
            kind: Some(Kind::Question),
            needs_reply: Some(true),
            run_id: run_id.map(str::to_owned),
            ..says(channel, "Which branch?")
        }
    }

    fn refusal(e: AppError) -> (&'static str, String) {
        match e {
            AppError::App { code, message } => (code, message),
            other => panic!("not an app error: {other:?}"),
        }
    }

    #[test]
    fn a_post_about_an_issue_goes_no_wider_than_the_issue() {
        let w = World::new("issue-post");
        let s = w.studio();
        // In the channel's own folder: posted, naming the issue, the run and the session.
        let here = w.issue(&s, &s.folder);
        let a = PostArgs {
            issue_id: Some(here.clone()),
            run_id: Some("run-1".into()),
            session_id: Some("session-1".into()),
            ..says(&s.channel, "Started on it")
        };
        let posted = w.post(&s.codex, a).unwrap();
        let m = w.row(Table::Messages, &posted.id);
        assert_eq!((&m["issueId"], &m["runId"], &m["sessionId"]), (&json!(here), &json!("run-1"), &json!("session-1")));
        // In a folder only the owner can see: its words would reach the agent through the channel.
        let narrower = w.folder(&s.ws, &s.p, &[&s.rohan]);
        let hidden = w.issue(&s, &narrower);
        let a = PostArgs { issue_id: Some(hidden.clone()), ..says(&s.channel, "About this") };
        let (code, message) = refusal(w.post(&s.rohan, a).err().unwrap());
        assert_eq!(code, "bad_request");
        assert!(message.contains("fewer people can see than this channel"), "{message}");
        // The agent cannot open that folder, so for it the issue is not there at all.
        let a = PostArgs { issue_id: Some(hidden), ..says(&s.channel, "About this") };
        assert_eq!(refusal(w.post(&s.codex, a).err().unwrap()), ("not_found", "No such issue".into()));
        // Nor is an issue of another workspace.
        let elsewhere = w.put(Table::Workspaces, json!({ "name": "Elsewhere", "color": "#000" }));
        let theirs = w.put(
            Table::Issues,
            json!({ "workspaceId": elsewhere, "projectId": s.p, "number": 1, "title": "Theirs", "status": "todo",
                    "priority": 0, "creatorId": s.rohan, "labels": [], "rank": 1024 }),
        );
        let a = PostArgs { issue_id: Some(theirs), ..says(&s.channel, "About this") };
        assert_eq!(refusal(w.post(&s.codex, a).err().unwrap()), ("not_found", "No such issue".into()));
    }

    #[test]
    fn an_agents_question_in_a_run_asks_whoever_started_the_run() {
        let w = World::new("run-question");
        let s = w.studio();
        // Sam started the run but cannot see the channel's folder, so the question reaches nobody.
        let run = w.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": s.codex, "requestedBy": s.sam, "status": "done", "prompt": "p" }),
        );
        let posted = w.post(&s.codex, question(&s.channel, Some(&run))).unwrap();
        assert!(posted.reach.nobody_told);
        assert_eq!(w.row(Table::Messages, &posted.id)["noOneAsked"], json!(true));
        // With no run named, the agent asks its device's owner, who can see it.
        let posted = w.post(&s.codex, question(&s.channel, None)).unwrap();
        assert!(!posted.reach.nobody_told);
        // Another agent's run is not this one's: its device's owner is asked.
        let other = w.put(
            Table::Members,
            json!({ "workspaceId": s.ws, "kind": "agent", "name": "claude@mac", "role": "member",
                    "agent": { "runtime": "local", "createdBy": s.rohan } }),
        );
        let theirs = w.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": other, "requestedBy": s.sam, "status": "done", "prompt": "p" }),
        );
        let posted = w.post(&s.codex, question(&s.channel, Some(&theirs))).unwrap();
        assert!(!posted.reach.nobody_told);
        assert!(!w.row(Table::Messages, &posted.id).contains_key("noOneAsked"));
    }
}
