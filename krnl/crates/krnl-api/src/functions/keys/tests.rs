//! What the agent API asks of a bearer token, and the hashing and secrets, checked against what
//! today's TypeScript gives for the same input. Rows are put in the store directly, as today's tests
//! set them up with `t.run`.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Store};
use serde_json::{json, Value};

use super::*;
use crate::functions::fields;
use crate::{App, Identity};

struct World {
    app: App,
    ws: String,
    owner: String,
}

impl World {
    fn new(name: &str) -> World {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("krnl-keys-{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[6u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|rohit".into(), name: "Rohit".into(), email: String::new() };
        let mut w = World { app: App::new(store, me, None), ws: String::new(), owner: String::new() };
        let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|rohit", "name": "Rohit" }));
        w.ws = w.put(Table::Workspaces, json!({ "name": "Studio", "color": "#000", "createdBy": user }));
        w.owner = w.put(
            Table::Members,
            json!({ "workspaceId": w.ws, "kind": "human", "userId": user, "name": "Rohit", "role": "owner" }),
        );
        w
    }

    fn put(&self, table: Table, v: Value) -> String {
        self.app.store.write(|w| w.insert(table, fields(v))).unwrap()
    }

    fn patch(&self, table: Table, id: &str, v: Value) {
        self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
    }

    fn read<T>(&self, f: impl FnOnce(&Read) -> AppResult<T>) -> AppResult<T> {
        self.app.store.read(|r| Ok(f(r))).unwrap()
    }

    /// A key as `create` or `createWorkspaceKey` stores it: its hash, never the key.
    fn key(&self, token: &str, scope: Option<Value>) -> String {
        let mut k = json!({ "workspaceId": self.ws, "label": "mac", "tokenHash": sha256(token), "hint": hint_of(token),
                            "perms": Perms::ALL_EDIT, "createdBy": self.owner, "revoked": false });
        if let Some(s) = scope {
            k["scope"] = s;
        }
        self.put(Table::ApiKeys, k)
    }

    fn key_for(&self, token: &str) -> AppResult<Option<Doc>> {
        self.read(|r| key_for(r, &sha256(token)))
    }

    fn read_only(&self, token: &str) -> bool {
        self.read(|r| read_only(r, &sha256(token))).unwrap()
    }
}

fn scope(level: &str, expires_at: f64) -> Value {
    json!({ "projects": [], "level": level, "expiresAt": expires_at })
}

fn refusal(e: AppError) -> (&'static str, String) {
    match e {
        AppError::App { code, message } => (code, message),
        other => panic!("not an app error: {other:?}"),
    }
}

const DAY: f64 = 24.0 * 60.0 * 60_000.0;

#[test]
fn hashes_and_secrets_are_what_todays_backend_makes() {
    // From node: crypto.createHash('sha256') over TextEncoder's bytes, as keys.ts sha256 hashes.
    assert_eq!(sha256("atlas_test"), "d05828b0951871b20cb8561f7a055c3831b1d95a0f25d4ba3033ec40b95ce4cc");
    assert_eq!(sha256("é😀"), "1184d1f608158eea09d297565575892231550c403aaa913008d867a97cfd5c76");
    // From node: keys.ts newSecret's encoding of the bytes 3, 11, 19, ... 251.
    let bytes: Vec<u8> = (0..32).map(|i| i * 8 + 3).collect();
    assert_eq!(secret_of("atlas_", &bytes), "atlas_AwsTGyMrMztDS1NbY2tze4OLk5ujq7O7w8vT2-Pr8_s");
    let key = new_key();
    assert!(key.starts_with("atlas_") && key.len() == 6 + 43, "{key}");
    assert!(key[6..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{key}");
    assert_ne!(new_key(), key);
    assert_eq!(hint_of(&key), &key[key.len() - 4..]);
}

#[test]
fn a_live_key_is_found_by_its_hash() {
    let w = World::new("live");
    let id = w.key("atlas_mac", None);
    assert_eq!(w.key_for("atlas_mac").unwrap().map(|k| k["_id"].clone()), Some(json!(id)));
    assert!(w.key_for("atlas_other").unwrap().is_none());
    // A revoked key is no key.
    w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    assert!(w.key_for("atlas_mac").unwrap().is_none());
}

#[test]
fn an_expired_workspace_key_is_refused_with_the_day_it_expired() {
    let w = World::new("expired");
    let id = w.key("atlas_bot", Some(scope("write", now_ms() + 7.0 * DAY)));
    assert!(w.key_for("atlas_bot").unwrap().is_some());
    // TS: workspaceKeys.test.ts:181, the day as Date.UTC(2026, 0, 2, 12) is.
    w.patch(Table::ApiKeys, &id, json!({ "scope": scope("write", 1_767_355_200_000.0) }));
    let (code, message) = refusal(w.key_for("atlas_bot").unwrap_err());
    assert_eq!(code, "unauthorized");
    assert_eq!(
        message,
        "This workspace API key expired on 2 January 2026. An owner can make a new one in Settings, under Devices."
    );
    // Revoked says nothing about when it ended.
    w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    assert!(w.key_for("atlas_bot").unwrap().is_none());
}

#[test]
fn a_key_in_a_workspace_waiting_to_be_deleted_is_refused() {
    let w = World::new("closing");
    w.key("atlas_mac", None);
    w.patch(Table::Workspaces, &w.ws, json!({ "deletion": { "at": 1_893_456_000_000i64 } }));
    let (code, message) = refusal(w.key_for("atlas_mac").unwrap_err());
    assert_eq!(code, "read_only");
    assert_eq!(
        message,
        "This workspace is read-only: it will be deleted on 1 January 2030. An owner can cancel in Settings."
    );
}

#[test]
fn only_a_read_workspace_key_is_read_only() {
    let w = World::new("read-only");
    w.key("atlas_reader", Some(scope("read", now_ms() + DAY)));
    w.key("atlas_writer", Some(scope("write", now_ms() + DAY)));
    w.key("atlas_mac", None);
    assert!(w.read_only("atlas_reader"));
    assert!(!w.read_only("atlas_writer"));
    assert!(!w.read_only("atlas_mac"));
    assert!(!w.read_only("atlas_nobody"));
}

#[test]
fn two_keys_with_one_hash_are_an_error_not_a_choice() {
    let w = World::new("twice");
    w.key("atlas_mac", None);
    w.key("atlas_mac", None);
    assert!(matches!(w.key_for("atlas_mac"), Err(AppError::Internal(_))));
    assert!(matches!(w.read(|r| read_only(r, &sha256("atlas_mac"))), Err(AppError::Internal(_))));
}
