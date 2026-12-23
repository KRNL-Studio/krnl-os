//! lib/notify.ts: `notify`, dropping something in a member's inbox, and `ownersOf`, the owners a
//! digest goes to.

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Serialize;
use serde_json::{json, Value};

use super::js::{js_slice, truthy};
use super::session_route::{recorded_from, session_for, About, Recorded};
use super::{fields, str_of};
use crate::access::{held_runs, sealed_run};
use crate::rpc::Ctx;

/// The longest preview an item keeps.
pub(crate) const PREVIEW_MAX: usize = 280;

/// `ownersOf`: a workspace's owners who are people and still members, everyone a digest goes to.
/// Those never removed first, then those let back in with a room code (marked `removed: false`),
/// each in the order they joined. Today reads them by `by_workspaceId_and_role_and_kind_and_removed`,
/// an index that holds nobody else; the core has no such index on members (T1's table), so this
/// walks the workspace's members once for each of today's two reads and keeps the same rows in the
/// same order. TS: lib/notify.ts:9
pub(crate) fn owners_of(w: &Write, workspace_id: &str) -> AppResult<Vec<Doc>> {
    // A digest is the app's own: no one's access decides who hears it.
    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let mut owners = Vec::new();
    for removed in [None, Some(json!(false))] {
        let walk = w.scan(Table::Members, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?;
        let all = walk.visible_take(&nobody, &|_: &Viewer, _: &Doc| true, usize::MAX);
        owners.extend(all.into_iter().map(Visible::into_inner).filter(|m| {
            let is = |field: &str, value: &str| m.get(field).and_then(Value::as_str) == Some(value);
            is("role", "owner") && is("kind", "human") && m.get("removed") == removed.as_ref()
        }));
    }
    Ok(owners)
}

/// What lands in the inbox (`notify`'s `n`), with today's field names. Ids are strings.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Notice {
    pub workspace_id: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_comment_id: Option<String>,
    /// The session a mention named (`@claude-code@rog#7f3a`). It is used only while that session is live.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The session acting. One session of an agent may name another of the same agent; nothing else reaches yourself.
    #[serde(skip)]
    pub actor_session_id: Option<String>,
    /// The runs the actor may have written in (`acting_runs`). Never stored: `notify_routed` records them.
    #[serde(skip)]
    pub actor_runs: ActingRuns,
    /// What it records of those runs (session_route.rs, `recorded_from`): one run, and everyone they answer to. Kept
    /// only on an item routed to a session, where they decide whether the item may be pushed (session_route.rs,
    /// `may_push`). Set there alone: a caller leaves them out and gives `actor_runs`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_run_people: Option<Vec<String>>,
}

/// Every run an item may have been written in (`acting_runs`).
#[derive(Clone, Debug)]
pub(crate) enum ActingRuns {
    /// The run whose token made the call first, then each run someone else started held on the device.
    Known(Vec<Doc>),
    /// The device holds more runs someone else started than can be read, so which wrote it cannot be told.
    Unreadable,
}

impl Default for ActingRuns {
    fn default() -> Self {
        ActingRuns::Known(Vec::new())
    }
}

/// Every run an item `actor` writes may have been written in, for push (session_route.rs, `recorded_from`): the run
/// whose token the actor is calling with, then each run someone else started that is held on the actor's device,
/// as its process can read the device key and its runs' tokens (docs/folders.md). TS: lib/access.ts actingRuns
pub(crate) fn acting_runs(ctx: &Ctx, r: &Read, actor: &Doc) -> AppResult<ActingRuns> {
    let sealed = sealed_run(ctx, actor);
    let sealed_id = sealed.as_ref().and_then(|run| run.get("_id").cloned());
    let mut runs: Vec<Doc> = sealed.into_iter().collect();
    let key_id = actor.get("agent").and_then(|a| a.get("keyId")).and_then(Value::as_str).filter(|k| !k.is_empty());
    if let Some(key_id) = key_id.filter(|_| actor.get("kind") == Some(&json!("agent"))) {
        let Some(held) = held_runs(ctx, r, key_id)? else { return Ok(ActingRuns::Unreadable) };
        runs.extend(held.iter().filter(|run| sealed_id.is_none() || run.get("_id") != sealed_id.as_ref()).cloned());
    }
    Ok(ActingRuns::Known(runs))
}

/// The runs an item may have been written in, with the run a message the actor posted was posted in: a run's own
/// report is posted as it ends, once it may already be let go of. TS: lib/notify.ts runsBehind
pub(crate) fn runs_behind(
    r: &Read,
    runs: ActingRuns,
    actor_id: Option<&str>,
    message_id: Option<&str>,
) -> AppResult<ActingRuns> {
    let ActingRuns::Known(mut runs) = runs else { return Ok(ActingRuns::Unreadable) };
    let posted = match message_id.filter(|m| !m.is_empty()) {
        Some(message_id) => r.get(Table::Messages, message_id)?,
        None => None,
    };
    let run_id = posted
        .as_ref()
        .filter(|m| actor_id.is_some() && m.get("authorId").and_then(Value::as_str) == actor_id)
        .and_then(|m| m.get("runId").and_then(Value::as_str))
        .filter(|id| !id.is_empty() && !runs.iter().any(|run| run.get("_id").and_then(Value::as_str) == Some(id)));
    if let Some(run) = run_id.map(|id| r.get(Table::Runs, id)).transpose()?.flatten() {
        runs.push(run);
    }
    Ok(ActingRuns::Known(runs))
}

/// Who did this, as the person told reads it: "Claude via Rohan" when an app did it as them.
pub(crate) fn signed(w: &Write, me: &Doc) -> String {
    let name = str_of(me, "name");
    match operator(w) {
        Some((client, _)) if str_of(me, "kind") == "human" => format!("{client} via {name}"),
        _ => name.to_owned(),
    }
}

/// The app and the person of a change made through a person's own AI connection.
pub(crate) fn operator<'w>(w: &'w Write) -> Option<&'w (String, String)> {
    w.acting().and_then(|a| a.operator.as_ref())
}

/// `notify`: drop something in member `to`'s inbox. Never notifies you about yourself, or an
/// archived agent, and agents only when a runner will act on it.
pub(crate) fn notify(w: &Write, viewer: &Viewer, to: &str, n: Notice) -> AppResult<()> {
    notify_routed(w, viewer, to, n, None)
}

// TS: hub/convex/lib/notify.ts:25. A resolved route may be shared, so it can contain no session.
pub(crate) fn notify_routed(
    w: &Write,
    viewer: &Viewer,
    to: &str,
    n: Notice,
    resolved: Option<Option<String>>,
) -> AppResult<()> {
    let sibling = n.session_id.is_some() && n.session_id != n.actor_session_id;
    let actor_is_to = n.actor_id.as_deref() == Some(to);
    if actor_is_to && !to.is_empty() && !sibling {
        return Ok(());
    }
    let Some(target) = w.get(Table::Members, to)? else { return Ok(()) };
    // An archived agent hears nothing until it is restored, however it was reached: a mention, an assignment or a thread.
    if truthy(target.get("removed"))
        || truthy(target.get("archivedAt"))
        || target.get("workspaceId") != Some(&json!(n.workspace_id))
    {
        return Ok(());
    }
    let mut session_id = match target.get("kind").and_then(Value::as_str) {
        Some("agent") => {
            if let Some(session) = resolved {
                session
            } else {
                let about = About {
                    session_id: n.session_id.as_deref(),
                    issue_id: n.issue_id.as_deref(),
                    message_id: n.message_id.as_deref(),
                };
                session_for(w, viewer, to, about)?
            }
        }
        _ => None,
    };
    // An item a run may have written is pushed into a session only when everyone those runs answer to may push
    // (may_push), so it records them (recorded_from). When the runs cannot all be read, it goes to no one session, so
    // it is pushed nowhere.
    let mut recorded = Recorded::default();
    if session_id.is_some() && n.actor_id.is_some() {
        match runs_behind(w, n.actor_runs.clone(), n.actor_id.as_deref(), n.message_id.as_deref())? {
            ActingRuns::Unreadable => session_id = None,
            ActingRuns::Known(runs) => {
                let key_id = target.get("agent").and_then(|g| g.get("keyId")).and_then(Value::as_str);
                let key = match key_id.filter(|k| !k.is_empty() && !runs.is_empty()) {
                    Some(key_id) => w.get(Table::ApiKeys, key_id)?,
                    None => None,
                };
                recorded = recorded_from(key.as_ref(), &runs);
            }
        }
    }
    // A sibling session that has gone: the agent would only be telling itself.
    if actor_is_to && session_id.is_none() {
        return Ok(());
    }
    let preview = n.preview.as_deref().filter(|p| !p.is_empty()).map(|p| js_slice(p, PREVIEW_MAX).to_string());
    let mut doc = fields(
        serde_json::to_value(Notice {
            session_id,
            preview,
            actor_run_id: recorded.run_id,
            actor_run_people: recorded.people,
            ..n
        })
        .map_err(anyhow::Error::from)?,
    );
    doc.insert("recipientId".into(), json!(to));
    // Work done through a person's connection names the app as well: "Claude via Rohan".
    if let Some((client, via)) = operator(w).filter(|_| doc.contains_key("actorId")) {
        doc.insert("mcpClient".into(), json!(client));
        doc.insert("mcpVia".into(), json!(via));
    }
    w.insert(Table::Notifications, doc)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::session_route::tests::{room, viewer, Db};

    fn tell(db: &Db, to: &str, n: Notice) {
        db.write(|w| notify(w, &viewer(), to, n));
    }

    fn inbox(db: &Db, member: &str) -> Vec<krnl_store::Doc> {
        db.rows(Table::Notifications, "recipientId", member)
    }

    #[test]
    fn an_item_lands_in_the_inbox_with_its_preview_cut() {
        let db = Db::new("notify-inbox");
        let x = room(&db);
        let long = "é".repeat(300);
        let n = Notice {
            workspace_id: x.ws.clone(),
            kind: "mention",
            actor_id: Some(x.agent.clone()),
            title: "claude-code@rog mentioned you".into(),
            preview: Some(long),
            channel_id: Some(x.channel.clone()),
            ..Notice::default()
        };
        tell(&db, &x.rohan, n);
        let got = inbox(&db, &x.rohan);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["preview"].as_str().unwrap().chars().count(), PREVIEW_MAX);
        assert_eq!(got[0]["kind"], "mention");
        assert_eq!(got[0]["channelId"], json!(x.channel));
        assert!(got[0].get("sessionId").is_none() && got[0].get("actorSessionId").is_none());
        tell(&db, &x.rohan, Notice { workspace_id: x.ws.clone(), preview: Some(String::new()), ..Notice::default() });
        assert!(inbox(&db, &x.rohan)[1].get("preview").is_none(), "an empty preview is none");
    }

    #[test]
    fn nobody_is_told_about_themselves_nor_an_archived_agent_nor_outside_the_workspace() {
        let db = Db::new("notify-skip");
        let x = room(&db);
        let n = |actor: &str| Notice { workspace_id: x.ws.clone(), actor_id: Some(actor.into()), ..Notice::default() };
        tell(&db, &x.rohan, n(&x.rohan));
        assert!(inbox(&db, &x.rohan).is_empty(), "yourself");
        db.patch(Table::Members, &x.agent, json!({ "archivedAt": 1 }));
        tell(&db, &x.agent, n(&x.rohan));
        assert!(inbox(&db, &x.agent).is_empty(), "an archived agent");
        tell(&db, &x.rohan, Notice { workspace_id: "elsewhere".into(), ..n(&x.agent) });
        assert!(inbox(&db, &x.rohan).is_empty(), "another workspace");
        tell(&db, "not-a-member", n(&x.rohan));
        assert!(inbox(&db, "not-a-member").is_empty(), "someone who is not a member");
    }

    #[test]
    fn an_agents_item_names_the_session_it_is_for_and_a_sibling_may_name_another() {
        let db = Db::new("notify-session");
        let x = room(&db);
        let to_session = |actor: &str, session: &str, acting: Option<&str>| Notice {
            workspace_id: x.ws.clone(),
            actor_id: Some(actor.into()),
            session_id: Some(session.into()),
            actor_session_id: acting.map(str::to_string),
            ..Notice::default()
        };
        tell(&db, &x.agent, to_session(&x.rohan, &x.session, None));
        assert_eq!(inbox(&db, &x.agent)[0]["sessionId"], json!(x.session));
        tell(&db, &x.agent, to_session(&x.agent, &x.other, Some(&x.session)));
        assert_eq!(inbox(&db, &x.agent).len(), 2, "one session of an agent may name another");
        assert_eq!(inbox(&db, &x.agent)[1]["sessionId"], json!(x.other));
        tell(&db, &x.agent, to_session(&x.agent, &x.session, Some(&x.session)));
        assert_eq!(inbox(&db, &x.agent).len(), 2, "but not itself");
        db.patch(Table::LiveSessions, &x.other, json!({ "endedAt": now() }));
        tell(&db, &x.agent, to_session(&x.agent, &x.other, Some(&x.session)));
        assert_eq!(inbox(&db, &x.agent).len(), 2, "nor a sibling that has gone");
    }

    #[test]
    fn the_run_an_actor_wrote_in_is_kept_only_on_an_item_routed_to_a_session() {
        let db = Db::new("notify-acting-run");
        let x = room(&db);
        let n = |session: Option<&str>| Notice {
            workspace_id: x.ws.clone(),
            kind: "mention",
            actor_id: Some(x.rohan.clone()),
            session_id: session.map(str::to_string),
            actor_runs: ActingRuns::Known(vec![fields(json!({ "_id": "run-1" }))]),
            ..Notice::default()
        };
        tell(&db, &x.agent, n(Some(&x.session)));
        tell(&db, &x.agent, n(None));
        let got = inbox(&db, &x.agent);
        assert_eq!(got[0]["actorRunId"], json!("run-1"));
        // A run that names no one answers to no one: nothing it wrote may be pushed (session_route.rs, may_push_from).
        assert_eq!(got[0]["actorRunPeople"], json!([]));
        assert!(got[1].get("actorRunId").is_none() && got[1].get("actorRunPeople").is_none());
    }

    fn now() -> f64 {
        crate::functions::now_ms()
    }
}
