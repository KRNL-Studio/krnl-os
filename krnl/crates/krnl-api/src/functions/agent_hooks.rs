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
use super::folders::channel_within;
use super::issue_bulk::BULK_MAX;
use super::js::{js_len, js_number, js_number_text, js_trim, truthy};
use super::notify::{notify, Notice};
use super::people::mention_ids;
use super::prosemirror::take_rows;
use super::runs::{anyone, comes_before, id, order_of, summon, text, SummonArgs};
use super::scan::take_visible;
use super::session_route::may_push;
use super::sessions::RESUME_QUIET_MS;
use super::{fields, now_ms, str_of};
use crate::access::{access, device_for, folders_of, lets, perms_for, unique, viewer_for, Feature, Level, Place};
use crate::rpc::Ctx;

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
                    && may_push(w, &device.key, Some(id(by)))?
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
        return Ok(false);
    }

    // What was said, and the prompt a new run would get.
    let by_name = str_of(by, "name");
    let mut prompt = String::new();
    let mut said = String::new();
    let mut fresh = false;
    if let Some(message_id) = a.message_id {
        let m = w.get(Table::Messages, message_id)?;
        let mut names = HashMap::new();
        let mentions = m.as_ref().and_then(|m| m.get("mentions")).and_then(Value::as_array);
        for x in mentions.into_iter().flatten().filter_map(Value::as_str) {
            if let Some(member) = w.get(Table::Members, x)? {
                names.insert(x.to_owned(), str_of(&member, "name").to_owned());
            }
        }
        // "@agent /new …" starts the agent's conversation in this thread afresh (lib/sessions.ts).
        let body = m.as_ref().map_or("", |m| str_of(m, "body"));
        let restart = restart_at(body, id(agent));
        fresh = restart.is_some();
        let kept = match restart {
            Some((end_of_mention, end)) => format!("{}{}", &body[..end_of_mention], &body[end..]),
            None => body.to_owned(),
        };
        said = plain(&kept, &names);
        let channel_name = a.channel.and_then(|c| text(c, "name")).unwrap_or("chat");
        let root = a.root_id.unwrap_or("undefined");
        prompt = format!(
            "{by_name} wrote to you in #{channel_name} (thread {root}):\n\n{said}\n\nReply in that thread with post {{reply_to: \"{root}\"}}."
        );
    } else if let Some(issue) = &issue {
        // TS reads `(await ctx.db.get('projects', issue.projectId))!`: an issue's project is always there.
        let project = w
            .get(Table::Projects, str_of(issue, "projectId"))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("TypeError: Cannot read properties of null")))?;
        let number = issue.get("number").and_then(Value::as_f64).map_or_else(|| "undefined".into(), js_number_text);
        let key = format!("{}-{number}", str_of(&project, "key"));
        let title = str_of(issue, "title");
        if let Some(comment) = a.comment {
            let mut names = HashMap::new();
            for raw in mention_ids(comment) {
                if !is_id_of(&raw, Table::Members) {
                    continue;
                }
                if let Some(x) = w.get(Table::Members, &raw)? {
                    names.insert(raw, str_of(&x, "name").to_owned());
                }
            }
            said = plain(comment, &names);
            let description = issue.get("description").and_then(Value::as_str).unwrap_or("(no description)");
            prompt = format!(
                "{by_name} mentioned you in a comment on {key}: {title}\n\n{said}\n\nThe issue says:\n{description}\n\nReply with issue_comment {{id: \"{key}\"}}."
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
                "{by_name} assigned you {} issues in {}: {list}.\n\nRead each with issue {{id}}, giving the ID in brackets, and work through them.",
                batch.len(),
                str_of(&project, "name")
            );
        } else {
            said = format!("{key}: {title}");
            let description = issue.get("description").and_then(Value::as_str).unwrap_or("");
            prompt = js_trim(&format!("{by_name} assigned you {key}: {title}\n\n{description}")).to_owned();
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
    let live = conversation_runs(w, id(agent), workspace, &issue_ids, a.root_id, channel_id)?;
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
    let heard = |run_id: &str, preview: &str| {
        let notice = Notice {
            workspace_id: str_of(by, "workspaceId").to_owned(),
            kind: "run",
            actor_id: Some(id(agent).to_owned()),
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
    if shared && a.batch.is_none() && !fresh {
        let same_issue = |run: &&Doc| a.issue_id.is_none_or(|issue| text(run, "issueId") == Some(issue));
        if let (Some(event), Some(target)) = (&event, queued.or_else(|| running.filter(same_issue))) {
            let fragment = run_mentions::Mention {
                source: event.clone(),
                requester: id(by).to_owned(),
                addition: format!("\n\n{by_name} added:\n\n{said}"),
                prompt: prompt.clone(),
            };
            if run_mentions::append(w, target, &fragment)? {
                heard(
                    id(target),
                    if queued.is_some() {
                        "It was added to the run waiting to start."
                    } else {
                        "It will be picked up after the current run."
                    },
                )?;
            }
            return Ok(true);
        }
    }
    if let Some(queued) = queued.filter(|_| !shared) {
        // What a waiting run would say with this added. One too long for it gets a run of its own, so nothing is cut.
        let was = str_of(queued, "prompt");
        let joined = if !said.is_empty() && !was.ends_with(said.as_str()) {
            format!("{was}\n\n{by_name} added:\n\n{said}")
        } else {
            was.to_owned()
        };
        if js_len(&joined) <= JOINED_MAX {
            if joined != was {
                w.patch(Table::Runs, id(queued), fields(json!({ "prompt": joined })))?;
            }
            heard(id(queued), "It was added to the run waiting to start.")?;
            return Ok(true);
        }
    }
    if prompt.is_empty() {
        return Ok(false);
    }
    // It waits for the run before it in this conversation: the one waiting, or the one running.
    let result = summon(
        ctx,
        w,
        by,
        &SummonArgs {
            agent_id: id(agent).to_owned(),
            prompt,
            project_id: project_id.clone(),
            issue_id: a.issue_id.map(str::to_owned),
            channel_id: channel_id.map(str::to_owned),
            thread_id: a.root_id.map(str::to_owned),
            fresh,
            after_run_id: waiting.or(running).map(|r| id(r).to_owned()),
            session: a.session.map(str::to_owned),
            ..SummonArgs::default()
        },
    )?;
    let refused = match result {
        Ok(run_id) => {
            if let Some(event) = &event {
                run_mentions::mark_source(w, &run_id, event)?;
            }
            if let Some(batch) = a.batch {
                cover(w, &run_id, batch)?;
            }
            if running.is_some() {
                heard(&run_id, "It is busy here, so it picks this up when its current run ends.")?;
            }
            return Ok(true);
        }
        Err(refused) => refused,
    };
    // Never wider than the issue it is about (see folders.ts, channelWithin).
    let workspace_id = str_of(by, "workspaceId");
    let channel_id = match channel_id {
        Some(c) => Some(c.to_owned()),
        None => {
            let folder = issue.as_ref().and_then(|i| text(i, "folderId"));
            channel_within(ctx, w, workspace_id, project_id.as_deref(), &[folder], None)?
        }
    };
    // A trusted system reply needs no posting grant on the target agent. The person's original message has already
    // passed the channel's access check.
    let message_id = match &channel_id {
        Some(channel_id) => {
            let mut doc = fields(json!({
                "workspaceId": workspace_id, "authorId": id(agent), "mentions": [], "channelId": channel_id,
                "kind": "system", "body": format!("Run not started: {}", refused.message),
            }));
            if let Some(root_id) = a.root_id {
                doc.insert("parentId".into(), json!(root_id));
            }
            if let Some(issue_id) = a.issue_id {
                doc.insert("issueId".into(), json!(issue_id));
            }
            Some(w.insert(Table::Messages, doc)?)
        }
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
        let spaces = rest.len()
            - rest.trim_start_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}').len();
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
    w: &Write,
    agent_id: &str,
    workspace_id: &str,
    issue_ids: &[&str],
    root_id: Option<&str>,
    channel_id: Option<&str>,
) -> AppResult<Vec<Doc>> {
    let viewer = anyone();
    let all = |_: &Viewer, _: &Doc| true;
    let mut found: Vec<Doc> = Vec::new();
    let mut add = |r: Doc| {
        if !found.iter().any(|x| id(x) == id(&r)) {
            found.push(r);
        }
    };
    let shared = shared_workspace(w, workspace_id)?;
    let live = |r: &Doc| str_of(r, "agentId") == agent_id && matches!(str_of(r, "status"), "queued" | "running");
    for issue_id in issue_ids {
        for status in ["queued", "running"] {
            let runs = Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
                .eq("issueId", *issue_id)
                .eq("agentId", agent_id)
                .eq("status", status);
            for r in w.walk(&runs, Order::Desc, None)?.visible_take(&viewer, &all, 50) {
                add(r.into_inner());
            }
        }
        if shared {
            for run in shared_live_links(w, workspace_id, agent_id, issue_id, None, 50)? {
                add(run);
            }
            continue;
        }
        let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
            .eq("issueId", *issue_id)
            .eq("agentId", agent_id);
        let failed = RefCell::new(None);
        let keep = |_: &Viewer, x: &Doc| match live_run_of(w, x) {
            Ok(r) => r.is_some(),
            Err(e) => {
                failed.borrow_mut().get_or_insert(e);
                false
            }
        };
        let (rows, _) = take_visible(w.walk(&range, Order::Desc, None)?, &viewer, 50, &keep, Some(500));
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        for x in rows {
            if let Some(r) = w.get(Table::Runs, str_of(x.get(), "runId"))? {
                add(r);
            }
        }
    }
    if let Some(root_id) = root_id {
        let range = Index::get(Table::Runs, "by_threadId")?.eq("threadId", root_id);
        let keep = |_: &Viewer, r: &Doc| live(r);
        let (rows, _) = take_visible(w.walk(&range, Order::Desc, None)?, &viewer, 50, &keep, Some(500));
        rows.into_iter().for_each(|r| add(r.into_inner()));
        // A run the summon tool started names its thread only in its prompt.
        for status in ["queued", "running"] {
            let range = Index::get(Table::Runs, "by_agentId_and_status")?.eq("agentId", agent_id).eq("status", status);
            let named =
                |_: &Viewer, r: &Doc| text(r, "channelId") == channel_id && str_of(r, "prompt").contains(root_id);
            let (rows, _) = take_visible(w.walk(&range, Order::Asc, None)?, &viewer, 50, &named, Some(50));
            rows.into_iter().for_each(|r| add(r.into_inner()));
        }
    }
    Ok(found)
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
        let f = Fixture::new("hooks-stale-rows");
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
        assert!(!f.waits(&run));
        assert_eq!(f.links(&late), 0);
        assert!(f.w.app.store.read(|r| r.tombstoned(&link)).unwrap());
    }
}
