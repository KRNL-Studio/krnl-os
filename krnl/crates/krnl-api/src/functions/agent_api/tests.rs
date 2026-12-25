//! hub/convex/agentApi.test.ts, for the actions ported so far (checkin, messages, issues), and the
//! dispatcher in front of them. Rows the core has no function for yet (keys, access changes, inbox
//! entries) are put in the store as today's functions write them, as the TypeScript tests do with
//! `t.run`.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::Arc;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Doc, Store};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;
use crate::access::Perms;
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply};
use crate::functions::{self as f, fields, Run};
use crate::rpc::{ActionCtx, Ctx};
use crate::{App, Identity};

/// The app on a new database, for tests here and in the modules beside this one (agents.rs).
pub(crate) struct World {
    pub(crate) app: Arc<App>,
    pub(crate) _dir: Option<TempDir>,
}

/// A workspace the app's person owns, with their member row.
pub(crate) struct Studio {
    pub(crate) ws: String,
    pub(crate) owner: String,
}

fn perms(chat: &str, issues: &str, docs: &str, boards: &str, agents: &str) -> Value {
    json!({ "chat": chat, "issues": issues, "docs": docs, "boards": boards, "agents": agents })
}

pub(crate) fn sha256(key: &str) -> String {
    hex::encode(Sha256::digest(key.as_bytes()))
}

impl World {
    pub(crate) fn new(name: &str) -> World {
        let dir = test_dir(&format!("krnl-agent-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[5u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
        World { app: Arc::new(App::new(store, me, None)), _dir: Some(dir) }
    }

    pub(crate) fn put(&self, table: Table, v: Value) -> String {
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

    pub(crate) fn patch(&self, table: Table, id: &str, v: Value) {
        self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
    }

    pub(crate) fn first(&self, table: Table, eq: &[(&str, Value)]) -> Option<Doc> {
        self.app.store.read(|r| r.first(table, eq)).unwrap()
    }

    pub(crate) fn id_of(&self, table: Table, eq: &[(&str, Value)]) -> String {
        self.first(table, eq).unwrap()["_id"].as_str().unwrap().to_owned()
    }

    /// A function the UI calls, as the app's own person.
    pub(crate) fn ui(&self, path: &str, args: Value) -> Value {
        self.ui_as(&self.app.identity, path, args).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    /// A UI call by another person, including actions such as runs:start.
    pub(crate) fn ui_as(&self, who: &Identity, path: &str, args: Value) -> AppResult<Value> {
        let ctx = Ctx::new(&self.app, who);
        let run = ["mutation", "query", "action"].into_iter().find_map(|kind| f::find(path, kind)).expect(path);
        match run {
            Run::Mutation(m) => {
                self.app.store.write(|w| m(&ctx, w, args).map_err(anyhow::Error::from)).map_err(crate::rpc::app_error)
            }
            Run::Query(q) => self
                .app
                .store
                .read(|r| q(&ctx, r, args).map(Visible::into_inner).map_err(anyhow::Error::from))
                .map_err(crate::rpc::app_error),
            Run::Action(action) => action(&ActionCtx::new(&self.app, Some(who)), args),
        }
    }

    pub(crate) fn studio(&self, name: &str) -> Studio {
        self.ui("users:ensure", json!({}));
        let ws = self.ui("workspaces:create", json!({ "name": name })).as_str().unwrap().to_owned();
        let owner = self.id_of(Table::Members, &[("workspaceId", json!(ws)), ("role", json!("owner"))]);
        Studio { ws, owner }
    }

    pub(crate) fn project(&self, s: &Studio, name: &str) -> String {
        self.ui("projects:create", json!({ "workspaceId": s.ws, "name": name })).as_str().unwrap().to_owned()
    }

    /// The secret `key` makes for a label.
    pub(crate) fn raw_key(&self, label: &str) -> String {
        format!("atlas_{}", sha256(&format!("{label}{}", self.app.token)))
    }

    /// keys.ts `create`: a device key with every level, as its hash.
    pub(crate) fn key(&self, s: &Studio, label: &str) -> (String, String) {
        let key = self.raw_key(label);
        let id = self.put(
            Table::ApiKeys,
            json!({ "workspaceId": s.ws, "label": label, "tokenHash": sha256(&key), "hint": &key[key.len() - 4..],
                    "perms": Perms::ALL_EDIT, "createdBy": s.owner, "revoked": false }),
        );
        (id, sha256(&key))
    }

    /// A device key made by another person in the workspace.
    fn key_by(&self, s: &Studio, label: &str, member: &str) -> (String, String) {
        let (id, key) = self.key(s, label);
        self.patch(Table::ApiKeys, &id, json!({ "createdBy": member }));
        (id, key)
    }

    /// A person with an account and a workspace membership.
    fn person(&self, s: &Studio, name: &str, role: &str) -> String {
        let token = format!("local|{}", name.to_lowercase());
        let user = self.put(Table::Users, json!({ "tokenIdentifier": token, "name": name }));
        self.put(
            Table::Members,
            json!({ "workspaceId": s.ws, "userId": user, "kind": "human", "name": name, "role": role }),
        )
    }

    /// `internal.agentApi.call` from a current runner. Protocol tests can send exact wire arguments.
    pub(crate) fn call(&self, token_hash: &str, agent: &str, action: &str, mut args: Value) -> AppResult<Value> {
        if let Some(fields) = args.as_object_mut() {
            if matches!(action, "runner_poll" | "run_claim") {
                fields.entry("authorize").or_insert(json!(true));
            }
            if let Some(id) = fields.get("id").and_then(Value::as_str) {
                let needs_nonce = action == "run_claim"
                    || (action == "run_update"
                        && self
                            .app
                            .store
                            .read(|r| r.get(Table::Runs, id))?
                            .is_some_and(|row| row.contains_key("launchState")));
                if needs_nonce {
                    let nonce = format!("test-runner:{id}");
                    fields.entry("nonce").or_insert(json!(nonce));
                }
            }
        }
        self.call_wire(token_hash, agent, action, args)
    }

    pub(crate) fn call_wire(&self, token_hash: &str, agent: &str, action: &str, args: Value) -> AppResult<Value> {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&self.app, &nobody);
        let call = Call { token_hash, agent, action, args: &args, session: None };
        self.app
            .store
            .write(|w| handle_call(&ctx, w, &call, || Ok(())).map(Visible::into_inner).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)
    }

    pub(crate) fn ok(&self, token_hash: &str, agent: &str, action: &str, args: Value) -> Value {
        self.call(token_hash, agent, action, args).unwrap_or_else(|e| panic!("{action}: {e}"))
    }

    pub(crate) fn member(&self, s: &Studio, name: &str) -> String {
        self.id_of(Table::Members, &[("workspaceId", json!(s.ws)), ("name", json!(name))])
    }

    pub(crate) fn channel(&self, s: &Studio, project: Option<&str>) -> String {
        self.id_of(Table::Channels, &[("workspaceId", json!(s.ws)), ("projectId", json!(project))])
    }

    /// members.ts `setAccessFor`, without the decider check: the member's grant there, set or removed.
    pub(crate) fn set_access(&self, member: &str, project: Option<&str>, perms: Value) {
        let grant = self.first(Table::Grants, &[("memberId", json!(member)), ("projectId", json!(project))]);
        let ws = self.app.store.read(|r| r.get(Table::Members, member)).unwrap().unwrap()["workspaceId"].clone();
        self.app
            .store
            .write(|w| {
                match (grant, perms.is_null()) {
                    (Some(g), true) => {
                        w.delete(Table::Grants, g["_id"].as_str().unwrap())?;
                    }
                    (Some(g), false) => {
                        w.patch(Table::Grants, g["_id"].as_str().unwrap(), fields(json!({ "perms": perms })))?;
                    }
                    (None, true) => {}
                    (None, false) => {
                        let mut g = json!({ "workspaceId": ws, "memberId": member, "perms": perms });
                        if let Some(p) = project {
                            g["projectId"] = json!(p);
                        }
                        w.insert(Table::Grants, fields(g))?;
                    }
                }
                Ok(())
            })
            .unwrap();
    }

    /// messages.ts `send`. It tells the members it mentions itself (`tellMentioned`); `told` are the
    /// ones the test expects it to tell, each once.
    pub(crate) fn send(&self, s: &Studio, channel: &str, body: &str, told: &[&str]) -> String {
        let id = self.ui("messages:send", json!({ "channelId": channel, "body": body })).as_str().unwrap().to_owned();
        for to in told {
            let eq = [("recipientId", json!(to)), ("workspaceId", json!(s.ws)), ("messageId", json!(id))];
            assert_eq!(self.app.store.read(|r| r.count(Table::Notifications, &eq)).unwrap(), 1, "{to} is told once");
        }
        id
    }

    /// issues.ts `create`. It tells the assignee itself (`tellAssignee`), once.
    pub(crate) fn issue(&self, s: &Studio, args: Value) -> Value {
        let made = self.ui("issues:create", args.clone());
        if let Some(to) = args["assigneeId"].as_str().filter(|to| *to != s.owner) {
            let eq = [("recipientId", json!(to)), ("issueId", made["id"].clone()), ("kind", json!("assigned"))];
            let told =
                self.app.store.read(|r| r.first(Table::Notifications, &eq)).unwrap().expect("the assignee is told");
            let title = format!("{} {}", made["key"].as_str().unwrap(), args["title"].as_str().unwrap());
            assert_eq!((&told["title"], &told["actorId"]), (&json!(title), &json!(s.owner)));
            assert_eq!(self.app.store.read(|r| r.count(Table::Notifications, &eq)).unwrap(), 1, "{to} is told once");
        }
        made
    }

    pub(crate) fn dispatch(&self, token_hash: &str, agent: &str, action: &str, args: Value) -> Reply {
        let arg_keys = args.as_object().map(|a| a.keys().cloned().collect()).unwrap_or_default();
        dispatch(
            &self.app,
            &Dispatch { token_hash, agent, action, args: &args, arg_keys, grant_token_hash: None, session: None },
        )
    }
}

pub(crate) fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => panic!("not an app error: {other:?}"),
    }
}

fn titles(v: &Value) -> Vec<&str> {
    v["issues"].as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap()).collect()
}

// TS: agentApi.test.ts:6
#[test]
fn an_agent_key_creates_its_member_and_revocation_stops_later_calls() {
    let w = World::new("revoke");
    let s = w.studio("Atlas");
    let (id, key) = w.key(&s, "Test device");
    assert!(message(w.call("invalid", "codex@test", "checkin", json!({})).unwrap_err()).contains("not valid"));

    let first = w.ok(&key, "codex@test", "checkin", json!({ "doing": "testing" }));
    assert_eq!((first["you"].as_str(), first["workspace"].as_str()), (Some("codex@test"), Some("Atlas")));
    let named = w.app.store.read(|r| r.count(Table::Members, &[("name", json!("codex@test"))])).unwrap();
    assert_eq!(named, 1);

    let (_, other) = w.key(&s, "Other device");
    let refused = message(w.call(&other, "codex@test", "checkin", json!({})).unwrap_err());
    assert!(refused.contains("belongs to another key"), "{refused}");

    // keys.ts `revoke`.
    w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    assert!(message(w.call(&key, "codex@test", "checkin", json!({})).unwrap_err()).contains("not valid"));
}

#[test]
fn a_hosted_move_keeps_the_device_working_but_offers_no_queued_run_or_deleted_project() {
    use std::io::Write as _;

    use crate::access::{perms_for, visible_project_ids, Projects};
    use krnl_core::new_id;

    let w = World::new("hosted-move");
    let ws = new_id(Table::Workspaces);
    let user = new_id(Table::Users);
    let owner = new_id(Table::Members);
    let runner = new_id(Table::Members);
    let reader = new_id(Table::Members);
    let device = new_id(Table::ApiKeys);
    let scoped = new_id(Table::ApiKeys);
    let run = new_id(Table::Runs);
    let project = new_id(Table::Projects);
    let gone = new_id(Table::Projects);
    let expires = 4_102_444_800_000_u64;
    let agent = |name: &str, key: &str| {
        json!({
            "workspaceId": ws, "name": name, "kind": "agent", "role": "member",
            "agent": {"runtime": "local", "createdBy": owner, "keyId": key}
        })
    };
    let key = |label: &str| {
        let raw = w.raw_key(label);
        json!({"workspaceId": ws, "label": label, "createdBy": owner, "revoked": false,
            "tokenHash": sha256(&raw), "hint": &raw[raw.len()-4..], "perms": Perms::ALL_EDIT})
    };
    let mut workspace_key = key("Reader");
    workspace_key["scope"] = json!({"projects": [gone], "level": "read", "expiresAt": expires});
    let schema: Value = serde_json::from_str(include_str!("../../../../krnl-import/src/row_schema.json")).unwrap();
    let path = w._dir.as_ref().unwrap().path().join("move.jsonl.gz");
    let mut gz = flate2::write::GzEncoder::new(std::fs::File::create(&path).unwrap(), flate2::Compression::fast());
    let header = json!({"kind": "header", "format": "krnl-os-workspace", "version": 1, "hostedMove": true,
        "schemaDigest": schema["hostedDigest"], "exportedAt": "2026-11-06T01:07:28.299Z",
        "workspace": {"id": ws, "name": "Studio"}, "tables": ["workspaces","users","members","apiKeys","projects","runs"]});
    writeln!(gz, "{header}").unwrap();
    for (table, id, doc) in [
        ("workspaces", &ws, json!({"name": "Studio", "color": "blue", "createdBy": user})),
        ("users", &user, json!({"name": "Owner", "email": "owner@example.test"})),
        (
            "members",
            &owner,
            json!({"workspaceId": ws, "name": "Owner", "userId": user, "kind": "human", "role": "owner"}),
        ),
        ("members", &runner, agent("runner@desk", &device)),
        ("members", &reader, agent("Reader", &scoped)),
        ("apiKeys", &device, key("Desk")),
        ("apiKeys", &scoped, workspace_key),
        (
            "projects",
            &project,
            json!({"workspaceId": ws, "name": "Live", "key": "LIV", "nextIssueNumber": 1,
            "color": "blue", "status": "active", "order": 0}),
        ),
        (
            "runs",
            &run,
            json!({"workspaceId": ws, "agentId": runner, "deviceKeyId": device, "requestedBy": owner,
            "starterId": owner, "status": "queued", "prompt": "Review", "expiresAt": expires}),
        ),
    ] {
        let mut row = json!({"kind": "row", "table": table, "id": id, "creationTime": 1, "doc": doc});
        if table == "apiKeys" {
            row["keyKind"] = json!(if id == &scoped { "workspace" } else { "device" });
        }
        writeln!(gz, "{row}").unwrap();
    }
    let footer = json!({"kind": "footer", "files": 0, "bytes": 0,
        "rows": {"workspaces": 1, "users": 1, "members": 3, "apiKeys": 2, "projects": 1, "runs": 1}});
    writeln!(gz, "{footer}").unwrap();
    gz.finish().unwrap();
    let report = krnl_import::import_hosted_move(&w.app.store, &path, "owner@example.test").unwrap();
    assert_eq!(report.tables["runs"].kept, 1);
    w.app
        .store
        .read(|r| {
            assert!(r.get(Table::Runs, &run)?.is_none());
            let held: String = r.conn().query_row(
                "select doc ->> '$.deviceKeyId' from importedRows where tbl = 'runs' and id = ?1",
                [&run],
                |row| row.get(0),
            )?;
            assert_eq!(held, device);
            let ctx = Ctx::new(&w.app, &w.app.identity);
            let me = read_agent_member(&ctx, r, &sha256(&w.raw_key("Reader")), "Reader")?;
            assert_eq!(perms_for(&ctx, r, &me, None)?, Perms::NONE);
            assert_eq!(perms_for(&ctx, r, &me, Some(&project))?, Perms::NONE);
            assert_eq!(visible_project_ids(&ctx, r, &me)?, Projects::Only(vec![]));
            Ok(())
        })
        .unwrap();
    let args = json!({"device": "desk", "agents": ["runner@desk"], "sealed": true, "levels": true});
    assert_eq!(w.ok(&sha256(&w.raw_key("Desk")), "runner@desk", "runner_poll", args)["runs"], json!([]));
}

#[test]
fn a_refused_first_agent_call_rolls_back_its_member() {
    let w = World::new("first-call-rollback");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let error = w.call(&key, "codex@test", "issue", json!({})).unwrap_err();
    assert!(message(error).contains("Pass the issue key or id"));
    assert!(w.first(Table::Members, &[("workspaceId", json!(s.ws)), ("name", json!("codex@test"))]).is_none());
}

// TS: agentApi.test.ts:35. Priya's workspace is put in the store as workspaces.create makes it, with a
// project in it, since this core serves one person.
#[test]
fn a_key_cannot_impersonate_a_person_or_read_another_workspace() {
    let w = World::new("person");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let refused = message(w.call(&key, "Rohan", "checkin", json!({})).unwrap_err());
    assert!(refused.contains("person here"), "{refused}");

    let priya = w.put(Table::Users, json!({ "tokenIdentifier": "test|priya", "name": "Priya" }));
    let private = w.put(Table::Workspaces, json!({ "name": "Private", "color": "#000", "createdBy": priya }));
    w.put(
        Table::Members,
        json!({ "workspaceId": private, "kind": "human", "userId": priya, "name": "Priya", "role": "owner" }),
    );
    w.put(
        Table::Projects,
        json!({ "workspaceId": private, "name": "Secret", "key": "SEC", "color": "#111", "status": "active",
                "nextIssueNumber": 1, "order": 1 }),
    );
    assert_eq!(w.ok(&key, "codex@test", "projects", json!({})), json!([]));
}

// TS: agentApi.test.ts:134, with the owner posting the mentions. writes_tests.rs has it with the agent posting.
#[test]
fn messages_and_the_live_feed_show_mentioned_names_and_leave_them_out_when_there_are_none() {
    let w = World::new("mentions");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let codex = w.member(&s, "codex@test");
    let general = w.channel(&s, None);
    let mentioned = w.send(&s, &general, &format!("<@{codex}> please reply, <@{codex}>"), &[]);
    let unrelated = w.send(&s, &general, "Just a note", &[]);
    let rows = w.ok(&key, "codex@test", "messages", json!({}));
    let find = |id: &str| rows.as_array().unwrap().iter().find(|m| m["id"] == json!(id)).unwrap().clone();
    let m = find(&mentioned);
    assert_eq!(m["mentions"], json!(["codex@test"]));
    assert_eq!(m["text"], json!("@codex@test please reply, @codex@test"));
    assert!(find(&unrelated).get("mentions").is_none());
    let feed = w.ui("agentLive:feed", json!({ "token": w.raw_key("Test device"), "agent": "codex@test", "since": 1 }));
    let fed = feed.as_array().unwrap().iter().find(|m| m["id"] == json!(mentioned)).unwrap();
    assert_eq!(fed["mentions"], json!(["codex@test"]));
}

// TS: agentApi.test.ts, "messages name only the members a message was written with, never one of another workspace"
#[test]
fn messages_name_only_the_members_a_message_was_written_with() {
    let w = World::new("mention-elsewhere");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let sam = w.put(Table::Users, json!({ "tokenIdentifier": "test|sam", "name": "Sam" }));
    let elsewhere = w.put(Table::Workspaces, json!({ "name": "Elsewhere", "color": "#000", "createdBy": sam }));
    let sam_id = w.put(
        Table::Members,
        json!({ "workspaceId": elsewhere, "kind": "human", "userId": sam, "name": "Sam", "role": "owner" }),
    );
    let general = w.channel(&s, None);
    let id = w.send(&s, &general, &format!("<@{sam_id}> and <@{}>", s.owner), &[]);
    let rows = w.ok(&key, "codex@test", "messages", json!({}));
    let m = rows.as_array().unwrap().iter().find(|m| m["id"] == json!(id)).unwrap();
    assert_eq!(m["text"], json!("@someone and @Rohan"));
}

// TS: agentApi.test.ts:151
#[test]
fn checkin_gives_a_compact_inbox_and_issue_summaries_with_full_on_request() {
    let w = World::new("compact");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    w.ok(&key, "claude@test", "checkin", json!({ "doing": "Testing" }));
    let agent = w.member(&s, "codex@test");
    let other = w.member(&s, "claude@test");
    let channel = w.channel(&s, Some(&vale));
    let text = "Please investigate. ".repeat(60);
    let message_id = w.send(&s, &channel, &format!("<@{agent}> {text}"), &[&agent]);
    let unrelated = w.send(&s, &channel, &format!("<@{other}> For somebody else"), &[&other]);
    let issue = w.issue(
        &s,
        json!({ "projectId": vale, "title": "Fix login", "description": text, "priority": 2, "assigneeId": agent }),
    );
    w.issue(&s, json!({ "projectId": vale, "title": "Already done", "status": "done", "assigneeId": agent }));

    let compact = w.ok(&key, "codex@test", "checkin", json!({}));
    let waiting = compact["waiting"].as_array().unwrap();
    let inbox = waiting.iter().find(|n| n["message"]["id"] == json!(message_id)).unwrap();
    let shown = inbox["message"]["text"].as_str().unwrap();
    assert_eq!(shown.encode_utf16().count(), 401);
    assert!(shown.contains("@codex@test") && shown.ends_with('…'), "{shown}");
    assert!(inbox.get("text").is_none());
    assert!(!waiting.iter().any(|n| n["message"]["id"] == json!(unrelated)));
    let summary = json!({ "id": issue["id"], "key": "VAL-1", "title": "Fix login", "status": "todo", "priority": 2 });
    assert_eq!(compact["yourIssues"], json!([summary]));
    assert_eq!(waiting.iter().find(|n| n["issue"]["id"] == issue["id"]).unwrap()["issue"], summary);
    assert!(compact.get("otherAgents").is_none() && compact.get("howTo").is_none());

    let full = w.ok(&key, "codex@test", "checkin", json!({ "full": true }));
    let waiting = full["waiting"].as_array().unwrap();
    let detailed = waiting.iter().find(|n| n["message"]["id"] == json!(message_id)).unwrap();
    assert_eq!(detailed["message"]["text"], json!(format!("@codex@test {}", text.trim_end())));
    assert!(detailed["text"].as_str().is_some_and(|t| !t.is_empty()));
    let mine = &full["yourIssues"][0];
    for (k, v) in [
        ("id", issue["id"].clone()),
        ("title", json!("Fix login")),
        ("status", json!("todo")),
        ("priority", json!(2)),
        ("key", json!("VAL-1")),
        ("description", json!(text)),
        ("assignee", json!("codex@test")),
    ] {
        assert_eq!(mine[k], v, "{k}");
    }
    assert_eq!(waiting.iter().find(|n| n["issue"]["id"] == issue["id"]).unwrap()["issue"]["description"], json!(text));
    let others = full["otherAgents"].as_array().unwrap();
    assert!(others.iter().any(|a| a["agent"] == "claude@test" && a["doing"] == "Testing"), "{others:?}");
    assert!(full["howTo"].as_str().unwrap().contains("done"));
}

// TS: agentApi.test.ts:195
#[test]
fn checkin_stops_showing_issues_and_mentions_the_agent_can_no_longer_see() {
    let w = World::new("sec3");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    let channel = w.channel(&s, Some(&vale));
    w.issue(&s, json!({ "projectId": vale, "title": "Fix login", "assigneeId": agent }));
    w.send(&s, &channel, &format!("<@{agent}> look at the login secret"), &[&agent]);

    let before = w.ok(&key, "codex@test", "checkin", json!({ "full": true }));
    assert_eq!(before["yourIssues"].as_array().unwrap().len(), 1);
    let mut kinds: Vec<&str> =
        before["waiting"].as_array().unwrap().iter().map(|n| n["kind"].as_str().unwrap()).collect();
    kinds.sort();
    assert_eq!(kinds, ["assigned", "mention"]);

    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    let after = w.ok(&key, "codex@test", "checkin", json!({ "full": true }));
    assert_eq!(after["yourIssues"], json!([]));
    assert_eq!(after["waiting"], json!([]));
}

/// Issues given to `agent`, oldest first, each `(title, project, status)` with a description of `long` bytes.
fn give_issues(w: &World, s: &Studio, agent: &str, long: usize, issues: &[(String, &str, &str)]) {
    let description = "x".repeat(long);
    w.app
        .store
        .write(|wr| {
            for (n, (title, project, status)) in issues.iter().enumerate() {
                wr.insert(
                    Table::Issues,
                    fields(json!({ "workspaceId": s.ws, "projectId": project, "number": n + 1, "title": title,
                                   "description": description, "status": status, "priority": 0, "creatorId": s.owner,
                                   "assigneeId": agent, "labels": [], "rank": n * 1024 })),
                )?;
            }
            Ok(())
        })
        .unwrap();
}

/// A description far longer than all else a check-in reads.
const LONG: usize = 100_000;

/// What `checkin` lists in `yourIssues`, and how many bytes of rows it read.
fn check_in(w: &World, key: &str, full: bool) -> (Vec<Value>, usize) {
    let (out, bytes) =
        krnl_store::test_support::decoded(|| w.ok(key, "codex@test", "checkin", json!({ "full": full })));
    (out["yourIssues"].as_array().unwrap().clone(), bytes)
}

#[test]
fn checkin_lists_open_issues_behind_any_number_of_closed_ones() {
    let w = World::new("closed");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    let mut issues: Vec<_> =
        (0..100).map(|i| (format!("Closed {i}"), &*vale, if i % 2 == 0 { "done" } else { "canceled" })).collect();
    issues.push(("New work".into(), &vale, "todo"));
    give_issues(&w, &s, &agent, LONG, &issues);

    let (listed, read) = check_in(&w, &key, false);
    assert_eq!(listed.len(), 1);
    assert_eq!((&listed[0]["title"], &listed[0]["key"]), (&json!("New work"), &json!("VAL-101")));
    assert_eq!(read / LONG, 0, "a summary needs no whole issue");

    let (listed, read) = check_in(&w, &key, true);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["description"].as_str().map(str::len), Some(LONG));
    assert_eq!(read / LONG, 1, "only the open issue is read whole");
}

#[test]
fn checkin_lists_the_newest_100_open_issues_oldest_first() {
    let w = World::new("many-open");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    let issues: Vec<_> = (0..101).map(|i| (format!("Open {i}"), &*vale, "todo")).collect();
    give_issues(&w, &s, &agent, LONG, &issues);

    let newest: Vec<String> = (1..101).map(|i| format!("Open {i}")).collect();
    for (full, whole) in [(false, 0), (true, 100)] {
        let (listed, read) = check_in(&w, &key, full);
        let titles: Vec<&str> = listed.iter().map(|i| i["title"].as_str().unwrap()).collect();
        assert_eq!(titles, newest);
        assert_eq!(read / LONG, whole);
    }
}

#[test]
fn checkin_gives_no_place_to_the_issues_the_agent_cannot_see() {
    let w = World::new("hidden-open");
    let s = w.studio("Atlas");
    let hidden = w.project(&s, "Hidden");
    let open = w.project(&s, "Open");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    w.set_access(&agent, Some(&open), perms("view", "view", "view", "view", "none"));
    let mut issues = vec![("Older".to_owned(), &*open, "todo")];
    issues.extend((0..600).map(|i| (format!("Hidden {i}"), &*hidden, "todo")));
    issues.push(("Newer".into(), &open, "todo"));
    give_issues(&w, &s, &agent, 0, &issues);

    let (listed, _) = check_in(&w, &key, false);
    let titles: Vec<&str> = listed.iter().map(|i| i["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Older", "Newer"]);
}

#[test]
fn checkin_lists_every_status_but_done_and_canceled_in_the_order_they_were_made() {
    let w = World::new("statuses");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    // Twice round, so the statuses are mixed.
    let issues: Vec<_> =
        (0..2).flat_map(|n| args::STATUS.map(|status| (format!("{status} {n}"), &*vale, status))).collect();
    give_issues(&w, &s, &agent, 0, &issues);

    let (listed, _) = check_in(&w, &key, false);
    let titles: Vec<&str> = listed.iter().map(|i| i["title"].as_str().unwrap()).collect();
    let open: Vec<&str> =
        issues.iter().filter(|(_, _, s)| !["done", "canceled"].contains(s)).map(|(title, ..)| &**title).collect();
    assert_eq!(titles, open);
}

#[test]
fn checkin_reads_no_more_when_an_agent_has_closed_more_issues() {
    let w = World::new("closed-cost");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    give_issues(&w, &s, &agent, 0, &[("New work".into(), &vale, "todo")]);
    let (_, before) = check_in(&w, &key, false);
    let closed: Vec<_> = (0..200).map(|i| (format!("Closed {i}"), &*vale, "done")).collect();
    give_issues(&w, &s, &agent, 0, &closed);
    let (listed, after) = check_in(&w, &key, false);
    assert_eq!(listed.len(), 1);
    // The times in the rows are not all printed at one length. One closed issue is more than this.
    assert!(after.abs_diff(before) < 50, "{before} bytes, then {after}");
}

// TS: agentApi.test.ts:247
#[test]
fn the_issue_list_is_not_crowded_out_by_issues_the_agent_cannot_see() {
    let w = World::new("sec13a");
    let s = w.studio("Atlas");
    let hidden = w.project(&s, "Aardvark");
    let open = w.project(&s, "Beacon");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    w.app
        .store
        .write(|wr| {
            for i in 1..=200 {
                wr.insert(
                    Table::Issues,
                    fields(json!({ "workspaceId": s.ws, "projectId": hidden, "number": i, "title": format!("Hidden {i}"),
                                   "status": "todo", "priority": 0, "creatorId": s.owner, "labels": [], "rank": i * 1024 })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    w.issue(&s, json!({ "projectId": open, "title": "Visible one" }));
    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    w.set_access(&agent, Some(&open), perms("view", "view", "view", "view", "none"));
    assert_eq!(titles(&w.ok(&key, "codex@test", "issues", json!({}))), ["Visible one"]);
}

// TS: agentApi.test.ts:272
#[test]
fn the_issue_list_reaches_a_visible_project_behind_200_hidden_ones() {
    let w = World::new("sec13b");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    w.app
        .store
        .write(|wr| {
            let mut first = None;
            for i in 1..=200 {
                let id = wr.insert(
                    Table::Projects,
                    fields(json!({ "workspaceId": s.ws, "name": format!("Hidden {i}"), "key": format!("H{i}"),
                                   "color": "#777777", "status": "active", "nextIssueNumber": 2, "order": i })),
                )?;
                first.get_or_insert(id);
            }
            wr.insert(
                Table::Issues,
                fields(json!({ "workspaceId": s.ws, "projectId": first, "number": 1, "title": "Hidden one",
                               "status": "todo", "priority": 0, "creatorId": s.owner, "labels": [], "rank": 1024 })),
            )?;
            Ok(())
        })
        .unwrap();
    let open = w.project(&s, "Beacon");
    w.issue(&s, json!({ "projectId": open, "title": "Visible one" }));
    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    w.set_access(&agent, Some(&open), perms("view", "view", "view", "view", "none"));
    assert_eq!(titles(&w.ok(&key, "codex@test", "issues", json!({}))), ["Visible one"]);
}

// TS: agentApi.test.ts:300
#[test]
fn the_issue_list_finds_a_projects_issues_for_an_assignee_with_500_elsewhere() {
    let w = World::new("assignee");
    let s = w.studio("Atlas");
    let busy = w.project(&s, "Busy");
    let target = w.project(&s, "Target");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    w.app
        .store
        .write(|wr| {
            for i in 1..=500 {
                wr.insert(
                    Table::Issues,
                    fields(json!({ "workspaceId": s.ws, "projectId": busy, "number": i, "title": format!("Busy {i}"),
                                   "status": "todo", "priority": 0, "creatorId": s.owner, "assigneeId": s.owner,
                                   "labels": [], "rank": i * 1024 })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    w.issue(&s, json!({ "projectId": target, "title": "Wanted", "assigneeId": s.owner }));
    let found = w.ok(&key, "codex@test", "issues", json!({ "project": "Target", "assignee": "Rohan" }));
    assert_eq!(titles(&found), ["Wanted"]);
}

// TS: agentApi.test.ts:363
#[test]
fn checkin_lists_a_visible_notice_behind_30_newer_ones_the_agent_cannot_see() {
    let w = World::new("notices");
    let s = w.studio("Atlas");
    let hidden = w.project(&s, "Hidden");
    let open = w.project(&s, "Open");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    w.set_access(&agent, Some(&open), perms("view", "view", "view", "view", "none"));
    let seen = w.ui("issues:create", json!({ "projectId": open, "title": "Seen" }));
    let unseen = w.ui("issues:create", json!({ "projectId": hidden, "title": "Unseen" }));
    w.put(
        Table::Notifications,
        json!({ "workspaceId": s.ws, "recipientId": agent, "kind": "assigned", "title": "Wanted", "issueId": seen["id"] }),
    );
    for i in 1..=30 {
        w.put(
            Table::Notifications,
            json!({ "workspaceId": s.ws, "recipientId": agent, "kind": "assigned", "title": format!("Hidden {i}"),
                    "issueId": unseen["id"] }),
        );
    }
    let waiting = w.ok(&key, "codex@test", "checkin", json!({}))["waiting"].clone();
    let titles: Vec<&str> = waiting.as_array().unwrap().iter().map(|n| n["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Wanted"]);
}

// The dispatcher (agentDispatch.ts), in front of every call.

#[test]
fn a_misspelt_argument_is_refused_before_anything_runs() {
    let w = World::new("unknown");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let Reply::Refused { code, message, status, .. } =
        w.dispatch(&key, "codex@test", "issues", json!({ "projekt": "Vale" }))
    else {
        panic!("not refused")
    };
    assert_eq!((code.as_str(), status), ("bad_request", 400));
    assert!(message.starts_with("issues does not take \"projekt\". It takes: "), "{message}");
    // Nothing ran: the agent was not made a member.
    assert!(w.first(Table::Members, &[("name", json!("codex@test"))]).is_none());
}

#[test]
fn a_read_only_key_reads_and_checks_in_but_cannot_change_anything() {
    let w = World::new("readonly");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    // workspaceKeys.ts: a key for some projects, at one level, with the one agent it speaks as.
    let (id, key) = w.key(&s, "Reader");
    w.patch(Table::ApiKeys, &id, json!({ "scope": { "projects": [vale], "level": "read", "expiresAt": 4.0e12 } }));
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "agent", "name": "reader", "role": "member",
                "agent": { "runtime": "local", "keyId": id, "createdBy": s.owner } }),
    );
    let reply = w.dispatch(&key, "codex@test", "checkin", json!({}));
    assert!(matches!(reply, Reply::Result(_)), "{reply:?}");
    assert!(matches!(w.dispatch(&key, "codex@test", "issues", json!({})), Reply::Result(_)));
    let Reply::Refused { code, message, status, .. } = w.dispatch(&key, "codex@test", "post", json!({ "text": "hi" }))
    else {
        panic!("not refused")
    };
    assert_eq!((code.as_str(), status), ("forbidden", 403));
    assert_eq!(message, "level: this workspace API key is read-only, so it cannot use post");
}

#[test]
fn a_first_read_under_a_new_name_makes_the_member_then_reads() {
    let w = World::new("firstread");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let Reply::Result(found) = w.dispatch(&key, "codex@test", "issues", json!({})) else { panic!() };
    assert_eq!(found["issues"], json!([]));
    assert!(w.first(Table::Members, &[("name", json!("codex@test"))]).is_some());
}

#[test]
fn invalid_keys_and_unknown_actions_answer_with_their_status() {
    let w = World::new("errors");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let Reply::Refused { code, status, message, .. } = w.dispatch("nope", "codex@test", "checkin", json!({})) else {
        panic!()
    };
    assert_eq!((code.as_str(), status), ("unauthorized", 401), "{message}");
    let Reply::Refused { code, status, message, .. } = w.dispatch(&key, "codex@test", "nonsense", json!({})) else {
        panic!()
    };
    assert_eq!((code.as_str(), status), ("bad_request", 400));
    assert!(message.starts_with("Unknown action \"nonsense\". Known: db_list, db_create,"), "{message}");
    assert!(message.ends_with(", doc_update, doc_write"), "{message}");
}

#[test]
fn every_registered_agent_action_is_implemented() {
    for action in ACTIONS {
        // An entry with no arm would answer "Unknown action" while the refusal lists it as known.
        assert!(action_of(action).is_some(), "{action} has no implementation");
    }
}

#[test]
fn a_failed_call_gives_its_place_in_the_limit_back() {
    use super::super::agent_limits::{limit, Limit};
    let w = World::new("giveback");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    // 121 calls that fail, more than a minute's budget of 120: none of them counts.
    for _ in 0..121 {
        assert!(matches!(w.dispatch(&key, "Rohan", "checkin", json!({})), Reply::Refused { status: 409, .. }));
    }
    assert!(limit(Limit::AgentWrite, &key).is_ok());
}

#[test]
fn an_agent_change_is_announced_to_open_windows() {
    let w = World::new("announce");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let mut heard = w.app.hub.subscribe();
    assert!(matches!(w.dispatch(&key, "codex@test", "checkin", json!({})), Reply::Result(_)));
    assert!(heard.try_recv().is_ok(), "no change was announced");
}

// TS: hub/convex/folders.test.ts:71,122, the agent's folder list before and after opening Admin.
#[test]
fn folders_leave_out_a_restricted_folder_until_it_is_opened() {
    let w = World::new("folders-open");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let priya = w.person(&s, "Priya", "member");
    let admin = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Admin" }));
    w.ui("folders:setAccess", json!({ "folderId": admin, "members": [priya] }));

    assert_eq!(w.ok(&key, "codex@test", "folders", json!({})), json!([]));

    w.ui("folders:setAccess", json!({ "folderId": admin, "members": null }));
    assert_eq!(
        w.ok(&key, "codex@test", "folders", json!({})),
        json!([{ "id": admin, "path": "Admin", "project": "ResumeGuru" }])
    );
}

// TS: hub/convex/folders.test.ts:178,191, an agent sees the restricted parent but not its child.
#[test]
fn folders_show_only_the_parent_when_the_child_shuts_the_agent_out() {
    let w = World::new("folders-child");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    let priya = w.person(&s, "Priya", "member");
    let parent = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Leadership" }));
    let child = w.ui("folders:create", json!({ "projectId": resumeguru, "parentId": parent, "name": "Board pack" }));
    w.ui("folders:setAccess", json!({ "folderId": parent, "members": [priya, agent] }));
    w.ui("folders:setAccess", json!({ "folderId": child, "members": [priya] }));

    assert_eq!(
        w.ok(&key, "codex@test", "folders", json!({})),
        json!([{ "id": parent, "path": "Leadership", "project": "ResumeGuru", "restricted": true }])
    );
}

// TS: hub/convex/folders.test.ts:203,217, the project folder list includes paths through parents.
#[test]
fn folders_include_the_parent_in_a_childs_path() {
    let w = World::new("folders-path");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let parent = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Marketing" }));
    let child = w.ui("folders:create", json!({ "projectId": resumeguru, "parentId": parent, "name": "Campaigns" }));

    assert_eq!(
        w.ok(&key, "codex@test", "folders", json!({ "project": "ResumeGuru" })),
        json!([
            { "id": parent, "path": "Marketing", "project": "ResumeGuru" },
            { "id": child, "path": "Marketing / Campaigns", "project": "ResumeGuru" }
        ])
    );
}

// TS: hub/convex/folders.security.test.ts:188,206, an agent reaches no more than its device owner.
#[test]
fn folders_let_an_agent_in_only_when_its_device_owner_is_let_in_too() {
    let w = World::new("folders-device-owner");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let sam = w.person(&s, "Sam", "member");
    let priya = w.person(&s, "Priya", "member");
    // Sam joined with workspace edit access in the TS world.
    w.set_access(&sam, None, perms("edit", "edit", "edit", "edit", "edit"));
    let (_, key) = w.key_by(&s, "Sam box", &sam);
    w.ok(&key, "sam-bot", "checkin", json!({}));
    let agent = w.member(&s, "sam-bot");
    let admin = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Admin" }));
    let refused = w
        .ui_as(&w.app.identity, "folders:setAccess", json!({ "folderId": admin, "members": [priya, agent] }))
        .unwrap_err();
    assert_eq!(message(refused), "Add Sam first, or pick an agent on a device they own");
    // folders:setAccess refuses this state without Sam, so patch only this restriction as the TS test does.
    w.patch(Table::Folders, admin.as_str().unwrap(), json!({ "restrictedTo": [priya, agent] }));

    assert_eq!(w.ok(&key, "sam-bot", "folders", json!({})), json!([]));

    w.ui("folders:setAccess", json!({ "folderId": admin, "members": [priya, agent, sam] }));
    assert_eq!(
        w.ok(&key, "sam-bot", "folders", json!({})),
        json!([{ "id": admin, "path": "Admin", "project": "ResumeGuru", "restricted": true }])
    );
}

// TS: hub/convex/folders.security.test.ts:177, its `folders` part: more active runs than can be read
// leave the agent in no restricted folder.
#[test]
fn folders_leave_out_every_restricted_folder_behind_more_active_runs_than_can_be_read() {
    let w = World::new("folders-runs");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let (key_id, key) = w.key(&s, "Test device");
    w.ok(&key, "scout", "checkin", json!({}));
    let scout = w.member(&s, "scout");
    let priya = w.person(&s, "Priya", "member");
    w.set_access(&priya, None, perms("edit", "edit", "edit", "edit", "edit"));
    let admin = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Admin" }));
    w.ui("folders:setAccess", json!({ "folderId": admin, "members": [priya, scout] }));
    let listed = json!([{ "id": admin, "path": "Admin", "project": "ResumeGuru", "restricted": true }]);
    assert_eq!(w.ok(&key, "scout", "folders", json!({})), listed);

    let now = crate::functions::now_ms();
    let run = || {
        w.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": scout, "requestedBy": priya, "starterId": priya,
                "deviceKeyId": key_id, "prompt": "x", "status": "running", "heartbeatAt": now,
                "expiresAt": now + 86_400_000.0 }),
        )
    };
    // Priya is let in, so her runs alone leave the folder open while they can all be read.
    for _ in 0..crate::access::RUNS_READ - 1 {
        run();
    }
    assert_eq!(w.ok(&key, "scout", "folders", json!({})), listed);
    run();
    assert_eq!(w.ok(&key, "scout", "folders", json!({})), json!([]));
}

// TS: hub/convex/agentApi.ts:2169, visible projects, project filtering and localeCompare order.
#[test]
fn folders_follow_project_access_filters_and_locale_order() {
    let w = World::new("folders-projects");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let agent = w.member(&s, "codex@test");
    let zeta = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Zeta" }));
    let beta = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "beta" }));
    w.ui("folders:create", json!({ "projectId": vale, "name": "alpha" }));

    let all = w.ok(&key, "codex@test", "folders", json!({}));
    let paths: Vec<&str> = all.as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    let projects: Vec<&str> = all.as_array().unwrap().iter().map(|f| f["project"].as_str().unwrap()).collect();
    assert_eq!(paths, ["beta", "Zeta", "alpha"]);
    assert_eq!(projects, ["ResumeGuru", "ResumeGuru", "Vale"]);
    let narrowed = w.ok(&key, "codex@test", "folders", json!({ "project": "ResumeGuru" }));
    assert_eq!(
        narrowed,
        json!([
            { "id": beta, "path": "beta", "project": "ResumeGuru" },
            { "id": zeta, "path": "Zeta", "project": "ResumeGuru" }
        ])
    );

    w.set_access(&agent, None, perms("none", "none", "none", "none", "none"));
    w.set_access(&agent, Some(&resumeguru), perms("view", "view", "view", "view", "none"));
    assert_eq!(w.ok(&key, "codex@test", "folders", json!({})), narrowed);
}

// TS: hub/convex/agentApi.ts:2169, folders in another workspace are never listed.
#[test]
fn folders_never_list_a_folder_in_another_workspace() {
    let w = World::new("folders-workspace");
    let s = w.studio("Atlas");
    let resumeguru = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let local = w.ui("folders:create", json!({ "projectId": resumeguru, "name": "Shared" }));
    let other = w.studio("Private");
    let vale = w.project(&other, "Vale");
    w.ui("folders:create", json!({ "projectId": vale, "name": "Private" }));

    assert_eq!(
        w.ok(&key, "codex@test", "folders", json!({})),
        json!([{ "id": local, "path": "Shared", "project": "ResumeGuru" }])
    );
}

// The routes, served on a port as the app serves them.

/// One request by hand, as an agent's HTTP client sends it: the status, the headers and the body.
async fn send(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, String) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let extra: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    (head[9..12].parse().unwrap(), head.to_ascii_lowercase(), body.to_owned())
}

/// A workspace with a device key, its server, and the directory used by the server.
async fn served(name: &str) -> (Option<TempDir>, u16, String, tokio::task::JoinHandle<()>) {
    let w = World::new(name);
    let s = w.studio("Atlas");
    w.key(&s, "Test device");
    let key = w.raw_key("Test device");
    let World { app, _dir: dir } = w;
    let (port, task) = crate::serve(app, 0).await.unwrap();
    (dir, port, key, task)
}

#[tokio::test]
async fn the_agent_route_checks_its_request_as_today() {
    let (_dir, port, key, task) = served("route").await;
    let bearer = format!("Bearer {key}");
    let json = ("Content-Type", "application/json");
    let post = |headers: Vec<(&'static str, String)>, body: &'static str| {
        let headers: Vec<(&str, String)> = headers;
        async move {
            let h: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
            send(port, "POST", "/api/agent", &h, body).await
        }
    };
    let error = |b: &str| serde_json::from_str::<Value>(b).unwrap()["error"].clone();

    let (status, _, body) = post(vec![], r#"{"agent":"codex@test","action":"checkin"}"#).await;
    assert_eq!(
        (status, error(&body)["message"].as_str()),
        (401, Some("Send the key as \"Authorization: Bearer <key>\""))
    );
    let (status, _, body) = post(vec![("Authorization", bearer.clone())], "{nope").await;
    assert_eq!((status, error(&body)), (400, json!({ "code": "bad_request", "message": "Body must be JSON" })));
    let (status, _, body) = post(vec![("Authorization", bearer.clone())], r#"{"agent":5,"action":"checkin"}"#).await;
    assert_eq!((status, error(&body)["message"].as_str()), (400, Some("Send { agent, action, args }")));
    let (status, _, body) = post(
        vec![("Authorization", bearer.clone())],
        r#"{"agent":"codex@test","action":"checkin","session":{"cli":"vim","id":"x"}}"#,
    )
    .await;
    assert_eq!(status, 400, "{body}");

    let (status, head, body) = post(
        vec![("Authorization", bearer.clone()), (json.0, json.1.into())],
        r#"{"agent":"codex@test","action":"checkin","args":{"doing":"testing"}}"#,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(head.contains("content-type: application/json"));
    let result = serde_json::from_str::<Value>(&body).unwrap()["result"].clone();
    assert_eq!((result["you"].as_str(), result["workspace"].as_str()), (Some("codex@test"), Some("Atlas")));

    // A minute's reads, then one too many: told when to come back, in a header too. The bucket holds
    // 60 and gains one a second, so on a busy machine a read can come back while these run (KOB-304):
    // the first 60 always pass, and reading on meets the refusal once the bucket is empty.
    let heartbeat = || post(vec![("Authorization", bearer.clone())], r#"{"agent":"codex@test","action":"heartbeat"}"#);
    for _ in 0..60 {
        let (status, _, body) = heartbeat().await;
        assert_eq!(status, 200, "{body}");
    }
    let mut more = 0;
    let (status, head, body) = loop {
        let reply = heartbeat().await;
        if reply.0 != 200 || more == 600 {
            break reply;
        }
        more += 1;
    };
    assert_eq!(status, 429, "after {more} more reads: {body}");
    assert!(head.contains("retry-after: 1"), "{head}");
    assert_eq!(error(&body)["message"], "Too many reads; try again in 1s. Use the live feed instead of polling.");

    // Any other method is a path today's server does not have.
    let (status, _, body) = send(port, "GET", "/api/agent", &[], "").await;
    assert_eq!((status, body.as_str()), (404, r#"{"error":"not_found"}"#));
    task.abort();
}

#[tokio::test]
async fn an_agent_checks_in_over_mcp_with_its_key() {
    let (_dir, port, key, task) = served("mcp").await;
    let bearer = format!("Bearer {key}");
    let meta = format!(
        r#""_meta":{{"io.modelcontextprotocol/protocolVersion":"{}","io.modelcontextprotocol/clientCapabilities":{{}}}}"#,
        krnl_mcp::MCP_VERSION
    );
    let call = |method: &'static str, name: Option<&'static str>, params: String| {
        let (bearer, port) = (bearer.clone(), port);
        async move {
            let mut h = vec![
                ("Authorization", bearer.as_str()),
                ("Accept", "application/json, text/event-stream"),
                ("Content-Type", "application/json"),
                ("MCP-Protocol-Version", krnl_mcp::MCP_VERSION),
                ("Mcp-Method", method),
                ("X-Atlas-Agent", "codex@test"),
            ];
            if let Some(n) = name {
                h.push(("Mcp-Name", n));
            }
            let body = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{method}","params":{params}}}"#);
            let (status, _, body) = send(port, "POST", "/api/mcp", &h, &body).await;
            assert_eq!(status, 200, "{body}");
            serde_json::from_str::<Value>(&body).unwrap()
        }
    };
    let listed = call("tools/list", None, format!("{{{meta}}}")).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let checkin = tools.iter().find(|t| t["name"] == "checkin").unwrap();
    assert!(checkin["inputSchema"]["properties"].get("agent").is_none(), "the key names the agent");

    let answer = call(
        "tools/call",
        Some("checkin"),
        format!(r#"{{"name":"checkin","arguments":{{"doing":"testing"}},{meta}}}"#),
    )
    .await;
    let text = answer["result"]["content"][0]["text"].as_str().unwrap();
    let checked = serde_json::from_str::<Value>(text).unwrap();
    assert_eq!((checked["you"].as_str(), checked["workspace"].as_str()), (Some("codex@test"), Some("Atlas")));

    // A refusal reaches the agent as the tool's error, in today's words.
    let refused =
        call("tools/call", Some("issue"), format!(r#"{{"name":"issue","arguments":{{"key":"NOPE-1"}},{meta}}}"#)).await;
    assert_eq!(refused["result"]["isError"], true, "{refused}");
    task.abort();
}

// TS: agentApi.ts:299 assertMayName. A paired device's key may name only its own tool agents, even
// before it has any (KOB-13); a key made by hand takes its device from its first agent.
#[test]
fn a_paired_device_names_only_its_own_agents() {
    let w = World::new("paired");
    let s = w.studio("Atlas");
    let (paired_key, paired) = w.key(&s, "MacBook");
    w.put(
        Table::Pairings,
        json!({ "workspaceId": s.ws, "createdBy": s.owner, "codeHash": "h", "label": "MacBook",
                "expiresAt": 1.0e13, "keyId": paired_key, "device": "macbook" }),
    );
    let refused = message(w.call(&paired, "codex@ubuntu", "issues", json!({})).unwrap_err());
    assert!(refused.starts_with("codex@ubuntu is not an agent on this device"), "{refused}");
    assert!(refused.contains("like claude-code@macbook"), "{refused}");
    assert!(w.first(Table::Members, &[("name", json!("codex@ubuntu"))]).is_none());
    w.ok(&paired, "codex@MacBook", "issues", json!({}));

    // A key made by hand: its first name is its own, then the device comes from it.
    let (_, by_hand) = w.key(&s, "Desk");
    w.ok(&by_hand, "codex@desk", "issues", json!({}));
    w.ok(&by_hand, "claude-code@desk", "issues", json!({}));
    let refused = message(w.call(&by_hand, "codex@other", "issues", json!({})).unwrap_err());
    assert!(refused.contains("It speaks as codex@desk"), "{refused}");
}

#[test]
fn bring_in_keeps_device_name_limits_without_pairing_codes() {
    let w = World::new("bring-in-device");
    let s = w.studio("Moved");
    let user = w.id_of(Table::Users, &[]);
    let (key, token) = w.key(&s, "Desk");
    w.put(Table::Pairings, json!({"workspaceId":s.ws, "keyId":key, "device":"desk", "codeHash":"spent"}));
    w.put(Table::Pairings, json!({"workspaceId":s.ws, "codeHash":"unused"}));
    let rejected = || message(w.call(&token, "codex@other", "issues", json!({})).unwrap_err());
    let before = rejected();
    w.app.store.write(|tx| crate::snapshot::bring_in::rebind_access(tx, "workos|user_buyer", &user)).unwrap();
    assert_eq!(rejected(), before);
    assert!(w.first(Table::Pairings, &[("codeHash", json!("unused"))]).is_none());
    assert!(!w.first(Table::Pairings, &[]).unwrap().contains_key("codeHash"));
    w.ok(&token, "codex@desk", "issues", json!({}));
}

// TS: agentApi.ts:242 readAgentMember reads the checked-in member without making a new one.
#[test]
fn read_agent_member_gives_the_checked_in_agent_and_refuses_a_new_name_a_wrong_key_and_an_ended_run() {
    let w = World::new("read-agent-member");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let codex = w.member(&s, "codex@test");
    let ctx = Ctx::new(&w.app, &w.app.identity);
    let read = |hash: &str, name: &str| w.app.store.read(|r| Ok(read_agent_member(&ctx, r, hash, name))).unwrap();
    let member = read(&key, "codex@test").unwrap();
    assert_eq!(member["_id"], json!(codex));
    assert_eq!(member["name"], json!("codex@test"));
    assert!(matches!(read(&key, "codex@new"), Err(AppError::App { code: "unauthorized", message })
        if message == "Check in before reading files"));
    assert!(w.first(Table::Members, &[("workspaceId", json!(s.ws)), ("name", json!("codex@new"))]).is_none());
    assert!(matches!(read(&sha256("atlas_wrong"), "codex@test"), Err(AppError::App { code: "unauthorized", message })
        if message == "That key is not valid"));
    let run_hash = sha256("atlas_run_token");
    w.put(Table::Runs, json!({ "workspaceId": s.ws, "agentId": codex, "status": "done", "tokenHash": run_hash }));
    assert!(matches!(read(&run_hash, "codex@test"), Err(AppError::App { code: "unauthorized", message })
        if message == "This run has ended; its token no longer works"));
}

/* ------------------------------------------------------------------ knowledge reads */

/// A page as `docs.create` makes it, seeded by its job, then written as the editor saves it.
fn written_page(w: &World, s: &Studio, project: &str, folder: Option<&str>, title: &str, markdown: &str) -> String {
    let mut a = json!({ "workspaceId": s.ws, "projectId": project, "title": title });
    if let Some(f) = folder {
        a["folderId"] = json!(f);
    }
    let id = w.ui("docs:create", a).as_str().unwrap().to_owned();
    for job in crate::scheduler::run_due(&w.app, f::now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    let seeded =
        f::docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.app.identity)), json!({ "docId": id })).unwrap();
    w.ui("docs:write", json!({ "docId": id, "markdown": markdown, "expectedRevision": seeded["revision"] }));
    id
}

fn answered(reply: Reply) -> Value {
    match reply {
        Reply::Result(v) => v,
        other => panic!("not answered: {other:?}"),
    }
}

fn refusal(reply: Reply) -> (u16, String) {
    match reply {
        Reply::Refused { status, message, .. } => (status, message),
        other => panic!("not refused: {other:?}"),
    }
}

// TS: agentApi.test.ts:340. Its boards half is in boards_tests.rs.
#[test]
fn agent_docs_are_not_crowded_out_by_500_archived_ones() {
    let w = World::new("archived-docs");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let now = f::now_ms();
    w.app
        .store
        .write(|tx| {
            let by = |title: String, markdown: &str, archived: bool| {
                fields(json!({ "workspaceId": s.ws, "createdBy": s.owner, "updatedBy": s.owner, "updatedAt": now,
                               "title": title, "markdown": markdown, "archived": archived }))
            };
            for i in 1..=500 {
                tx.insert(Table::Docs, by(format!("Old {i}"), "", true))?;
            }
            tx.insert(Table::Docs, by("Current".into(), "still here", false))?;
            Ok(())
        })
        .unwrap();
    let docs = w.ok(&key, "codex@test", "docs", json!({}));
    let titles: Vec<&str> = docs.as_array().unwrap().iter().map(|d| d["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Current"]);
}

/// The knowledge reads answer over /api/agent, not as unported. What each answers is search_tests.rs's.
#[test]
fn the_knowledge_reads_answer_through_the_dispatcher() {
    let w = World::new("knowledge-reads");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Launch");
    let manual = written_page(&w, &s, &project, None, "Agent manual", "A cobalt manual");
    let (_, key) = w.key(&s, "Test device");
    let read = |action: &str, args: Value| w.dispatch(&key, "reader", action, args);
    let search = answered(read("knowledge_search", json!({ "query": "cobalt", "type": "doc", "project": "Launch" })));
    assert_eq!((&search["results"][0]["id"], &search["results"][0]["title"]), (&json!(manual), &json!("Agent manual")));
    let fetched = answered(read("knowledge_fetch", json!({ "id": format!("doc:{manual}") })));
    assert_eq!(fetched["title"], "Agent manual");
    let library = answered(read("docs_page", json!({ "project": "Launch", "limit": 1 })));
    assert_eq!(library["documents"][0]["id"], json!(manual));
    let docs = answered(read("docs", json!({ "project": "Launch" })));
    assert_eq!(docs[0]["id"], json!(manual));
    // TS: knowledge.test.ts:375
    let (status, message) = refusal(read("knowledge_search", json!({ "query": "cobalt", "type": "private-history" })));
    assert_eq!(status, 400);
    assert!(message.contains("Invalid type"), "{message}");
    let (status, message) = refusal(read("docs_page", json!({ "limit": "100" })));
    assert_eq!((status, message.as_str()), (400, "limit must be an integer from 1 to 100"));
}

/// doc_read goes to knowledgeTransport, as today: the live page with the guards a write needs.
/// TS: knowledgeTransport.test.ts:84, :96 and :116, whose pages doc_write makes (not ported yet), so
/// here the editor writes them.
#[test]
fn doc_read_gives_the_live_page_and_its_guards() {
    let w = World::new("doc-read");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Launch");
    let plan = written_page(&w, &s, &project, None, "Plan", "Ship on Friday");
    let private =
        w.ui("folders:create", json!({ "projectId": project, "name": "Private" })).as_str().unwrap().to_owned();
    w.ui("folders:setAccess", json!({ "folderId": private, "members": [s.owner] }));
    let secret = written_page(&w, &s, &project, Some(&private), "Salaries", "Pay bands");
    let (_, key) = w.key(&s, "Transport device");
    let call = |args: Value| w.dispatch(&key, "transport@rog", "doc_read", args);

    // A first read under a new name makes the member, then reads.
    let got = answered(call(json!({ "id": plan })));
    assert!(w.first(Table::Members, &[("name", json!("transport@rog"))]).is_some());
    let mut keys: Vec<&str> = got.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["baseVersion", "id", "markdown", "revision", "title"]);
    assert_eq!(
        (&got["id"], &got["title"], &got["markdown"]),
        (&json!(plan), &json!("Plan"), &json!("Ship on Friday\n"))
    );
    assert!(got["revision"].as_f64().unwrap() >= 1.0 && got["baseVersion"].as_f64().unwrap() >= 1.0, "{got}");
    let blocks = answered(call(json!({ "id": plan, "format": "blocks" })));
    assert!(blocks.get("markdown").is_none() && blocks["blocks"].is_array(), "{blocks}");
    assert_eq!(answered(call(json!({ "id": "Plan", "project": "Launch" })))["id"], json!(plan));
    // The tool takes no title, so the dispatcher refuses one before knowledgeTransport would read it.
    let (status, message) = refusal(call(json!({ "title": "Plan", "project": "Launch" })));
    assert_eq!(status, 400);
    assert!(message.starts_with("doc_read does not take \"title\""), "{message}");

    // What it refuses, as today.
    assert_eq!(
        refusal(call(json!({ "id": plan, "format": "html" }))),
        (400, "format must be markdown or blocks".into())
    );
    assert_eq!(refusal(call(json!({}))), (400, "Give a document id or title".into()));
    assert_eq!(refusal(call(json!({ "id": "" }))), (400, "Give a document id or title".into()));
    assert_eq!(refusal(call(json!({ "id": plan, "workspaceId": "elsewhere" }))), (404, "No such workspace".into()));
    assert_eq!(refusal(call(json!({ "id": 5 }))), (400, "Invalid id".into()));
    assert_eq!(refusal(call(json!([]))), (400, "args must be an object".into()));
    // A page in a folder the agent is not let into reads as missing.
    let (status, message) = refusal(call(json!({ "id": secret })));
    assert_eq!((status, message.as_str()), (404, format!("No doc \"{secret}\". The docs tool lists them.").as_str()));
    // A key nobody made.
    assert_eq!(refusal(w.dispatch(&sha256("atlas_nobody"), "transport@rog", "doc_read", json!({ "id": plan }))).0, 401);
}

/* ------------------------------------------------------------------ knowledge details and changes */

fn doc_row(w: &World, id: &str) -> Doc {
    w.app.store.read(|r| r.get(Table::Docs, id)).unwrap().unwrap()
}

/// doc_details and doc_revisions are reads, doc_metadata and doc_move writes, and each answers over
/// /api/agent rather than as unported. What each answers in full is write_tests.rs's.
/// TS: knowledge.test.ts:374 and :376, agentParity.test.ts:1718
#[test]
fn the_knowledge_details_and_changes_answer_through_the_dispatcher() {
    let w = World::new("knowledge-changes");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let ops = w.project(&s, "Ops");
    let old = written_page(&w, &s, &vale, None, "Old plan", "Ship on Friday");
    let next = written_page(&w, &s, &ops, None, "New plan", "Ship on Monday");
    let (_, key) = w.key(&s, "Test device");
    let call = |action: &str, args: Value| w.dispatch(&key, "codex@test", action, args);

    // The reads. A first read under a new name makes the member, then reads.
    let details = answered(call("doc_details", json!({ "id": old })));
    assert!(w.first(Table::Members, &[("name", json!("codex@test"))]).is_some());
    assert_eq!((&details["doc"]["_id"], &details["doc"]["title"]), (&json!(old), &json!("Old plan")));
    assert!(details["doc"].get("markdown").is_none() && details["doc"].get("blocks").is_none(), "{details}");
    assert_eq!(answered(call("doc_details", json!({ "id": "Old plan", "project": "Vale" })))["doc"]["_id"], json!(old));
    let revisions = answered(call("doc_revisions", json!({ "id": old })));
    let listed = revisions["revisions"].as_array().unwrap();
    assert!(!listed.is_empty(), "{revisions}");
    assert_eq!((&revisions["revisions"], &revisions["nextCursor"]), (&revisions["page"], &Value::Null));
    assert_eq!(refusal(call("doc_revisions", json!({ "id": old, "revision": "1" }))), (400, "Invalid revision".into()));

    // The writes.
    let (status, message) = refusal(call("doc_metadata", json!({ "id": old, "tags": ["good", 42] })));
    assert_eq!((status, message.as_str()), (400, "tags must be an array of text"));
    // A successor by id may be in another project than the one the call names.
    let saved = answered(call("doc_metadata", json!({ "id": old, "project": "Vale", "supersededBy": next })));
    assert_eq!(saved, json!({ "ok": true, "docId": old }));
    assert_eq!(doc_row(&w, &old)["supersededBy"], json!(next));
    // A misspelt field is refused before anything runs.
    let (status, message) = refusal(call("doc_metadata", json!({ "id": old, "tag": ["x"] })));
    assert_eq!(status, 400);
    assert!(message.starts_with("doc_metadata does not take \"tag\""), "{message}");
    let (status, message) = refusal(call("doc_move", json!({ "id": next })));
    assert_eq!((status, message.as_str()), (400, "parentId is required; use null for a top page"));
    let under = written_page(&w, &s, &vale, None, "Launch notes", "Notes");
    let moved = answered(call("doc_move", json!({ "id": under, "parentId": "Old plan" })));
    assert_eq!(moved, json!({ "ok": true, "docId": under, "parentId": old }));
    assert_eq!(doc_row(&w, &under)["parentId"], json!(old));
    let top = answered(call("doc_move", json!({ "id": under, "parentId": null })));
    assert_eq!(top, json!({ "ok": true, "docId": under, "parentId": null }));
}

/// A page in a folder the agent is not let into reads as missing to all four, and changes nothing.
#[test]
fn the_knowledge_details_and_changes_leave_out_a_page_the_agent_cannot_open() {
    let w = World::new("knowledge-hidden");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Launch");
    let private =
        w.ui("folders:create", json!({ "projectId": project, "name": "Private" })).as_str().unwrap().to_owned();
    w.ui("folders:setAccess", json!({ "folderId": private, "members": [s.owner] }));
    let secret = written_page(&w, &s, &project, Some(&private), "Salaries", "Pay bands");
    let (_, key) = w.key(&s, "Test device");
    let missing = format!("No doc \"{secret}\". The docs tool lists them.");
    for (action, args) in [
        ("doc_details", json!({ "id": secret })),
        ("doc_revisions", json!({ "id": secret })),
        ("doc_metadata", json!({ "id": secret, "tags": ["leaked"] })),
        ("doc_move", json!({ "id": secret, "parentId": null })),
    ] {
        assert_eq!(refusal(w.dispatch(&key, "codex@test", action, args)), (404, missing.clone()), "{action}");
    }
    assert!(doc_row(&w, &secret).get("tags").is_none());
    assert_eq!(doc_row(&w, &secret)["folderId"], json!(private));
}

/// kob-475: a page's details name its successor only to an agent that may see it, and carry none of the
/// page's text. TS: agentParity.test.ts:1907
#[test]
fn doc_details_names_a_successor_only_when_the_agent_may_see_it_and_never_its_search_text() {
    let w = World::new("knowledge-successor");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let private =
        w.ui("folders:create", json!({ "projectId": vale, "name": "Restricted" })).as_str().unwrap().to_owned();
    let old = written_page(&w, &s, &vale, None, "Old plan", "Ship on Friday");
    let next = written_page(&w, &s, &vale, Some(&private), "New plan", "Ship on Monday");
    w.patch(Table::Docs, &old, json!({ "supersededBy": next, "searchTail": "the end of the old plan" }));
    let (_, key) = w.key(&s, "Test device");
    let details = || answered(w.dispatch(&key, "codex@test", "doc_details", json!({ "id": old })));
    let seen = details();
    assert_eq!((&seen["successor"]["_id"], &seen["doc"]["supersededBy"]), (&json!(next), &json!(next)));
    assert!(seen["doc"].get("searchTail").is_none(), "{seen}");
    w.ui("folders:setAccess", json!({ "folderId": private, "members": [] }));
    let hidden = details();
    assert_eq!(hidden["successor"], Value::Null);
    assert!(hidden["doc"].get("supersededBy").is_none() && hidden["doc"].get("searchTail").is_none(), "{hidden}");

    let child = written_page(&w, &s, &vale, None, "Child", "Supporting material");
    w.patch(Table::Docs, &child, json!({ "parentId": old }));
    let child_details = answered(w.dispatch(&key, "codex@test", "doc_details", json!({ "id": child })));
    let page = answered(w.dispatch(&key, "codex@test", "docs_page", json!({ "project": "Vale" })));
    for row in std::iter::once(&child_details["parent"]).chain(
        ["page", "documents"].map(|field| page[field].as_array().unwrap().iter().find(|d| d["_id"] == old).unwrap()),
    ) {
        assert_eq!(row["_id"], old);
        assert!(row.get("supersededBy").is_none() && row.get("searchTail").is_none(), "{row}");
    }
}

/// A read-only key reads a page's details and revisions but cannot change them.
#[test]
fn a_read_only_key_reads_knowledge_details_but_cannot_change_them() {
    let w = World::new("knowledge-readonly");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let page = written_page(&w, &s, &vale, None, "Plan", "Ship on Friday");
    let (id, key) = w.key(&s, "Reader");
    w.patch(Table::ApiKeys, &id, json!({ "scope": { "projects": [vale], "level": "read", "expiresAt": 4.0e12 } }));
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "agent", "name": "reader", "role": "member",
                "agent": { "runtime": "local", "keyId": id, "createdBy": s.owner } }),
    );
    assert_eq!(answered(w.dispatch(&key, "reader", "doc_details", json!({ "id": page })))["doc"]["_id"], json!(page));
    assert!(answered(w.dispatch(&key, "reader", "doc_revisions", json!({ "id": page })))["revisions"].is_array());
    for (action, args) in
        [("doc_metadata", json!({ "id": page, "tags": ["x"] })), ("doc_move", json!({ "id": page, "parentId": null }))]
    {
        let Reply::Refused { code, message, status, .. } = w.dispatch(&key, "reader", action, args) else {
            panic!("{action} not refused")
        };
        assert_eq!((code.as_str(), status), ("forbidden", 403));
        assert_eq!(message, format!("level: this workspace API key is read-only, so it cannot use {action}"));
    }
    assert!(doc_row(&w, &page).get("tags").is_none());
}

/// TS: knowledgeReview.test.ts:75. The agent's own page writes (doc_write) go through
/// knowledgeTransport, not ported yet, so here the editor replaces the page.
#[test]
fn approval_names_the_revision_the_person_read_so_content_an_agent_replaced_is_not_approved_unseen() {
    let w = World::new("knowledge-review");
    let s = w.studio("Knowledge");
    let project = w.project(&s, "Policies");
    let doc = written_page(&w, &s, &project, None, "Refund policy", "Refunds within 30 days");
    let (_, key) = w.key(&s, "Review tests");
    let review = || answered(w.dispatch(&key, "writer", "doc_metadata", json!({ "id": doc, "status": "in_review" })));
    assert_eq!(review(), json!({ "ok": true, "docId": doc }));
    let reviewed = doc_row(&w, &doc)["revision"].clone();
    // While the reviewer reads, the page is replaced and the agent asks for review again.
    w.ui("docs:write", json!({ "docId": doc, "markdown": "Refunds are never given", "expectedRevision": reviewed }));
    assert_eq!(doc_row(&w, &doc)["status"], "draft");
    review();
    let approve = |extra: Value| {
        let mut a = json!({ "docId": doc, "status": "approved" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        w.ui_as(&w.app.identity, "knowledge:updateMetadata", a)
    };
    let refused = message(approve(json!({})).unwrap_err());
    assert!(refused.contains("Approve the revision you reviewed"), "{refused}");
    let refused = message(approve(json!({ "expectedRevision": reviewed })).unwrap_err());
    assert!(refused.contains("Document changed"), "{refused}");
    assert_eq!(doc_row(&w, &doc)["status"], "in_review");
    let current = doc_row(&w, &doc)["revision"].clone();
    assert!(current.as_f64() > reviewed.as_f64(), "{current} after {reviewed}");
    approve(json!({ "expectedRevision": current })).unwrap();
    assert_eq!(doc_row(&w, &doc)["status"], "approved");
}
