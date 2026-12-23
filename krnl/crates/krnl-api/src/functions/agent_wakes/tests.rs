//! The doorbell: what makes a call, what it carries, how it is signed, how often it rings, and who may set it.

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::Table;
use krnl_store::Doc;
use serde_json::{json, Value};

use super::*;
use crate::functions::agent_api::tests::{Studio, World};
use crate::outbound::{Response, Routes};
use crate::rpc::ActionCtx;

const HOOK: &str = "https://hooks.example.com/grok/abc";
const GROK: &str = "grok";

/// A secret as a webhook trigger gives one: whsec_ and 24 bytes in base64.
fn secret() -> String {
    format!("whsec_{}", STANDARD.encode(b"the doorbell's own key!!"))
}

/// A workspace with Grok checked in on a key of its own, and nothing that can start it.
fn setup(name: &str) -> (World, Studio, String, String) {
    let w = World::new(name);
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Grok");
    w.ok(&key, GROK, "checkin", json!({}));
    let grok = w.member(&s, GROK);
    (w, s, key, grok)
}

fn general(w: &World, s: &Studio) -> String {
    w.channel(s, None)
}

fn pending_rings(w: &World) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select id, doc from _scheduled_functions
                  where doc ->> '$.name' = 'agentWakes:send' and doc ->> '$.state.kind' = 'pending' order by created",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            let mut out = Vec::new();
            for row in rows {
                let (id, doc) = row?;
                let mut doc: Doc = serde_json::from_str(&doc)?;
                doc.insert("_id".into(), json!(id));
                out.push(doc);
            }
            Ok(out)
        })
        .unwrap()
}

/// The rings booked and not yet sent: each one's args. Taking them calls them off, so each is sent once.
fn take_rings(w: &World) -> Vec<Value> {
    let jobs = pending_rings(w);
    w.app
        .store
        .write(|tx| {
            for j in &jobs {
                crate::scheduler::cancel(tx, j["_id"].as_str().unwrap())?;
            }
            Ok(())
        })
        .unwrap();
    jobs.into_iter().map(|j| j["args"][0].clone()).collect()
}

fn ring_now(w: &World, args: Value) {
    send(&ActionCtx::new(&w.app, None), args).unwrap();
}

fn answering(w: &World, status: u16) -> Arc<Routes> {
    w.app.outbound.route(Routes::new().on(&format!("POST {HOOK}"), move |_| Ok(Response::new(status, "{}"))))
}

fn wake(w: &World, grok: &str) -> Doc {
    w.app.store.read(|r| Ok(wake_of(r, grok)?)).unwrap().expect("Grok has a doorbell")
}

// The example Standard Webhooks gives, which its libraries test against.
#[test]
fn a_call_is_signed_as_standard_webhooks_signs_it() {
    let key = secret_key("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw").unwrap();
    let sig = signature(&key, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, br#"{"test": 2432232314}"#);
    assert_eq!(sig, "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
}

#[test]
fn a_doorbell_is_a_public_https_address() {
    for ok in
        [HOOK, "https://api.x.ai/v1/automations/abc/webhook", "https://8.8.8.8/hook", "https://example.com:8443/a?b=c"]
    {
        assert!(wake_url(ok).is_ok(), "{ok}");
    }
    for refused in [
        "http://hooks.example.com/a",
        "https://user:pass@hooks.example.com/a",
        "https://hooks.example.com/a#x",
        "https://localhost/a",
        "https://intranet/a",
        "https://printer.local/a",
        "https://db.internal/a",
        "https://127.0.0.1/a",
        "https://10.0.0.5/a",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/a",
        "https://[fd00::1]/a",
        "ftp://example.com/a",
        "not an address",
        "",
    ] {
        assert!(wake_url(refused).is_err(), "{refused}");
    }
    assert!(wake_url(&format!("https://example.com/{}", "a".repeat(URL_MAX))).is_err());
}

#[test]
fn a_secret_is_whsec_and_base64_of_16_to_64_bytes() {
    assert_eq!(secret_key(&secret()).unwrap(), b"the doorbell's own key!!");
    assert!(secret_key(&format!("whsec_{}", STANDARD.encode([7u8; 16]))).is_ok());
    for refused in [
        "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw".to_owned(),
        "whsec_not base64!".to_owned(),
        format!("whsec_{}", STANDARD.encode([7u8; 15])),
        format!("whsec_{}", STANDARD.encode([7u8; 65])),
    ] {
        assert!(secret_key(&refused).is_err(), "{refused}");
    }
}

#[test]
fn a_mention_rings_the_doorbell_with_a_signed_call_that_carries_ids_only() {
    let (w, s, key, grok) = setup("wake-rings");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    // Kept sealed: the row never holds the secret as given.
    assert!(!wake(&w, &grok)["secret"].as_str().unwrap().contains("whsec_"));

    w.send(&s, &general(&w, &s), &format!("<@{grok}> the launch numbers are wrong, please look"), &[&grok]);
    let rings = take_rings(&w);
    assert_eq!(rings.len(), 1);
    assert!(wake(&w, &grok)["pendingSince"].is_number());

    let routes = answering(&w, 202);
    ring_now(&w, rings[0].clone());
    let seen = routes.seen();
    assert_eq!(seen.len(), 1);
    let call = &seen[0];
    let body = call.body.clone().unwrap();
    let id = call.header_value("webhook-id").unwrap();
    let at: i64 = call.header_value("webhook-timestamp").unwrap().parse().unwrap();
    assert!(id.starts_with("msg_"));
    assert!((now_ms() / 1000.0 - at as f64).abs() < 60.0);
    let key_bytes = secret_key(&secret()).unwrap();
    assert_eq!(call.header_value("webhook-signature").unwrap(), signature(&key_bytes, id, at, &body));
    let sent: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(sent["type"], "krnl.agent.wake");
    assert_eq!(sent["data"]["agentId"], json!(grok));
    assert_eq!(sent["data"]["workspaceId"], json!(s.ws));
    assert_eq!(sent["data"]["agent"], json!(GROK));
    assert!(!String::from_utf8_lossy(&body).contains("launch numbers"), "what was said stays in KRNL OS");

    let after = wake(&w, &grok);
    assert_eq!(after["lastStatus"], json!(202));
    assert!(after.get("pendingSince").is_none_or(Value::is_null));
    // The mention is still in the inbox, for the agent to read when it checks in.
    let hello = w.ok(&key, GROK, "checkin", json!({}));
    assert_eq!(hello["waiting"][0]["kind"], "mention");
}

#[test]
fn an_agent_with_no_doorbell_hears_only_in_its_inbox() {
    let (w, s, _, grok) = setup("wake-none");
    w.send(&s, &general(&w, &s), &format!("<@{grok}> hello"), &[&grok]);
    assert!(take_rings(&w).is_empty());
}

#[test]
fn mentions_close_together_ring_once_and_the_next_waits_a_minute() {
    let (w, s, key, grok) = setup("wake-coalesce");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    let chat = general(&w, &s);
    for n in 0..3 {
        w.send(&s, &chat, &format!("<@{grok}> number {n}"), &[&grok]);
    }
    let rings = take_rings(&w);
    assert_eq!(rings.len(), 1, "one ring for three mentions");
    answering(&w, 200);
    ring_now(&w, rings[0].clone());
    let last = wake(&w, &grok)["lastAt"].as_f64().unwrap();

    w.send(&s, &chat, &format!("<@{grok}> one more"), &[&grok]);
    let due: Vec<f64> = pending_rings(&w).iter().map(|j| j["scheduledTime"].as_f64().unwrap()).collect();
    assert_eq!(due.len(), 1);
    assert!(due[0] >= last + GAP_MS - 1.0, "the next ring keeps its distance");
}

#[test]
fn a_busy_endpoint_is_tried_again_and_a_refusal_is_not() {
    let (w, s, key, grok) = setup("wake-retry");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    w.send(&s, &general(&w, &s), &format!("<@{grok}> hi"), &[&grok]);
    let first = take_rings(&w).remove(0);

    answering(&w, 503);
    ring_now(&w, first.clone());
    let again = take_rings(&w);
    assert_eq!(again.len(), 1);
    assert_eq!(again[0]["attempt"], json!(1));
    assert_eq!(again[0]["messageId"], first["messageId"], "a retry keeps its message id");
    assert!(wake(&w, &grok)["lastError"].as_str().unwrap().contains("503"));

    // The last try gives up, and so does a refusal.
    let mut last = again[0].clone();
    last["attempt"] = json!(RETRIES.len());
    ring_now(&w, last);
    assert!(take_rings(&w).is_empty());

    answering(&w, 401);
    ring_now(&w, again[0].clone());
    assert!(take_rings(&w).is_empty());
    let after = wake(&w, &grok);
    assert!(after["lastError"].as_str().unwrap().contains("401"));
    assert!(after.get("pendingSince").is_none_or(Value::is_null));
}

#[test]
fn a_doorbell_rings_at_most_its_daily_limit() {
    let (w, s, key, grok) = setup("wake-cap");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    let id = wake(&w, &grok)["_id"].as_str().unwrap().to_owned();
    w.patch(Table::AgentWakes, &id, json!({ "dayStart": now_ms(), "dayCount": DAY_MAX }));
    w.send(&s, &general(&w, &s), &format!("<@{grok}> hi"), &[&grok]);
    assert!(take_rings(&w).is_empty());
    assert!(wake(&w, &grok)["lastError"].as_str().unwrap().contains("tomorrow"));
    // A day on, it rings again.
    w.patch(Table::AgentWakes, &id, json!({ "dayStart": now_ms() - 86_400_001.0 }));
    w.send(&s, &general(&w, &s), &format!("<@{grok}> again"), &[&grok]);
    assert_eq!(take_rings(&w).len(), 1);
}

#[test]
fn a_cleared_doorbell_or_an_archived_agent_sends_nothing() {
    let (w, s, key, grok) = setup("wake-gone");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    w.send(&s, &general(&w, &s), &format!("<@{grok}> hi"), &[&grok]);
    let ring = take_rings(&w).remove(0);
    let routes = answering(&w, 200);

    w.patch(Table::Members, &grok, json!({ "archivedAt": now_ms() }));
    ring_now(&w, ring.clone());
    w.patch(Table::Members, &grok, json!({ "archivedAt": null }));
    assert_eq!(w.ok(&key, GROK, "agent_wake_clear", json!({}))["cleared"], json!(true));
    ring_now(&w, ring);
    assert!(routes.seen().is_empty());
    assert_eq!(w.ok(&key, GROK, "agent_wake", json!({})), json!({ "member": GROK, "set": false }));
}

#[test]
fn an_agent_sets_its_own_doorbell_and_one_who_may_edit_agents_sets_anothers() {
    let (w, s, key, _) = setup("wake-who");
    let shown = w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    assert_eq!(shown, json!({ "member": GROK, "set": true, "url": HOOK }));
    let read = w.ok(&key, GROK, "agent_wake", json!({}));
    assert!(!read.to_string().contains("whsec_"), "the secret is never shown again: {read}");

    // Claude Code on the owner's device may set Grok's.
    let (_, owners) = w.key(&s, "MacBook");
    let other = "https://hooks.example.com/grok/def";
    w.ok(&owners, "claude-code@macbook", "agent_wake_set", json!({ "member": GROK, "url": other, "secret": secret() }));
    assert_eq!(w.ok(&key, GROK, "agent_wake", json!({}))["url"], json!(other));

    // An agent on a key a member made, who may only view agents, may not.
    let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|mo", "name": "Mo" }));
    let mo = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": user, "kind": "human", "name": "Mo", "role": "member" }),
    );
    w.set_access(
        &mo,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" }),
    );
    let (key_id, mos) = w.key(&s, "Mo's laptop");
    w.patch(Table::ApiKeys, &key_id, json!({ "createdBy": mo }));
    let refused =
        w.call(&mos, "codex@mo", "agent_wake_set", json!({ "member": GROK, "url": HOOK, "secret": secret() }));
    assert!(matches!(refused, Err(krnl_core::AppError::App { code: "forbidden", .. })), "{refused:?}");
    assert!(w.call(&mos, "codex@mo", "agent_wake_clear", json!({ "member": GROK })).is_err());
    // A person has no doorbell, and a bad address or secret is refused.
    assert!(w.call(&key, GROK, "agent_wake", json!({ "member": "Rohan" })).is_err());
    assert!(w.call(&key, GROK, "agent_wake_set", json!({ "url": "https://10.1.2.3/x", "secret": secret() })).is_err());
    assert!(w.call(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": "hunter2" })).is_err());
}

#[test]
fn in_a_run_changing_a_doorbell_takes_the_starters_right_to_edit_agents() {
    let (w, s, key, grok) = setup("wake-run");
    let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|mo", "name": "Mo" }));
    let mo = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": user, "kind": "human", "name": "Mo", "role": "member" }),
    );
    let agents =
        |level: &str| json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": level });
    let run = |starter: &str, token: &str| {
        w.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": grok, "requestedBy": starter, "starterId": starter,
                    "deviceKeyId": w.id_of(Table::ApiKeys, &[("tokenHash", json!(key))]), "tokenHash": token,
                    "status": "running", "heartbeatAt": now_ms() }),
        );
        token.to_owned()
    };
    let set = |to: &str| json!({ "url": to, "secret": secret() });
    let other = "https://hooks.example.com/grok/def";
    w.ok(&key, GROK, "agent_wake_set", set(HOOK));

    // Mo may start a run and may not edit agents, so a run of theirs leaves the doorbell as it is.
    w.set_access(&mo, None, agents("comment"));
    let theirs = run(&mo, "mos-run");
    for (action, args) in [
        ("agent_wake_set", set(other)),
        ("agent_wake_clear", json!({})),
        ("agent_wake_set", json!({ "member": GROK, "url": other, "secret": secret() })),
        ("agent_wake_clear", json!({ "member": GROK })),
    ] {
        let refused = w.call(&theirs, "", action, args);
        assert!(matches!(refused, Err(krnl_core::AppError::App { code: "forbidden", .. })), "{action}: {refused:?}");
    }
    assert_eq!(w.ok(&theirs, "", "agent_wake", json!({}))["url"], json!(HOOK));
    // Outside a run nothing changes, even while Mo's goes on.
    w.ok(&key, GROK, "agent_wake_set", set(other));
    assert_eq!(w.ok(&key, GROK, "agent_wake_clear", json!({}))["cleared"], json!(true));

    // The owner may edit agents, and so may Mo once they are let.
    let owners = run(&s.owner, "owners-run");
    w.set_access(&mo, None, agents("edit"));
    for token in [owners, theirs] {
        assert_eq!(w.ok(&token, "", "agent_wake_set", set(HOOK))["url"], json!(HOOK));
        assert_eq!(w.ok(&token, "", "agent_wake_clear", json!({}))["cleared"], json!(true));
    }
}

#[test]
fn a_secret_sealed_on_one_device_does_not_open_on_another() {
    let (w, s, key, grok) = setup("wake-sealed");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    let sealed = wake(&w, &grok)["secret"].as_str().unwrap().to_owned();
    assert_eq!(w.app.store.read(|r| Ok(unseal(r, &sealed, &grok))).unwrap(), Some(secret()));
    assert_eq!(w.app.store.read(|r| Ok(unseal(r, &sealed, &s.owner))).unwrap(), None, "bound to its agent");
    let (other, ..) = setup("wake-sealed-peer");
    assert_eq!(other.app.store.read(|r| Ok(unseal(r, &sealed, &grok))).unwrap(), None);
}

#[test]
fn an_issue_given_to_the_agent_rings_too() {
    let (w, s, key, grok) = setup("wake-issue");
    w.ok(&key, GROK, "agent_wake_set", json!({ "url": HOOK, "secret": secret() }));
    let vale = w.project(&s, "Vale");
    w.issue(&s, json!({ "projectId": vale, "title": "Check the payment numbers", "assigneeId": grok }));
    assert_eq!(take_rings(&w).len(), 1);
}

#[test]
fn the_doorbell_calls_the_address_it_checked() {
    use std::net::{IpAddr, Ipv4Addr};
    let public = IpAddr::V4(Ipv4Addr::new(93, 184, 215, 14));
    let inside = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 7));
    assert_eq!(checked(Ok(vec![public])), Ok(public));
    // The first public address is the one called, so a later answer for the name is never used.
    assert_eq!(checked(Ok(vec![public, IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))])), Ok(public));
    for found in [vec![inside], vec![public, inside], vec![]] {
        assert!(matches!(checked(Ok(found.clone())), Err(Rang::Refused(_))), "{found:?} was called");
    }
    assert!(matches!(checked(Err(std::io::ErrorKind::NotFound.into())), Err(Rang::Again(_))));
}
