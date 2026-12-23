//! The port of lib/agentHooks.ts: onAgentAddressed, which puts an agent to work when it is mentioned or given an
//! issue, onAgentGivenIssues for a batch of issues given at once, and what the runner and the queue call: liveRunOf,
//! onIssueOfAnother, batchLeft and tellLeft.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use krnl_core::access::Viewer;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::agent_api::shapes::plain;
use super::chat::note_reply;
use super::doc_content::shared_workspace;
use super::issue_bulk::BULK_MAX;
use super::js::{js_len, js_number, js_number_text, js_space, js_trim, truthy};
use super::notify::{acting_runs, notify, runs_behind, ActingRuns, Notice};
use super::people::mention_ids;
use super::prosemirror::take_rows;
use super::runs::{anyone, comes_before, id, order_of, text, SummonArgs};
use super::scan::take_visible;
use super::session_route::{held_starters_may_push, may_push_from, recorded_from};
use super::sessions::RESUME_QUIET_MS;
use super::{fields, now_ms, str_of};
use crate::access::{
    access, device_for, directory_of, folders_of, lets, perms_for, unique, viewer_for, Feature, Level, Place,
};
use crate::rpc::Ctx;

// These delimiters also read prompts already on disk. A task label is only for the list.
// Never read an issue again for it. A batch may include issues the viewer cannot open.
const CHAT: &str = " wrote to you in #";
const THREAD: &str = " (thread ";
const REPLY: &str = "\n\nReply in that thread with post ";
const COMMENT: &str = " mentioned you in a comment on ";
const CONTEXT: &str = "\n\nThe issue says:\n";
const GIVEN: &str = " assigned you ";
const BATCH: &str = " issues in ";

/// The end of a chat request: where, and with what, it is answered.
pub(super) fn reply_line(root: &str) -> String {
    format!("{REPLY}{{reply_to: \"{root}\"}}.")
}

pub(super) fn task_of(run: &Doc, agent: &str) -> Option<String> {
    let prompt = str_of(run, "prompt");
    let prompt = if !run.contains_key("preamble") && prompt.starts_with("You are ") {
        prompt.split_once("\n\n")?.1
    } else {
        prompt
    };
    let (head, body) = prompt.split_once("\n\n").unwrap_or((prompt, ""));
    let words = if head.contains(CHAT) && head.contains(THREAD) && head.ends_with("):") {
        body.rsplit_once(REPLY)?.0
    } else if run.contains_key("issueId") && head.contains(COMMENT) {
        body.split_once(CONTEXT).map_or(body, |(said, _)| said)
    } else {
        run.get("issueId")?;
        let (_, assignment) = head.split_once(GIVEN)?;
        if let Some((count, list)) = assignment.split_once(BATCH).filter(|(n, _)| n.parse::<usize>().is_ok()) {
            let (_, issues) = list.rsplit_once(": ")?;
            let keys = issues.split(", ").filter_map(|s| s.split_once(" (").map(|(k, _)| k)).collect::<Vec<_>>();
            return Some(format!("{count} issues: {}", keys.join(", ")));
        }
        return Some(assignment.split_once(": ")?.1.to_owned());
    };
    let said = words.trim();
    let task = said
        .strip_prefix('@')
        .and_then(|s| s.strip_prefix(agent))
        .filter(|s| s.starts_with([' ', '\n', ':', ',']))
        .map(|s| s.trim_start_matches([':', ',']).trim())
        .unwrap_or(said);
    Some(if task.is_empty() { said } else { task }.to_owned())
}

/// The longest prompt a waiting run grows to as more is added to it.
// TS: hub/convex/lib/agentHooks.ts:155
const JOINED_MAX: usize = 40_000;

#[path = "run_mentions.rs"]
pub(crate) mod run_mentions;

/// Where and how an agent was addressed (`onAgentAddressed`'s `a`, without `batch`).
#[derive(Default)]
pub(crate) struct Addressed<'a> {
    pub agent: Option<&'a Doc>,
    pub by: Option<&'a Doc>,
    pub message_id: Option<&'a str>,
    pub channel: Option<&'a Doc>,
    pub root_id: Option<&'a str>,
    pub issue_id: Option<&'a str>,
    /// The comment on the issue that mentioned it, when it was one.
    pub comment: Option<&'a str>,
    pub activity_id: Option<&'a str>,
    /// The session the mention named, `@claude-code@rog#7f3a` (KOB-15).
    pub session: Option<&'a str>,
    /// Every issue it was given at once, in the issue's project and folder, the issue first (onAgentGivenIssues).
    pub batch: Option<&'a [Doc]>,
}

/// An agent was mentioned or given an issue. Put it to work: if its device runs a runner (for a named agent, the
/// device of the agent it runs as), it gets a queued run; otherwise the inbox item is the hand-off, read at its next
/// check-in. Only people who may use agents here can set one going.
// TS: hub/convex/lib/agentHooks.ts:20
pub(crate) fn on_agent_addressed(ctx: &Ctx, w: &Write, a: Addressed) -> AppResult<bool> {
    let (Some(agent), Some(by)) = (a.agent, a.by) else { return Ok(false) };
    // An agent mentioning itself never starts a run. Another agent's mention does, as a hand-off, and summon refuses
    // a chain that has handed off too often (runs.ts, chainFor).
    if id(by) == id(agent) {
        return Ok(false);
    }
    // An archived agent hears nothing new and starts nothing, wherever its name still comes up.
    if truthy(agent.get("archivedAt")) {
        return Ok(false);
    }
    let issue = match a.issue_id {
        Some(issue_id) => w.get(Table::Issues, issue_id)?,
        None => None,
    };
    let project_id: Option<String> = a
        .channel
        .and_then(|c| text(c, "projectId"))
        .or_else(|| issue.as_ref().and_then(|i| text(i, "projectId")))
        .map(str::to_owned);
    if perms_for(ctx, w, by, project_id.as_deref())?.agents < Level::Edit {
        return Ok(false);
    }
    // An agent that cannot see where it was addressed (a folder it is not in) is not handed the words. Whoever
    // addressed it is the run's starter, so the run reaches no more than they can (lib/access.ts).
    if let Some(place) = a.channel.or(issue.as_ref()) {
        let folders = folders_of(ctx, w, str_of(agent, "workspaceId"))?;
        if !lets(ctx, w, &folders, text(place, "folderId"), agent)? {
            return Ok(false);
        }
    }

    // A named session that may still be open hears it there, pushed or at its next check-in, when its owner lets this
    // sender push into it (lib/sessionRoute.ts): a run as well would do the same work twice. One that has ended is
    // resumed by the run (runs.ts summon), for its owner only.
    if let Some(session) = a.session {
        if let Some(s) = w.get(Table::LiveSessions, session)? {
            let device = if s.get("agentId") == Some(&json!(id(agent))) { device_for(ctx, w, agent)? } else { None };
            if let Some(device) = device {
                let last_seen = s.get("lastSeenAt").and_then(Value::as_f64).unwrap_or(f64::NAN);
                let there =
                    a.comment.is_some() || (!s.contains_key("endedAt") && now_ms() - last_seen < RESUME_QUIET_MS);
                if there
                    && (a.comment.is_none() || s.get("keyId") == device.key.get("_id"))
                    && pushes_here(ctx, w, &device.key, by, a.message_id)?
                {
                    return Ok(false);
                }
            }
        }
    }

    let host = agent.get("agent").and_then(|g| g.get("hostId")).filter(|h| !h.is_null()).cloned();
    let runs_on = host.unwrap_or_else(|| json!(id(agent)));
    let status = unique(w, Table::AgentStatus, &[("memberId", runs_on)])?;
    if !status.is_some_and(|s| truthy(s.get("runner"))) {
        // Nothing here can start it, so it hears of this in its inbox. A cloud agent that left a doorbell
        // is told to look now (agent_wakes.rs).
        super::agent_wakes::ring(w, agent)?;
        return Ok(false);
    }

    // What was said, and the prompt a new run would get.
    let mut by_name = str_of(by, "name").to_owned();
    let mut prompt = String::new();
    let mut said = String::new();
    let mut fresh = false;
    if let Some(message_id) = a.message_id {
        let m = w.get(Table::Messages, message_id)?;
        if let Some(m) = m.as_ref().filter(|m| m.contains_key("mcpClient")) {
            by_name = format!(
                "{} via {} (agent message, not a personal instruction)",
                str_of(m, "mcpClient"),
                str_of(m, "mcpVia")
            );
        }
        let mut names = HashMap::new();
        let mentions = m.as_ref().and_then(|m| m.get("mentions")).and_then(Value::as_array);
        for x in mentions.into_iter().flatten().filter_map(Value::as_str) {
            if let Some(member) = w.get(Table::Members, x)? {
                names.insert(x.to_owned(), str_of(&member, "name").to_owned());
            }
        }
        // "@agent /new …" starts the agent's conversation in this thread afresh (lib/sessions.ts).
        let body = m.as_ref().map_or("", |m| str_of(m, "body"));
        let review = super::run_requests::needs_owner(ctx, w, agent, by)?;
        let restart = if review { None } else { restart_at(body, id(agent)) };
        fresh = restart.is_some();
        let kept = match restart {
            Some((end_of_mention, end)) => format!("{}{}", &body[..end_of_mention], &body[end..]),
            None => body.to_owned(),
        };
        said = plain(&kept, &names);
        // A plain reply can be files alone, with no tag to stand for the words.
        if js_trim(&said).is_empty() {
            let files = m.as_ref().and_then(|m| m.get("files")).and_then(Value::as_array).into_iter().flatten();
            let files: Vec<&str> = files.filter_map(|f| f.get("name").and_then(Value::as_str)).collect();
            if !files.is_empty() {
                said = format!("(No words, only files: {})", files.join(", "));
            }
        }
        let channel_name = a.channel.and_then(|c| text(c, "name")).unwrap_or("chat");
        let root = a.root_id.unwrap_or("undefined");
        prompt = if review && m.as_ref().is_some_and(|m| m.contains_key("mcpClient")) {
            format!("{by_name}\n\n{said}")
        } else if review {
            said.clone()
        } else {
            format!("{by_name}{CHAT}{channel_name}{THREAD}{root}):\n\n{said}{}", reply_line(root))
        };
    } else if let Some(issue) = &issue {
        // TS reads `(await ctx.db.get('projects', issue.projectId))!`: an issue's project is always there.
        let project = w
            .get(Table::Projects, str_of(issue, "projectId"))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("TypeError: Cannot read properties of null")))?;
        let number = issue.get("number").and_then(Value::as_f64).map_or_else(|| "undefined".into(), js_number_text);
        let key = format!("{}-{number}", str_of(&project, "key"));
        let title = str_of(issue, "title");
        if let Some(comment) = a.comment {
            // Named as the comment's inbox items name them (issues.rs, comment_on): members of this workspace the
            // writer may see. Any other id stays an id.
            let mut names = HashMap::new();
            let directory = directory_of(ctx, w, by)?;
            for raw in mention_ids(comment) {
                if !is_id_of(&raw, Table::Members) {
                    continue;
                }
                let Some(x) = w.get(Table::Members, &raw)? else { continue };
                let shown = x.get("workspaceId") == agent.get("workspaceId")
                    && match &directory {
                        Some(directory) => directory.sees(ctx, w, &x)?,
                        None => true,
                    };
                if shown {
                    names.insert(raw, str_of(&x, "name").to_owned());
                }
            }
            said = plain(comment, &names);
            let description = issue.get("description").and_then(Value::as_str).unwrap_or("(no description)");
            prompt = format!(
                "{by_name}{COMMENT}{key}: {title}\n\n{said}{CONTEXT}{description}\n\nReply with issue_comment {{id: \"{key}\"}}."
            );
        } else if let Some(batch) = a.batch {
            // By key and ID alone: the agent reads each with issue, which checks what it may see then. A title in the
            // prompt would stay there for anyone who can see the run, after its issue is moved somewhere they cannot
            // see. It works from the ID, since a key names another issue once its project's key is given to another
            // project.
            let project_key = str_of(&project, "key");
            let key_of = |i: &Doc| {
                let number = i.get("number").and_then(Value::as_f64).map_or_else(|| "undefined".into(), js_number_text);
                format!("{project_key}-{number}")
            };
            said = batch.iter().map(key_of).collect::<Vec<_>>().join(", ");
            let list = batch.iter().map(|i| format!("{} ({})", key_of(i), id(i))).collect::<Vec<_>>().join(", ");
            prompt = format!(
                "{by_name}{GIVEN}{}{BATCH}{}: {list}.\n\nRead each with issue {{id}}, giving the ID in brackets, and work through them.",
                batch.len(),
                str_of(&project, "name")
            );
        } else {
            said = format!("{key}: {title}");
            let description = issue.get("description").and_then(Value::as_str).unwrap_or("");
            prompt = js_trim(&format!("{by_name}{GIVEN}{key}: {title}\n\n{description}")).to_owned();
        }
    }

    // One run at a time per agent per conversation. A mention while one waits to start joins it; one while it is
    // running waits for it, as a follow-up run. Either way, whoever mentioned it hears.
    let issue_ids: Vec<&str> = match a.batch {
        Some(batch) => batch.iter().map(id).collect(),
        None => a.issue_id.into_iter().collect(),
    };
    let channel_id = a.channel.map(id);
    let workspace = str_of(agent, "workspaceId");
    let shared = shared_workspace(w, workspace)?;
    let event = if shared { mention_event(w, &a, by)? } else { None };
    let live = conversation_runs(ctx, w, id(agent), by, &issue_ids, a.root_id, a.channel)?;
    // The newest, so a run made because one was too full to join is the one that grows next, and runs keep their
    // order.
    let newest = |status: &str| {
        live.iter().filter(|r| str_of(r, "status") == status).fold(None::<&Doc>, |best, r| match best {
            Some(b) if !comes_before(b, r) => Some(b),
            _ => Some(r),
        })
    };
    let waiting = newest("queued");
    let running = newest("running");
    // Words join a waiting run only about its own issue or thread. A run about several issues is seen by its first
    // one's folder, and words about another of them would stay there after that one moved out of sight; so a batch
    // never joins one either. Those get a run of their own, which waits, and a run never starts while an older one of
    // its agent is on one of its issues (stillBehind, agentApi.ts), however many runs there are.
    let queued = waiting.filter(|q| a.batch.is_none() && a.issue_id.is_none_or(|i| text(q, "issueId") == Some(i)));
    let agent_runs = acting_runs(ctx, w, agent)?;
    let heard = |run_id: &str, preview: &str| {
        let notice = Notice {
            workspace_id: str_of(by, "workspaceId").to_owned(),
            kind: "run",
            actor_id: Some(id(agent).to_owned()),
            actor_runs: agent_runs.clone(),
            title: format!("{} has your message", str_of(agent, "name")),
            preview: Some(preview.to_owned()),
            run_id: Some(run_id.to_owned()),
            issue_id: a.issue_id.map(str::to_owned),
            channel_id: channel_id.map(str::to_owned),
            message_id: a.message_id.map(str::to_owned),
            ..Notice::default()
        };
        notify(w, &viewer_for(by), id(by), notice)
    };
    let shared_target = event
        .as_ref()
        .and_then(|_| {
            queued.or_else(|| running.filter(|run| a.issue_id.is_none_or(|issue| text(run, "issueId") == Some(issue))))
        })
        .filter(|_| a.batch.is_none() && !fresh);
    let join = queued.filter(|_| !shared).and_then(|queued| {
        // What a waiting run would say with this added. One too long for it gets a run of its own, so nothing is cut.
        let was = str_of(queued, "prompt");
        let joined = if !said.is_empty() && !was.ends_with(said.as_str()) {
            format!("{was}\n\n{by_name} added:\n\n{said}")
        } else {
            was.to_owned()
        };
        (js_len(&joined) <= JOINED_MAX).then_some((queued, joined))
    });
    if prompt.is_empty() {
        return Ok(false);
    }
    // It waits for the run before it in this conversation: the one waiting, or the one running.
    use super::run_requests::Outcome;
    let result = super::run_requests::ask(
        ctx,
        w,
        by,
        &SummonArgs {
            agent_id: id(agent).to_owned(),
            prompt: if shared_target.is_some() { prompt.clone() } else { std::mem::take(&mut prompt) },
            project_id: project_id
                .clone()
                .filter(|_| a.issue_id.is_some() || crate::access::sealed_run(ctx, by).is_none()),
            issue_id: a.issue_id.map(str::to_owned),
            channel_id: channel_id.map(str::to_owned),
            thread_id: a.root_id.map(str::to_owned),
            fresh,
            after_run_id: waiting.or(running).map(|r| id(r).to_owned()),
            session: a.session.map(str::to_owned),
            message_id: a.message_id.map(str::to_owned),
            ..SummonArgs::default()
        },
        shared_target
            .map(|run| (run, str_of(run, "prompt")))
            .or_else(|| join.as_ref().map(|(r, prompt)| (*r, prompt.as_str()))),
        a.message_id,
        a.activity_id,
    )?;
    let refused = match result {
        Outcome::Waiting(_) => return Ok(true),
        Outcome::Queued(run_id) => {
            if let (Some(event), Some(target)) = (&event, shared_target.filter(|target| id(target) == run_id)) {
                let fragment = run_mentions::Mention {
                    source: event.clone(),
                    requester: id(by).to_owned(),
                    addition: format!("\n\n{by_name} added:\n\n{said}"),
                    prompt,
                };
                if run_mentions::append(w, target, &fragment)? {
                    heard(
                        &run_id,
                        if queued.is_some() {
                            "It was added to the run waiting to start."
                        } else {
                            "It will be picked up after the current run."
                        },
                    )?;
                }
                return Ok(true);
            }
            if let Some(event) = &event {
                run_mentions::mark_source(w, &run_id, event)?;
            }
            if join.is_some_and(|(r, _)| id(r) == run_id) {
                heard(&run_id, "It was added to the run waiting to start.")?;
                return Ok(true);
            }
            if let Some(batch) = a.batch {
                cover(w, &run_id, batch)?;
            }
            // One that has answered is only closing, and this one starts in a moment.
            if running.is_some_and(|r| !super::run_chat::has_answered(r)) {
                heard(&run_id, "It is busy here, so it picks this up when its current run ends.")?;
            }
            return Ok(true);
        }
        Outcome::Refused(refused) => refused,
    };
    // Only a visible chat mention gets an acknowledgement. TS: hub/convex/lib/agentHooks.ts:130
    let workspace_id = str_of(by, "workspaceId");
    let channel_id = channel_id.filter(|_| a.message_id.is_some() && a.root_id.is_some()).map(str::to_owned);
    let message_id = match &channel_id {
        Some(channel_id) => Some(w.insert(
            Table::Messages,
            fields(json!({
                "workspaceId": workspace_id, "authorId": id(agent), "mentions": [], "channelId": channel_id,
                "parentId": a.root_id, "kind": "system", "body": refused.chain_notice().unwrap_or(RUN_REFUSAL_ACK),
            })),
        )?),
        None => None,
    };
    if let (Some(root_id), Some(_)) = (a.root_id, &message_id) {
        if let Some(root) = w.get(Table::Messages, root_id)? {
            note_reply(w, &viewer_for(by), &root, id(agent), now_ms() as i64)?;
        }
    }
    let notice = Notice {
        workspace_id: workspace_id.to_owned(),
        kind: "run",
        actor_id: Some(id(agent).to_owned()),
        actor_runs: acting_runs(ctx, w, agent)?,
        title: format!("{} could not start", str_of(agent, "name")),
        preview: Some(refused.message),
        channel_id,
        message_id,
        issue_id: a.issue_id.map(str::to_owned),
        ..Notice::default()
    };
    notify(w, &viewer_for(by), id(by), notice)?;
    Ok(false)
}

/// Where `(<@agent>)\s*/new\b` first matches in a body: the end of the mention and the end of the match, so the
/// words between them can be dropped as `body.replace(restart, '$1')` does. `\s` is JavaScript's whitespace, and
/// `\b` an ASCII word boundary.
// TS: hub/convex/lib/agentHooks.ts:81
pub(crate) fn restart_at(body: &str, agent_id: &str) -> Option<(usize, usize)> {
    let mention = format!("<@{agent_id}>");
    body.match_indices(mention.as_str()).find_map(|(at, m)| {
        let end_of_mention = at + m.len();
        let rest = &body[end_of_mention..];
        let spaces = rest.len() - rest.trim_start_matches(js_space).len();
        let after = rest[spaces..].strip_prefix("/new")?;
        let word = after.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_');
        (!word).then_some((end_of_mention, end_of_mention + spaces + 4))
    })
}

/// An agent was given several issues at once (KOB-52). It gets one run for the issues in each project and folder,
/// naming them all by key, so a run never carries what one folder's audience can see into another's. Each run is about
/// the first issue of its folder, which decides who can see the run. One issue alone is addressed as usual.
// TS: hub/convex/lib/agentHooks.ts:313
pub(crate) fn on_agent_given_issues(ctx: &Ctx, w: &Write, agent: &Doc, by: &Doc, issues: &[Doc]) -> AppResult<()> {
    // Review each assignment separately, with its own text, files and lifetime.
    if super::run_requests::needs_owner(ctx, w, agent, by)? {
        for issue in issues {
            on_agent_addressed(
                ctx,
                w,
                Addressed { agent: Some(agent), by: Some(by), issue_id: Some(id(issue)), ..Default::default() },
            )?;
        }
        return Ok(());
    }
    let mut places: Vec<(String, Vec<Doc>)> = Vec::new();
    for i in issues {
        let place = format!("{}/{}", str_of(i, "projectId"), text(i, "folderId").unwrap_or(""));
        match places.iter_mut().find(|(p, _)| *p == place) {
            Some((_, these)) => these.push(i.clone()),
            None => places.push((place, vec![i.clone()])),
        }
    }
    for (_, these) in &places {
        let addressed = Addressed {
            agent: Some(agent),
            by: Some(by),
            issue_id: Some(id(&these[0])),
            batch: (these.len() > 1).then_some(these.as_slice()),
            ..Addressed::default()
        };
        on_agent_addressed(ctx, w, addressed)?;
    }
    Ok(())
}

/// Whether what `by` writes now may be pushed into the sessions on `key` (`may_push`), counted as written in any of
/// the runs it may have been written in (session_route.rs, `recorded_from`). Not when those runs cannot be read.
/// TS: lib/agentHooks.ts pushesHere
pub(super) fn pushes_here(ctx: &Ctx, w: &Write, key: &Doc, by: &Doc, message_id: Option<&str>) -> AppResult<bool> {
    let runs = runs_behind(w, acting_runs(ctx, w, by)?, Some(id(by)), message_id)?;
    let ActingRuns::Known(runs) = runs else { return Ok(false) };
    let recorded = recorded_from(Some(key), &runs);
    Ok(may_push_from(w, key, Some(id(by)), &recorded, None)? && held_starters_may_push(ctx, w, key, Some(id(by)))?)
}

/// Files the issues of a new batch run under it, besides its first, so the next mention of one finds it. A batch
/// never joins another run, so a run covers at most the issues of one bulk change.
// TS: hub/convex/lib/agentHooks.ts:212
fn cover(w: &Write, run_id: &str, batch: &[Doc]) -> AppResult<()> {
    let run = w.get(Table::Runs, run_id)?.expect("the run summon made exists");
    for issue in batch {
        if text(&run, "issueId") != Some(id(issue)) {
            let row = fields(json!({
                "workspaceId": str_of(&run, "workspaceId"), "runId": run_id, "agentId": str_of(&run, "agentId"),
                "issueId": id(issue), "runOrder": js_number(order_of(&run)),
            }));
            w.insert(Table::RunIssues, row)?;
        }
    }
    Ok(())
}

/// This agent's runs waiting or going in a conversation: about one of these issues (as its first or another of a
/// batch), or in this thread. Read by index, newest first, so however many other runs the agent has, none is missed.
// TS: hub/convex/lib/agentHooks.ts:159
fn conversation_runs(
    ctx: &Ctx,
    w: &Write,
    agent_id: &str,
    by: &Doc,
    issue_ids: &[&str],
    root_id: Option<&str>,
    channel: Option<&Doc>,
) -> AppResult<Vec<Doc>> {
    let ac = access(ctx, w, by);
    let viewer = anyone();
    let failed = RefCell::new(None);
    let keep = |_: &Viewer, r: &Doc| {
        ac.run_visible(r).unwrap_or_else(|e| {
            failed.borrow_mut().get_or_insert(e);
            false
        })
    };
    let mut found: Vec<Doc> = Vec::new();
    let mut add = |r: Doc| {
        if !found.iter().any(|x| id(x) == id(&r)) {
            found.push(r);
        }
    };
    let workspace_id = str_of(by, "workspaceId");
    let shared = shared_workspace(w, workspace_id)?;
    for issue_id in issue_ids {
        for status in ["queued", "running"] {
            let runs = Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
                .eq("issueId", *issue_id)
                .eq("agentId", agent_id)
                .eq("status", status);
            let walk = w.walk(&runs, Order::Desc, None)?.take_while(|_| failed.borrow().is_none());
            for r in take_visible(walk, &viewer, 50, &keep, Some(500)).0 {
                add(r.into_inner());
            }
        }
        if shared {
            for run in shared_live_links(w, workspace_id, agent_id, issue_id, None, 500)?
                .into_iter()
                .filter(|run| keep(&viewer, run))
                .take(50)
            {
                add(run);
            }
            continue;
        }
        let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
            .eq("issueId", *issue_id)
            .eq("agentId", agent_id);
        let keep_related = |v: &Viewer, x: &Doc| match live_run_of(w, x) {
            Ok(r) => r.as_ref().is_some_and(|r| keep(v, r)),
            Err(e) => {
                failed.borrow_mut().get_or_insert(e);
                false
            }
        };
        let walk = w.walk(&range, Order::Desc, None)?.take_while(|_| failed.borrow().is_none());
        let (rows, _) = take_visible(walk, &viewer, 50, &keep_related, Some(500));
        for x in rows {
            if let Some(r) = w.get(Table::Runs, str_of(x.get(), "runId"))? {
                add(r);
            }
        }
    }
    if let Some(root_id) = root_id {
        for status in ["queued", "running"] {
            let range = Index::get(Table::Runs, "by_threadId_and_agentId_and_status")?
                .eq("threadId", root_id)
                .eq("agentId", agent_id)
                .eq("status", status);
            let walk = w.walk(&range, Order::Desc, None)?.take_while(|_| failed.borrow().is_none());
            let (rows, _) = take_visible(walk, &viewer, 50, &keep, Some(500));
            rows.into_iter().for_each(|r| add(r.into_inner()));
            // A legacy summon can name a thread in its prompt without recording the channel or thread.
            for channel_id in channel.map(id).map(Some).into_iter().chain([None]) {
                let range = Index::get(Table::Runs, "by_channelId_and_agentId_and_status_and_threadId")?
                    .eq("channelId", json!(channel_id))
                    .eq("agentId", agent_id)
                    .eq("status", status)
                    .eq("threadId", Value::Null);
                let named = |v: &Viewer, r: &Doc| {
                    if !str_of(r, "prompt").contains(root_id) || !keep(v, r) {
                        return false;
                    }
                    let Some(channel) = channel.filter(|_| channel_id.is_none()) else { return true };
                    let visible = || -> AppResult<bool> {
                        let workspace = str_of(channel, "workspaceId");
                        if str_of(r, "workspaceId") != workspace
                            || text(r, "projectId").is_some_and(|p| text(channel, "projectId") != Some(p))
                        {
                            return Ok(false);
                        }
                        let requester = w.get(Table::Members, str_of(r, "requestedBy"))?;
                        match requester {
                            Some(by) if !truthy(by.get("removed")) && str_of(&by, "workspaceId") == workspace => {
                                access(ctx, w, &by).can(&Place::of(channel), Feature::Chat, Level::View)
                            }
                            _ => Ok(false),
                        }
                    };
                    visible().unwrap_or_else(|e| {
                        failed.borrow_mut().get_or_insert(e);
                        false
                    })
                };
                let walk = w.walk(&range, Order::Desc, None)?.take_while(|_| failed.borrow().is_none());
                let (rows, _) = take_visible(walk, &viewer, 50, &named, None);
                rows.into_iter().for_each(|r| add(r.into_inner()));
            }
        }
    }
    failed.into_inner().map_or(Ok(found), Err)
}

// A run may arrive after its link from the Issues scope. Only confirmed endings remove the link.
// TS: hub/convex/lib/agentHooks.ts:203
fn live_run_of(w: &Write, x: &Doc) -> AppResult<Option<Doc>> {
    let run_id = str_of(x, "runId");
    match w.get(Table::Runs, run_id)? {
        Some(run) if matches!(str_of(&run, "status"), "queued" | "running") => return Ok(Some(run)),
        Some(run) if matches!(str_of(&run, "status"), "done" | "failed" | "cancelled") => {
            w.delete(Table::RunIssues, id(x))?;
        }
        None if w.tombstoned(run_id)? => {
            w.delete(Table::RunIssues, id(x))?;
        }
        _ => {}
    }
    Ok(None)
}

// TS: hub/convex/lib/agentHooks.ts:222
pub(crate) fn on_issue_of_another(w: &Write, run: &Doc) -> AppResult<bool> {
    let mut mine: Vec<String> = text(run, "issueId").map(str::to_owned).into_iter().collect();
    let viewer = anyone();
    let all = |_: &Viewer, _: &Doc| true;
    let range = Index::get(Table::RunIssues, "by_runId")?.eq("runId", id(run));
    for x in w.walk(&range, Order::Asc, None)?.visible_take(&viewer, &all, BULK_MAX) {
        mine.push(str_of(x.get(), "issueId").to_owned());
    }
    // Every check orders by order, then id, so two runs never wait for each other.
    let ahead = |r: Option<&Doc>| {
        r.is_some_and(|r| {
            id(r) != id(run)
                && (str_of(r, "status") == "running" || (str_of(r, "status") == "queued" && comes_before(r, run)))
        })
    };
    let order = order_of(run);
    let shared = shared_workspace(w, str_of(run, "workspaceId"))?;
    // Shared redemption rechecks the same issues after reservation has marked this run running.
    let other_running = |_: &Viewer, candidate: &Doc| !shared || id(candidate) != id(run);
    for issue_id in mine {
        let runs = |status: &str| {
            Ok::<_, AppError>(
                Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
                    .eq("issueId", issue_id.as_str())
                    .eq("agentId", str_of(run, "agentId"))
                    .eq("status", status),
            )
        };
        if !w.walk(&runs("running")?, Order::Asc, None)?.visible_take(&viewer, &other_running, 1).is_empty() {
            return Ok(true);
        }
        // Later runs wait for this one, so only runs and rows up to its order are read. Ended-run rows
        // are removed as they are passed; reaching the budget waits and lets the next check go further.
        let read = Cell::new(0);
        let queued = runs("queued")?.lte("order", js_number(order));
        let holds = |_: &Viewer, r: &Doc| {
            if ahead(Some(r)) {
                return true;
            }
            read.set(read.get() + 1);
            read.get() >= 500
        };
        if !w.walk(&queued, Order::Asc, None)?.visible_take(&viewer, &holds, 1).is_empty() {
            return Ok(true);
        }
        read.set(0);
        if shared {
            let linked =
                shared_live_links(w, str_of(run, "workspaceId"), str_of(run, "agentId"), &issue_id, Some(order), 501)?;
            if linked.len() > 500 || linked.iter().any(|parent| ahead(Some(parent))) {
                return Ok(true);
            }
            continue;
        }
        let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
            .eq("issueId", issue_id.as_str())
            .eq("agentId", str_of(run, "agentId"))
            .lte("runOrder", js_number(order));
        let failed = RefCell::new(None);
        let holds = |_: &Viewer, x: &Doc| match live_run_of(w, x) {
            Ok(r) => {
                if ahead(r.as_ref()) {
                    return true;
                }
                read.set(read.get() + 1);
                read.get() >= 500
            }
            Err(e) => {
                *failed.borrow_mut() = Some(e);
                true
            }
        };
        let held = !w.walk(&range, Order::Asc, None)?.visible_take(&viewer, &holds, 1).is_empty();
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        if held && (read.get() < 500 || confirmed_batch_run_ahead(w, run, &issue_id)?) {
            return Ok(true);
        }
    }
    Ok(false)
}

// The Issues scope can precede Workspace. After a full cleanup batch, look for a confirmed blocker
// in the same transaction, so unresolved links neither hold the claim nor hide a live run behind them.
fn confirmed_batch_run_ahead(w: &Write, run: &Doc, issue_id: &str) -> AppResult<bool> {
    Ok(w.conn()
        .prepare_cached(
            "select exists (select 1 from runs r indexed by runs_by_agentId_and_status
             where r.ix_agentId_t = 4 and r.ix_agentId_v = ?2 and r.ix_status_t = 4
               and r.ix_status_v in ('running', 'queued') and r.id <> ?4
               and (r.ix_status_v = 'running' or
                 (case when r.ix_order_t = 2 then r.ix_order_v else r.created end, r.id) < (?3, ?4))
               and exists (select 1 from runIssues link indexed by runIssues_by_runId
                 where link.ix_runId_t = 4 and link.ix_runId_v = r.id
                   and link.ix_issueId_t = 4 and link.ix_issueId_v = ?1
                   and link.ix_agentId_t = 4 and link.ix_agentId_v = ?2
                   and (link.ix_runOrder_t < 2 or (link.ix_runOrder_t = 2 and link.ix_runOrder_v <= ?3))))",
        )
        .and_then(|mut stmt| {
            stmt.query_row(
                krnl_store::rusqlite::params![issue_id, str_of(run, "agentId"), order_of(run), id(run)],
                |r| r.get(0),
            )
        })
        .map_err(anyhow::Error::from)?)
}

/// The issues a run about several was given besides its first that are left with no run: still its
/// agent's, on no other run of it, and seen by its requester. Called once the run has ended.
/// TS: hub/convex/lib/agentHooks.ts:252
fn batch_left(ctx: &Ctx, w: &Write, run: &Doc, by: &Doc) -> AppResult<Vec<Doc>> {
    let theirs = access(ctx, w, by);
    // Every row is read: a run is given at most BULK_MAX issues (cover).
    let range = Index::get(Table::RunIssues, "by_runId")?.eq("runId", id(run));
    let rows: Vec<Doc> = w
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone(), &|_: &Viewer, _: &Doc| true, usize::MAX)
        .into_iter()
        .map(|x| x.into_inner())
        .collect();
    let mut out = Vec::new();
    for x in rows {
        let Some(issue) = w.get(Table::Issues, str_of(&x, "issueId"))? else { continue };
        let assignee = issue.get("assigneeId").and_then(Value::as_str);
        if assignee != Some(str_of(run, "agentId")) || text(run, "issueId") == Some(id(&issue)) {
            continue;
        }
        if !theirs.can(&Place::of(&issue), Feature::Issues, Level::View)?
            || on_any_run(w, str_of(run, "agentId"), id(&issue))?
        {
            continue;
        }
        out.push(issue);
    }
    Ok(out)
}

/// Whether a run of this agent waits or goes on this issue, as its first or another of a batch. One
/// past the read budget counts as none: the issue is named as left, since a run given it again only
/// waits behind one there, and an issue left unsaid is lost. TS: hub/convex/lib/agentHooks.ts:268
fn on_any_run(w: &Write, agent_id: &str, issue_id: &str) -> AppResult<bool> {
    let all = |_: &Viewer, _: &Doc| true;
    for status in ["queued", "running"] {
        let runs = Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
            .eq("issueId", issue_id)
            .eq("agentId", agent_id)
            .eq("status", status);
        if !w.walk(&runs, Order::Asc, None)?.visible_take(&anyone(), &all, 1).is_empty() {
            return Ok(true);
        }
    }
    if let Some(issue) = w.get(Table::Issues, issue_id)? {
        let workspace = str_of(&issue, "workspaceId");
        if shared_workspace(w, workspace)? {
            return Ok(!shared_live_links(w, workspace, agent_id, issue_id, None, 1)?.is_empty());
        }
    }
    // takeVisible(rows, 1, liveRunOf, 500): at most 500 rows are read, and the first live one ends it.
    let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
        .eq("issueId", issue_id)
        .eq("agentId", agent_id);
    let (read, found, failed) = (Cell::new(0), Cell::new(false), RefCell::new(None));
    let stop = |_: &Viewer, x: &Doc| {
        if read.get() >= 500 {
            return true;
        }
        read.set(read.get() + 1);
        match live_run_of(w, x) {
            Ok(Some(_)) => {
                found.set(true);
                true
            }
            Ok(None) => false,
            Err(e) => {
                *failed.borrow_mut() = Some(e);
                true
            }
        }
    };
    w.walk(&range, Order::Asc, None)?.visible_take(&anyone(), &stop, 1);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    Ok(found.get())
}

/// Tells whoever gave a batch run that ended before it started which of its other issues are left
/// with no run, apart from the run, which follows its first issue and may be out of their sight.
/// Starting runs here would start more than they agreed to, as them. Nothing for a run about one
/// issue. TS: hub/convex/lib/agentHooks.ts:289
pub(crate) fn tell_left(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    let by = w.get(Table::Members, str_of(run, "requestedBy"))?;
    let agent = w.get(Table::Members, str_of(run, "agentId"))?;
    let (Some(by), Some(agent)) = (by.filter(|b| !truthy(b.get("removed"))), agent) else { return Ok(()) };
    let left = batch_left(ctx, w, run, &by)?;
    if left.is_empty() {
        return Ok(());
    }
    // The notice names five, and goes out of sight with any of them, as a notice about an issue does.
    let named = &left[..left.len().min(5)];
    let mut keys = Vec::with_capacity(named.len());
    for i in named {
        // TS reads `(await ctx.db.get('projects', i.projectId))!.key`: an issue's project is always there.
        let project = w
            .get(Table::Projects, str_of(i, "projectId"))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("TypeError: Cannot read properties of null")))?;
        let number = i.get("number").and_then(Value::as_f64).map(super::js::js_number_text).unwrap_or_default();
        keys.push(format!("{}-{number}", str_of(&project, "key")));
    }
    let one = left.len() == 1;
    let it = if one { "it" } else { "them" };
    let more = if left.len() > keys.len() { format!(" and {} more", left.len() - keys.len()) } else { String::new() };
    let title = if one { keys[0].clone() } else { format!("{} issues", left.len()) };
    // One opens its issue; several, their project's issues.
    let (issue_id, issue_ids) = if one {
        (Some(id(&named[0]).to_owned()), None)
    } else {
        (None, Some(named.iter().map(|i| id(i).to_owned()).collect()))
    };
    let notice = Notice {
        workspace_id: str_of(run, "workspaceId").to_owned(),
        kind: "run",
        actor_id: Some(id(&agent).to_owned()),
        actor_runs: acting_runs(ctx, w, &agent)?,
        title: format!("{} has no run for {title}", str_of(&agent, "name")),
        // The way to start one first: a long list is what a preview cuts.
        preview: Some(format!("To start one, unassign {it} and assign {it} again: {}{more}", keys.join(", "))),
        issue_id,
        issue_ids,
        ..Notice::default()
    };
    notify(w, &anyone(), str_of(run, "requestedBy"), notice)
}

/// Shared links remain durable while the parent is absent or terminal. SQL joins the live
/// projection before the scan budget so dormant links cannot hide older live runs.
pub(super) fn shared_live_links(
    w: &Write,
    workspace: &str,
    agent: &str,
    issue: &str,
    bound: Option<f64>,
    limit: usize,
) -> anyhow::Result<Vec<Doc>> {
    let mut select = w.conn().prepare_cached(
        "select r.id from runIssues li
         join runs r on r.id = li.doc ->> '$.runId'
         where li.ix_issueId_t = 4 and li.ix_issueId_v = ?1
           and li.ix_agentId_t = 4 and li.ix_agentId_v = ?2
           and li.doc ->> '$.workspaceId' = ?3
           and r.doc ->> '$.workspaceId' = ?3 and r.doc ->> '$.agentId' = ?2
           and r.doc ->> '$.status' in ('queued', 'running')
           and (?4 is null or li.ix_runOrder_v <= ?4)
         group by r.id order by max(li.ix_runOrder_v) desc, r.id desc limit ?5",
    )?;
    let ids = select
        .query_map((issue, agent, workspace, bound, limit), |row| row.get::<_, String>(0))?
        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
    let mut runs = Vec::new();
    for id in ids {
        if let Some(run) = w.get(Table::Runs, &id)? {
            runs.push(run);
        }
    }
    Ok(runs)
}

fn mention_event(w: &Write, addressed: &Addressed<'_>, by: &Doc) -> AppResult<Option<String>> {
    if let Some(message) = addressed.message_id {
        return Ok(is_id_of(message, Table::Messages).then(|| message.to_owned()));
    }
    let (Some(issue), Some(comment)) = (addressed.issue_id, addressed.comment) else { return Ok(None) };
    let range = Index::get(Table::IssueActivity, "by_issueId")?.eq("issueId", issue);
    let event = take_rows(w.walk(&range, Order::Desc, None)?, 1).pop();
    // Issue writes append the exact comment activity immediately before calling this hook.
    Ok(event
        .filter(|event| {
            str_of(event, "kind") == "comment"
                && str_of(event, "body") == comment
                && str_of(event, "authorId") == id(by)
        })
        .map(|event| id(&event).to_owned()))
}

// TS: hub/convex/lib/agentHooks.ts:311
pub(crate) const RUN_REFUSAL_ACK: &str = "Run not started. The requester was notified.";

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::functions::agent_api::tests::World;
    use crate::functions::{fields, now_ms};

    struct Fixture {
        w: World,
        ws: String,
        owner: String,
        agent: String,
        other_agent: String,
        a: String,
        b: String,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let w = World::new(name);
            let s = w.studio("KRNL");
            let project = w.project(&s, "Vale");
            let agent = w.put(
                Table::Members,
                json!({
                    "workspaceId": s.ws, "kind": "agent", "name": "lead@mac", "role": "member",
                    "agent": { "runtime": "local" },
                }),
            );
            let other_agent = w.put(
                Table::Members,
                json!({
                    "workspaceId": s.ws, "kind": "agent", "name": "scout@mac", "role": "member",
                    "agent": { "runtime": "local" },
                }),
            );
            let a = w.issue(&s, json!({ "projectId": project, "title": "A" }))["id"].as_str().unwrap().to_owned();
            let b = w.issue(&s, json!({ "projectId": project, "title": "B" }))["id"].as_str().unwrap().to_owned();
            Self { w, ws: s.ws, owner: s.owner, agent, other_agent, a, b }
        }

        fn run(&self, issue: &str, agent: &str, order: Option<f64>, status: &str) -> String {
            let mut row = fields(json!({
                "workspaceId": self.ws, "agentId": agent, "requestedBy": self.owner, "issueId": issue,
                "prompt": "Work on the issue", "status": status, "expiresAt": js_number(now_ms() + 3_600_000.0),
            }));
            if let Some(order) = order {
                row.insert("order".into(), js_number(order));
            }
            self.w.put(Table::Runs, Value::Object(row))
        }

        fn row(&self, run: &str) -> Doc {
            self.w.app.store.read(|r| r.get(Table::Runs, run)).unwrap().unwrap()
        }

        fn link(&self, run: &str, issue: &str, run_order: f64, count: usize) {
            let row = self.row(run);
            self.w
                .app
                .store
                .write(|w| {
                    for _ in 0..count {
                        w.insert(
                            Table::RunIssues,
                            fields(json!({
                                "workspaceId": self.ws, "runId": run, "agentId": row["agentId"],
                                "issueId": issue, "runOrder": js_number(run_order),
                            })),
                        )?;
                    }
                    Ok(())
                })
                .unwrap();
        }

        fn links(&self, run: &str) -> u64 {
            self.w.app.store.read(|r| r.count(Table::RunIssues, &[("runId", json!(run))])).unwrap()
        }

        fn waits(&self, run: &str) -> bool {
            self.w
                .app
                .store
                .write(|w| {
                    let run = w.get(Table::Runs, run)?.unwrap();
                    Ok(on_issue_of_another(w, &run)?)
                })
                .unwrap()
        }
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn a_run_waits_for_its_agent_on_its_issue_but_not_another_agent_or_itself() {
        let f = Fixture::new("hooks-running");
        let run = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&run, &f.a, 10.0, 1);
        assert!(!f.waits(&run));
        f.run(&f.a, &f.other_agent, Some(0.0), "running");
        f.run(&f.b, &f.agent, Some(0.0), "running");
        assert!(!f.waits(&run));
        let running = f.run(&f.a, &f.agent, Some(20.0), "running");
        assert!(f.waits(&run));
        f.w.patch(Table::Runs, &running, json!({ "status": "done", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&run));
        assert_eq!(f.links(&run), 1);
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn queued_runs_wait_by_order_then_id() {
        let f = Fixture::new("hooks-queued");
        let first = f.run(&f.a, &f.agent, Some(10.0), "queued");
        let second = f.run(&f.a, &f.agent, Some(20.0), "queued");
        assert!(!f.waits(&first));
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &second, json!({ "order": 10 }));
        let (before, after) = if first < second { (&first, &second) } else { (&second, &first) };
        assert!(!f.waits(before));
        assert!(f.waits(after));
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn ended_run_issue_rows_are_cleared_across_checks_with_a_read_budget() {
        let f = Fixture::new("hooks-ended-budget");
        let ended = f.run(&f.a, &f.agent, Some(0.0), "cancelled");
        f.link(&ended, &f.b, 0.0, 501);
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&batch, &f.b, 10.0, 1);
        let later = f.run(&f.b, &f.agent, Some(20.0), "queued");
        assert!(f.waits(&later));
        assert_eq!(f.links(&ended), 1);
        assert!(f.waits(&later));
        assert_eq!(f.links(&ended), 0);
        assert_eq!(f.links(&batch), 1);
        f.w.patch(Table::Runs, &batch, json!({ "status": "cancelled", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&later));
        assert_eq!(f.links(&batch), 0);
    }

    // TS: hub/convex/issueBulk.test.ts:678, adapted.
    #[test]
    fn newer_runs_and_their_501_later_run_issue_rows_never_hold_a_run_back() {
        let f = Fixture::new("hooks-later-budget");
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&batch, &f.b, 10.0, 1);
        let newer = f.run(&f.b, &f.agent, Some(20.0), "queued");
        f.link(&newer, &f.b, 20.0, 501);
        assert!(!f.waits(&batch));
        assert_eq!(f.links(&newer), 501);
    }

    // TS: hub/convex/issueBulk.test.ts:732, adapted.
    #[test]
    fn runs_wait_by_kept_order_even_when_creation_times_disagree() {
        let f = Fixture::new("hooks-clocks");
        let ahead = now_ms() + 60_000.0;
        let batch = f.run(&f.a, &f.agent, Some(ahead), "queued");
        f.link(&batch, &f.b, ahead, 1);
        let direct = f.run(&f.b, &f.agent, Some(now_ms()), "queued");
        assert!(f.row(&batch)["_creationTime"].as_f64().unwrap() < f.row(&direct)["_creationTime"].as_f64().unwrap());
        assert!(f.waits(&batch));
        assert!(!f.waits(&direct));
        f.w.patch(Table::Runs, &direct, json!({ "status": "done", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&batch));
        let after = f.run(&f.b, &f.agent, Some(ahead + 1.0), "queued");
        assert!(!f.waits(&batch));
        assert!(f.waits(&after));
    }

    // TS: hub/convex/issueBulk.test.ts:732, adapted for runs from before order was kept.
    #[test]
    fn a_run_without_order_uses_its_creation_time() {
        let f = Fixture::new("hooks-no-order");
        let first = f.run(&f.a, &f.agent, None, "queued");
        let second = f.run(&f.a, &f.agent, None, "queued");
        assert!(!f.row(&first).contains_key("order"));
        assert!(!f.row(&second).contains_key("order"));
        assert!(!f.waits(&first));
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &first, json!({ "status": "done" }));
        assert!(!f.waits(&second));
        let created = f.row(&second)["_creationTime"].as_f64().unwrap();
        let before = f.run(&f.a, &f.agent, Some(created - 1.0), "queued");
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &before, json!({ "status": "done" }));
        f.run(&f.a, &f.agent, Some(created + 1.0), "queued");
        assert!(!f.waits(&second));
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn a_run_checks_the_other_issues_in_its_own_run_issue_rows() {
        let f = Fixture::new("hooks-own-issues");
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        let running = f.run(&f.b, &f.agent, Some(20.0), "running");
        assert!(!f.waits(&batch));
        f.link(&batch, &f.b, 10.0, 1);
        assert!(f.waits(&batch));
        f.w.patch(Table::Runs, &running, json!({ "status": "done" }));
        assert!(!f.waits(&batch));
        assert_eq!(f.links(&batch), 1);
    }

    #[test]
    fn unresolved_links_neither_stall_a_claim_nor_hide_a_confirmed_blocker() {
        let f = Fixture::new("hooks-unresolved-budget");
        let run = f.run(&f.b, &f.agent, Some(20.0), "queued");
        let older = f.run(&f.a, &f.agent, Some(10.0), "queued");
        let late = krnl_core::new_id(Table::Runs);
        f.w.app
            .store
            .write(|w| {
                for _ in 0..501 {
                    w.insert(
                        Table::RunIssues,
                        fields(json!({
                            "workspaceId":f.ws, "runId":late, "agentId":f.agent, "issueId":f.b, "runOrder":0,
                        })),
                    )?;
                }
                Ok(())
            })
            .unwrap();
        assert!(!f.waits(&run));
        assert_eq!(f.links(&late), 501);
        f.link(&older, &f.b, 10.0, 1);
        assert!(f.waits(&run));
        f.w.patch(Table::Runs, &older, json!({"status":"done"}));
        assert!(!f.waits(&run));
        assert_eq!(f.links(&late), 501);
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted for cross-scope delivery.
    #[test]
    fn a_batch_link_waits_for_its_run_and_is_removed_only_on_confirmed_end() {
        let mut f = Fixture::new("hooks-stale-rows");
        let run = f.run(&f.b, &f.agent, Some(10.0), "queued");
        let mut ended = Vec::new();
        for status in ["done", "failed", "cancelled"] {
            let id = f.run(&f.a, &f.agent, Some(0.0), status);
            f.link(&id, &f.b, 0.0, 1);
            ended.push(id);
        }
        let late = krnl_core::new_id(Table::Runs);
        let link = f.w.put(
            Table::RunIssues,
            json!({
                "workspaceId": f.ws, "runId": late, "agentId": f.agent, "issueId": f.b, "runOrder": 0,
            }),
        );
        assert!(!f.waits(&run));
        for id in ended {
            assert_eq!(f.links(&id), 0);
        }
        assert_eq!(f.links(&late), 1);

        f.w.app
            .store
            .write(|w| w.insert_moved(Table::Runs, &late, now_ms(), fields(json!({"workspaceId":f.ws}))))
            .unwrap();
        assert!(!f.waits(&run));
        assert_eq!(f.links(&late), 1);
        f.w.patch(
            Table::Runs,
            &late,
            json!({
                "agentId":f.agent, "issueId":f.a, "order":0, "status":"running", "expiresAt":now_ms() + 60_000.0,
            }),
        );
        assert!(f.waits(&run));

        f.w.app.store.write(|w| w.delete(Table::Runs, &late)).unwrap();
        crate::functions::world::prune_legacy_history(&mut f.w.app);
        assert!(!f.waits(&run));
        assert_eq!(f.links(&late), 0);
        assert!(f.w.app.store.read(|r| r.tombstoned(&link)).unwrap());
    }
}
