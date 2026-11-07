//! Agent keys through `/api/rpc`, called the way the UI calls them: connecting a device, making a
//! device's key or a workspace API key, listing and revoking keys, with the refusals. Ports of
//! hub/convex/workspaceKeys.test.ts where it goes through these functions; what it checks of the
//! agent API (the dispatcher, runs, history) is that track's. keys.test.ts checks `redeemPairing`,
//! which has no RPC, and is ported with `keyFor`, `readOnly` and `agentKey` in
//! src/functions/keys/tests.rs.

use std::sync::Arc;

use krnl_api::{App, Identity};
use krnl_core::Table;
use krnl_store::Store;
use serde_json::{json, Value};

fn open(name: &str) -> Arc<App> {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("krnl-keys-test-{}-{name}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[8u8; 32]).unwrap();
    let me = Identity {
        token_identifier: "local|owner".into(),
        name: "Verify Owner".into(),
        email: "owner@example.com".into(),
    };
    Arc::new(App::new(store, me, None))
}

async fn call(app: &Arc<App>, kind: &str, path: &str, args: Value) -> Value {
    let out =
        krnl_api::rpc::handle(app.clone(), json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })).await;
    out["results"][0].clone()
}

async fn query(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "query", path, args).await;
    assert_eq!(r["status"], "success", "{path}: {r}");
    r["value"].clone()
}

async fn mutation(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "mutation", path, args).await;
    assert_eq!(r["status"], "success", "{path}: {r}");
    r["value"].clone()
}

/// A refusal's `{code, message}`.
async fn refused(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "mutation", path, args).await;
    assert_eq!(r["status"], "error", "{path}: {r}");
    r["errorData"].clone()
}

/// A call refused before it ran: an argument its validator does not take.
async fn server_error(app: &Arc<App>, kind: &str, path: &str, args: Value) {
    let r = call(app, kind, path, args.clone()).await;
    assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }), "{path}: {args}");
}

fn doc(v: Value) -> krnl_store::Doc {
    v.as_object().unwrap().clone()
}

fn insert(app: &Arc<App>, table: Table, v: Value) -> String {
    app.store.write(|w| w.insert(table, doc(v))).unwrap()
}

fn patch(app: &Arc<App>, table: Table, id: &str, v: Value) {
    app.store.write(|w| w.patch(table, id, doc(v))).unwrap();
}

fn row(app: &Arc<App>, table: Table, id: &str) -> Value {
    Value::Object(app.store.read(|r| r.get(table, id)).unwrap().unwrap())
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
}

fn ids(list: &Value) -> Vec<String> {
    list.as_array().unwrap().iter().map(|k| text(&k["_id"])).collect()
}

struct World {
    app: Arc<App>,
    ws: String,
    me: String,
}

/// As the UI starts: the person and their workspace, where they are its owner.
async fn world(name: &str) -> World {
    let app = open(name);
    mutation(&app, "users:ensure", json!({})).await;
    let ws = text(&mutation(&app, "workspaces:create", json!({ "name": "Studio" })).await);
    let me = text(&query(&app, "workspaces:get", json!({ "workspaceId": ws })).await["me"]["_id"]);
    World { app, ws, me }
}

impl World {
    async fn make(&self, label: &str) -> (String, String) {
        let made = mutation(&self.app, "keys:create", json!({ "workspaceId": self.ws, "label": label })).await;
        (text(&made["id"]), text(&made["key"]))
    }

    async fn list(&self) -> Value {
        query(&self.app, "keys:list", json!({ "workspaceId": self.ws })).await
    }

    fn agent(&self, name: &str, key: &str, more: Value) -> String {
        let mut m = json!({ "workspaceId": self.ws, "kind": "agent", "name": name, "role": "member",
                            "agent": { "runtime": "local", "createdBy": self.me, "keyId": key } });
        m.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        insert(&self.app, Table::Members, m)
    }
}

const PERMS: &str = "agents boards chat docs issues";

fn perms(level: &str) -> Value {
    Value::Object(PERMS.split(' ').map(|f| (f.to_owned(), json!(level))).collect())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_key_is_shown_once_and_listed_by_its_hint() {
    let w = world("create").await;
    let (id, key) = w.make("  MacBook  ").await;
    assert!(key.starts_with("atlas_") && key.len() == 49, "{key}");
    let stored = row(&w.app, Table::ApiKeys, &id);
    assert_eq!(stored["label"], "MacBook");
    assert_eq!(stored["hint"], json!(&key[45..]));
    assert_eq!(stored["perms"], perms("edit"));
    assert_eq!(stored["createdBy"], json!(w.me));
    assert_eq!(stored["revoked"], false);
    assert!(!stored.to_string().contains(&key), "the key itself is never stored");

    let viewer = json!({ "agents": "view", "boards": "view", "chat": "view", "docs": "none", "issues": "comment" });
    let reader = mutation(&w.app, "keys:create", json!({ "workspaceId": w.ws, "label": "ROG", "perms": viewer })).await;
    let reader = text(&reader["id"]);
    let codex = w.agent("codex@rog", &reader, json!({}));
    w.agent("claude@rog", &reader, json!({ "agent": { "runtime": "local", "keyId": reader, "hostId": codex } }));
    w.agent("gone@rog", &reader, json!({ "removed": true }));
    w.agent("resting@rog", &reader, json!({ "archivedAt": 1_793_892_400_000i64 }));

    let list = w.list().await;
    assert_eq!(ids(&list), [reader.clone(), id.clone()], "newest first");
    let first = &list[0];
    let mut fields: Vec<&str> = first.as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort();
    assert_eq!(fields, ["_id", "agents", "createdAt", "hint", "label", "perms", "revoked"]);
    assert_eq!(first["label"], "ROG");
    assert_eq!(first["perms"], viewer);
    assert_eq!(first["agents"], json!(["codex@rog", "claude@rog", "resting@rog"]));
    assert_eq!(first["createdAt"], row(&w.app, Table::ApiKeys, &reader)["_creationTime"]);
    assert_eq!(list[1]["hint"], json!(&key[45..]));
    assert_eq!(list[1]["agents"], json!([]));
    assert!(!list.to_string().contains(&key));

    patch(&w.app, Table::ApiKeys, &id, json!({ "lastUsedAt": 1_793_892_400_000i64 }));
    assert_eq!(w.list().await[1]["lastUsedAt"], 1_793_892_400_000i64);
}

// TS: workspaceKeys.test.ts:59, "they are not device keys".
#[tokio::test(flavor = "multi_thread")]
async fn workspace_api_keys_are_not_listed_with_device_keys() {
    let w = world("scoped").await;
    let (device, _) = w.make("MacBook").await;
    let scoped = insert(
        &w.app,
        Table::ApiKeys,
        json!({ "workspaceId": w.ws, "label": "release-bot", "tokenHash": "h", "hint": "abcd", "perms": perms("view"),
                "createdBy": w.me, "revoked": false, "scope": { "projects": [], "level": "read", "expiresAt": 1 } }),
    );
    let list = w.list().await;
    assert_eq!(ids(&list), [device]);
    assert!(!ids(&list).contains(&scoped));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_an_owner_or_admin_makes_lists_and_revokes_keys() {
    let w = world("roles").await;
    let (id, _) = w.make("MacBook").await;
    patch(&w.app, Table::Members, &w.me, json!({ "role": "admin" }));
    let (second, _) = w.make("ROG").await;
    assert_eq!(ids(&w.list().await), [second.clone(), id.clone()]);

    for role in ["member", "guest"] {
        patch(&w.app, Table::Members, &w.me, json!({ "role": role }));
        assert_eq!(
            refused(&w.app, "keys:create", json!({ "workspaceId": w.ws, "label": "x" })).await,
            json!({ "code": "forbidden", "message": "Only an owner or admin can make agent keys" })
        );
        assert_eq!(w.list().await, json!([]));
        assert_eq!(
            refused(&w.app, "keys:revoke", json!({ "keyId": id })).await,
            json!({ "code": "forbidden", "message": "Only an owner or admin can revoke keys" })
        );
    }
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["revoked"], false);

    // Someone in no workspace hears that before anything about a key.
    let outside = insert(&w.app, Table::Workspaces, json!({ "name": "Outside" }));
    let theirs = insert(
        &w.app,
        Table::ApiKeys,
        json!({ "workspaceId": outside, "label": "x", "tokenHash": "h", "hint": "abcd", "perms": perms("edit"),
                "createdBy": w.me, "revoked": false }),
    );
    let not_in = json!({ "code": "forbidden", "message": "You are not in this workspace" });
    assert_eq!(refused(&w.app, "keys:create", json!({ "workspaceId": outside, "label": "x" })).await, not_in);
    let list = call(&w.app, "query", "keys:list", json!({ "workspaceId": outside })).await;
    assert_eq!(list["errorData"], not_in);
    assert_eq!(refused(&w.app, "keys:revoke", json!({ "keyId": theirs })).await, not_in);
    patch(&w.app, Table::Members, &w.me, json!({ "removed": true }));
    assert_eq!(refused(&w.app, "keys:revoke", json!({ "keyId": id })).await, not_in);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_needs_a_name_and_an_open_workspace() {
    let w = world("refusals").await;
    for label in ["", " \n\t "] {
        assert_eq!(
            refused(&w.app, "keys:create", json!({ "workspaceId": w.ws, "label": label })).await,
            json!({ "code": "bad_request", "message": "Name the device this key is for" })
        );
    }
    let long = format!(" {}é", "a".repeat(59));
    let (id, _) = w.make(&long).await;
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["label"], json!(format!("{}é", "a".repeat(59))));
    let (id, _) = w.make(&"b".repeat(70)).await;
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["label"], json!("b".repeat(60)));

    patch(&w.app, Table::Workspaces, &w.ws, json!({ "deletion": { "at": 1_893_456_000_000i64 } }));
    let read_only = json!({ "code": "read_only",
        "message": "This workspace is read-only: it will be deleted on 1 January 2030. An owner can cancel in Settings." });
    assert_eq!(refused(&w.app, "keys:create", json!({ "workspaceId": w.ws, "label": "x" })).await, read_only);
    // Revoking is still allowed: a closing workspace's devices are cut off anyway.
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": id })).await, Value::Null);
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["revoked"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn revoking_stops_a_key_and_ends_its_queued_runs() {
    let w = world("revoke").await;
    let (id, _) = w.make("MacBook").await;
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": id })).await, Value::Null);
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["revoked"], true);
    assert_eq!(w.list().await[0]["revoked"], true);
    // Again: nothing more to do.
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": id })).await, Value::Null);

    // A key with a run going on its device and one waiting for it: the one going is left to stop by
    // itself (its token no longer works), and the one waiting ends, telling whoever asked.
    // TS: keys.ts:234, leave.test.ts:188
    let (busy, _) = w.make("ROG").await;
    let agent = w.agent("codex@rog", &busy, json!({}));
    let run =
        json!({ "workspaceId": w.ws, "agentId": agent, "requestedBy": w.me, "status": "running", "deviceKeyId": busy });
    let running = insert(&w.app, Table::Runs, run.clone());
    let mut waiting = run.clone();
    waiting["status"] = json!("queued");
    let queued = insert(&w.app, Table::Runs, waiting);
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": busy })).await, Value::Null);
    assert_eq!(row(&w.app, Table::ApiKeys, &busy)["revoked"], true);
    assert_eq!(row(&w.app, Table::Runs, &running)["status"], "running");
    let ended = row(&w.app, Table::Runs, &queued);
    assert_eq!(
        (&ended["status"], &ended["tail"]),
        (&json!("failed"), &json!("Not started: its device was disconnected."))
    );
    assert!(ended["endedAt"].is_number());
    let inbox = query(&w.app, "inbox:list", json!({ "workspaceId": w.ws })).await;
    let titles: Vec<_> = inbox.as_array().unwrap().iter().map(|i| i["n"]["title"].clone()).collect();
    assert_eq!(titles, [json!("codex@rog did not start")]);

    let gone = krnl_core::new_id(Table::ApiKeys);
    assert_eq!(
        refused(&w.app, "keys:revoke", json!({ "keyId": gone })).await,
        json!({ "code": "not_found", "message": "No such key" })
    );
}

/// Revoking a key whose queued runs it cannot all read changes nothing: not the key, not the runs
/// it could read (KOB-411). TS: keys.ts:234, where a read that fails throws and the mutation rolls
/// back.
#[tokio::test(flavor = "multi_thread")]
async fn a_revoke_that_cannot_read_a_queued_run_changes_nothing() {
    let w = world("revoke-damaged").await;
    let (busy, _) = w.make("ROG").await;
    let agent = w.agent("codex@rog", &busy, json!({}));
    let queued = insert(
        &w.app,
        Table::Runs,
        json!({ "workspaceId": w.ws, "agentId": agent, "requestedBy": w.me, "status": "queued", "deviceKeyId": busy }),
    );
    // A queued run on the key that the store cannot load: fields SQLite reads (JSON5, with a trailing
    // comma) but the store does not, first in the key's queue. Written through SQL, as damage would be.
    let damaged = krnl_core::new_id(Table::Runs);
    w.app
        .store
        .write(|wr| {
            let body = format!(r#"{{"workspaceId": "{}", "status": "queued", "deviceKeyId": "{busy}",}}"#, w.ws);
            let sql = format!("insert into {} (id, created, doc) values (?1, 1, ?2)", Table::Runs.name());
            Ok(wr.conn().execute(&sql, krnl_store::rusqlite::params![damaged, body])?)
        })
        .unwrap();
    let r = call(&w.app, "mutation", "keys:revoke", json!({ "keyId": busy })).await;
    assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }));
    assert_eq!(row(&w.app, Table::ApiKeys, &busy)["revoked"], false);
    assert_eq!(row(&w.app, Table::Runs, &queued)["status"], "queued");
    let r = call(&w.app, "mutation", "keys:revokeMany", json!({ "workspaceId": w.ws, "keyIds": [busy] })).await;
    assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }));
    assert_eq!(row(&w.app, Table::ApiKeys, &busy)["revoked"], false);

    // Once the row is repaired, the revoke goes through.
    w.app
        .store
        .write(|wr| Ok(wr.conn().execute(&format!("delete from {} where id = ?1", Table::Runs.name()), [&damaged])?))
        .unwrap();
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": busy })).await, Value::Null);
    assert_eq!(row(&w.app, Table::Runs, &queued)["status"], "failed");
}

#[tokio::test(flavor = "multi_thread")]
async fn key_calls_check_their_arguments() {
    let w = world("args").await;
    let (id, _) = w.make("MacBook").await;
    let full = perms("view");
    let mut extra = full.clone();
    extra["runs"] = json!("view");
    let mut short = full.clone();
    short.as_object_mut().unwrap().remove("docs");
    for bad in [
        json!({ "workspaceId": id, "label": "x" }),
        json!({ "workspaceId": w.ws }),
        json!({ "workspaceId": w.ws, "label": 1 }),
        json!({ "workspaceId": w.ws, "label": "x", "perms": null }),
        json!({ "workspaceId": w.ws, "label": "x", "perms": extra }),
        json!({ "workspaceId": w.ws, "label": "x", "perms": short }),
        json!({ "workspaceId": w.ws, "label": "x", "perms": perms("admin") }),
        json!({ "workspaceId": w.ws, "label": "x", "extra": 1 }),
    ] {
        server_error(&w.app, "mutation", "keys:create", bad).await;
    }
    server_error(&w.app, "query", "keys:list", json!({ "workspaceId": id })).await;
    server_error(&w.app, "query", "keys:list", json!({})).await;
    server_error(&w.app, "mutation", "keys:revoke", json!({ "keyId": w.ws })).await;
    server_error(&w.app, "mutation", "keys:revoke", json!({ "keyId": id, "extra": 1 })).await;
    let wrong_kind = call(&w.app, "mutation", "keys:list", json!({ "workspaceId": w.ws })).await;
    assert_eq!(wrong_kind["errorMessage"], "Could not find public function for 'keys:list'");
}

async fn project(w: &World, ws: &str, name: &str) -> String {
    text(&mutation(&w.app, "projects:create", json!({ "workspaceId": ws, "name": name })).await)
}

fn agent_grants(app: &Arc<App>, member: &str) -> usize {
    app.store.read(|r| r.count(Table::Grants, &[("memberId", json!(member))])).unwrap() as usize
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

const DAY: i64 = 24 * 60 * 60_000;

// TS: workspaceKeys.test.ts:33. Priya's refusals are the caller's own, with the caller's role set to hers.
#[tokio::test(flavor = "multi_thread")]
async fn only_an_owner_makes_a_workspace_key_for_chosen_projects_and_a_year_at_most() {
    let w = world("workspace-key").await;
    let vale = project(&w, &w.ws, "Vale").await;
    project(&w, &w.ws, "Other").await;
    insert(&w.app, Table::Members, json!({ "workspaceId": w.ws, "kind": "human", "name": "Priya", "role": "member" }));
    let make =
        json!({ "workspaceId": w.ws, "name": "release-bot", "projectIds": [vale], "level": "write", "days": 30 });
    let with = |change: Value| {
        let mut a = make.clone();
        a.as_object_mut().unwrap().extend(change.as_object().cloned().unwrap());
        a
    };

    let owners_only = json!({ "code": "forbidden", "message": "role: only an owner can make a workspace API key" });
    for role in ["member", "admin"] {
        patch(&w.app, Table::Members, &w.me, json!({ "role": role }));
        assert_eq!(refused(&w.app, "keys:createWorkspaceKey", make.clone()).await, owners_only);
    }
    patch(&w.app, Table::Members, &w.me, json!({ "role": "owner" }));

    let a_year =
        json!({ "code": "bad_request", "message": "days: a workspace key lasts from 1 day to a year (365 days)" });
    for days in [json!(366), json!(0), json!(1.5)] {
        assert_eq!(refused(&w.app, "keys:createWorkspaceKey", with(json!({ "days": days }))).await, a_year);
    }
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", with(json!({ "projectIds": [] }))).await,
        json!({ "code": "bad_request", "message": "projects: choose at least one project" })
    );
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", with(json!({ "name": "Priya" }))).await,
        json!({ "code": "conflict", "message": "name: \"Priya\" is already someone here; choose another" })
    );
    let elsewhere = text(&mutation(&w.app, "workspaces:create", json!({ "name": "Elsewhere" })).await);
    let theirs = project(&w, &elsewhere, "Theirs").await;
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", with(json!({ "projectIds": [theirs] }))).await,
        json!({ "code": "bad_request", "message": format!("projects: {theirs} is not a project in this workspace") })
    );

    let before = now();
    let made = mutation(&w.app, "keys:createWorkspaceKey", make.clone()).await;
    let after = now();
    let (id, key, agent) = (text(&made["id"]), text(&made["key"]), text(&made["agentId"]));
    assert!(key.starts_with("atlas_"), "{key}");
    let listed = query(&w.app, "keys:workspaceKeys", json!({ "workspaceId": w.ws })).await;
    let shown = &listed[0];
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(
        (&shown["_id"], &shown["name"], &shown["hint"], &shown["level"], &shown["revoked"]),
        (&json!(id), &json!("release-bot"), &json!(&key[key.len() - 4..]), &json!("write"), &json!(false))
    );
    assert_eq!(shown["projects"], json!([{ "_id": vale, "name": "Vale" }]));
    let expires = shown["expiresAt"].as_i64().unwrap();
    assert!(expires >= before + 30 * DAY && expires <= after + 30 * DAY, "{expires}");
    assert!(!listed.to_string().contains(&key));
    // Only owners see them, and they are not device keys.
    patch(&w.app, Table::Members, &w.me, json!({ "role": "admin" }));
    assert_eq!(query(&w.app, "keys:workspaceKeys", json!({ "workspaceId": w.ws })).await, json!([]));
    assert!(!ids(&w.list().await).contains(&id));
    // Its agent is a member at once, with no grant of its own: the key's projects are its access.
    let member = row(&w.app, Table::Members, &agent);
    assert_eq!(
        (&member["kind"], &member["name"], &member["role"]),
        (&json!("agent"), &json!("release-bot"), &json!("member"))
    );
    assert_eq!(member["agent"]["keyId"], json!(id));
    assert_eq!(agent_grants(&w.app, &agent), 0);
    let stored = row(&w.app, Table::ApiKeys, &id);
    assert_eq!(
        stored["perms"],
        json!({ "agents": "view", "boards": "edit", "chat": "edit", "docs": "edit", "issues": "edit" })
    );
    assert_eq!(stored["scope"]["projects"], json!([vale]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_key_names_one_new_agent_in_live_projects() {
    let w = world("workspace-key-more").await;
    let vale = project(&w, &w.ws, "Vale").await;
    let other = project(&w, &w.ws, "Other").await;
    let make = |name: &str, projects: Value| json!({ "workspaceId": w.ws, "name": name, "projectIds": projects, "level": "read", "days": 365 });
    let nameless = json!({ "code": "bad_request", "message": "name: give the agent a name, without @, < or >" });
    for name in ["", "   ", "bot@mac", "<bot>", "a>b", "two\nlines"] {
        assert_eq!(refused(&w.app, "keys:createWorkspaceKey", make(name, json!([vale]))).await, nameless);
    }
    let fifty_one: Vec<String> = (0..51).map(|_| krnl_core::new_id(Table::Projects)).collect();
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", make("bot", json!(fifty_one))).await,
        json!({ "code": "bad_request", "message": "projects: a key reaches at most 50 projects" })
    );
    // A project being deleted for good is not one to give.
    patch(&w.app, Table::Projects, &other, json!({ "deletingAt": 1_793_892_400_000i64 }));
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", make("bot", json!([vale, other]))).await,
        json!({ "code": "bad_request", "message": format!("projects: {other} is not a project in this workspace") })
    );
    patch(&w.app, Table::Projects, &other, json!({ "deletingAt": null }));

    // Each project once, cut to 60 characters and trimmed first.
    let long = format!("  {}  ", "r".repeat(70));
    let reader = mutation(&w.app, "keys:createWorkspaceKey", make(&long, json!([vale, other, vale]))).await;
    let id = text(&reader["id"]);
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["scope"]["projects"], json!([vale, other]));
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["perms"], perms("view"));
    let second = mutation(&w.app, "keys:createWorkspaceKey", make("second", json!([other]))).await;
    // Its name is now someone's.
    assert_eq!(
        refused(&w.app, "keys:createWorkspaceKey", make(&"r".repeat(60), json!([vale]))).await["code"],
        "conflict"
    );

    // Newest first; a project being deleted drops out of a key's list.
    patch(&w.app, Table::Projects, &other, json!({ "deletingAt": 1_793_892_400_000i64 }));
    let listed = query(&w.app, "keys:workspaceKeys", json!({ "workspaceId": w.ws })).await;
    assert_eq!(ids(&listed), [text(&second["id"]), id.clone()]);
    assert_eq!(listed[0]["projects"], json!([]));
    assert_eq!(listed[1]["projects"], json!([{ "_id": vale, "name": "Vale" }]));
    assert_eq!(listed[1]["name"], json!("r".repeat(60)));
    let mut fields: Vec<&str> = listed[1].as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort();
    assert_eq!(fields, ["_id", "createdAt", "expiresAt", "hint", "level", "name", "projects", "revoked"]);

    // A workspace waiting to be deleted gets no new key.
    patch(&w.app, Table::Workspaces, &w.ws, json!({ "deletion": { "at": 1_893_456_000_000i64 } }));
    assert_eq!(refused(&w.app, "keys:createWorkspaceKey", make("late", json!([vale]))).await["code"], "read_only");
    // Someone in no workspace hears that first.
    let outside = insert(&w.app, Table::Workspaces, json!({ "name": "Outside" }));
    let not_in = json!({ "code": "forbidden", "message": "You are not in this workspace" });
    let a = json!({ "workspaceId": outside, "name": "x", "projectIds": [vale], "level": "read", "days": 1 });
    assert_eq!(refused(&w.app, "keys:createWorkspaceKey", a).await, not_in);
    let list = call(&w.app, "query", "keys:workspaceKeys", json!({ "workspaceId": outside })).await;
    assert_eq!(list["errorData"], not_in);

    for bad in [
        json!({ "workspaceId": w.ws, "name": "x", "projectIds": [vale], "level": "admin", "days": 1 }),
        json!({ "workspaceId": w.ws, "name": "x", "projectIds": [w.ws], "level": "read", "days": 1 }),
        json!({ "workspaceId": w.ws, "name": "x", "projectIds": [vale], "level": "read", "days": "1" }),
        json!({ "workspaceId": w.ws, "name": "x", "projectIds": [vale], "level": "read" }),
        json!({ "workspaceId": w.ws, "name": "x", "projectIds": [vale], "level": "read", "days": 1, "extra": 1 }),
    ] {
        server_error(&w.app, "mutation", "keys:createWorkspaceKey", bad).await;
    }
    server_error(&w.app, "query", "keys:workspaceKeys", json!({ "workspaceId": vale })).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_owner_or_admin_starts_pairing_and_whoever_started_it_watches() {
    let w = world("pairing").await;
    let started = mutation(&w.app, "keys:startPairing", json!({ "workspaceId": w.ws, "label": " MacBook " })).await;
    let mut fields: Vec<&str> = started.as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort();
    assert_eq!(fields, ["code", "pairingId"]);
    let code = text(&started["code"]);
    assert_eq!(code.len(), 14);
    assert!(code.bytes().all(|b| b"ABCDEFGHJKMNPQRSTUVWXYZ23456789".contains(&b)), "{code}");
    let id = text(&started["pairingId"]);
    let stored = row(&w.app, Table::Pairings, &id);
    assert_eq!((&stored["label"], &stored["perms"]), (&json!("MacBook"), &perms("edit")));
    assert!(!stored.to_string().contains(&code), "only the code's hash is kept");
    let watch = |id: &str| json!({ "pairingId": id });
    assert_eq!(query(&w.app, "keys:pairing", watch(&id)).await, json!({ "state": "waiting", "found": [] }));
    let invited = json!({ "workspaceId": w.ws, "label": "Hosted bot", "invited": true });
    let invited = text(&mutation(&w.app, "keys:startPairing", invited).await["pairingId"]);
    assert_eq!(row(&w.app, Table::Pairings, &invited)["invited"], true);
    let not_invited = json!({ "workspaceId": w.ws, "label": "x", "invited": false });
    let not_invited = text(&mutation(&w.app, "keys:startPairing", not_invited).await["pairingId"]);
    assert!(row(&w.app, Table::Pairings, &not_invited).get("invited").is_none());

    // Someone else's pairing: an owner or admin watches it, a member does not. Their own they do.
    let sam =
        insert(&w.app, Table::Members, json!({ "workspaceId": w.ws, "kind": "human", "name": "Sam", "role": "admin" }));
    patch(&w.app, Table::Pairings, &invited, json!({ "createdBy": sam }));
    assert_eq!(query(&w.app, "keys:pairing", watch(&invited)).await["state"], "waiting");
    patch(&w.app, Table::Members, &w.me, json!({ "role": "member" }));
    assert_eq!(query(&w.app, "keys:pairing", watch(&invited)).await, Value::Null);
    assert_eq!(query(&w.app, "keys:pairing", watch(&id)).await["state"], "waiting");
    assert_eq!(
        refused(&w.app, "keys:startPairing", json!({ "workspaceId": w.ws, "label": "x" })).await,
        json!({ "code": "forbidden", "message": "Only an owner or admin can connect devices" })
    );
    patch(&w.app, Table::Members, &w.me, json!({ "role": "owner" }));

    assert_eq!(
        refused(&w.app, "keys:startPairing", json!({ "workspaceId": w.ws, "label": "  " })).await,
        json!({ "code": "bad_request", "message": "Name the device" })
    );
    assert_eq!(query(&w.app, "keys:pairing", watch(&krnl_core::new_id(Table::Pairings))).await, Value::Null);
    patch(&w.app, Table::Pairings, &id, json!({ "expiresAt": 1_000 }));
    assert_eq!(query(&w.app, "keys:pairing", watch(&id)).await, json!({ "state": "expired", "found": [] }));
    let found = json!([{ "name": "codex", "ready": true }]);
    patch(
        &w.app,
        Table::Pairings,
        &id,
        json!({ "keyId": krnl_core::new_id(Table::ApiKeys), "device": "mac", "found": found }),
    );
    assert_eq!(
        query(&w.app, "keys:pairing", watch(&id)).await,
        json!({ "state": "connected", "device": "mac", "found": found })
    );

    patch(&w.app, Table::Workspaces, &w.ws, json!({ "deletion": { "at": 1_893_456_000_000i64 } }));
    assert_eq!(
        refused(&w.app, "keys:startPairing", json!({ "workspaceId": w.ws, "label": "x" })).await["code"],
        "read_only"
    );
    let outside = insert(&w.app, Table::Workspaces, json!({ "name": "Outside" }));
    let theirs = insert(&w.app, Table::Pairings, json!({ "workspaceId": outside, "label": "x", "createdBy": sam }));
    let not_in = json!({ "code": "forbidden", "message": "You are not in this workspace" });
    assert_eq!(refused(&w.app, "keys:startPairing", json!({ "workspaceId": outside, "label": "x" })).await, not_in);
    assert_eq!(call(&w.app, "query", "keys:pairing", watch(&theirs)).await["errorData"], not_in);

    for bad in [
        json!({ "workspaceId": w.ws, "label": "x", "invited": null }),
        json!({ "workspaceId": w.ws, "label": "x", "invited": "yes" }),
        json!({ "workspaceId": w.ws, "label": "x", "perms": perms("all") }),
        json!({ "workspaceId": id, "label": "x" }),
    ] {
        server_error(&w.app, "mutation", "keys:startPairing", bad).await;
    }
    server_error(&w.app, "query", "keys:pairing", json!({ "pairingId": w.ws })).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn revoking_many_skips_what_cannot_go() {
    let w = world("revoke-many").await;
    let (a, _) = w.make("A").await;
    let (b, _) = w.make("B").await;
    let (was, _) = w.make("Revoked").await;
    mutation(&w.app, "keys:revoke", json!({ "keyId": was })).await;
    let elsewhere = text(&mutation(&w.app, "workspaces:create", json!({ "name": "Elsewhere" })).await);
    let theirs = text(&mutation(&w.app, "keys:create", json!({ "workspaceId": elsewhere, "label": "x" })).await["id"]);
    let gone = krnl_core::new_id(Table::ApiKeys);
    let many = |ids: Value| json!({ "workspaceId": w.ws, "keyIds": ids });

    let r = mutation(&w.app, "keys:revokeMany", many(json!([a, b, a, gone, theirs, was]))).await;
    assert_eq!(
        r,
        json!({ "done": 2, "skipped": [
            { "id": gone, "reason": "gone" },
            { "id": theirs, "reason": "gone" },
            { "id": was, "reason": "already revoked" },
        ] })
    );
    for id in [&a, &b] {
        assert_eq!(row(&w.app, Table::ApiKeys, id)["revoked"], true);
    }
    assert_eq!(row(&w.app, Table::ApiKeys, &theirs)["revoked"], false);
    assert_eq!(mutation(&w.app, "keys:revokeMany", many(json!([]))).await, json!({ "done": 0, "skipped": [] }));
    let too_many = vec![&a; 101];
    assert_eq!(
        refused(&w.app, "keys:revokeMany", many(json!(too_many))).await,
        json!({ "code": "bad_request", "message": "ids: change at most 100 keys at once, not 101" })
    );

    // A key with a run waiting for its device: the run ends with the key.
    let (busy, _) = w.make("ROG").await;
    let (c, _) = w.make("C").await;
    let agent = w.agent("codex@rog", &busy, json!({}));
    let queued = insert(
        &w.app,
        Table::Runs,
        json!({ "workspaceId": w.ws, "agentId": agent, "requestedBy": w.me, "status": "queued", "deviceKeyId": busy }),
    );
    assert_eq!(mutation(&w.app, "keys:revokeMany", many(json!([busy]))).await, json!({ "done": 1, "skipped": [] }));
    assert_eq!(row(&w.app, Table::ApiKeys, &busy)["revoked"], true);
    assert_eq!(row(&w.app, Table::Runs, &queued)["status"], "failed");

    patch(&w.app, Table::Members, &w.me, json!({ "role": "member" }));
    assert_eq!(
        refused(&w.app, "keys:revokeMany", many(json!([c]))).await,
        json!({ "code": "forbidden", "message": "Only an owner or admin can revoke keys" })
    );
    let outside = insert(&w.app, Table::Workspaces, json!({ "name": "Outside" }));
    assert_eq!(
        refused(&w.app, "keys:revokeMany", json!({ "workspaceId": outside, "keyIds": [c] })).await,
        json!({ "code": "forbidden", "message": "You are not in this workspace" })
    );
    server_error(&w.app, "mutation", "keys:revokeMany", many(json!([w.ws]))).await;
    server_error(&w.app, "mutation", "keys:revokeMany", json!({ "workspaceId": w.ws })).await;
}
