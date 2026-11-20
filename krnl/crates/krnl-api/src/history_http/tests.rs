//! The device history route (hub/convex/http.ts:94-162) through the app's router, with the
//! history jobs it calls.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Method, Request};
use krnl_core::{AppError, Table};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::functions::world::World;
use crate::{App, Identity};

struct Hist {
    w: World,
    key: String,
    key_id: String,
    peer: Identity,
    peer_member: String,
}

fn world(name: &str) -> Hist {
    let w = World::new(name);
    let (peer, peer_member) = w.join("priya");
    let key = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Owned fixture" }));
    Hist { key: key["key"].as_str().unwrap().into(), key_id: key["id"].as_str().unwrap().into(), w, peer, peer_member }
}

fn session(id: &str) -> Value {
    json!({
        "source": "claude", "id": id, "title": "Owned invoice fixture", "cwd": "/owned/billing",
        "startedAt": 1_760_000_000_000_i64, "from": 0,
        "messages": [
            { "role": "user", "at": 1_760_000_000_000_i64, "text": "Owned zebra invoice fixture" },
            { "role": "assistant", "at": 1_760_000_000_001_i64, "text": "Owned rounding answer" }
        ]
    })
}

fn request(app: &Arc<App>, method: Method, path: &str, headers: &[(&str, &str)], body: &str) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{}", app.port.get().copied().unwrap_or(0)))
        .body(Body::from(body.to_owned()))
        .unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(header::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap());
    }
    req
}

async fn send(app: &Arc<App>, req: Request<Body>) -> (u16, Value) {
    let response = crate::router(app.clone()).oneshot(req).await.unwrap();
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn post(h: &Hist, key: &str, body: Value) -> (u16, Value) {
    let auth = format!("Bearer {key}");
    send(&h.w.app, request(&h.w.app, Method::POST, "/api/history", &[("authorization", &auth)], &body.to_string()))
        .await
}

async fn ok(h: &Hist, body: Value) -> Value {
    let (status, body) = post(h, &h.key, body).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body.as_object().unwrap().len(), 1);
    body["result"].clone()
}

fn error(code: &str, message: &str) -> Value {
    json!({ "error": { "code": code, "message": message } })
}

async fn rpc(h: &Hist, token: Option<&str>, path: &str, kind: &str, args: Value) -> (u16, Value) {
    let auth = token.map(|t| format!("Bearer {t}"));
    let headers: Vec<_> = auth.as_deref().map(|a| vec![("authorization", a)]).unwrap_or_default();
    let body = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
    send(&h.w.app, request(&h.w.app, Method::POST, "/api/rpc", &headers, &body.to_string())).await
}

fn list(h: &Hist, who: &Identity) -> Value {
    h.w.ok(who, "history:list", json!({ "paginationOpts": { "numItems": 10, "cursor": null } }))["page"].clone()
}

// TS: hub/convex/history.test.ts:29,76. HTTP ingest/retry and signed public readback; privacy
// assertions cover these sessions only. The existing history tests retain the full resume cases.
#[tokio::test]
async fn importing_through_the_router_is_idempotent_private_and_announced() {
    let h = world("history-http-ingest");
    let mut changes = h.w.app.hub.subscribe();
    let body = json!({ "sessions": [session("s1")] });
    let want = json!([{ "id": "s1", "count": 2 }]);
    assert_eq!(ok(&h, body.clone()).await, want);
    assert_eq!(ok(&h, body).await, want);
    let user = h.w.ok(&h.w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    let topic = h.w.app.topics.topic(&format!("u:{user}"), &format!("u{user}"));
    let mut announced = false;
    while let Ok(notice) = changes.try_recv() {
        announced |= notice.topic == topic
            && notice.event == "changed"
            && notice.payload["tables"].as_array().unwrap().contains(&json!("historyMessages"));
    }
    assert!(announced, "committed history writes must reach the owner's live topic");
    let (status, answer) = rpc(
        &h,
        Some(&h.w.app.token),
        "history:list",
        "query",
        json!({ "paginationOpts": { "numItems": 10, "cursor": null } }),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(answer["results"][0]["status"], "success");
    let page = answer["results"][0]["value"]["page"].as_array().unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0]["messageCount"], 2);
    let messages =
        rpc(&h, Some(&h.w.app.token), "history:messages", "query", json!({ "sessionId": page[0]["_id"], "from": 0 }))
            .await
            .1;
    assert_eq!(messages["results"][0]["value"]["messages"].as_array().unwrap().len(), 2);
    assert!(list(&h, &h.peer).as_array().unwrap().is_empty());
    assert_eq!(rpc(&h, None, "history:list", "query", json!({})).await.0, 401);
    assert_eq!(rpc(&h, Some(&h.key), "history:list", "query", json!({})).await.0, 401);
}

// TS: hub/convex/history.test.ts:179,341,359,375. Exercise every selected label field through the
// registered jobs; the full search/facet and multi-session assertions stay in history/tests.rs.
#[tokio::test]
async fn label_operations_reach_the_existing_jobs_and_persist_their_results() {
    let h = world("history-http-labels");
    ok(&h, json!({ "sessions": [session("s1")] })).await;
    let pending = ok(&h, json!({ "op": "pending_write", "limit": 1, "idleMs": 0 })).await;
    assert_eq!(pending["sessions"][0]["id"], "s1");
    assert_eq!(pending["sessions"][0]["messages"][0]["seq"], 0);
    assert!(ok(&h, json!({ "op": "pending_write", "idleMs": 1e15 })).await["sessions"].as_array().unwrap().is_empty());
    assert_eq!(
        ok(
            &h,
            json!({ "op": "written", "written": [{
        "source": "claude", "id": "s1", "count": 2, "summary": "Owned summary", "topic": "Invoice",
        "items": [{ "type": "open", "seq": 1, "text": "Owned remaining check" }]
    }] })
        )
        .await,
        Value::Null
    );
    assert!(ok(&h, json!({ "op": "pending_write" })).await["sessions"].as_array().unwrap().is_empty());
    let judge = ok(&h, json!({ "op": "pending_judge", "limit": 1 })).await;
    let item = judge["sessions"][0]["items"][0]["id"].clone();
    assert_eq!(
        ok(
            &h,
            json!({ "op": "judged", "judged": [{
        "source": "claude", "id": "s1", "kind": "bug fix", "outcome": "shipped", "topic": "Invoice",
        "conf": { "kind": 0.9, "outcome": 0.9, "topic": 0.9 }, "items": [{ "id": item, "conf": 0.9 }]
    }] })
        )
        .await,
        Value::Null
    );
    assert!(ok(&h, json!({ "op": "pending_judge" })).await["sessions"].as_array().unwrap().is_empty());
    assert_eq!(ok(&h, json!({ "op": "pending_cluster" })).await["billing"][0]["id"], "s1");
    assert_eq!(
        ok(
            &h,
            json!({ "op": "retopic", "retopic": [{
        "source": "claude", "id": "s1", "topic": "Owned topic", "heading": "Owned heading"
    }] })
        )
        .await,
        Value::Null
    );
    assert_eq!(
        ok(&h, json!({ "op": "item_states", "states": [{ "id": item, "state": "resolved" }] })).await,
        Value::Null
    );
    let cross = ok(&h, json!({ "op": "crosscheck" })).await;
    assert!(cross.is_object());
    assert_eq!(
        ok(
            &h,
            json!({ "op": "reproject", "reproject": {
        "source": "claude", "id": "s1", "project": "owned-moved", "fromSeq": 0
    } })
        )
        .await,
        json!({ "next": null, "changed": true })
    );
    let page = list(&h, &h.w.owner);
    assert_eq!(page[0]["project"], "owned-moved");
    assert_eq!(page[0]["heading"], "Owned heading");
    assert_eq!(page[0]["summary"], "Owned summary");
    let window = h.w.ok(&h.w.owner, "history:messages", json!({ "sessionId": page[0]["_id"], "from": 0 }));
    assert_eq!(window["items"][0]["state"], "resolved");
    assert!(list(&h, &h.peer).as_array().unwrap().is_empty());
}

// TS: hub/convex/history.test.ts:303-319 (all watcher HTTP assertions).
#[tokio::test]
async fn watcher_forwards_only_booleans_and_stays_private() {
    let h = world("history-http-watcher");
    assert_eq!(h.w.ok(&h.w.owner, "history:watcher", json!({})), Value::Null);
    for (claude, jev, expected) in [
        (json!(true), json!(false), (true, false)),
        (json!(true), json!(true), (true, true)),
        (json!("yes"), json!(1), (false, false)),
        (Value::Null, json!({}), (false, false)),
    ] {
        assert_eq!(ok(&h, json!({ "op": "watching", "claude": claude, "jev": jev })).await, Value::Null);
        let watch = h.w.ok(&h.w.owner, "history:watcher", json!({}));
        assert_eq!((watch["claude"].as_bool().unwrap(), watch["jev"].as_bool().unwrap()), expected);
        assert!(watch["at"].is_number());
    }
    let me = h.w.ok(&h.w.owner, "users:me", json!({}));
    assert_eq!(me["name"], "Rohit");
    assert_eq!(me["historyWatch"]["claude"], false);
    assert_eq!(h.w.ok(&h.peer, "history:watcher", json!({})), Value::Null);
}

// TS: hub/convex/http.ts:98-160. Auth syntax, JSON, sessions, then the arguments (convexToJson's
// field names, then checkArgs, hub/server/engine/runtime.ts:1006-1012 and validate.ts:25-107),
// then current key/owner, then op dispatch.
#[tokio::test]
async fn refusals_keep_the_source_order_and_validator_messages() {
    let h = world("history-http-order");
    let unauth = (401, error("unauthorized", "Send the key as \"Authorization: Bearer <key>\""));
    for auth in [None, Some("Basic abc"), Some("Bearer"), Some("Bearer "), Some("Bearer a b"), Some("Bearer x ")] {
        let headers: Vec<_> = auth.map(|a| vec![("authorization", a)]).unwrap_or_default();
        assert_eq!(send(&h.w.app, request(&h.w.app, Method::POST, "/api/history", &headers, "{bad")).await, unauth);
    }
    let auth = format!("bEaReR \t {}", h.key);
    let headers = [("authorization", auth.as_str())];
    assert_eq!(
        send(&h.w.app, request(&h.w.app, Method::POST, "/api/history", &headers, "{bad")).await,
        (400, error("bad_request", "Body must be JSON"))
    );
    for body in ["null", "false", "4", "[]", "\"text\"", "{}", r#"{"op":null,"sessions":null}"#] {
        assert_eq!(
            send(&h.w.app, request(&h.w.app, Method::POST, "/api/history", &headers, body)).await,
            (400, error("bad_request", "Send { sessions: [...] }"))
        );
    }
    assert_eq!(
        send(&h.w.app, request(&h.w.app, Method::POST, "/api/history", &headers, "\u{feff}{\"sessions\":[]}")).await,
        (200, json!({ "result": [] }))
    );
    assert_eq!(post(&h, "not-a-key", json!({})).await, (400, error("bad_request", "Send { sessions: [...] }")));
    assert_eq!(
        post(&h, "not-a-key", json!({ "sessions": [] })).await,
        (401, error("unauthorized", "That key is not valid"))
    );
    let refused = |message: &str| (400, error("bad_request", &format!("ArgumentValidationError: {message}")));
    assert_eq!(
        post(&h, "not-a-key", json!({ "op": 3 })).await,
        refused("Validator error at .op: expected string, got 3 (in history:labelOp)")
    );
    assert_eq!(
        post(&h, "not-a-key", json!({ "op": "nope", "limit": null })).await,
        refused("Validator error at .limit: expected number, got null (in history:labelOp)")
    );
    assert_eq!(
        post(&h, "not-a-key", json!({ "sessions": [{ "$id": 1 }] })).await,
        (400, error("bad_request", "Field name $id starts with a '$', which is reserved."))
    );
    assert_eq!(
        post(&h, "not-a-key", json!({ "op": "written", "written": [{ "café": 1 }] })).await,
        (
            400,
            error(
                "bad_request",
                "Field name café has invalid character 'é': Field names can only contain non-control ASCII characters"
            )
        )
    );
    assert_eq!(
        post(&h, "not-a-key", json!({ "op": "nope" })).await,
        (401, error("unauthorized", "That key is not valid"))
    );
    assert_eq!(post(&h, &h.key, json!({ "op": "nope" })).await, (400, error("bad_request", "Unknown op nope")));
    assert_eq!(
        post(&h, &h.key, json!({ "sessions": [[]] })).await,
        refused("Validator error at .sessions[0]: expected object, got [] (in history:ingestWithKey)")
    );
    let mut extra = session("s1");
    extra["messages"][1]["seen"] = json!(true);
    assert_eq!(
        post(&h, &h.key, json!({ "sessions": [extra] })).await,
        refused(
            r#"Validator error at .sessions[0].messages[1]: expected no field "seen", got {"at":1760000000001,"role":"assistant","seen":true,"text":"Owned rounding answer"} (in history:ingestWithKey)"#
        )
    );
    assert_eq!(
        post(&h, &h.key, json!({ "op": "written", "written": [{ "source": "claude", "count": 2.0 }] })).await,
        refused(
            r#"Validator error at .written[0]: expected a value for required field "id", got {"count":2,"source":"claude"} (in history:labelOp)"#
        )
    );
    let item = krnl_core::new_id(Table::HistoryItems);
    assert_eq!(
        post(&h, &h.key, json!({ "op": "item_states", "states": [{ "id": item, "state": "open" }] })).await,
        refused(
            r#"Validator error at .states[0].state: expected one of "superseded", "resolved", got "open" (in history:labelOp)"#
        )
    );
    assert_eq!(
        post(&h, &h.key, json!({ "op": "item_states", "states": [{ "id": h.key_id, "state": "resolved" }] })).await,
        refused(&format!(
            r#"Validator error at .states[0].id: expected an ID for historyItems, got "{}" (in history:labelOp)"#,
            h.key_id
        ))
    );
    assert_eq!(
        post(&h, &h.key, json!({ "op": "reproject" })).await,
        (400, error("bad_request", "Cannot read properties of undefined (reading 'source')"))
    );
    assert!(list(&h, &h.w.owner).as_array().unwrap().is_empty());
}

// TS: hub/convex/http.ts:123-143. Nullish op defaults; only the selected fields reach each job.
#[tokio::test]
async fn nullish_defaults_and_selected_fields_do_not_forward_caller_authority() {
    let h = world("history-http-selected");
    assert_eq!(
        ok(
            &h,
            json!({ "op": null, "sessions": [], "limit": "ignored", "written": false,
        "tokenHash": "spoofed", "owner": h.peer_member, "person": "priya", "extra": true })
        )
        .await,
        json!([])
    );
    assert_eq!(ok(&h, json!({ "op": "written", "sessions": "ignored", "tokenHash": "spoofed" })).await, Value::Null);
    for op in ["judged", "retopic", "item_states"] {
        assert_eq!(ok(&h, json!({ "op": op })).await, Value::Null);
    }
    assert_eq!(
        post(
            &h,
            "not-a-key",
            json!({ "sessions": [], "tokenHash": crate::functions::sha256_hex(&h.key),
        "owner": h.w.me, "userId": h.w.me, "person": "rohit" })
        )
        .await,
        (401, error("unauthorized", "That key is not valid"))
    );
    assert_eq!(
        post(&h, &h.w.app.token, json!({ "sessions": [], "tokenHash": crate::functions::sha256_hex(&h.key) })).await,
        (401, error("unauthorized", "That key is not valid"))
    );
    for op in [json!(false), json!({}), json!([])] {
        assert_eq!(post(&h, &h.key, json!({ "op": op })).await.0, 400);
    }
    assert_eq!(post(&h, &h.key, json!({ "op": "" })).await, (400, error("bad_request", "Unknown op ")));
    let invalid = post(&h, &h.key, json!({ "op": "watching", "written": null })).await;
    assert_eq!(
        invalid,
        (
            400,
            error(
                "bad_request",
                "ArgumentValidationError: Validator error at .written: expected array, got null (in history:labelOp)"
            )
        )
    );
}

fn operations(item: &str) -> Vec<Value> {
    let mut planted = session("planted");
    planted["title"] = json!("Planted by an outsider");
    planted["messages"][0]["text"] = json!("planted zebra text");
    planted["messages"][1]["text"] = json!("ok");
    vec![
        json!({ "op": "ingest", "sessions": [planted] }),
        json!({ "op": "pending_write" }),
        json!({ "op": "pending_judge" }),
        json!({ "op": "crosscheck" }),
        json!({ "op": "pending_cluster" }),
        json!({ "op": "written", "written": [{ "source": "claude", "id": "s1", "count": 2,
            "summary": "Planted summary", "topic": "Planted", "items": [{ "type": "open", "seq": 1, "text": "Planted item" }] }] }),
        json!({ "op": "judged", "judged": [{ "source": "claude", "id": "s1", "kind": "planted", "outcome": "shipped",
            "topic": "Planted", "conf": { "kind": 1, "outcome": 1, "topic": 1 }, "items": [] }] }),
        json!({ "op": "retopic", "retopic": [{ "source": "claude", "id": "s1", "topic": "Planted" }] }),
        json!({ "op": "reproject", "reproject": { "source": "claude", "id": "s1", "project": "planted", "fromSeq": 0 } }),
        json!({ "op": "item_states", "states": [{ "id": item, "state": "resolved" }] }),
        json!({ "op": "watching", "claude": true }),
        json!({ "op": "nope" }),
    ]
}

/// The oldest history item, as `ctx.db.query('historyItems').first()` reads it, and its state.
fn first_item(h: &Hist) -> (String, Option<String>) {
    h.w.app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select id, doc ->> '$.state' from historyItems order by created, id limit 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap()
}

// TS: hub/convex/history.test.ts:395-445, through the router. This file's sessions all say "zebra",
// so the planted message is looked for by "planted".
#[tokio::test]
async fn every_operation_refuses_an_invited_key_without_reading_or_writing_history() {
    let h = world("history-http-invited");
    ok(&h, json!({ "sessions": [session("s1")] })).await;
    let written = json!({ "op": "written", "written": [{ "source": "claude", "id": "s1", "count": 2,
        "summary": "Fixed invoice rounding.", "topic": "Invoice Export",
        "items": [{ "type": "open", "seq": 1, "text": "Check the tax line" }] }] });
    assert_eq!(ok(&h, written).await, Value::Null);
    let (item, _) = first_item(&h);
    let invite = h.w.ok(&h.w.owner, "keys:create", json!({ "workspaceId": h.w.ws, "label": "Outside fixture" }));
    h.w.patch(Table::ApiKeys, invite["id"].as_str().unwrap(), json!({ "invited": true }));
    let planted = || h.w.ok(&h.w.owner, "history:search", json!({ "q": "planted" }))["messages"].clone();
    for body in operations(&item) {
        assert_eq!(
            post(&h, invite["key"].as_str().unwrap(), body).await,
            (403, error("forbidden", "History is private to the owner's own devices; invited agents cannot read it"))
        );
    }
    let page = list(&h, &h.w.owner);
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(
        (&page[0]["title"], &page[0]["summary"], &page[0]["topic"], &page[0]["project"]),
        (
            &json!("Owned invoice fixture"),
            &json!("Fixed invoice rounding."),
            &json!("Invoice Export"),
            &json!("billing")
        )
    );
    assert_eq!(planted(), json!([]));
    assert_eq!(first_item(&h), (item.clone(), None));
    assert_eq!(h.w.ok(&h.w.owner, "history:watcher", json!({})), Value::Null);

    // The same bodies work for the person's own device key.
    for body in operations(&item) {
        let status = post(&h, &h.key, body.clone()).await.0;
        assert_eq!(status, if body["op"] == "nope" { 400 } else { 200 }, "{body}");
    }
    assert_eq!(planted().as_array().unwrap().len(), 1);
    let page = list(&h, &h.w.owner);
    let s1 = page.as_array().unwrap().iter().find(|s| s["title"] == "Owned invoice fixture").unwrap();
    assert_eq!((&s1["summary"], &s1["project"]), (&json!("Planted summary"), &json!("planted")));
    // `written` replaced the session's items, so the state change needs the new item.
    let (fresh, _) = first_item(&h);
    assert_ne!(fresh, item);
    assert_eq!(
        post(&h, &h.key, json!({ "op": "item_states", "states": [{ "id": fresh, "state": "resolved" }] })).await.0,
        200
    );
    assert_eq!(first_item(&h), (fresh, Some("resolved".to_owned())));
}

// TS: history.ts:153,163,354 and keys.ts:248. Resolve authority freshly on every call.
#[tokio::test]
async fn revocation_and_removed_or_missing_creators_close_both_mutations() {
    let h = world("history-http-current-key");
    for body in [json!({ "sessions": [] }), json!({ "op": "watching", "claude": true })] {
        assert_eq!(post(&h, &h.key, body.clone()).await.0, 200);
        h.w.patch(Table::ApiKeys, &h.key_id, json!({ "revoked": true }));
        assert_eq!(post(&h, &h.key, body.clone()).await, (401, error("unauthorized", "That key is not valid")));
        h.w.patch(Table::ApiKeys, &h.key_id, json!({ "revoked": false }));
        h.w.patch(Table::Members, &h.w.me, json!({ "removed": true }));
        assert_eq!(
            post(&h, &h.key, body.clone()).await,
            (403, error("forbidden", "This key was not made by a person who can own history"))
        );
        h.w.patch(Table::Members, &h.w.me, json!({ "removed": false }));
        h.w.patch(Table::ApiKeys, &h.key_id, json!({ "createdBy": krnl_core::new_id(Table::Members) }));
        assert_eq!(
            post(&h, &h.key, body.clone()).await,
            (403, error("forbidden", "This key was not made by a person who can own history"))
        );
        h.w.patch(Table::ApiKeys, &h.key_id, json!({ "createdBy": h.w.me }));
        assert_eq!(post(&h, &h.key, body).await.0, 200);
    }
}

// TS: history.ts:153-171. /api/history resolves keys only, so a run token is not a device key.
#[tokio::test]
async fn workspace_keys_run_tokens_and_foreign_starters_cannot_open_private_history() {
    let h = world("history-http-foreign");
    let scope = h.w.ok(&h.w.owner, "keys:create", json!({ "workspaceId": h.w.ws, "label": "Workspace fixture" }));
    h.w.patch(Table::ApiKeys, scope["id"].as_str().unwrap(), json!({ "scope": { "level": "read" } }));
    let run_token = "atlas_run_owned_history_http_fixture";
    let run = h.w.put(
        Table::Runs,
        json!({ "workspaceId": h.w.ws, "status": "running",
        "tokenHash": crate::functions::sha256_hex(run_token), "deviceKeyId": h.key_id,
        "heldOn": h.key_id, "foreignHold": true, "starterId": h.peer_member, "requestedBy": h.peer_member }),
    );
    for body in [json!({ "sessions": [] }), json!({ "op": "pending_write" }), json!({ "op": "watching" })] {
        assert_eq!(
            post(&h, scope["key"].as_str().unwrap(), body.clone()).await,
            (
                403,
                error(
                    "forbidden",
                    "key: history is private to the owner's own devices; a workspace API key reads no one's history"
                )
            )
        );
        assert_eq!(post(&h, run_token, body.clone()).await, (401, error("unauthorized", "That key is not valid")));
        assert_eq!(post(&h, &h.key, body).await, (403, error("forbidden", crate::access::HISTORY_CLOSED)));
    }
    h.w.patch(Table::Runs, &run, json!({ "releasedAt": crate::functions::now_ms() }));
    assert_eq!(post(&h, &h.key, json!({ "sessions": [] })).await.0, 200);
    h.w.patch(Table::Workspaces, &h.w.ws, json!({ "deletion": { "at": crate::functions::now_ms() + 86_400_000.0 } }));
    let closing = post(&h, &h.key, json!({ "sessions": [] })).await;
    assert_eq!(closing.0, 400);
    assert_eq!(closing.1["error"]["code"], "read_only");
}

// TS: http.ts:130,146 and history.ts:64. A later failure rolls back the whole mutation, and the
// existing in-memory limiter returns its debit for ingest errors. No limiter implementation changes.
#[tokio::test]
async fn mutation_failure_rolls_back_rows_and_preserves_the_existing_upload_budget() {
    let h = world("history-http-rollback");
    let mut bad = session("bad");
    bad["title"] = json!(format!("{}😀", "s".repeat(159)));
    let mut changes = h.w.app.hub.subscribe();
    let failure = post(&h, &h.key, json!({ "sessions": [session("first"), bad] })).await;
    assert_eq!(failure.0, 400);
    assert_eq!(failure.1["error"]["code"], "bad_request");
    assert!(failure.1["error"]["message"].as_str().unwrap().starts_with("historySessions.title was cut"));
    assert!(list(&h, &h.w.owner).as_array().unwrap().is_empty());
    assert!(changes.try_recv().is_err());
    for _ in 0..30 {
        assert_eq!(ok(&h, json!({ "sessions": [] })).await, json!([]));
    }
    let mut limited = post(&h, &h.key, json!({ "sessions": [] })).await;
    for _ in 0..10 {
        if limited.0 == 429 {
            break;
        }
        assert_eq!(limited.0, 200);
        limited = post(&h, &h.key, json!({ "sessions": [] })).await;
    }
    assert_eq!(limited.0, 429);
    assert_eq!(limited.1["error"]["code"], "rate_limited");
    assert!(limited.1["error"]["message"].as_str().unwrap().starts_with("Too many history uploads; try again in "));
    assert_eq!(ok(&h, json!({ "op": "watching" })).await, Value::Null);
}

// TS: internal history mutations are never public functions. Exercise the real /api/rpc boundary.
#[tokio::test]
async fn internal_history_jobs_stay_unreachable_through_public_rpc() {
    let h = world("history-http-private-jobs");
    for path in ["history:ingestWithKey", "history:labelOp"] {
        for kind in ["query", "mutation", "action"] {
            let args = json!({ "tokenHash": crate::functions::sha256_hex(&h.key), "sessions": [session("planted")], "op": "watching" });
            let (status, result) = rpc(&h, Some(&h.w.app.token), path, kind, args.clone()).await;
            assert_eq!(status, 200);
            assert_eq!(result["results"][0]["status"], "error");
            assert_eq!(result["results"][0]["errorMessage"], format!("Could not find public function for '{path}'"));
            assert_eq!(rpc(&h, Some(&h.key), path, kind, args.clone()).await.0, 401);
            assert_eq!(rpc(&h, None, path, kind, args).await.0, 401);
        }
    }
    assert!(list(&h, &h.w.owner).as_array().unwrap().is_empty());
    assert_eq!(h.w.ok(&h.w.owner, "history:watcher", json!({})), Value::Null);
}

// TS: handler.ts:247,457-482; the native Host/person/HEAD/body bounds remain in force.
#[tokio::test]
async fn methods_paths_host_person_and_existing_native_body_bounds_are_preserved() {
    let h = world("history-http-boundaries");
    for method in [Method::GET, Method::PUT, Method::PATCH, Method::DELETE, Method::OPTIONS] {
        assert_eq!(
            send(&h.w.app, request(&h.w.app, method, "/api/history", &[], "")).await,
            (404, json!({ "error": "not_found" }))
        );
    }
    let auth = format!("Bearer {}", h.key);
    // handler.ts:247 removes every trailing slash; a path under the route is still no route.
    for path in ["/api/history/?owned=1", "/api/history//", "/api/history///?owned=1"] {
        assert_eq!(
            send(&h.w.app, request(&h.w.app, Method::POST, path, &[("authorization", &auth)], r#"{"sessions":[]}"#))
                .await,
            (200, json!({ "result": [] })),
            "{path}"
        );
    }
    assert_eq!(
        send(&h.w.app, request(&h.w.app, Method::GET, "/api/history//", &[], "")).await,
        (404, json!({ "error": "not_found" }))
    );
    for path in ["/api/history/x", "/api/history/%2F", "/api/history//x/"] {
        let missing = crate::router(h.w.app.clone())
            .oneshot(request(&h.w.app, Method::POST, path, &[("authorization", &auth)], r#"{"sessions":[]}"#))
            .await
            .unwrap();
        assert_eq!(missing.status().as_u16(), 404, "{path}");
        assert_ne!(missing.headers()[header::CONTENT_TYPE], "application/json", "{path}");
    }
    let large = format!("{{\"sessions\":[],\"ignored\":\"{}\"}}", "x".repeat(2 * 1024 * 1024));
    let response = crate::router(h.w.app.clone())
        .oneshot(request(&h.w.app, Method::POST, "/api/history//", &[("authorization", &auth)], &large))
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 413);
    let wrong = crate::router(h.w.app.clone())
        .oneshot(request(
            &h.w.app,
            Method::POST,
            "/api/history",
            &[("host", "example.test"), ("authorization", &auth)],
            r#"{"sessions":[]}"#,
        ))
        .await
        .unwrap();
    assert_eq!(wrong.status().as_u16(), 403);
    assert_eq!(axum::body::to_bytes(wrong.into_body(), usize::MAX).await.unwrap().as_ref(), b"Wrong host");
    let head =
        crate::router(h.w.app.clone()).oneshot(request(&h.w.app, Method::HEAD, "/api/history", &[], "")).await.unwrap();
    assert_eq!(head.status().as_u16(), 405);
    if !crate::SERVES_TEST_PEOPLE {
        let person = send(
            &h.w.app,
            request(
                &h.w.app,
                Method::POST,
                "/api/history",
                &[("authorization", &auth), ("x-krnl-person", "priya")],
                r#"{"sessions":[]}"#,
            ),
        )
        .await;
        assert_eq!(person.0, 400);
        assert_eq!(person.1["errorMessage"], crate::ONE_PERSON);
    }
    let large = format!("{{\"sessions\":[],\"ignored\":\"{}\"}}", "x".repeat(2 * 1024 * 1024));
    let response = crate::router(h.w.app.clone())
        .oneshot(request(&h.w.app, Method::POST, "/api/history", &[("authorization", &auth)], &large))
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 413);
}

// Native RPC/pairing also detach accepted blocking writes. Poll the actual HTTP request until it
// waits on the worker, then drop it while the writer is held; its write and notice must still finish.
#[tokio::test]
async fn an_accepted_http_mutation_finishes_and_announces_after_the_caller_drops() {
    let h = world("history-http-drop");
    let mut changes = h.w.app.hub.subscribe();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let app = h.w.app.clone();
    let held = tokio::task::spawn_blocking(move || {
        app.store.write(|_| {
            started.send(()).unwrap();
            blocked.recv_timeout(Duration::from_secs(10)).unwrap();
            Ok(())
        })
    });
    ready.await.unwrap();
    let auth = format!("Bearer {}", h.key);
    let req = request(
        &h.w.app,
        Method::POST,
        "/api/history",
        &[("authorization", &auth)],
        &json!({ "sessions": [session("after-drop")] }).to_string(),
    );
    {
        let response = crate::router(h.w.app.clone()).oneshot(req);
        tokio::pin!(response);
        assert!(futures_util::poll!(response.as_mut()).is_pending());
    }
    release.send(()).unwrap();
    held.await.unwrap().unwrap();
    let notice = tokio::time::timeout(Duration::from_secs(10), changes.recv()).await.unwrap().unwrap();
    assert_eq!(notice.event, "changed");
    assert_eq!(list(&h, &h.w.owner)[0]["sourceId"], "after-drop");
}

// TS: http.ts:17-24,146-162. The complete status table, unknown-code fallback and first-line cap.
#[tokio::test]
async fn errors_keep_the_http_envelope_status_table_and_first_line_cap() {
    for (code, status) in [
        ("bad_request", 400),
        ("unauthorized", 401),
        ("forbidden", 403),
        ("not_found", 404),
        ("conflict", 409),
        ("rate_limited", 429),
        ("read_only", 400),
    ] {
        let response = super::failed(AppError::app(code, "Owned refusal"), "history:labelOp");
        assert_eq!(response.status().as_u16(), status);
        assert!(!response.headers().contains_key(header::RETRY_AFTER));
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), error(code, "Owned refusal"));
    }
    let response = super::failed(
        AppError::AppWithData {
            code: "conflict",
            message: "Owned refusal".into(),
            data: vec![("privateExtra", json!("not forwarded"))],
        },
        "history:labelOp",
    );
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), error("conflict", "Owned refusal"));
    let response =
        super::failed(AppError::Internal(anyhow::anyhow!("{}\nsecond line", "é".repeat(301))), "history:labelOp");
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), error("bad_request", &"é".repeat(300)));
}

// TS: hub/convex/history.test.ts:89-98. The bearer device owner wins over the app's identity and
// all body identity/hash hints. Seed only a second current owned test key, with optional fields absent.
#[tokio::test]
async fn a_second_owners_device_writes_only_that_owners_history_despite_spoofed_body_fields() {
    let h = world("history-http-other-owner");
    let key = format!("atlas_owned_fixture_{}", krnl_core::new_id(Table::ApiKeys));
    h.w.put(
        Table::ApiKeys,
        json!({ "workspaceId": h.w.ws, "createdBy": h.peer_member,
        "tokenHash": crate::functions::sha256_hex(&key), "label": "Peer owned fixture" }),
    );
    let result = post(
        &h,
        &key,
        json!({ "sessions": [session("peer")], "owner": h.w.me,
        "userId": h.w.me, "person": "rohit", "tokenHash": crate::functions::sha256_hex(&h.key) }),
    )
    .await;
    assert_eq!(result, (200, json!({ "result": [{ "id": "peer", "count": 2 }] })));
    assert!(list(&h, &h.w.owner).as_array().unwrap().is_empty());
    assert_eq!(list(&h, &h.peer)[0]["sourceId"], "peer");
    assert_eq!(
        post(&h, &key, json!({ "op": "watching", "claude": true, "owner": h.w.me })).await,
        (200, json!({ "result": null }))
    );
    assert_eq!(h.w.ok(&h.w.owner, "history:watcher", json!({})), Value::Null);
    assert_eq!(h.w.ok(&h.peer, "history:watcher", json!({}))["claude"], true);
}

// TS: history.ts:64-70 and http.ts:146-151. Preserve the existing application bounds/messages;
// both batches fit under the separate native transport bound.
#[tokio::test]
async fn existing_history_batch_and_message_refusals_keep_their_exact_envelopes() {
    let h = world("history-http-bounds");
    let mut batch = session("many");
    batch["messages"] = json!(vec![json!({ "role": "user", "at": 1, "text": "Owned fixture" }); 601]);
    assert_eq!(
        post(&h, &h.key, json!({ "sessions": [batch] })).await,
        (400, error("bad_request", "At most 600 messages per call"))
    );
    let mut large = session("large");
    large["messages"][0]["text"] = json!("x".repeat(1024 * 1024 + 1));
    assert_eq!(
        post(&h, &h.key, json!({ "sessions": [large] })).await,
        (400, error("bad_request", "A history message exceeds 1 MiB; split it before importing"))
    );
    assert!(list(&h, &h.w.owner).as_array().unwrap().is_empty());
}
