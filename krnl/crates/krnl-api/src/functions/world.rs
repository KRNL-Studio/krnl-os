//! A workspace to test functions in, as today's tests make one with `setup()` and `signIn`: Rohan,
//! his workspace and its #general, with calls made the way `/api/rpc` makes them.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::Arc;

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::Store;
use serde_json::{json, Value};

use super::{fields, find, now_ms, Run};
use crate::rpc::{ActionCtx, Ctx};
use crate::{App, Identity};

pub(crate) struct World {
    /// Shared as `serve` shares it, so a test can run the app's due jobs (`scheduler::run_due`).
    pub app: Arc<App>,
    pub owner: Identity,
    pub ws: String,
    pub general: String,
    pub me: String,
    pub(crate) _dir: Option<TempDir>,
}

pub(crate) fn person(letters: &str) -> Identity {
    Identity {
        token_identifier: format!("test|{letters}"),
        name: letters[..1].to_uppercase() + &letters[1..],
        email: String::new(),
    }
}

/// Someone who signs in to `World::hosted`, and the token they do it with.
pub(crate) fn hosted_person(letters: &str) -> Identity {
    let email = format!("{letters}@example.com");
    Identity { token_identifier: format!("token|{letters}"), email, ..person(letters) }
}

pub(crate) fn bearer(letters: &str) -> String {
    format!("{letters}-token-0123456789abcdef0123456789")
}

impl World {
    /// As inbox.test.ts `world()`: Rohan, his workspace and its #general.
    pub(crate) fn new(name: &str) -> World {
        let dir = test_dir(&format!("krnl-world-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
        let owner = person("rohan");
        let app = Arc::new(App::new(store, owner.clone(), None));
        let mut w = World { _dir: Some(dir), app, owner, ws: String::new(), general: String::new(), me: String::new() };
        let me = w.owner.clone();
        w.call(&me, "users:ensure", json!({})).unwrap();
        w.ws = w.call(&me, "workspaces:create", json!({ "name": "KRNL" })).unwrap().as_str().unwrap().into();
        let got = w.call(&me, "workspaces:get", json!({ "workspaceId": w.ws })).unwrap();
        w.me = got["me"]["_id"].as_str().unwrap().into();
        let general = got["channels"].as_array().unwrap().iter().find(|c| c.get("projectId").is_none()).unwrap();
        w.general = general["_id"].as_str().unwrap().into();
        w
    }

    /// A call by `who`, as /api/rpc runs it: a query in a snapshot, a mutation in its own
    /// transaction, rolled back when it fails, an action outside any.
    pub(crate) fn call(&self, who: &Identity, path: &str, a: Value) -> AppResult<Value> {
        let ctx = Ctx::new(&self.app, who);
        let run =
            ["query", "mutation", "action"].into_iter().find_map(|k| find(path, k)).unwrap_or_else(|| panic!("{path}"));
        match run {
            Run::Query(q) => self.app.store.read(|r| Ok(q(&ctx, r, a).map(Visible::into_inner))).unwrap(),
            Run::Mutation(m) => {
                self.app.store.write(|w| m(&ctx, w, a).map_err(anyhow::Error::from)).map_err(|e| match e.downcast() {
                    Ok(app) => app,
                    Err(e) => AppError::Internal(e),
                })
            }
            Run::Action(f) => f(&ActionCtx::new(&self.app, Some(who)), a),
        }
    }

    pub(crate) fn ok(&self, who: &Identity, path: &str, a: Value) -> Value {
        self.call(who, path, a).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    pub(crate) fn refused(&self, who: &Identity, path: &str, a: Value) -> String {
        match self.call(who, path, a) {
            Err(e) => e.to_string(),
            Ok(v) => panic!("{path} was not refused: {v}"),
        }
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

    /// A row as the store holds it.
    pub(crate) fn stored(&self, table: Table, id: &str) -> Value {
        Value::Object(self.app.store.read(|r| r.get(table, id)).unwrap().unwrap())
    }

    /// Make a row older than a function could write it: its creation time is set in the table.
    pub(crate) fn backdate(&self, table: Table, id: &str, age: f64) {
        let sql = format!("update {} set created = ?1 where id = ?2", table.name());
        self.app
            .store
            .write(|w| Ok(w.conn().execute(&sql, krnl_store::rusqlite::params![now_ms() - age, id])?))
            .unwrap();
    }

    /// A second person in the workspace, a member like any other, in by a workspace code.
    pub(crate) fn join(&self, letters: &str) -> (Identity, String) {
        let who = person(letters);
        let user = self.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": who.name }));
        let me = self.put(
            Table::Members,
            json!({ "workspaceId": self.ws, "kind": "human", "userId": user, "name": who.name, "role": "member" }),
        );
        // What a workspace code grants by default (rooms.ts createCode, ALL_EDIT, and enter).
        let all_edit = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
        self.put(Table::Grants, json!({ "workspaceId": self.ws, "memberId": me, "perms": all_edit }));
        (who, me)
    }

    /// Serve several people over HTTP, as a core someone runs on a server: each signs in with their
    /// `bearer`. The owner is the first, and stays the same person.
    pub(crate) fn hosted(&mut self, letters: &[&str]) {
        let users: Vec<_> = letters
            .iter()
            .map(|p| json!({ "token": bearer(p), "id": p, "name": p, "email": format!("{p}@example.com") }))
            .collect();
        let auth = crate::remote_auth::RemoteAuth::tokens(&json!(users).to_string(), None).unwrap();
        let owner = hosted_person(letters[0]);
        self.app
            .store
            .write(|w| {
                let me = w.get(Table::Members, &self.me)?.unwrap();
                sign_in::bind(w, &owner.token_identifier, me["userId"].as_str().unwrap(), Via::Ensure)
            })
            .unwrap();
        Arc::get_mut(&mut self.app).unwrap().install_remote_auth(auth);
        self.owner = owner;
    }

    /// An AI `member` connected, as its access token.
    pub(crate) fn connect(&self, member: &str, client: &str, scope: &str) -> String {
        const ORIGIN: &str = "http://127.0.0.1:5173";
        self.app.set_mcp_origin(ORIGIN);
        let token = uuid::Uuid::new_v4().to_string();
        let me = self.app.store.read(|r| r.get(Table::Members, member)).unwrap().unwrap();
        let client_id = uuid::Uuid::new_v4().to_string();
        self.put(Table::McpClients, json!({ "clientId": client_id, "name": client }));
        let grant = self.put(
            Table::McpGrants,
            json!({ "clientId": client_id, "memberId": member, "workspaceId": me["workspaceId"], "userId": me["userId"],
                    "scope": scope, "resource": format!("{ORIGIN}/api/mcp") }),
        );
        let hash = super::agent_dispatch::sha256_hex(&token);
        self.put(Table::McpTokens, json!({ "tokenHash": hash, "grantId": grant, "kind": "access" }));
        token
    }

    /// What that AI gets from a tool, through the MCP route: the answer, or the text of the refusal.
    pub(crate) async fn tool(&self, token: &str, name: &str, args: Value) -> Result<Value, String> {
        let (status, body) = super::agent_dispatch::tests::mcp_tool(&self.app, token, None, name, args).await;
        super::agent_dispatch::tests::mcp_result(status, &body)
    }

    /// An agent in the workspace, like the ones that run on someone's device.
    pub(crate) fn add_agent(&self, name: &str) -> String {
        self.put(
            Table::Members,
            json!({ "workspaceId": self.ws, "name": name, "kind": "agent", "role": "member",
                    "agent": { "runtime": "local", "createdBy": self.me } }),
        )
    }
}

pub(crate) fn prune_legacy_history(app: &mut Arc<App>) {
    let store = &mut Arc::get_mut(app).unwrap().store;
    store.stop_recording_legacy_ops().unwrap();
    let mut deleted = 0;
    loop {
        let batch = store.prune_legacy_ops_batch(true).unwrap();
        if batch.deleted == 0 {
            break;
        }
        deleted += batch.deleted;
    }
    assert!(deleted > 0);
}
