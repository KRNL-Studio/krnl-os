//! lib/claims.ts: an agent's claim on an issue (KOB-14). While the claim is live, only its holder or a
//! person may change the issue's status or assignee. A claim lapses 30 minutes after its holder was last
//! heard from, or when its session or run ends.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::Value;

use crate::functions::agent_api::shapes::iso;
use crate::functions::js::truthy;
use crate::functions::now_ms;

/// shared/claims.ts: a claim lasts this long after its holder was last heard from.
pub(crate) const CLAIM_LAPSE_MS: f64 = 30.0 * 60_000.0;

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

fn text<'a>(v: &'a Value, field: &str) -> Option<&'a str> {
    v.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn ended(d: &Doc) -> Option<f64> {
    d.get("endedAt").filter(|e| !e.is_null()).map(|e| e.as_f64().unwrap_or(f64::NAN))
}

/// When the claim lapses. In the past for a holder who has left, been archived or whose session has
/// gone. TS: lib/claims.ts:19 claimLapsesAt
pub(crate) fn lapses_at(r: &Read, claim: &Value) -> AppResult<f64> {
    let at = claim.get("at").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let holder = match text(claim, "memberId") {
        Some(m) => r.get(Table::Members, m)?,
        None => None,
    };
    let Some(_) = holder.filter(|h| !truthy(h.get("removed")) && !truthy(h.get("archivedAt"))) else { return Ok(at) };
    let mut heard = at;
    if let Some(session_id) = text(claim, "sessionId") {
        let Some(session) = r.get(Table::LiveSessions, session_id)? else { return Ok(at) };
        if let Some(ended) = ended(&session).filter(|e| *e >= at) {
            return Ok(ended);
        }
        heard = heard.max(number(&session, "lastSeenAt").unwrap_or(f64::NAN));
    } else if let Some(run_id) = text(claim, "runId") {
        let Some(run) = r.get(Table::Runs, run_id)? else { return Ok(at) };
        if let Some(ended) = ended(&run) {
            return Ok(at.max(ended));
        }
        heard = heard.max(number(&run, "heartbeatAt").unwrap_or(0.0));
    } else {
        let member = claim.get("memberId").cloned().unwrap_or(Value::Null);
        let status = crate::access::unique(r, Table::AgentStatus, &[("memberId", member)])?;
        if let Some(alone) = status.as_ref().and_then(|s| number(s, "aloneAt")).filter(|a| *a != 0.0) {
            heard = heard.max(alone);
        }
    }
    Ok(heard + CLAIM_LAPSE_MS)
}

/// Whether the caller is the claim's holder. A call that says no session (a run, or an older kit) is
/// not told apart. TS: lib/claims.ts:44 holdsClaim
pub(crate) fn holds(claim: &Value, me: &Doc, session_id: Option<&str>) -> bool {
    let mine = claim.get("memberId").and_then(Value::as_str) == me.get("_id").and_then(Value::as_str);
    let theirs = text(claim, "sessionId");
    let session_id = session_id.filter(|s| !s.is_empty());
    mine && (theirs.is_none() || session_id.is_none() || theirs == session_id)
}

/// Who holds the claim, as a person reads it: the agent, and its session's handle when it has one.
/// TS: lib/claims.ts:48 claimHolder
pub(crate) fn holder(r: &Read, claim: &Value) -> AppResult<(String, Option<String>)> {
    let member = match text(claim, "memberId") {
        Some(m) => r.get(Table::Members, m)?,
        None => None,
    };
    let session = match text(claim, "sessionId") {
        Some(s) => r.get(Table::LiveSessions, s)?,
        None => None,
    };
    let by = member
        .as_ref()
        .and_then(|m| m.get("name").and_then(Value::as_str))
        .unwrap_or("Someone who has left")
        .to_owned();
    // A session row always has a handle; `session.handle` of one without is `undefined`.
    Ok((by, session.map(|s| s.get("handle").and_then(Value::as_str).unwrap_or("undefined").to_owned())))
}

/// Refuse anyone but the holder or a person while the claim is live, naming the holder and when it
/// lapses. TS: lib/claims.ts:56 assertMayMoveClaimed
pub(crate) fn assert_may_move(r: &Read, me: &Doc, claim: &Value, session_id: Option<&str>) -> AppResult<()> {
    if me.get("kind").and_then(Value::as_str) == Some("human") || holds(claim, me, session_id) {
        return Ok(());
    }
    let lapses_at = lapses_at(r, claim)?;
    if now_ms() >= lapses_at {
        return Ok(());
    }
    let (by, session) = holder(r, claim)?;
    let own = claim.get("memberId").and_then(Value::as_str) == me.get("_id").and_then(Value::as_str);
    let who = match session {
        Some(s) if own => format!("Your session {s}"),
        Some(s) => format!("{by} (session {s})"),
        None => by,
    };
    Err(AppError::app(
        "conflict",
        format!(
            "{who} holds this issue. Until the claim lapses at {}, 30 minutes after it was last heard from, only it or a person can change the status or assignee. Comment on the issue or ask in its channel instead.",
            iso(lapses_at)?
        ),
    ))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::functions::agent_api::tests::World;

    fn refusal(w: &World, me: &str, claim: Value, session: Option<&str>) -> Option<String> {
        let me = w.app.store.read(|r| r.get(Table::Members, me)).unwrap().unwrap();
        match w.app.store.read(|r| Ok(assert_may_move(r, &me, &claim, session))).unwrap() {
            Ok(()) => None,
            Err(AppError::App { code, message, .. }) => {
                assert_eq!(code, "conflict");
                Some(message)
            }
            Err(e) => panic!("{e:?}"),
        }
    }

    // TS: lib/claims.ts, as issues.test.ts's claim cases use it.
    #[test]
    fn a_live_claim_lets_only_its_holder_or_a_person_move_the_issue() {
        let w = World::new("claims");
        let s = w.studio("Atlas");
        let agent = |name: &str| {
            w.put(Table::Members, json!({ "workspaceId": s.ws, "kind": "agent", "name": name, "role": "member" }))
        };
        let (holder, other) = (agent("codex@rog"), agent("claude-code@rog"));
        let now = now_ms();
        let session = w.put(
            Table::LiveSessions,
            json!({ "workspaceId": s.ws, "memberId": holder, "handle": "brisk-otter", "lastSeenAt": now }),
        );
        let claim = json!({ "memberId": holder, "at": now - 1000.0, "sessionId": session });

        assert_eq!(refusal(&w, &s.owner, claim.clone(), None), None, "a person");
        assert_eq!(refusal(&w, &holder, claim.clone(), Some(&session)), None, "its own session");
        assert_eq!(refusal(&w, &holder, claim.clone(), None), None, "a call that names no session");
        let theirs = refusal(&w, &other, claim.clone(), None).unwrap();
        assert!(
            theirs.starts_with("codex@rog (session brisk-otter) holds this issue. Until the claim lapses at "),
            "{theirs}"
        );
        let sibling = refusal(&w, &holder, claim.clone(), Some("another-session")).unwrap();
        assert!(sibling.starts_with("Your session brisk-otter holds this issue."), "{sibling}");

        // An ended session ends the claim; so does a holder heard from more than 30 minutes ago.
        w.patch(Table::LiveSessions, &session, json!({ "endedAt": now - 500.0 }));
        assert_eq!(refusal(&w, &other, claim.clone(), None), None);
        let old = json!({ "memberId": holder, "at": now - CLAIM_LAPSE_MS - 1000.0 });
        assert_eq!(refusal(&w, &other, old, None), None);
        let fresh = json!({ "memberId": holder, "at": now - 1000.0 });
        assert!(refusal(&w, &other, fresh, None).unwrap().starts_with("codex@rog holds this issue."));
    }
}
