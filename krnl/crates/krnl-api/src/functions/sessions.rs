//! lib/sessions.ts: the agent sessions a run continues.
//!
//! An agent keeps its conversation in a thread, or about an issue: a follow-up resumes the CLI session
//! (claude --resume, codex exec resume) on its device, so it remembers what was said. A session's
//! transcript holds everything said in it, so it is resumed only for exactly the audience it was made
//! for: the same accountable people (whoever started each run, `access::starter_for`) and the same
//! folder, by the same agent on the same device under the same owner. Anything else starts fresh, so
//! a run someone else starts never reads a session that saw another person's requests or a folder
//! they are not in. Sessions are also started fresh after a quiet day or twenty turns, to keep the
//! cost of a long transcript bounded, and when a person writes "@agent /new". An interactive session
//! named in a mention is resumed too, once it has ended, for its owner only (`may_resume_live`).

use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde_json::{json, Value};

use super::js::{js_len, js_number, truthy};
use super::run_policy::{index, rows_of};
use super::{fields, now_ms, str_of};
use crate::access::{device_for, Device};
use crate::rpc::Ctx;

pub(crate) const SESSION_IDLE_MS: f64 = 86_400_000.0;
pub(crate) const SESSION_TURNS: f64 = 20.0;

/// `SESSION_ID`: `/^[A-Za-z0-9_-]{8,80}$/`.
fn session_id_ok(id: &str) -> bool {
    (8..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What a run's session is filed under (`sessionKey`'s answer).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SessionKey {
    pub conversation: String,
    pub audience: String,
}

/// What `session_key` files a run's session by (`sessionKey`'s argument).
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct SessionFor<'a> {
    pub thread_id: Option<&'a str>,
    pub issue_id: Option<&'a str>,
    pub people: &'a [&'a str],
    pub place_folder_id: Option<&'a str>,
    pub issue_folder_id: Option<&'a str>,
}

/// An id as `a.threadId ? ...` reads it: given, and not empty.
fn given(id: Option<&str>) -> Option<&str> {
    id.filter(|id| !id.is_empty())
}

/// What a run's session is filed under: none for a run with no thread or issue. The audience names
/// both folders a run can read from: where it was asked (the thread's channel), and the issue it is
/// about, which can be in another folder (an agent in a thread assigning an issue from elsewhere).
/// TS: hub/convex/lib/sessions.ts:22
pub(crate) fn session_key(a: &SessionFor) -> Option<SessionKey> {
    let conversation = match (given(a.thread_id), given(a.issue_id)) {
        (Some(thread), _) => format!("thread:{thread}"),
        (None, Some(issue)) => format!("issue:{issue}"),
        (None, None) => return None,
    };
    // `[...new Set(people)].sort()`: each once, in JavaScript's order of strings (UTF-16 units).
    let mut people: Vec<&str> = Vec::new();
    for p in a.people {
        if !people.contains(p) {
            people.push(p);
        }
    }
    people.sort_by(|x, y| x.encode_utf16().cmp(y.encode_utf16()));
    let audience = format!(
        "{}|{}|{}",
        people.join(","),
        a.place_folder_id.unwrap_or_default(),
        a.issue_folder_id.unwrap_or_default()
    );
    Some(SessionKey { conversation, audience })
}

/// The agent's session filed under `key`, if there is one (`.first()`).
fn find(r: &Read, agent_id: &str, key: &SessionKey) -> AppResult<Option<Doc>> {
    let range = index(Table::AgentSessions, "by_agentId_and_conversation_and_audience")?
        .eq("agentId", agent_id)
        .eq("conversation", key.conversation.as_str())
        .eq("audience", key.audience.as_str());
    Ok(rows_of(r.walk(&range, Order::Asc, None)?, 1).pop())
}

/// A number field. A missing one is NaN in the TS arithmetic, which every comparison reads as false.
fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

/// The session a new run continues, if one matches exactly and is still fresh enough: the run's
/// `resume` (`{ sessionId, cwd }`). TS: hub/convex/lib/sessions.ts:36
pub(crate) fn session_to_resume(r: &Read, agent_id: &str, device: &Device, key: &SessionKey) -> AppResult<Option<Doc>> {
    let Some(row) = find(r, agent_id, key)? else { return Ok(None) };
    if row.get("deviceKeyId") != device.key.get("_id") || row.get("ownerId") != device.owner.get("_id") {
        return Ok(None);
    }
    if now_ms() - number(&row, "lastRunAt") > SESSION_IDLE_MS || number(&row, "turns") >= SESSION_TURNS {
        return Ok(None);
    }
    let mut resume = Doc::new();
    for field in ["sessionId", "cwd"] {
        if let Some(v) = row.get(field) {
            resume.insert(field.into(), v.clone());
        }
    }
    Ok(Some(resume))
}

/// The runner's last report names the session the run used (for a fresh run, the one it made): keep
/// it for the next run with the same audience. The same session again is one more turn.
/// TS: hub/convex/lib/sessions.ts:45
#[allow(dead_code, reason = "T4's agent API port (the runner's report) is its first caller")]
pub(crate) fn keep_session(ctx: &Ctx, w: &Write, run: &Doc, reported: &Value) -> AppResult<()> {
    if !truthy(run.get("conversation")) || !truthy(run.get("audience")) || !truthy(run.get("deviceKeyId")) {
        return Ok(());
    }
    // `typeof s !== 'object'`, then `typeof s.id !== 'string'`: only an object can name a session.
    let Value::Object(s) = reported else { return Ok(()) };
    let (Some(Value::String(session_id)), Some(Value::String(cwd))) = (s.get("id"), s.get("cwd")) else {
        return Ok(());
    };
    if !session_id_ok(session_id) || cwd.is_empty() || js_len(cwd) > 500 {
        return Ok(());
    }
    let Some(agent) = w.get(Table::Members, str_of(run, "agentId"))? else { return Ok(()) };
    let Some(device) = device_for(ctx, w, &agent)? else { return Ok(()) };
    if device.key.get("_id") != run.get("deviceKeyId") {
        return Ok(());
    }
    let key = SessionKey {
        conversation: str_of(run, "conversation").to_owned(),
        audience: str_of(run, "audience").to_owned(),
    };
    let row = find(w, str_of(run, "agentId"), &key)?;
    let mut kept = fields(json!({
        "deviceKeyId": device.key["_id"], "ownerId": device.owner["_id"], "sessionId": session_id, "cwd": cwd,
        "lastRunAt": js_number(now_ms()),
    }));
    match row {
        Some(row) => {
            let same = row.get("sessionId").and_then(Value::as_str) == Some(session_id.as_str());
            kept.insert("turns".into(), js_number(if same { number(&row, "turns") + 1.0 } else { 1.0 }));
            w.patch(Table::AgentSessions, str_of(&row, "_id"), kept)?;
        }
        None => {
            let mut row = fields(json!({
                "workspaceId": run.get("workspaceId"), "agentId": run.get("agentId"),
                "conversation": key.conversation, "audience": key.audience, "turns": 1,
            }));
            row.append(&mut kept);
            w.insert(Table::AgentSessions, row)?;
        }
    }
    Ok(())
}

/// A session heard from this recently may still be open. Two processes on one transcript would
/// interleave, so a run never resumes it (KOB-15).
pub(crate) const RESUME_QUIET_MS: f64 = 10.0 * 60_000.0;

/// Whether a run may resume an interactive session of its agent (KOB-15): one made on this key, under
/// this owner, not heard from in the last 10 minutes, for a run its device owner alone stands behind.
/// Its transcript holds everything the owner did in it, so nobody else's run is handed it.
/// TS: hub/convex/lib/sessions.ts:67
pub(crate) fn may_resume_live(s: Option<&Doc>, agent_id: &str, key: &Doc, people: &[&str]) -> bool {
    let Some(s) = s else { return false };
    s.get("agentId") == Some(&json!(agent_id))
        && s.get("keyId") == key.get("_id")
        // Both missing are equal, as `undefined === undefined` is.
        && s.get("ownerId") == key.get("createdBy")
        && people.len() == 1
        && Some(&json!(people[0])) == key.get("createdBy")
        && now_ms() - number(s, "lastSeenAt") >= RESUME_QUIET_MS
}

/// The ids in a list field (`run.accountableStarterIds ?? []`).
fn ids<'d>(d: &'d Doc, field: &str) -> Vec<&'d str> {
    d.get(field).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect()
}

/// An optional id field, as `run.issueId ? ... : null` reads it.
fn id_in<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    given(d.get(field).and_then(Value::as_str))
}

/// Whether a queued run's resume still fits when it is handed to a device: the audience it was filed
/// under is unchanged (the same people, and the same folders for its thread and issue), and its
/// session is still fresh, on this key, under this owner. A run that no longer fits starts fresh.
/// TS: hub/convex/lib/sessions.ts:87
#[allow(dead_code, reason = "T4's agent API port (run_claim) is its first caller")]
pub(crate) fn resume_still_fits(r: &Read, run: &Doc, key: &Doc) -> AppResult<bool> {
    let Some(resume) = run.get("resume").filter(|v| truthy(Some(v))) else { return Ok(true) };
    let session_id = resume.get("sessionId");
    let people = ids(run, "accountableStarterIds");
    if let Some(live) = given(resume.get("live").and_then(Value::as_str)) {
        let s = r.get(Table::LiveSessions, live)?;
        let fits = may_resume_live(s.as_ref(), str_of(run, "agentId"), key, &people);
        return Ok(fits && s.as_ref().and_then(|s| s.get("cliSessionId")) == session_id);
    }
    if !truthy(run.get("conversation")) || !truthy(run.get("audience")) {
        return Ok(false);
    }
    let issue = match id_in(run, "issueId") {
        Some(i) => r.get(Table::Issues, i)?,
        None => None,
    };
    let root = match id_in(run, "threadId") {
        Some(t) => r.get(Table::Messages, t)?,
        None => None,
    };
    let place = match (&root, id_in(run, "channelId")) {
        (Some(root), _) => r.get(Table::Channels, str_of(root, "channelId"))?,
        (None, Some(c)) => r.get(Table::Channels, c)?,
        (None, None) => None,
    };
    let folder =
        |d: &Option<Doc>| d.as_ref().and_then(|d| d.get("folderId")).and_then(Value::as_str).map(str::to_owned);
    let (place_folder, issue_folder) = (folder(&place), folder(&issue));
    let now = session_key(&SessionFor {
        thread_id: id_in(run, "threadId"),
        issue_id: id_in(run, "issueId"),
        people: &people,
        place_folder_id: place_folder.as_deref(),
        issue_folder_id: issue_folder.as_deref(),
    });
    let filed = |k: &SessionKey| k.conversation == str_of(run, "conversation") && k.audience == str_of(run, "audience");
    let Some(now) = now.filter(filed) else { return Ok(false) };
    let Some(row) = find(r, str_of(run, "agentId"), &now)? else { return Ok(false) };
    Ok(row.get("deviceKeyId") == key.get("_id")
        && row.get("ownerId") == key.get("createdBy")
        && row.get("sessionId") == session_id
        && now_ms() - number(&row, "lastRunAt") <= SESSION_IDLE_MS
        && number(&row, "turns") < SESSION_TURNS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(a: SessionFor) -> Option<(String, String)> {
        session_key(&a).map(|k| (k.conversation, k.audience))
    }

    #[test]
    fn a_run_with_neither_a_thread_nor_an_issue_has_no_session() {
        assert_eq!(key(SessionFor { people: &["m1"], ..SessionFor::default() }), None);
        // An empty id is no id, as `a.threadId ? ...` reads it.
        assert_eq!(key(SessionFor { thread_id: Some(""), issue_id: Some(""), ..SessionFor::default() }), None);
    }

    #[test]
    fn a_thread_is_the_conversation_before_an_issue() {
        let both = SessionFor { thread_id: Some("t1"), issue_id: Some("i1"), people: &["m1"], ..SessionFor::default() };
        assert_eq!(key(both), Some(("thread:t1".into(), "m1||".into())));
        let issue = SessionFor { issue_id: Some("i1"), people: &["m1"], ..SessionFor::default() };
        assert_eq!(key(issue), Some(("issue:i1".into(), "m1||".into())));
    }

    #[test]
    fn the_audience_is_each_person_once_in_javascripts_order_and_both_folders() {
        let a = SessionFor {
            thread_id: Some("t1"),
            people: &["m2", "m1", "m2"],
            place_folder_id: Some("f1"),
            issue_folder_id: Some("f2"),
            ..SessionFor::default()
        };
        assert_eq!(key(a).unwrap().1, "m1,m2|f1|f2");
        // UTF-16 units: a character past U+FFFF sorts before U+FF5E, which its UTF-8 would not.
        let a = SessionFor { thread_id: Some("t1"), people: &["\u{ff5e}", "\u{1f600}"], ..SessionFor::default() };
        assert_eq!(key(a).unwrap().1, "\u{1f600},\u{ff5e}||");
        let a = SessionFor { issue_id: Some("i1"), people: &[], issue_folder_id: Some("f2"), ..SessionFor::default() };
        assert_eq!(key(a).unwrap().1, "||f2");
    }

    #[test]
    fn a_session_id_is_what_the_cli_names_one() {
        assert!(session_id_ok("session-one") && session_id_ok("abc_DEF-1") && session_id_ok(&"a".repeat(80)));
        assert!(!session_id_ok("short") && !session_id_ok(&"a".repeat(81)) && !session_id_ok("has space1"));
        assert!(!session_id_ok("dots.are.out") && !session_id_ok("ünicode-id"));
    }

    fn doc(v: Value) -> Doc {
        fields(v)
    }

    #[test]
    fn a_live_session_is_resumed_only_by_its_owner_once_it_is_quiet() {
        let key = doc(json!({ "_id": "k1", "createdBy": "owner" }));
        let quiet = now_ms() - RESUME_QUIET_MS - 1000.0;
        let session = |agent: &str, key_id: &str, owner: Option<&str>, seen: Option<f64>| {
            let mut s = doc(json!({ "agentId": agent, "keyId": key_id }));
            if let Some(o) = owner {
                s.insert("ownerId".into(), json!(o));
            }
            if let Some(at) = seen {
                s.insert("lastSeenAt".into(), json!(at));
            }
            s
        };
        let ok = session("a1", "k1", Some("owner"), Some(quiet));
        assert!(may_resume_live(Some(&ok), "a1", &key, &["owner"]));
        assert!(!may_resume_live(None, "a1", &key, &["owner"]));
        assert!(!may_resume_live(Some(&ok), "a2", &key, &["owner"]));
        assert!(!may_resume_live(Some(&session("a1", "k2", Some("owner"), Some(quiet))), "a1", &key, &["owner"]));
        assert!(!may_resume_live(Some(&session("a1", "k1", Some("other"), Some(quiet))), "a1", &key, &["owner"]));
        assert!(!may_resume_live(Some(&session("a1", "k1", None, Some(quiet))), "a1", &key, &["owner"]));
        // Nobody else behind the run, and nobody but the device's owner.
        assert!(!may_resume_live(Some(&ok), "a1", &key, &["owner", "priya"]));
        assert!(!may_resume_live(Some(&ok), "a1", &key, &["priya"]));
        assert!(!may_resume_live(Some(&ok), "a1", &key, &[]));
        // Heard from in the last ten minutes, or never heard from: it may still be open.
        assert!(!may_resume_live(Some(&session("a1", "k1", Some("owner"), Some(now_ms()))), "a1", &key, &["owner"]));
        assert!(!may_resume_live(Some(&session("a1", "k1", Some("owner"), None)), "a1", &key, &["owner"]));
        // A key with no owner and a session with none are the same owner, as `undefined === undefined`
        // is, but no person is then the key's owner.
        let ownerless = doc(json!({ "_id": "k1" }));
        assert!(!may_resume_live(Some(&session("a1", "k1", None, Some(quiet))), "a1", &ownerless, &["owner"]));
    }
}
