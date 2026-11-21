//! hub/convex/history.test.ts, test for test, through `World`. Each test keeps the name it has there. After
//! them, a few tests of what today's code does that its own tests do not ask.
//!
//! What cannot be asked here is left out, each where it was:
//! - /api/history is not ported: its bodies go straight to `history:ingestWithKey` and `history:labelOp`,
//!   as the route passes them, and a refusal is checked by its code where the test checks a status.
//! - the agent API's history actions are called as `internal.agentApi.call` calls them (`handle_call`), and
//!   /api/agent through its dispatcher.
//! - a key is a row put in `apiKeys`, as keys.ts `create` and `redeemPairing` (not ported) make one.

use std::collections::HashMap;

use krnl_core::access::Viewer;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order};
use serde_json::{json, Value};

use super::keyed::HISTORY_INVITED;
use crate::functions::agent_api::{handle_call, Call};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply};
use crate::functions::world::{person, World};
use crate::functions::{now_ms, Job};
use crate::Identity;

const AT: i64 = 1_760_000_000_000;
const ROUNDING: &str = "The rounding happens before the tax is added, so it vanishes.";

fn msg_at(role: &str, text: &str, at: i64) -> Value {
    json!({ "role": role, "text": text, "at": at })
}

fn msg(role: &str, text: &str) -> Value {
    msg_at(role, text, AT)
}

/// `{ ...a, ...over }`, where a null in `over` stands for `undefined`: the field goes.
fn merge(mut a: Value, over: Value) -> Value {
    for (k, v) in over.as_object().unwrap() {
        if v.is_null() {
            a.as_object_mut().unwrap().remove(k);
        } else {
            a[k] = v.clone();
        }
    }
    a
}

fn session(over: Value) -> Value {
    let s = json!({ "source": "claude", "id": "s1", "title": "Fix the invoice export", "cwd": "/home/dev/billing",
                    "startedAt": AT, "from": 0,
                    "messages": [msg("user", "The invoice export drops the tax line"), msg("assistant", ROUNDING)] });
    merge(s, over)
}

/// `toMatchObject`: every field `want` names is there and matches, objects in part, arrays whole.
pub(super) fn has(actual: &Value, want: &Value) -> bool {
    match (actual, want) {
        (Value::Object(a), Value::Object(w)) => w.iter().all(|(k, v)| a.get(k).is_some_and(|x| has(x, v))),
        (Value::Array(a), Value::Array(w)) => a.len() == w.len() && a.iter().zip(w).all(|(x, v)| has(x, v)),
        (Value::Number(a), Value::Number(w)) => a.as_f64() == w.as_f64(),
        _ => actual == want,
    }
}

#[track_caller]
pub(super) fn assert_has(actual: &Value, want: Value) {
    assert!(has(actual, &want), "{actual} does not match {want}");
}

/// The code an app error carries (today's `e.data.code`), or the error itself.
pub(super) fn code(e: AppError) -> String {
    match e {
        AppError::App { code, .. } => code.to_owned(),
        other => format!("{other:?}"),
    }
}

/// `sha256(key)` of a key: any text will do, and a different one per test, as the upload limit is kept
/// per key for the whole process.
fn token(name: &str, device: &str) -> String {
    format!("{name}-{device}")
}

/// A device key of `member`'s, as keys.ts `create` stores one.
pub(super) fn put_key(w: &World, member: &str, token_hash: &str, extra: Value) -> String {
    let row = json!({ "workspaceId": w.ws, "label": "MacBook", "tokenHash": token_hash, "hint": "abcd",
                      "createdBy": member, "revoked": false });
    w.put(Table::ApiKeys, merge(row, extra))
}

/// Every row of a table, as `ctx.db.query(table).take(n)` reads it in a test.
pub(super) fn rows(w: &World, table: Table) -> Vec<Value> {
    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let every = |_: &Viewer, _: &Doc| true;
    w.app
        .store
        .read(|r| {
            let walk = r.scan(table, &[], Order::Asc, None)?;
            Ok(walk.visible_take(&nobody, &every, 10_000).into_iter().map(|d| Value::Object(d.into_inner())).collect())
        })
        .unwrap()
}

/// An internal mutation, as `t.mutation(internal...)` runs one: in its own transaction, as no one.
pub(super) fn job(w: &World, path: &str, a: Value) -> AppResult<Value> {
    let Some(Job::Mutation(f)) = crate::functions::job(path) else { panic!("{path} is not a job") };
    let app = &w.app;
    app.store.write(|t| f(app, t, a).map_err(anyhow::Error::from)).map_err(|e| match e.downcast() {
        Ok(app) => app,
        Err(e) => AppError::Internal(e),
    })
}

struct Hist {
    w: World,
    rohit: Identity,
    priya: Identity,
    priya_member: String,
    name: String,
    key: String,
}

/// As the test file's `world()`: Rohit with his workspace and a device key, and Priya a member of it.
fn world(name: &str) -> Hist {
    let w = World::new(name);
    let rohit = w.owner.clone();
    let (priya, priya_member) = w.join("priya");
    let key = token(name, "macbook");
    put_key(&w, &w.me.clone(), &key, json!({}));
    Hist { w, rohit, priya, priya_member, name: name.to_owned(), key }
}

impl Hist {
    fn send(&self, sessions: Value) -> Value {
        self.ingest(&self.key, sessions).unwrap()
    }

    fn ingest(&self, key: &str, sessions: Value) -> AppResult<Value> {
        job(&self.w, "history:ingestWithKey", json!({ "tokenHash": key, "sessions": sessions }))
    }

    /// `t.mutation(internal.agentApi.call, ...)`.
    fn agent(&self, key: &str, agent: &str, action: &str, args: Value) -> AppResult<Value> {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = crate::rpc::Ctx::new(&self.w.app, &nobody);
        let call = Call { token_hash: key, agent, action, args: &args, session_id: None };
        let ran = self.w.app.store.write(|w| Ok(handle_call(&ctx, w, &call, || Ok(())).map(|v| v.into_inner())));
        ran.unwrap()
    }

    /// POST /api/agent, as its dispatcher answers it.
    fn agent_http(&self, key: &str, agent: &str, action: &str, args: Value) -> Reply {
        let arg_keys = args.as_object().map(|a| a.keys().cloned().collect()).unwrap_or_default();
        dispatch(
            &self.w.app,
            &Dispatch { token_hash: key, agent, action, args: &args, arg_keys, grant_token_hash: None, session: None },
        )
    }

    fn try_op(&self, key: &str, name: &str, extra: Value) -> AppResult<Value> {
        job(&self.w, "history:labelOp", merge(json!({ "tokenHash": key, "op": name }), extra))
    }

    fn op(&self, name: &str, extra: Value) -> Value {
        self.try_op(&self.key, name, extra).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn list(&self, who: &Identity, extra: Value) -> Vec<Value> {
        let a = merge(json!({ "paginationOpts": { "numItems": 10, "cursor": null } }), extra);
        self.w.ok(who, "history:list", a)["page"].as_array().unwrap().clone()
    }

    fn query(&self, who: &Identity, path: &str, a: Value) -> Value {
        self.w.ok(who, path, a)
    }

    fn messages(&self, who: &Identity, session_id: &Value, from: i64) -> Value {
        self.query(who, "history:messages", json!({ "sessionId": session_id, "from": from }))
    }
}

fn texts(v: &Value, field: &str) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| x[field].as_str().unwrap_or_default().to_owned()).collect()
}

fn strs(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_owned()).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn importing_is_idempotent_and_resumable_by_position() {
    let h = world("history-idempotent");
    assert_eq!(h.send(json!([session(json!({}))])), json!([{ "id": "s1", "count": 2 }]));
    // The same batch again changes nothing.
    assert_eq!(h.send(json!([session(json!({}))])), json!([{ "id": "s1", "count": 2 }]));
    // New lines continue from where the server stands, overlap included.
    let more =
        session(json!({ "from": 1, "messages": [msg("assistant", ROUNDING), msg("user", "Ship the fix to staging")] }));
    assert_eq!(h.send(json!([more])), json!([{ "id": "s1", "count": 3 }]));
    // A gap is refused: the client learns where the server is.
    let gap = session(json!({ "from": 9, "messages": [msg("user", "later")] }));
    assert_eq!(h.send(json!([gap])), json!([{ "id": "s1", "count": 3 }]));

    let list = h.list(&h.rohit, json!({}));
    assert_eq!(list.len(), 1);
    assert_has(&list[0], json!({ "project": "billing", "messageCount": 3, "title": "Fix the invoice export" }));
}

#[test]
fn a_branch_that_changed_since_its_import_is_reported_and_left_alone_and_does_not_stop_its_batch() {
    let h = world("history-branch");
    h.send(json!([session(json!({}))]));
    // Same length, a regenerated answer: refused, not skipped as already held and not mixed in.
    let regenerated = session(
        json!({ "messages": [msg("user", "The invoice export drops the tax line"), msg("assistant", "A different answer.")] }),
    );
    let other = session(json!({ "id": "s2", "messages": [msg("user", "Unrelated")] }));
    assert_eq!(
        h.send(json!([regenerated, other])),
        json!([{ "id": "s1", "count": 2, "changed": true }, { "id": "s2", "count": 1 }])
    );
    // A longer branch that diverges early is refused too: its suffix is not appended onto the old prefix.
    let longer =
        session(json!({ "messages": [msg("user", "Something else"), msg("assistant", "x"), msg("user", "y")] }));
    assert_eq!(h.send(json!([longer])), json!([{ "id": "s1", "count": 2, "changed": true }]));
    // The original branch still extends normally.
    let extended = session(json!({ "messages": [msg("user", "The invoice export drops the tax line"),
                                               msg("assistant", ROUNDING), msg("user", "Ship it")] }));
    assert_eq!(h.send(json!([extended])), json!([{ "id": "s1", "count": 3 }]));
    let list = h.list(&h.rohit, json!({}));
    assert_has(list.iter().find(|row| row["sourceId"] == "s1").unwrap(), json!({ "messageCount": 3 }));
}

// TS: hub/convex/history.test.ts:64
#[test]
fn search_finds_the_passage_and_the_session_opens_at_it() {
    let h = world("history-search");
    let site = session(
        json!({ "id": "s2", "title": "Other", "cwd": "/home/dev/site", "messages": [msg("user", "make the footer blue")] }),
    );
    h.send(json!([session(json!({})), site]));
    // TS: hub/convex/history.test.ts:67
    let found = h.query(&h.rohit, "history:search", json!({ "q": "rounding" }));
    let hits = &found["messages"];
    assert_has(&hits[0], json!({ "seq": 1, "role": "assistant", "project": "billing" }));
    assert!(hits[0]["text"].as_str().unwrap().contains("rounding"));
    assert_eq!(
        h.query(&h.rohit, "history:search", json!({ "q": "footer", "project": "billing" }))["messages"],
        json!([])
    );
    assert_eq!(
        h.query(&h.rohit, "history:search", json!({ "q": "footer", "project": "site" }))["messages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let w = h.messages(&h.rohit, &hits[0]["sessionId"], 0);
    assert_eq!(w["messages"].as_array().unwrap().iter().map(|m| m["seq"].clone()).collect::<Vec<_>>(), [0, 1]);
    // A query too short to search for is answered without one.
    let short = h.query(&h.rohit, "history:search", json!({ "q": " r " }));
    assert_eq!(short, json!({ "messages": [], "sessions": [], "items": [] }));
}

#[test]
fn history_is_private_to_its_owner_not_to_workspace_members_not_to_other_keys() {
    let h = world("history-private");
    h.send(json!([session(json!({}))]));
    let mine = h.list(&h.rohit, json!({}))[0].clone();

    // Priya shares Rohit's workspace and still sees nothing of his.
    assert_eq!(h.list(&h.priya, json!({})), Vec::<Value>::new());
    // TS: hub/convex/history.test.ts:83
    assert_eq!(h.query(&h.priya, "history:search", json!({ "q": "invoice" }))["messages"], json!([]));
    assert_eq!(h.messages(&h.priya, &mine["_id"], 0), Value::Null);
    assert_eq!(h.query(&h.priya, "history:projects", json!({})), json!([]));
    // Signed out sees nothing either (and cannot ask).
    let refused = h.w.refused(&person("nobody"), "history:search", json!({ "q": "invoice" }));
    assert!(refused.contains("Sign in"), "{refused}");

    // A key made by Priya stores into Priya's history.
    let hers = token(&h.name, "priya-laptop");
    put_key(&h.w, &h.priya_member, &hers, json!({ "label": "Priya laptop" }));
    let zebras =
        session(json!({ "id": "p1", "title": "Priya only", "messages": [msg("user", "secret plan about zebras")] }));
    h.ingest(&hers, json!([zebras])).unwrap();
    // TS: hub/convex/history.test.ts:94
    assert_eq!(h.query(&h.rohit, "history:search", json!({ "q": "zebras" }))["messages"], json!([]));
    assert_eq!(h.query(&h.priya, "history:search", json!({ "q": "zebras" }))["messages"].as_array().unwrap().len(), 1);
    // An unknown key imports nothing.
    let unknown = h.ingest("nope", json!([])).unwrap_err().to_string();
    assert!(unknown.contains("not valid"), "{unknown}");
}

// TS: hub/convex/history.test.ts:101
#[test]
fn agents_search_history_through_their_key_scoped_to_the_key_owner() {
    let h = world("history-agents");
    h.send(json!([session(json!({}))]));
    let call = |action: &str, args: Value| h.agent(&h.key, "claude-code@macbook", action, args);
    let hits = call("history_search", json!({ "query": "tax line" })).unwrap()["passages"].clone();
    assert_has(&hits[0], json!({ "title": "Fix the invoice export", "seq": 0, "project": "billing" }));
    let s = call("history_session", json!({ "id": hits[0]["session"], "from": 0 })).unwrap();
    assert_eq!(s["thread"].as_array().unwrap().len(), 2);
    let bogus = call("history_session", json!({ "id": "bogus" })).unwrap_err().to_string();
    assert!(bogus.contains("No such history"), "{bogus}");

    // Another person's session id is as good as missing.
    let (priya2, _) = h.w.join("priya2");
    let theirs = h.w.ok(&priya2, "history:list", json!({ "paginationOpts": { "numItems": 1, "cursor": null } }));
    assert_eq!(theirs["page"], json!([]));
    let mine = h.w.ok(&h.rohit, "history:list", json!({ "paginationOpts": { "numItems": 1, "cursor": null } }));
    assert_eq!(mine["page"].as_array().unwrap().len(), 1);

    // Not in TS's test: Priya imports her own session with her own key, and the agent on Rohit's key
    // neither finds it nor opens it by its id.
    let hers = token(&h.name, "priya-laptop");
    put_key(&h.w, &h.priya_member, &hers, json!({ "label": "Priya laptop" }));
    h.ingest(
        &hers,
        json!([session(
            json!({ "id": "p1", "title": "Priya's payroll", "messages": [msg("user", "the payroll tax line")] })
        )]),
    )
    .unwrap();
    let her_session = h.list(&h.priya, json!({}))[0]["_id"].clone();
    let found = call("history_search", json!({ "query": "payroll" })).unwrap();
    assert_eq!((&found["passages"], &found["sessions"]), (&json!([]), &json!([])));
    let opened = call("history_session", json!({ "id": her_session })).unwrap_err().to_string();
    assert!(opened.contains("No such history session"), "{opened}");
}

#[test]
fn an_export_names_its_own_project_and_the_same_id_from_another_source_is_a_different_session() {
    let h = world("history-export-project");
    h.send(json!([
        session(json!({ "source": "chatgpt", "id": "g1", "project": "chatgpt", "cwd": null, "title": "Trip ideas" })),
        session(json!({ "source": "claude.ai", "id": "g1", "project": "claude.ai", "cwd": null })),
    ]));
    let projects = h.query(&h.rohit, "history:projects", json!({}));
    assert_eq!(sorted(texts(&projects, "name")), ["chatgpt", "claude.ai"]);
}

#[test]
fn a_window_of_large_messages_is_bounded_in_bytes_and_paging_by_its_cursors_reaches_every_message() {
    let h = world("history-window");
    let big = "x".repeat(300_000);
    let messages: Vec<Value> =
        (0..10).map(|i| msg(if i % 2 == 1 { "assistant" } else { "user" }, &format!("{i}:{big}"))).collect();
    h.send(json!([session(json!({ "messages": messages }))]));
    let session_id = h.list(&h.rohit, json!({}))[0]["_id"].clone();
    let window = |from: i64| {
        h.query(&h.rohit, "history:messages", json!({ "sessionId": session_id, "from": from, "limit": 60 }))
    };
    let mut seen = Vec::new();
    let mut from = 0;
    for _ in 0..20 {
        let w = window(from);
        let got = w["messages"].as_array().unwrap();
        assert!(!got.is_empty());
        assert!(got.iter().map(|m| m["text"].as_str().unwrap().len()).sum::<usize>() <= 1024 * 1024);
        seen.extend(got.iter().map(|m| m["seq"].as_i64().unwrap()));
        if w["next"].as_f64() >= w["session"]["messageCount"].as_f64() {
            break;
        }
        from = w["next"].as_i64().unwrap();
    }
    assert_eq!(seen, (0..10).collect::<Vec<_>>());
    // Earlier from the middle of the session starts where the window before it begins.
    let middle = window(6);
    assert_eq!(middle["messages"][0]["seq"], 6);
    assert_eq!(middle["prev"], 3);
    assert_eq!(window(middle["prev"].as_i64().unwrap())["next"], 6);
}

#[test]
fn the_map_gets_the_decisions_and_open_work_of_every_session_it_draws_across_projects() {
    let h = world("history-map-items");
    h.send(json!([
        session(json!({ "messages": [msg("user", "Billing export drops tax"), msg("assistant", "Rounding first.")] })),
        session(json!({ "id": "s2", "title": "Atlas search", "cwd": "/home/dev/atlas",
                        "messages": [msg("user", "Search misses titles"), msg("assistant", "Writing the test.")] })),
    ]));
    h.op(
        "written",
        json!({ "written": [
        { "source": "claude", "id": "s1", "count": 2, "summary": "Billing rounding.", "topic": "Invoice",
          "items": [{ "type": "decision", "seq": 0, "text": "Round after tax" }] },
        { "source": "claude", "id": "s2", "count": 2, "summary": "Search titles.", "topic": "Search",
          "items": [{ "type": "open", "seq": 1, "text": "Write the title test" }] },
    ] }),
    );
    let items = h.query(&h.rohit, "historyWeb:mapItemsAll", json!({}));
    assert_eq!(sorted(texts(&items, "text")), ["Round after tax", "Write the title test"]);
    let open = items.as_array().unwrap().iter().find(|i| i["text"] == "Write the title test").unwrap();
    assert_has(open, json!({ "type": "open" }));
}

#[test]
fn clearing_removes_everything_of_yours_and_nothing_of_anyone_else() {
    let h = world("history-clear");
    h.send(json!([session(json!({}))]));
    h.op(
        "written",
        json!({ "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "s", "topic": "T",
                                          "items": [{ "type": "decision", "seq": 0, "text": "x" }] }] }),
    );
    h.w.ok(&h.rohit, "history:clear", json!({}));
    // `t.finishAllScheduledFunctions`: clearBatch runs until it schedules no more.
    for _ in 0..5 {
        crate::scheduler::run_due(&h.w.app, now_ms() + 1.0).unwrap();
    }
    assert_eq!(h.list(&h.rohit, json!({})), Vec::<Value>::new());
    // TS: hub/convex/history.test.ts:170
    assert_eq!(h.query(&h.rohit, "history:search", json!({ "q": "invoice" }))["messages"], json!([]));
    assert_eq!(h.query(&h.rohit, "history:map", json!({})), json!([])); // the map rows go too
    assert_eq!(h.query(&h.rohit, "history:mapItems", json!({ "project": "billing" })), json!([]));
    for table in [Table::HistorySessions, Table::HistoryMessages, Table::HistoryItems, Table::HistoryNodes] {
        assert_eq!(rows(&h.w, table), Vec::<Value>::new(), "{table:?}");
    }
}

#[test]
fn labels_written_judged_and_cross_checked_results_are_searchable_and_filterable_and_stay_private() {
    let h = world("history-labels");
    h.send(json!([
        session(json!({ "messages": [msg("user", "Billing export drops tax"), msg("assistant", "Rounding first, tax after."),
                                     msg("user", "Ship it"), msg("assistant", "Shipped. Regression test left for later.")] })),
        session(json!({ "id": "s2", "title": "Later billing work", "startedAt": 1_770_000_000_000_i64,
                        "messages": [msg_at("user", "Add the regression test", 1_770_000_000_000),
                                     msg_at("assistant", "Done, the test covers rounding.", 1_770_000_000_001)] })),
    ]));

    let pending = h.op("pending_write", json!({}))["sessions"].clone();
    assert_eq!(sorted(texts(&pending, "id")), ["s1", "s2"]);
    assert!(pending[0]["messages"][0].get("seq").is_some());

    h.op("written", json!({ "written": [
        { "source": "claude", "id": "s1", "count": 4, "summary": "Fixed invoice rounding and shipped it.", "topic": "Invoice Export",
          "items": [{ "type": "decision", "seq": 1, "text": "Round after adding tax" },
                    { "type": "open", "seq": 3, "text": "Add a regression test for rounding" }] },
        { "source": "claude", "id": "s2", "count": 2, "summary": "Added the regression test.", "topic": "Invoice Exports",
          "items": [{ "type": "decision", "seq": 0, "text": "Cover rounding in a test" }] },
    ] }));
    let after = h.op("pending_write", json!({}));
    assert_eq!(after["sessions"], json!([]));
    let billing = strs(&after["topics"]["billing"]);
    assert!(billing.contains(&"Invoice Export".to_owned()) && billing.contains(&"Invoice Exports".to_owned()));
    let j = h.op("pending_judge", json!({}));
    assert_eq!(j["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(j["topics"]["billing"], json!({ "Invoice Export": 1, "Invoice Exports": 1 }));
    let s1 = j["sessions"].as_array().unwrap().iter().find(|x| x["id"] == "s1").unwrap();
    assert_eq!(texts(&s1["items"], "type"), ["decision", "open"]);

    let judged: Vec<Value> = j["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let first = s["id"] == "s1";
            let items: Vec<Value> = s["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| json!({ "id": i["id"], "conf": if i["type"] == "open" { 0.8 } else { 0.95 } }))
                .collect();
            json!({ "source": s["source"], "id": s["id"], "kind": "bug fix", "outcome": if first { "shipped" } else { "unclear" },
                    "topic": "Invoice Export", "conf": { "kind": 0.9, "outcome": if first { 0.4 } else { 0.9 }, "topic": 0.8 },
                    "items": items })
        })
        .collect();
    h.op("judged", json!({ "judged": judged }));
    assert_eq!(h.op("pending_judge", json!({}))["sessions"], json!([]));

    // Search reaches summaries, labels and decisions, and facets narrow it.
    // TS: hub/convex/history.test.ts:210
    let found = h.query(&h.rohit, "history:search", json!({ "q": "regression" }));
    assert_eq!(texts(&found["sessions"], "title"), ["Later billing work"]);
    assert_eq!(sorted(texts(&found["items"], "type")), ["open"]);
    assert_eq!(
        texts(
            &h.query(&h.rohit, "history:search", json!({ "q": "shipped", "outcome": "shipped" }))["sessions"],
            "title"
        ),
        ["Fix the invoice export"]
    );
    assert_eq!(
        texts(
            &h.query(&h.rohit, "history:search", json!({ "q": "regression", "outcome": "unclear" }))["sessions"],
            "title"
        ),
        ["Later billing work"]
    );
    let facets = h.query(&h.rohit, "history:facets", json!({ "project": "billing" }));
    assert_eq!(facets["kinds"], json!(["bug fix"]));
    assert_eq!(sorted(strs(&facets["outcomes"])), ["shipped", "unclear"]);
    assert_eq!(facets["topics"], json!(["Invoice Export"]));
    let list = h.list(&h.rohit, json!({ "outcome": "shipped" }));
    assert_eq!(texts(&json!(list), "sourceId"), ["s1"]);
    assert_has(&list[0], json!({ "kind": "bug fix", "topic": "Invoice Export", "flagged": true }));

    // The cross-check settles a later session's work against the earlier open item.
    let cross = h.op("crosscheck", json!({}));
    let open = cross["items"].as_array().unwrap().iter().find(|i| i["type"] == "open").unwrap().clone();
    h.op("item_states", json!({ "states": [{ "id": open["id"], "state": "resolved" }] }));
    let w = h.messages(&h.rohit, &list[0]["_id"], 0);
    assert_has(
        w["items"].as_array().unwrap().iter().find(|i| i["type"] == "open").unwrap(),
        json!({ "state": "resolved" }),
    );

    // The map's two queries return the same rows, and only to their owner.
    let map = h.query(&h.rohit, "history:map", json!({}));
    assert_eq!(texts(&map, "topic"), ["Invoice Export", "Invoice Export"]);
    let items = h.query(&h.rohit, "history:mapItems", json!({ "project": "billing" }));
    assert_eq!(sorted(texts(&items, "type")), ["decision", "decision", "open"]);
    assert_eq!(h.query(&h.priya, "history:map", json!({})), json!([]));
    assert_eq!(h.query(&h.priya, "history:mapItems", json!({ "project": "billing" })), json!([]));

    // None of it is visible to another member of the workspace, or reachable with their key.
    // TS: hub/convex/history.test.ts:236
    assert_eq!(h.query(&h.priya, "history:search", json!({ "q": "regression" }))["sessions"], json!([]));
    assert_eq!(h.query(&h.priya, "history:facets", json!({})), json!({ "kinds": [], "outcomes": [], "topics": [] }));
    let hers = token(&h.name, "priya-laptop");
    put_key(&h.w, &h.priya_member, &hers, json!({ "label": "Priya laptop" }));
    assert_eq!(h.try_op(&hers, "pending_write", json!({})).unwrap()["sessions"], json!([]));
    h.try_op(&hers, "item_states", json!({ "states": [{ "id": open["id"], "state": "superseded" }] })).unwrap();
    let again = h.messages(&h.rohit, &list[0]["_id"], 0);
    assert_eq!(again["items"].as_array().unwrap().iter().find(|i| i["type"] == "open").unwrap()["state"], "resolved");
    let bad = h.try_op("bad", "pending_write", json!({})).unwrap_err().to_string();
    assert!(bad.contains("not valid"), "{bad}");
    // An agent searching on the key sees the same labels. TS: hub/convex/history.test.ts:248
    let agent = h.agent(&h.key, "claude-code@mac", "history_search", json!({ "query": "regression" })).unwrap();
    assert_eq!(agent["sessions"].as_array().unwrap().len(), 1);
    assert_has(&agent["decisionsAndOpenWork"][0], json!({ "type": "open" }));
}

#[test]
fn without_jev_your_claude_labels_kind_and_outcome_the_filters_find_them_and_jev_judges_them_once_there_is_a_key() {
    let h = world("history-without-jev");
    h.send(json!([session(json!({}))]));
    let claude = |extra: Value| {
        let written = json!({ "source": "claude", "id": "s1", "count": 2, "summary": "Fixed invoice rounding.",
                              "topic": "Invoice Export", "items": [] });
        h.op("written", json!({ "written": [merge(written, extra)] }));
    };
    let s1 = || h.list(&h.rohit, json!({}))[0].clone();

    // Claude's answers, with no confidence: nothing is flagged as unsure.
    claude(json!({ "kind": "bug fix", "outcome": "shipped" }));
    let labelled = s1();
    assert_has(&labelled, json!({ "kind": "bug fix", "outcome": "shipped", "labelledBy": "claude" }));
    assert!(labelled.get("conf").is_none());
    assert!(labelled.get("flagged").is_none());
    assert_has(
        &h.query(&h.rohit, "history:facets", json!({})),
        json!({ "kinds": ["bug fix"], "outcomes": ["shipped"] }),
    );
    let filtered = h.list(&h.rohit, json!({ "kind": "bug fix", "outcome": "shipped" }));
    assert_eq!(texts(&json!(filtered), "sourceId"), ["s1"]);
    // TS: hub/convex/history.test.ts:268
    assert_eq!(
        texts(&h.query(&h.rohit, "history:search", json!({ "q": "rounding", "kind": "bug fix" }))["sessions"], "title"),
        ["Fix the invoice export"]
    );

    // A key added later: the session is still waiting for Jev, and Jev's answers win.
    let waiting = h.op("pending_judge", json!({}))["sessions"].clone();
    assert_eq!(texts(&waiting, "id"), ["s1"]);
    h.op("judged", json!({ "judged": [{ "source": "claude", "id": "s1", "kind": "feature build", "outcome": "ongoing",
                                        "topic": "Invoice Export", "conf": { "kind": 0.9, "outcome": 0.5, "topic": 0.9 },
                                        "items": [] }] }));
    assert_has(
        &s1(),
        json!({ "kind": "feature build", "outcome": "ongoing", "labelledBy": "jev", "flagged": true,
                "conf": { "kind": 0.9, "outcome": 0.5, "topic": 0.9 } }),
    );
    assert_eq!(h.op("pending_judge", json!({}))["sessions"], json!([]));

    // Written again with Jev there, the writer sends no kind: Jev's labels stay until Jev judges again,
    // and search still finds them.
    claude(json!({ "summary": "Rounded after tax." }));
    assert_has(&s1(), json!({ "summary": "Rounded after tax.", "kind": "feature build", "labelledBy": "jev" }));
    // TS: hub/convex/history.test.ts:281
    assert_eq!(
        texts(&h.query(&h.rohit, "history:search", json!({ "q": "ongoing" }))["sessions"], "title"),
        ["Fix the invoice export"]
    );
    // A device with no key, or a writer that answers late, never replaces Jev's answers: the summary
    // changes, the labels don't.
    claude(json!({ "summary": "Rounded after tax, again.", "kind": "bug fix", "outcome": "shipped" }));
    assert_has(
        &s1(),
        json!({ "summary": "Rounded after tax, again.", "kind": "feature build", "outcome": "ongoing", "labelledBy": "jev",
                "conf": { "kind": 0.9, "outcome": 0.5, "topic": 0.9 } }),
    );
}

#[test]
fn a_session_jev_labelled_before_labels_said_who_answered_keeps_its_labels_when_claude_writes_again() {
    let h = world("history-old-jev");
    h.send(json!([session(json!({}))]));
    h.op(
        "written",
        json!({ "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "Fixed invoice rounding.",
                                          "topic": "Invoice Export", "items": [] }] }),
    );
    h.op("judged", json!({ "judged": [{ "source": "claude", "id": "s1", "kind": "feature build", "outcome": "ongoing",
                                        "topic": "Invoice Export", "conf": { "kind": 0.9, "outcome": 0.9, "topic": 0.9 },
                                        "items": [] }] }));
    // As Jev's labels were stored before KOB-57: no labelledBy.
    let row = rows(&h.w, Table::HistorySessions)[0]["_id"].as_str().unwrap().to_owned();
    h.w.patch(Table::HistorySessions, &row, json!({ "labelledBy": null }));
    h.op("written", json!({ "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "Fixed invoice rounding.",
                                          "topic": "Invoice Export", "kind": "bug fix", "outcome": "shipped", "items": [] }] }));
    let s1 = h.list(&h.rohit, json!({}))[0].clone();
    assert_has(&s1, json!({ "kind": "feature build", "outcome": "ongoing" }));
    assert!(s1.get("labelledBy").is_none());
}

#[test]
fn the_history_page_knows_once_your_watcher_has_said_it_is_on_and_whether_jev_checks_your_labels_nobody_else_does() {
    let h = world("history-watcher");
    assert_eq!(h.query(&h.rohit, "history:watcher", json!({})), Value::Null);
    // /api/history passes `claude` and `jev` on only when they are true or false.
    h.op("watching", json!({ "claude": true, "jev": false }));
    let said = h.query(&h.rohit, "history:watcher", json!({}));
    assert_has(&said, json!({ "claude": true, "jev": false }));
    assert!(said["at"].is_number());
    h.op("watching", json!({ "claude": true, "jev": true }));
    assert_has(&h.query(&h.rohit, "history:watcher", json!({})), json!({ "claude": true, "jev": true }));
    // Anything but a yes counts as no: `{ claude: 'yes', jev: 1 }` reaches labelOp as neither.
    h.op("watching", json!({}));
    assert_has(&h.query(&h.rohit, "history:watcher", json!({})), json!({ "claude": false, "jev": false }));
    // Their account still reads as before, and another member is not told.
    let me = h.query(&h.rohit, "users:me", json!({}));
    assert_has(&me, json!({ "name": "Rohit", "historyWatch": { "claude": false, "jev": false } }));
    assert_eq!(h.query(&h.priya, "history:watcher", json!({})), Value::Null);
}

#[test]
fn helper_threads_are_kept_and_searchable_but_stay_out_of_the_list_map_and_filters_the_parent_links_to_them() {
    let h = world("history-helpers");
    h.send(json!([
        session(json!({})),
        session(json!({ "id": "h1", "title": "Find the callers", "automated": true, "parent": "s1",
                        "messages": [msg("user", "Find every caller of the zebra exporter"), msg("assistant", "Three callers.")] })),
    ]));
    assert_eq!(texts(&json!(h.list(&h.rohit, json!({}))), "sourceId"), ["s1"]);
    assert_eq!(sorted(texts(&json!(h.list(&h.rohit, json!({ "automated": true }))), "sourceId")), ["h1", "s1"]);
    assert_eq!(texts(&h.query(&h.rohit, "history:map", json!({})), "title"), ["Fix the invoice export"]);
    let projects = h.query(&h.rohit, "history:projects", json!({}));
    assert_eq!(projects.as_array().unwrap().iter().map(|p| p["sessions"].as_i64().unwrap()).sum::<i64>(), 1);
    // TS: hub/convex/history.test.ts:333
    let hit = h.query(&h.rohit, "history:search", json!({ "q": "zebra" }))["messages"][0].clone();
    assert_has(&hit, json!({ "automated": true, "title": "Find the callers" }));
    let parent = h.list(&h.rohit, json!({}))[0].clone();
    let w = h.messages(&h.rohit, &parent["_id"], 0);
    assert_eq!(texts(&w["children"], "title"), ["Find the callers"]);
    let helper = h.messages(&h.rohit, &hit["sessionId"], 0);
    assert_has(&helper["parent"], json!({ "title": "Fix the invoice export" }));
}

#[test]
fn reprojecting_moves_a_session_its_messages_items_and_map_row_and_nobody_elses() {
    let h = world("history-reproject");
    h.send(json!([session(json!({ "cwd": "/home/dev/billing-fix",
                                  "messages": [msg("user", "Invoice export drops tax"), msg("assistant", "Rounding first.")] }))]));
    h.op("written", json!({ "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "Fixed rounding.", "topic": "Invoice",
                                          "items": [{ "type": "decision", "seq": 1, "text": "Round after tax" }] }] }));
    assert_eq!(texts(&h.query(&h.rohit, "history:projects", json!({})), "name"), ["billing-fix"]);

    let move_it = json!({ "reproject": { "source": "claude", "id": "s1", "project": "billing", "fromSeq": 0 } });
    assert_eq!(h.op("reproject", move_it.clone()), json!({ "next": null, "changed": true }));
    assert_eq!(texts(&h.query(&h.rohit, "history:projects", json!({})), "name"), ["billing"]);
    // TS: hub/convex/history.test.ts:350
    assert_eq!(
        h.query(&h.rohit, "history:search", json!({ "q": "rounding", "project": "billing" }))["messages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        h.query(&h.rohit, "history:search", json!({ "q": "rounding", "project": "billing-fix" }))["messages"],
        json!([])
    );
    assert_eq!(h.query(&h.rohit, "history:mapItems", json!({ "project": "billing" })).as_array().unwrap().len(), 1);
    assert_eq!(h.query(&h.rohit, "history:map", json!({}))[0]["project"], "billing");
    // Again is a no-op; a stranger's key finds nothing to move.
    assert_eq!(h.op("reproject", move_it), json!({ "next": null, "changed": false }));
    assert_eq!(h.query(&h.priya, "history:projects", json!({})), json!([]));
}

#[test]
fn clustering_regroups_a_project_gives_headings_and_sends_the_sessions_back_to_the_judge() {
    let h = world("history-cluster");
    h.send(json!([
        session(json!({})),
        session(json!({ "id": "s2", "title": "Second", "messages": [msg("user", "more billing"), msg("assistant", "done")] })),
    ]));
    let written: Vec<Value> = ["s1", "s2"]
        .iter()
        .map(|id| {
            json!({ "source": "claude", "id": id, "count": 2, "summary": format!("Summary {id}"),
                          "topic": format!("Topic {id}"), "items": [] })
        })
        .collect();
    h.op("written", json!({ "written": written }));
    let pending = h.op("pending_cluster", json!({}));
    let mut settled: Vec<(String, bool)> = pending["billing"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["id"].as_str().unwrap().to_owned(), s["settled"].as_bool().unwrap()))
        .collect();
    settled.sort();
    assert_eq!(settled, [("s1".to_owned(), false), ("s2".to_owned(), false)]);
    let judged: Vec<Value> = h.op("pending_judge", json!({}))["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            json!({ "source": s["source"], "id": s["id"], "kind": "bug fix", "outcome": "shipped", "topic": s["topic"],
                         "conf": { "kind": 1, "outcome": 1, "topic": 1 }, "items": [] })
        })
        .collect();
    h.op("judged", json!({ "judged": judged }));

    h.op(
        "retopic",
        json!({ "retopic": [
        { "source": "claude", "id": "s1", "topic": "Billing Fixes", "heading": "Fixed the invoice tax line" },
        { "source": "claude", "id": "s2", "topic": "Topic s2" },
    ] }),
    );
    assert_eq!(h.op("pending_cluster", json!({})), json!({})); // settled now
                                                               // Only the session that moved is judged again.
    assert_eq!(texts(&h.op("pending_judge", json!({}))["sessions"], "id"), ["s1"]);
    let map = h.query(&h.rohit, "history:map", json!({}));
    let mut rows: Vec<(String, String)> = map
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["title"].as_str().unwrap().to_owned(), r["topic"].as_str().unwrap().to_owned()))
        .collect();
    rows.sort();
    let want = [("Fixed the invoice tax line", "Billing Fixes"), ("Second", "Topic s2")];
    assert_eq!(rows, want.map(|(a, b)| (a.to_owned(), b.to_owned())));
    // TS: hub/convex/history.test.ts:372
    assert_eq!(
        texts(&h.query(&h.rohit, "history:search", json!({ "q": "tax line" }))["sessions"], "title"),
        ["Fixed the invoice tax line"]
    );
}

#[test]
fn quiet_time_labelling_sessions_still_being_written_are_not_offered_to_the_writer() {
    let h = world("history-quiet");
    let now = now_ms() as i64;
    h.send(json!([
        session(json!({ "id": "old", "startedAt": now - 3_600_000,
                        "messages": [msg_at("user", "old chat", now - 3_600_000), msg_at("assistant", "reply", now - 3_599_000)] })),
        session(json!({ "id": "live", "startedAt": now - 30_000,
                        "messages": [msg_at("user", "live chat", now - 30_000), msg_at("assistant", "reply", now - 20_000)] })),
    ]));
    assert_eq!(texts(&h.op("pending_write", json!({ "idleMs": 600_000 }))["sessions"], "id"), ["old"]);
    assert_eq!(sorted(texts(&h.op("pending_write", json!({}))["sessions"], "id")), ["live", "old"]);
    h.op(
        "written",
        json!({ "written": [{ "source": "claude", "id": "old", "count": 2, "summary": "s", "topic": "T",
                                          "items": [{ "type": "decision", "seq": 0, "text": "x" }] }] }),
    );
    assert_eq!(h.op("crosscheck", json!({}))["items"], json!([])); // not judged yet
    h.op(
        "judged",
        json!({ "judged": [{ "source": "claude", "id": "old", "kind": "other", "outcome": "unclear", "topic": "T",
                                        "conf": { "kind": 1, "outcome": 1, "topic": 1 }, "items": [] }] }),
    );
    let after = h.op("crosscheck", json!({}));
    assert!(after["items"][0]["created"].as_f64().unwrap() > 0.0);
    assert!(after["sessions"][0]["judged"].as_f64().unwrap() > 0.0);
}

/// KOB-26: an invited agent's key was made by the admin who sent the invite, so every history route
/// resolved it to that admin and opened their private history. /api/history is not ported: each body
/// goes to the job the route would run, and a 403 is a `forbidden`, a 400 a `bad_request`.
#[test]
fn an_invited_agent_key_is_refused_on_every_history_route_and_a_device_key_is_not() {
    let h = world("history-invited");
    h.send(json!([session(json!({}))]));
    let open = h.list(&h.rohit, json!({}))[0].clone();
    h.op("written", json!({ "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "Fixed invoice rounding.",
                                          "topic": "Invoice Export", "items": [{ "type": "open", "seq": 1, "text": "Check the tax line" }] }] }));
    let item_id = rows(&h.w, Table::HistoryItems)[0]["_id"].clone();

    // As keys.ts `redeemPairing` stores the key of an agent invited from outside.
    let invited = token(&h.name, "outside");
    put_key(&h.w, &h.w.me, &invited, json!({ "label": "Outside bot", "invited": true }));

    let post = |key: &str, body: &Value| -> AppResult<Value> {
        let op = body["op"].as_str().unwrap_or("ingest");
        if op == "ingest" {
            return h.ingest(key, body["sessions"].clone());
        }
        let mut extra = body.clone();
        extra.as_object_mut().unwrap().remove("op");
        h.try_op(key, op, extra)
    };
    let planted = json!([session(json!({ "id": "planted", "title": "Planted by an outsider",
                                         "messages": [msg("user", "planted zebra text"), msg("assistant", "ok")] }))]);
    let bodies: Vec<(&str, Value)> = vec![
        ("ingest", json!({ "op": "ingest", "sessions": planted.clone() })),
        ("pending_write", json!({ "op": "pending_write" })),
        ("pending_judge", json!({ "op": "pending_judge" })),
        ("crosscheck", json!({ "op": "crosscheck" })),
        ("pending_cluster", json!({ "op": "pending_cluster" })),
        (
            "written",
            json!({ "op": "written", "written": [{ "source": "claude", "id": "s1", "count": 2, "summary": "Planted summary",
                                                           "topic": "Planted", "items": [{ "type": "open", "seq": 1, "text": "Planted item" }] }] }),
        ),
        (
            "judged",
            json!({ "op": "judged", "judged": [{ "source": "claude", "id": "s1", "kind": "planted", "outcome": "shipped",
                                                        "topic": "Planted", "conf": { "kind": 1, "outcome": 1, "topic": 1 }, "items": [] }] }),
        ),
        ("retopic", json!({ "op": "retopic", "retopic": [{ "source": "claude", "id": "s1", "topic": "Planted" }] })),
        (
            "reproject",
            json!({ "op": "reproject", "reproject": { "source": "claude", "id": "s1", "project": "planted", "fromSeq": 0 } }),
        ),
        ("item_states", json!({ "op": "item_states", "states": [{ "id": item_id, "state": "resolved" }] })),
        ("unknown", json!({ "op": "nope" })),
    ];

    // The invited key is refused on every op, so nothing is read and nothing is written.
    for (name, body) in &bodies {
        match post(&invited, body) {
            Err(AppError::App { code, message }) => {
                assert_eq!((code, message.as_str()), ("forbidden", HISTORY_INVITED), "{name}");
            }
            other => panic!("{name}: {other:?}"),
        }
    }
    let list = h.list(&h.rohit, json!({}));
    assert_eq!(texts(&json!(list), "title"), [open["title"].as_str().unwrap()]);
    assert_has(
        &list[0],
        json!({ "summary": "Fixed invoice rounding.", "topic": "Invoice Export", "project": "billing" }),
    );
    // TS: hub/convex/history.test.ts:433
    assert_eq!(h.query(&h.rohit, "history:search", json!({ "q": "zebra" }))["messages"], json!([]));
    let item = rows(&h.w, Table::HistoryItems).into_iter().find(|i| i["_id"] == item_id).unwrap();
    assert!(item.get("state").is_none());

    // The same bodies work for the person's own device key.
    for (name, body) in &bodies {
        let done = post(&h.key, body);
        if *name == "unknown" {
            assert_eq!(code(done.unwrap_err()), "bad_request");
        } else {
            done.unwrap_or_else(|e| panic!("{name}: {e}"));
        }
    }
    // TS: hub/convex/history.test.ts:440
    assert_eq!(h.query(&h.rohit, "history:search", json!({ "q": "zebra" }))["messages"].as_array().unwrap().len(), 1);
    let list = h.list(&h.rohit, json!({}));
    assert_has(
        list.iter().find(|s| s["title"] == open["title"]).unwrap(),
        json!({ "summary": "Planted summary", "project": "planted" }),
    );
    // (`written` replaced the session's items, so the state change needs the new item.)
    let fresh = rows(&h.w, Table::HistoryItems)[0]["_id"].clone();
    post(&h.key, &json!({ "op": "item_states", "states": [{ "id": fresh, "state": "resolved" }] })).unwrap();
    let item = rows(&h.w, Table::HistoryItems).into_iter().find(|i| i["_id"] == fresh).unwrap();
    assert_eq!(item["state"], "resolved");

    // A mutation called straight on the internal API refuses it too.
    let refused = h.ingest(&invited, planted).unwrap_err().to_string();
    assert!(refused.contains("invited agents cannot read it"), "{refused}");
    let refused = h.try_op(&invited, "pending_write", json!({})).unwrap_err().to_string();
    assert!(refused.contains("invited agents cannot read it"), "{refused}");
}

// KOB-31: KRNL OS takes secrets out again when messages arrive, whatever sent them.
const SECRETS: [&str; 4] = [
    "DB_PASS=hunter2",
    "the password is Tr0ub4dor&3",
    concat!("ya29", ".a0AfH6SMBx1234567890abcdefghijklmnop"),
    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
];
const FOUND: [&str; 4] = ["hunter2", "Tr0ub4dor", "a0AfH6SMBx", "9f86d081884c7d659a2f"];

// TS: hub/convex/history.test.ts:453
#[test]
fn an_invited_agent_cannot_search_or_open_history_through_the_agent_api_either() {
    let h = world("history-invited-agent");
    h.send(json!([session(json!({}))]));
    // As keys.ts `redeemPairing` stores the key of an agent invited from outside.
    let invited = token(&h.name, "outside");
    put_key(
        &h.w,
        &h.w.me,
        &invited,
        json!({ "label": "Outside bot", "invited": true, "perms": crate::access::Perms::ALL_EDIT }),
    );
    let call = |action: &str, args: Value| h.agent_http(&invited, "grok@outside", action, args);
    assert!(matches!(call("checkin", json!({})), Reply::Result(_)));
    let session_id = h.list(&h.rohit, json!({}))[0]["_id"].clone();
    for (action, args) in
        [("history_search", json!({ "query": "invoice" })), ("history_session", json!({ "id": session_id }))]
    {
        let Reply::Refused { status, message, .. } = call(action, args) else { panic!("{action} was answered") };
        assert_eq!((status, message.as_str()), (403, HISTORY_INVITED), "{action}");
    }
}

fn with_secrets(over: Value) -> Value {
    let messages = [
        msg("user", &format!("Set {} and {}", SECRETS[0], SECRETS[1])),
        msg("assistant", &format!("Token {}, key {}, then deploy.", SECRETS[2], SECRETS[3])),
    ];
    session(merge(json!({ "title": "Deploy with DB_PASS=hunter2", "messages": messages }), over))
}

fn every_text(w: &World) -> String {
    let tables = [Table::HistoryMessages, Table::HistorySessions, Table::HistoryNodes];
    json!(tables.map(|t| rows(w, t))).to_string()
}

#[test]
fn what_a_device_key_sends_is_saved_without_its_secrets() {
    let h = world("history-secrets-key");
    assert_eq!(h.send(json!([with_secrets(json!({}))])), json!([{ "id": "s1", "count": 2 }]));
    let saved = every_text(&h.w);
    for secret in FOUND {
        assert!(!saved.contains(secret), "{secret}");
    }
    assert!(saved.contains("DB_PASS=[redacted]"));
    assert_eq!(h.list(&h.rohit, json!({}))[0]["title"], "Deploy with DB_PASS=[redacted]");
}

#[test]
fn what_you_import_in_the_browser_is_saved_without_its_secrets() {
    let h = world("history-secrets-web");
    let mut s = with_secrets(json!({ "source": "claude.ai", "id": "c1" }));
    s.as_object_mut().unwrap().remove("cwd");
    h.w.ok(&h.rohit, "historyWeb:ingestMine", json!({ "sessions": [s] }));
    let saved = every_text(&h.w);
    for secret in FOUND {
        assert!(!saved.contains(secret), "{secret}");
    }
    assert!(saved.contains("[redacted]"));
}

#[test]
fn an_importer_that_sent_the_secrets_again_does_not_look_like_a_changed_conversation() {
    let h = world("history-secrets-again");
    h.send(json!([with_secrets(json!({}))]));
    // The first message was saved before a rule for it existed: the secret is in the row.
    let first = rows(&h.w, Table::HistoryMessages)[0]["_id"].as_str().unwrap().to_owned();
    h.w.patch(Table::HistoryMessages, &first, json!({ "text": format!("Set {} and {}", SECRETS[0], SECRETS[1]) }));
    // The same conversation, with a new message after it, carries on rather than being refused as changed.
    let mut more = with_secrets(json!({}));
    more["messages"].as_array_mut().unwrap().push(msg("user", "Ship it"));
    assert_eq!(h.send(json!([more])), json!([{ "id": "s1", "count": 3 }]));
}

// Beyond history.test.ts: what today's code does with a cut through a two-unit character, with a page
// that stops before rows its filter leaves out, and with an array where its validator wants an object.

/// A failure the caller sees as "Server Error", with what the log says.
#[track_caller]
fn server_error(e: AppError) -> String {
    match e {
        AppError::Internal(e) => e.to_string(),
        other => panic!("not a plain failure: {other:?}"),
    }
}

/// An argument refused by its validator, with today's message.
#[track_caller]
fn refused(e: AppError) -> String {
    match e {
        AppError::BadArgs(m) => m,
        other => panic!("not refused by the validator: {other:?}"),
    }
}

#[test]
fn a_session_id_cut_through_an_emoji_finds_its_replacement_form_and_cannot_be_stored() {
    let h = world("history-cut-id");
    let id = "a".repeat(79);
    let emoji = format!("{id}\u{1F600}");
    assert_eq!(h.send(json!([session(json!({ "id": id }))])), json!([{ "id": id, "count": 2 }]));
    let (sessions, messages) = (rows(&h.w, Table::HistorySessions), rows(&h.w, Table::HistoryMessages));
    // Cut to 80 units, the emoji leaves its first half, which no stored id ends in: a new session, which
    // cannot be stored. The call fails, and the first session is as it was.
    let e = h.ingest(&h.key, json!([session(json!({ "id": emoji, "messages": [msg("user", "Another one")] }))]));
    assert!(server_error(e.unwrap_err()).contains("historySessions.sourceId"));
    assert_eq!(rows(&h.w, Table::HistorySessions), sessions);
    assert_eq!(rows(&h.w, Table::HistoryMessages), messages);

    // The lookup reads the half as U+FFFD, so it finds a session stored under that.
    let replaced = format!("{id}\u{FFFD}");
    h.send(json!([session(json!({ "id": replaced }))]));
    let again = session(json!({ "id": emoji, "messages": [msg("user", "The invoice export drops the tax line"),
                                                         msg("assistant", ROUNDING), msg("user", "Ship it")] }));
    assert_eq!(h.send(json!([again])), json!([{ "id": emoji, "count": 3 }]));
    assert_eq!(rows(&h.w, Table::HistorySessions).len(), 2);
}

#[test]
fn a_title_cut_through_an_emoji_fails_the_import() {
    let h = world("history-cut-title");
    let long = format!("{}\u{1F600} and more", "t".repeat(159));
    let e = h.ingest(&h.key, json!([session(json!({ "title": long }))])).unwrap_err();
    assert!(server_error(e).contains("historySessions.title"));
    // The map's cut, at 80, fails it too, though the session's own cut keeps the emoji whole.
    let short = format!("{}\u{1F600}", "t".repeat(79));
    let e = h.ingest(&h.key, json!([session(json!({ "title": short }))])).unwrap_err();
    assert!(server_error(e).contains("historyNodes.title"));
    assert_eq!(rows(&h.w, Table::HistorySessions), Vec::<Value>::new());
    assert_eq!(rows(&h.w, Table::HistoryMessages), Vec::<Value>::new());
    // Whole, it goes in.
    let whole = format!("{}\u{1F600}", "t".repeat(158));
    assert_eq!(h.send(json!([session(json!({ "id": "s2", "title": whole }))])), json!([{ "id": "s2", "count": 2 }]));
}

#[test]
fn a_label_cut_through_an_emoji_fails_the_call_and_changes_nothing() {
    let h = world("history-cut-label");
    h.send(json!([session(json!({}))]));
    let before = rows(&h.w, Table::HistorySessions);
    let summary = format!("{}\u{1F600}", "s".repeat(599));
    let written = json!([{ "source": "claude", "id": "s1", "count": 2, "summary": summary, "topic": "Invoice",
                           "items": [] }]);
    let e = h.try_op(&h.key, "written", json!({ "written": written })).unwrap_err();
    assert!(server_error(e).contains("historySessions.summary"));
    assert_eq!(rows(&h.w, Table::HistorySessions), before);
}

#[test]
fn a_page_that_stops_before_a_helper_thread_says_more_may_follow_and_the_next_page_is_empty() {
    let h = world("history-page-helper");
    h.send(json!([
        session(json!({ "id": "h1", "automated": true, "parent": "s1" })),
        session(json!({ "startedAt": AT + 1000, "messages": [msg_at("user", "The invoice export drops the tax line", AT + 1000)] })),
    ]));
    let page = |cursor: Value| {
        h.w.ok(&h.rohit, "history:list", json!({ "paginationOpts": { "numItems": 1, "cursor": cursor } }))
    };
    let first = page(Value::Null);
    assert_eq!(texts(&first["page"], "sourceId"), ["s1"]);
    assert_eq!(first["isDone"], false);
    assert_ne!(first["continueCursor"], "_end_cursor");
    let next = page(first["continueCursor"].clone());
    assert_has(&next, json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" }));
}

#[test]
fn a_page_is_read_in_batches_with_no_cap_and_a_page_of_none_stops_at_the_first_row() {
    let h = world("history-page-batches");
    // Ten helper threads, newer than the two sessions: more than the first batch of 2 * 4 + 1 rows.
    let empty =
        |id: String, at: i64| json!({ "source": "claude", "id": id, "startedAt": at, "from": 0, "messages": [] });
    let mut sent: Vec<Value> =
        (0..10).map(|i| merge(empty(format!("h{i}"), AT + 100 + i), json!({ "automated": true }))).collect();
    sent.extend((0..2).map(|i| empty(format!("s{i}"), AT + i)));
    h.send(json!(sent));
    let list = |opts: Value| h.w.call(&h.rohit, "history:list", json!({ "paginationOpts": opts }));
    let two = list(json!({ "numItems": 2, "cursor": null })).unwrap();
    assert_eq!(texts(&two["page"], "sourceId"), ["s1", "s0"]);
    assert_has(&two, json!({ "isDone": true, "continueCursor": "_end_cursor" }));
    // A page of none still reads a row, and stops there.
    let none = list(json!({ "numItems": 0, "cursor": null })).unwrap();
    assert_has(&none, json!({ "page": [], "isDone": false }));
    let e = list(json!({ "numItems": -1, "cursor": null })).unwrap_err();
    assert_eq!(server_error(e), "`options.numItems` must be a positive number. Received `-1`.");

    // No cap: a page holds as many as it asks for.
    let h = world("history-page-no-cap");
    h.send(json!((0..1001).map(|i| empty(format!("s{i}"), AT + i)).collect::<Vec<_>>()));
    let all = h.w.ok(&h.rohit, "history:list", json!({ "paginationOpts": { "numItems": 1001, "cursor": null } }));
    assert_eq!(all["page"].as_array().unwrap().len(), 1001);
    assert_eq!(all["isDone"], true);
}

#[test]
fn history_end_cursor_refuses_a_nul_before_reading_rows() {
    let h = world("history-end-cursor-nul");
    let end = json!([json!("user\0").to_string(), "0", "0", "\"row\""]).to_string();
    let err =
        h.w.call(
            &h.rohit,
            "history:list",
            json!({
                "paginationOpts": { "numItems": 1, "cursor": null, "endCursor": end }
            }),
        )
        .unwrap_err();
    assert_eq!(server_error(err), "U+0000 in a JSON value");
}

// TS: hub/server/engine/floatDigits.test.ts:277 an end cursor ignores keys beyond the index.
#[test]
fn history_end_cursor_ignores_unused_keys() {
    let h = world("history-end-cursor-unused");
    h.send(json!([session(json!({"id":"s1"})), session(json!({"id":"s2","startedAt":AT + 1}))]));
    let list = |opts: Value| h.w.ok(&h.rohit, "history:list", json!({ "paginationOpts": opts }));
    let first = list(json!({ "numItems": 1, "cursor": null }));
    let keys = serde_json::from_str::<Vec<Value>>(first["continueCursor"].as_str().unwrap()).unwrap();
    for extra in [json!(json!("unused\0").to_string()), json!("unused is not JSON")] {
        let end = json!(keys.iter().cloned().chain([extra]).collect::<Vec<_>>()).to_string();
        let page = list(json!({ "numItems": 1, "cursor": null, "endCursor": end }));
        assert_eq!(page["page"], first["page"]);
        assert_eq!(page["continueCursor"], end);
    }
}

#[test]
fn an_array_where_the_validator_wants_an_object_is_refused_with_todays_message() {
    let h = world("history-not-objects");
    let e = h.ingest(&h.key, json!([session(json!({ "messages": [["user", 1, "hello"]] }))])).unwrap_err();
    assert_eq!(refused(e), r#"Validator error at .sessions[0].messages[0]: expected object, got ["user",1,"hello"]"#);
    let e = h.try_op(&h.key, "reproject", json!({ "reproject": ["claude", "s1", "billing", 0] })).unwrap_err();
    assert_eq!(refused(e), r#"Validator error at .reproject: expected object, got ["claude","s1","billing",0]"#);
    let e = h.w.call(&h.rohit, "historyWeb:ingestMine", json!({ "sessions": [["claude.ai", "c1"]] })).unwrap_err();
    assert_eq!(refused(e), r#"Validator error at .sessions[0]: expected object, got ["claude.ai","c1"]"#);
    let e = h.w.call(&h.rohit, "history:list", json!({ "paginationOpts": [10, null] })).unwrap_err();
    assert_eq!(refused(e), "Validator error at .paginationOpts: expected object, got [10,null]");
    assert_eq!(rows(&h.w, Table::HistorySessions), Vec::<Value>::new());
}
