//! Agent keys through `/api/rpc`, called the way the UI calls them: making a device's key, listing
//! and revoking keys, with the refusals. Ports of hub/convex/keys.test.ts and workspaceKeys.test.ts
//! where they go through these functions. What they check of the agent API (the dispatcher, runs,
//! history) is its own track's; what they check of `redeemPairing`, `keyFor` and `readOnly`, which
//! have no RPC, is in src/functions/keys/tests.rs.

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

// TS: workspaceKeys.test.ts:116, "they are not device keys".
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
async fn revoking_stops_a_key_and_waits_for_its_queued_runs() {
    let w = world("revoke").await;
    let (id, _) = w.make("MacBook").await;
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": id })).await, Value::Null);
    assert_eq!(row(&w.app, Table::ApiKeys, &id)["revoked"], true);
    assert_eq!(w.list().await[0]["revoked"], true);
    // Again: nothing more to do.
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": id })).await, Value::Null);

    // A key with a run waiting for its device: ending that run is the runs port's (failQueued), so the
    // revoke is refused as not ported, and nothing of it is kept.
    let (busy, _) = w.make("ROG").await;
    let agent = w.agent("codex@rog", &busy, json!({}));
    let run =
        json!({ "workspaceId": w.ws, "agentId": agent, "requestedBy": w.me, "status": "running", "deviceKeyId": busy });
    let running = insert(&w.app, Table::Runs, run.clone());
    assert_eq!(mutation(&w.app, "keys:revoke", json!({ "keyId": busy })).await, Value::Null);
    patch(&w.app, Table::ApiKeys, &busy, json!({ "revoked": false }));
    patch(&w.app, Table::Runs, &running, json!({ "status": "queued" }));
    assert_eq!(
        refused(&w.app, "keys:revoke", json!({ "keyId": busy })).await,
        json!({ "code": "unported", "message": "Not in the desktop app yet" })
    );
    assert_eq!(row(&w.app, Table::ApiKeys, &busy)["revoked"], false);

    let gone = krnl_core::new_id(Table::ApiKeys);
    assert_eq!(
        refused(&w.app, "keys:revoke", json!({ "keyId": gone })).await,
        json!({ "code": "not_found", "message": "No such key" })
    );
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
