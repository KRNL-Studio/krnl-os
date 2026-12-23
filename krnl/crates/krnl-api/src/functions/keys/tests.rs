//! The functions the agent API calls, which have no RPC: redeeming a pairing code with its rate
//! limits (hub/convex/keys.test.ts), and what a bearer token is (`keyFor`, `readOnly`, `agentKey`).
//! The hashing and secrets are checked against what today's TypeScript gives for the same input.
//! Rows are put in the store directly, as today's tests set them up with `t.run`.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::test_support::{test_dir, TempDir};
use krnl_store::{Doc, Read, Store, Write};
use serde_json::{json, Value};

use super::*;
use crate::functions::{fields, Mutation, Query};
use crate::{App, Identity};

struct World {
    app: App,
    ws: String,
    owner: String,
    _dir: Option<TempDir>,
}

impl World {
    fn new(name: &str) -> World {
        let dir = test_dir(&format!("krnl-keys-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
        let mut w = World { _dir: Some(dir), app: App::new(store, me, None), ws: String::new(), owner: String::new() };
        let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|rohan", "name": "Rohan" }));
        w.ws = w.put(Table::Workspaces, json!({ "name": "Studio", "color": "#000", "createdBy": user }));
        w.owner = w.put(
            Table::Members,
            json!({ "workspaceId": w.ws, "kind": "human", "userId": user, "name": "Rohan", "role": "owner" }),
        );
        w
    }

    fn put(&self, table: Table, v: Value) -> String {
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

    fn patch(&self, table: Table, id: &str, v: Value) {
        self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
    }

    fn row(&self, table: Table, id: &str) -> Value {
        Value::Object(self.app.store.read(|r| r.get(table, id)).unwrap().unwrap())
    }

    fn read<T>(&self, f: impl FnOnce(&Read) -> AppResult<T>) -> AppResult<T> {
        self.app.store.read(|r| Ok(f(r))).unwrap()
    }

    /// One mutation, kept only if it succeeds, as `/api/rpc` runs one.
    fn write<T>(&self, f: impl FnOnce(&Ctx, &Write) -> AppResult<T>) -> AppResult<T> {
        let ctx = Ctx::new(&self.app, &self.app.identity);
        self.app
            .store
            .write(|w| f(&ctx, w).map_err(anyhow::Error::from))
            .map_err(|e| e.downcast::<AppError>().unwrap_or_else(AppError::Internal))
    }

    fn mutation(&self, f: Mutation, a: Value) -> AppResult<Value> {
        self.write(|ctx, w| f(ctx, w, a))
    }

    fn query(&self, f: Query, a: Value) -> Value {
        let ctx = Ctx::new(&self.app, &self.app.identity);
        self.read(|r| f(&ctx, r, a)).unwrap().into_inner()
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

    fn agent_key(&self, token: &str) -> Option<Value> {
        self.read(|r| agent_key(r, &sha256(token))).unwrap()
    }

    /// A pairing started in Settings: its id and code.
    fn start(&self, label: &str, more: Value) -> (String, String) {
        let mut a = json!({ "workspaceId": self.ws, "label": label });
        a.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        let v = self.mutation(start_pairing, a).unwrap();
        (v["pairingId"].as_str().unwrap().into(), v["code"].as_str().unwrap().into())
    }

    fn redeem(&self, ip: &str, code: &str, device: &str, now: f64) -> Value {
        let a = json!({ "code": code, "device": device, "found": [] });
        self.write(|_, w| redeem_at(w, Some(ip), a, now, None)).unwrap()
    }

    fn redeem_with(&self, code: &str, device: &str, token: &str, now: f64) -> Value {
        let a = json!({ "code": code, "device": device, "found": [] });
        self.write(|_, w| redeem_at(w, None, a, now, Some(&sha256(token)))).unwrap()
    }

    fn pairing(&self, id: &str) -> Value {
        self.query(pairing, json!({ "pairingId": id }))
    }

    fn agent(&self, name: &str, key: &str, more: Value) -> String {
        let mut m = json!({ "workspaceId": self.ws, "kind": "agent", "name": name, "role": "member",
                            "agent": { "runtime": "local", "createdBy": self.owner, "keyId": key } });
        m.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        self.put(Table::Members, m)
    }

    fn key_of(&self, member: &str) -> Value {
        self.row(Table::Members, member)["agent"]["keyId"].clone()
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
const BAD_CODE: &str = "ZZZZZZZZZZZZZZ";

#[test]
fn hashes_secrets_and_codes_are_what_todays_backend_makes() {
    // From node: crypto.createHash('sha256') over TextEncoder's bytes, as keys.ts sha256 hashes.
    assert_eq!(sha256("atlas_test"), "d05828b0951871b20cb8561f7a055c3831b1d95a0f25d4ba3033ec40b95ce4cc");
    assert_eq!(sha256("é😀"), "1184d1f608158eea09d297565575892231550c403aaa913008d867a97cfd5c76");
    assert_eq!(caller_key(Some("203.0.113.20")), "ip:8c7e51bf9187c046818b9605a689c59d8c08aa9b5fb89277ca48f47805bf79b4");
    assert_eq!(caller_key(Some("")), "ip:unknown");
    assert_eq!(caller_key(None), "ip:unknown");
    // From node: keys.ts newSecret's encoding of the bytes 3, 11, 19, ... 251.
    let bytes: Vec<u8> = (0..32).map(|i| i * 8 + 3).collect();
    assert_eq!(secret_of("atlas_", &bytes), "atlas_AwsTGyMrMztDS1NbY2tze4OLk5ujq7O7w8vT2-Pr8_s");
    let key = new_key();
    assert!(key.starts_with("atlas_") && key.len() == 6 + 43, "{key}");
    assert!(key[6..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{key}");
    assert_ne!(new_key(), key);
    assert_eq!(hint_of(&key), &key[key.len() - 4..]);
    // From node: startPairing's code for the bytes 250, 13, 32, ... 241.
    let bytes: Vec<u8> = (0..14).map(|i: u32| ((i * 19 + 250) % 256) as u8).collect();
    assert_eq!(code_of(&bytes), "CQBXJ6SDZM8UF3");
}

// TS: keys.test.ts:14 (SEC-12). Pairing attempts are charged to the caller's address. A bad-code flood
// from one address must not stop a device on another address from pairing with a real code.
#[test]
fn a_flood_of_bad_pairing_codes_from_one_address_does_not_block_another_address() {
    let w = World::new("flood");
    let now = now_ms();
    let (_, code) = w.start("MacBook", json!({}));
    for _ in 0..20 {
        let r = w.redeem("198.51.100.9", BAD_CODE, "attacker", now);
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap().contains("expired"), "{r}");
    }
    let r = w.redeem("198.51.100.9", BAD_CODE, "attacker", now);
    assert_eq!(r, json!({ "ok": false, "error": "Too many tries; wait a minute" }));
    let r = w.redeem("203.0.113.20", &code, "macbook", now);
    assert_eq!((&r["ok"], &r["label"]), (&json!(true), &json!("MacBook")), "{r}");
    // Its tokens come back as time passes: twenty a minute.
    let r = w.redeem("198.51.100.9", BAD_CODE, "attacker", now + 3_000.0);
    assert_eq!(r["error"], USED_OR_EXPIRED);
    let r = w.redeem("198.51.100.9", BAD_CODE, "attacker", now + 3_000.0);
    assert_eq!(r["error"], TOO_MANY_TRIES);
}

// TS: keys.test.ts:39.
#[test]
fn pairing_is_also_held_to_a_global_ceiling_across_addresses() {
    let w = World::new("ceiling");
    let now = now_ms();
    // 200 attempts in all, each from its own address, use up the global bucket.
    for i in 0..200 {
        let r = w.redeem(&format!("10.1.{}.{}", i / 250, i % 250), BAD_CODE, "attacker", now);
        assert_eq!(r, json!({ "ok": false, "error": USED_OR_EXPIRED }));
    }
    let r = w.redeem("10.9.9.9", BAD_CODE, "attacker", now);
    assert_eq!(r, json!({ "ok": false, "error": "Too many tries; wait a minute" }));
    // Another database has buckets of its own.
    let other = World::new("ceiling-other");
    assert_eq!(other.redeem("10.9.9.9", BAD_CODE, "attacker", now)["error"], USED_OR_EXPIRED);
}

#[test]
fn a_code_makes_the_devices_key_once() {
    let w = World::new("redeem");
    let now = now_ms();
    let viewer = json!({ "agents": "view", "boards": "view", "chat": "view", "docs": "none", "issues": "comment" });
    let (id, code) = w.start("  MacBook  ", json!({ "perms": viewer }));
    let p = w.row(Table::Pairings, &id);
    assert_eq!((&p["label"], &p["perms"], &p["createdBy"]), (&json!("MacBook"), &viewer, &json!(w.owner)));
    assert_eq!(p["codeHash"], json!(sha256(&code)));
    assert!(p.get("invited").is_none());
    assert_eq!(w.pairing(&id), json!({ "state": "waiting", "found": [] }));

    let found: Vec<Value> =
        (0..12).map(|i| json!({ "name": format!("tool{i}"), "ready": i % 2 == 0, "note": "on PATH" })).collect();
    let mut tried = json!({ "code": format!("  {}\n", code.to_lowercase()), "device": "m".repeat(70), "found": found });
    tried["found"][0].as_object_mut().unwrap().remove("note");
    let r = w.write(|_, wr| redeem_at(wr, None, tried.clone(), now, None)).unwrap();
    let key = r["key"].as_str().unwrap().to_owned();
    assert_eq!(r, json!({ "ok": true, "key": key, "workspace": "Studio", "label": "MacBook", "invited": false }));
    let p = w.row(Table::Pairings, &id);
    let k = w.read(|r| key_for(r, &sha256(&key))).unwrap().unwrap();
    assert_eq!(p["keyId"], k["_id"]);
    assert_eq!(p["device"], json!("m".repeat(60)));
    assert_eq!(p["found"].as_array().unwrap().len(), 10);
    assert_eq!(p["found"][0], json!({ "name": "tool0", "ready": true }));
    assert_eq!(p["found"][1], json!({ "name": "tool1", "ready": false, "note": "on PATH" }));
    assert_eq!((&k["label"], &k["perms"], &k["createdBy"]), (&json!("MacBook"), &viewer, &json!(w.owner)));
    assert_eq!((&k["hint"], &k["revoked"]), (&json!(&key[key.len() - 4..]), &json!(false)));
    assert!(!k.contains_key("invited") && !k.contains_key("scope"));
    let state = w.pairing(&id);
    assert_eq!((&state["state"], &state["device"]), (&json!("connected"), &json!("m".repeat(60))));
    assert_eq!(state["found"], p["found"]);

    // Used once, it is used.
    let again = w.write(|_, wr| redeem_at(wr, None, tried, now, None)).unwrap();
    assert_eq!(again, json!({ "ok": false, "error": USED_OR_EXPIRED }));

    // Past its fifteen minutes, it is expired.
    let (late, code) = w.start("ROG", json!({}));
    let expires = w.row(Table::Pairings, &late)["expiresAt"].as_f64().unwrap();
    assert!((expires - now - 15.0 * 60_000.0).abs() < 60_000.0, "{expires}");
    w.patch(Table::Pairings, &late, json!({ "expiresAt": now - 1.0 }));
    assert_eq!(w.redeem("10.0.0.1", &code, "rog", now)["error"], USED_OR_EXPIRED);
    assert_eq!(w.pairing(&late)["state"], "expired");

    // An invited agent's key says so.
    let (_, code) = w.start("Hosted bot", json!({ "invited": true }));
    let r = w.redeem("10.0.0.2", &code, "cloud", now);
    assert_eq!((&r["ok"], &r["invited"]), (&json!(true), &json!(true)));
    let k = w.read(|rd| key_for(rd, &sha256(r["key"].as_str().unwrap()))).unwrap().unwrap();
    assert_eq!(k["invited"], true);

    // A workspace that has gone is named as KRNL OS.
    let (_, code) = w.start("Last", json!({}));
    w.patch(Table::Workspaces, &w.ws, json!({ "name": null }));
    assert_eq!(w.redeem("10.0.0.3", &code, "last", now)["workspace"], "KRNL OS");
}

// TS: keys.ts:125. Setting a device up again moves its agents, and the agents they host, to the new key.
#[test]
fn setting_a_device_up_again_takes_over_its_agents_with_proof() {
    let w = World::new("take-over");
    let now = now_ms();
    let old = w.key("atlas_old", None);
    let host = w.agent("codex@mac", &old, json!({}));
    let named = w.agent("reviewer", &old, json!({ "agent": { "runtime": "local", "keyId": old, "hostId": host } }));
    let resting = w.agent("claude@mac", &old, json!({ "archivedAt": 1_793_892_400_000i64 }));
    let gone = w.agent("gemini@mac", &old, json!({ "removed": true }));
    let elsewhere = w.agent("codex@rog", &old, json!({}));
    // Someone else's machine of the same name, and an invited key, are not this device.
    let sam = w.put(Table::Members, json!({ "workspaceId": w.ws, "kind": "human", "name": "Sam", "role": "member" }));
    let theirs = w.key("atlas_sams", None);
    w.patch(Table::ApiKeys, &theirs, json!({ "createdBy": sam }));
    let sams = w.agent("codex2@mac", &theirs, json!({}));
    let invited = w.key("atlas_invited", None);
    w.patch(Table::ApiKeys, &invited, json!({ "invited": true }));
    let bot = w.agent("bot@mac", &invited, json!({}));

    // Even the matching bearer cannot make an invitation take over the hosts.
    let (_, code) = w.start("Hosted", json!({ "invited": true }));
    assert_eq!(w.redeem_with(&code, "mac", "atlas_old", now)["ok"], true);
    assert!(w.key_for("atlas_old").unwrap().is_some());
    assert_eq!(w.key_of(&host), json!(old));

    w.key("atlas_other", None);
    let (id, code) = w.start("MacBook", json!({}));
    let denied = w.redeem("10.0.0.1", &code, "mac", now);
    assert_eq!(denied["ok"], false);
    for token in ["atlas_wrong", "atlas_other", "atlas_sams", "atlas_invited"] {
        assert!(w.redeem_with(&code, "mac", token, now) == denied);
    }
    w.patch(Table::Pairings, &id, json!({"createdBy":sam}));
    assert!(w.redeem_with(&code, "mac", "atlas_old", now) == denied);
    w.patch(Table::Pairings, &id, json!({"createdBy":w.owner}));
    assert_eq!(w.key_of(&host), json!(old));
    assert_eq!(w.key_of(&named), json!(old));
    let result = w.redeem_with(&code, "mac", "atlas_old", now);
    assert_eq!(result["ok"], true);
    assert!(w.key_for("atlas_old").unwrap().is_none());
    assert!(w.key_for(result["key"].as_str().unwrap()).unwrap().is_some());
    let (_, retry) = w.start("MacBook", json!({}));
    assert!(w.redeem_with(&retry, "mac", "atlas_old", now) == denied);
    let new = w.row(Table::Pairings, &id)["keyId"].clone();
    for moved in [&host, &named, &resting] {
        assert_eq!(w.key_of(moved), new, "{}", w.row(Table::Members, moved)["name"]);
    }
    assert_eq!(w.row(Table::Members, &named)["agent"]["hostId"], json!(host));
    for kept in [&gone, &elsewhere] {
        assert_eq!(w.key_of(kept), json!(old));
    }
    assert_eq!(w.key_of(&sams), json!(theirs));
    assert_eq!(w.key_of(&bot), json!(invited));
}

#[test]
fn a_live_key_from_another_workspace_cannot_claim_a_name_or_be_rotated() {
    let w = World::new("foreign-key");
    let now = now_ms();
    let (id, first) = w.start("Other workspace", json!({}));
    // Keep the same creator to check the workspace independently of ownership.
    w.patch(Table::Pairings, &id, json!({"workspaceId":"elsewhere"}));
    let foreign = w.redeem("10.0.0.1", &first, "mac", now);
    let token = foreign["key"].as_str().unwrap();
    let key = w.row(Table::Pairings, &id)["keyId"].as_str().unwrap().to_owned();
    let (_, local) = w.start("Here", json!({}));
    assert_eq!(w.redeem("10.0.0.1", &local, "mac", now)["ok"], true);
    let (_, next) = w.start("Here", json!({}));
    let denied = w.redeem("10.0.0.1", &next, "mac", now);
    assert_eq!(denied["ok"], false);
    assert!(w.redeem_with(&next, "mac", token, now) == denied);
    let a = json!({"code":next,"device":"legacy","computer":"desk","found":[]});
    let result = w.write(|_, wr| redeem_at(wr, None, a, now, Some(&sha256(token)))).unwrap();
    assert_eq!(result["device"], "desk");
    assert_eq!(w.row(Table::ApiKeys, &key)["revoked"], false);
}

#[test]
fn desktop_pairing_checks_the_workspace_when_the_code_is_spent() {
    let w = World::new("desktop-names");
    let now = now_ms();
    let pair = |code: &str, computer: &str| {
        let a = json!({"code":code, "device":"mac", "computer":computer, "found":[]});
        w.write(|_, wr| redeem_at(wr, None, a, now, None)).unwrap()
    };
    let (_, first) = w.start("mac", json!({}));
    let (_, second) = w.start("mac", json!({}));
    let (id, standalone) = w.start("Work laptop", json!({}));
    assert_eq!(w.redeem("10.0.0.1", &standalone, "mac", now)["ok"], true);
    // Both codes existed before this device arrived. It has not polled yet.
    assert_eq!(pair(&first, "mac")["device"], "mac-app");
    let old = w.row(Table::Pairings, &id)["keyId"].as_str().unwrap().to_owned();
    let host = w.agent("codex@mac", &old, json!({}));
    assert_eq!(pair(&second, "mac")["device"], "mac-app-2");
    assert_eq!(w.key_of(&host), old);
    let (_, manual) = w.start("Different label", json!({}));
    assert_eq!(w.redeem("10.0.0.1", &manual, "MAC-APP", now)["ok"], false);
    let (_, free) = w.start("desk", json!({}));
    assert_eq!(pair(&free, "desk")["device"], "desk");
    w.patch(Table::ApiKeys, &old, json!({"revoked":true}));
    let (new_id, retry) = w.start("mac", json!({}));
    assert_eq!(pair(&retry, "mac")["device"], "mac");
    assert_eq!(w.key_of(&host), w.row(Table::Pairings, &new_id)["keyId"]);
}

#[test]
fn labels_and_agents_also_reserve_names_and_the_search_is_bounded() {
    let w = World::new("desktop-labels");
    let old = w.key("atlas_standalone", None);
    w.agent("claude-code@mac-app", &old, json!({"archivedAt": 1}));
    let (_, code) = w.start("mac", json!({}));
    let a = json!({"code":code, "device":"unused", "computer":"mac", "found":[]});
    let result = w.write(|_, wr| redeem_at(wr, None, a, now_ms(), None)).unwrap();
    assert_eq!(result["label"], "mac-app-2");
    let mut taken = HashSet::from(["mac".to_owned(), "mac-app".to_owned()]);
    taken.extend((2..=99).map(|i| format!("mac-app-{i}")));
    assert_eq!(desktop_name("mac", &taken), None);
    taken.remove("mac-app-4");
    assert_eq!(desktop_name("mac", &taken).as_deref(), Some("mac-app-4"));
}

#[test]
fn a_live_key_is_found_by_its_hash() {
    let w = World::new("live");
    let id = w.key("atlas_mac", None);
    assert_eq!(w.key_for("atlas_mac").unwrap().map(|k| k["_id"].clone()), Some(json!(id)));
    assert!(w.key_for("atlas_other").unwrap().is_none());
    assert_eq!(w.agent_key("atlas_mac"), Some(json!({ "label": "mac" })));
    assert_eq!(w.agent_key("atlas_other"), None);
    // A revoked key is no key.
    w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    assert!(w.key_for("atlas_mac").unwrap().is_none());
    assert_eq!(w.agent_key("atlas_mac"), None);
}

// TS: workspaceKeys.test.ts:117, through keyFor, which the agent API refuses an expired or revoked key by.
#[test]
fn an_expired_key_is_refused_with_the_day_it_expired_and_a_revoked_one_stops_at_once() {
    let w = World::new("expired");
    let vale = w.put(
        Table::Projects,
        json!({ "workspaceId": w.ws, "name": "Vale", "key": "VAL", "color": "#111", "status": "active",
                "nextIssueNumber": 1, "order": 1 }),
    );
    let make = |name: &str| {
        let a = json!({ "workspaceId": w.ws, "name": name, "projectIds": [vale], "level": "write", "days": 7 });
        w.mutation(create_workspace_key, a).unwrap()
    };
    let expiring = make("short-lived");
    let revoking = make("revoked-bot");
    let token = |k: &Value| k["key"].as_str().unwrap().to_owned();
    assert!(w.key_for(&token(&expiring)).unwrap().is_some());
    assert!(w.key_for(&token(&revoking)).unwrap().is_some());

    let id = expiring["id"].as_str().unwrap();
    let mut scope = w.row(Table::ApiKeys, id)["scope"].clone();
    scope["expiresAt"] = json!(1_767_355_200_000i64);
    w.patch(Table::ApiKeys, id, json!({ "scope": scope }));
    let (code, message) = refusal(w.key_for(&token(&expiring)).unwrap_err());
    assert_eq!(code, "unauthorized");
    assert_eq!(
        message,
        "This workspace API key expired on 2 January 2026. An owner can make a new one in Settings, under Devices."
    );

    w.mutation(revoke, json!({ "keyId": revoking["id"] })).unwrap();
    assert!(w.key_for(&token(&revoking)).unwrap().is_none());
    let listed = w.query(workspace_keys, json!({ "workspaceId": w.ws }));
    let row = listed.as_array().unwrap().iter().find(|k| k["_id"] == revoking["id"]).unwrap();
    assert_eq!(row["revoked"], true);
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
    assert_eq!(w.agent_key("atlas_mac"), None);
}

#[test]
fn only_a_read_workspace_key_is_read_only() {
    let w = World::new("read-only");
    let reader = w.key("atlas_reader", Some(scope("read", now_ms() + DAY)));
    w.key("atlas_writer", Some(scope("write", now_ms() + DAY)));
    w.key("atlas_mac", None);
    assert!(w.read_only("atlas_reader"));
    assert!(!w.read_only("atlas_writer"));
    assert!(!w.read_only("atlas_mac"));
    assert!(!w.read_only("atlas_nobody"));
    // A revoked read key is still read-only: whether it works at all is keyFor's question.
    w.patch(Table::ApiKeys, &reader, json!({ "revoked": true }));
    assert!(w.read_only("atlas_reader"));
}

#[test]
fn two_keys_with_one_hash_are_an_error_not_a_choice() {
    let w = World::new("twice");
    w.key("atlas_mac", None);
    w.key("atlas_mac", None);
    assert!(matches!(w.key_for("atlas_mac"), Err(AppError::Internal(_))));
    assert!(matches!(w.read(|r| read_only(r, &sha256("atlas_mac"))), Err(AppError::Internal(_))));
    assert!(matches!(w.read(|r| agent_key(r, &sha256("atlas_mac"))), Err(AppError::Internal(_))));
}

#[test]
fn pairing_limits_survive_process_restart() {
    const DB: &str = "KRNL_TEST_PAIR_LIMIT_DB";
    const AT: &str = "KRNL_TEST_PAIR_LIMIT_AT";
    const IP: &str = "198.51.100.9";
    const OTHER_IP: &str = "203.0.113.20";
    if let Some(path) = std::env::var_os(DB) {
        let now = std::env::var(AT).unwrap().parse::<f64>().unwrap();
        let store = Store::open(std::path::Path::new(&path), &[6u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
        let w = World { _dir: None, app: App::new(store, me, None), ws: String::new(), owner: String::new() };
        assert_eq!(w.redeem(OTHER_IP, BAD_CODE, "other", now)["error"], TOO_MANY_TRIES);
        // The global bucket now has a token, but the original address has yet to refill.
        assert_eq!(w.redeem(IP, BAD_CODE, "first", now + 400.0)["error"], TOO_MANY_TRIES);
        assert_eq!(w.redeem(OTHER_IP, BAD_CODE, "other", now + 400.0)["error"], USED_OR_EXPIRED);
        assert_eq!(w.redeem(IP, BAD_CODE, "first", now + 3_000.0)["error"], USED_OR_EXPIRED);
        return;
    }
    let w = World::new("pairing-restart");
    let now = now_ms();
    for _ in 0..20 {
        assert_eq!(w.redeem(IP, BAD_CODE, "first", now)["error"], USED_OR_EXPIRED);
    }
    for i in 0..180 {
        assert_eq!(w.redeem(&format!("10.1.0.{i}"), BAD_CODE, "other", now)["error"], USED_OR_EXPIRED);
    }
    let path = w.app.store.path().to_owned();
    drop(w.app);
    let test = module_path!().split_once("::").unwrap().1;
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .env(DB, path)
        .env(AT, now.to_string())
        .args(["--exact", &format!("{test}::pairing_limits_survive_process_restart")])
        .output()
        .unwrap();
    let result = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && result.contains("1 passed"), "{result}");
}

// TS: hub/convex/keys.test.ts:56
#[test]
fn global_refusals_do_not_add_caller_buckets_and_cleanup_is_bounded() {
    let w = World::new("pairing-row-bound");
    let now = now_ms();
    w.write(|_, db| {
        for i in 0..50 {
            db.conn()
                .execute("insert into pairing_limits values ('redeemPairing', ?1, 0, 0, 60000)", [format!("old-{i}")])
                .unwrap();
        }
        Ok(())
    })
    .unwrap();
    let count = || {
        w.read(|db| {
            Ok(db
                .conn()
                .query_row("select count(*) from pairing_limits where name = 'redeemPairing'", [], |r| {
                    r.get::<_, u32>(0)
                })
                .unwrap())
        })
        .unwrap()
    };
    assert_eq!(w.redeem("198.51.100.0", "bad", "mac", now)["error"], USED_OR_EXPIRED);
    assert_eq!(count(), 19);
    for i in 1..200 {
        assert_eq!(w.redeem(&format!("198.51.100.{i}"), "bad", "mac", now)["error"], USED_OR_EXPIRED);
    }
    assert_eq!(w.redeem("198.51.100.200", "bad", "mac", now)["error"], TOO_MANY_TRIES);
    assert_eq!(count(), 200);
}

// TS: hub/convex/keys.test.ts:80
#[test]
fn clock_rollback_does_not_reset_or_freeze_the_pairing_allowance() {
    let w = World::new("pairing-clock-rollback");
    let now = now_ms();
    let caller = "198.51.100.9";
    let (_, code) = w.start("MacBook", json!({}));
    for _ in 0..20 {
        assert_eq!(w.redeem(caller, "bad", "mac", now + 86_400_000.0)["error"], USED_OR_EXPIRED);
    }
    assert_eq!(w.redeem(caller, &code, "mac", now)["error"], TOO_MANY_TRIES);
    assert_eq!(w.redeem(caller, &code, "mac", now + 3_001.0)["ok"], true);
}
