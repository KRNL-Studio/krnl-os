//! Accounts, workspaces and projects, called as the app calls them (`POST /api/rpc`): ports of
//! hub/convex/users.test.ts, workspaceCap.test.ts and projectKeys.test.ts, and of the refusals in
//! users.ts, workspaces.ts and projects.ts.
//!
//! Ported 3 of 11 TS cases, one of them in part; the other tests here cover refusals no TS test
//! names. Skipped:
//! - users.test.ts "a first production sign-in keeps the account": the hosted sign-in's account
//!   move needs an email the sign-in token vouches for, which a local identity never carries.
//! - workspaceCap.test.ts "joining workspaces does not use up the cap": needs rooms, which come in
//!   their own PR; the side-by-side workspaces script covers a second account's cap.
//! - workspaceCap.test.ts "ATLAS_WORKSPACE_CAP changes the cap": the setting is read from the
//!   process's environment, which tests running side by side share. How a value is read is tested
//!   in workspaces.rs.
//! - projectKeys.test.ts "importing projects whose names share a key", "a board imported into a new
//!   project", "projects made by people, agents and imports": the importer and the agent API are
//!   ported by other tracks. Keys made by people are covered here and in the side-by-side.
//! - projectKeys.test.ts "a key two projects already share is refused on lookup": issue lookup by
//!   key is the agent API's.
//! - projectKeys.test.ts "a pull request naming an issue by its project's old key": GitHub's.
//!
//! "an old key still names its project's issues" is ported without its agent lookups, issue moves
//! and deleting for good, which belong to other modules.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::Arc;

use krnl_api::rpc::Identity;
use krnl_api::App;
use krnl_core::access::Viewer;
use krnl_core::Table;
use krnl_store::{Doc, Order, Store};
use serde_json::{json, Value};

struct Local {
    app: Arc<App>,
    _dir: TempDir,
}

fn local() -> Local {
    local_as(Identity {
        token_identifier: "local|rohit".into(),
        name: "Rohit".into(),
        email: "rohit@example.com".into(),
    })
}

fn local_as(me: Identity) -> Local {
    let dir = test_dir("krnl-api-people-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
    Local { app: Arc::new(App::new(store, me, None)), _dir: dir }
}

fn doc(v: Value) -> Doc {
    match v {
        Value::Object(m) => m,
        _ => Doc::new(),
    }
}

fn refusal(code: &str, message: &str) -> (String, String) {
    (code.to_owned(), message.to_owned())
}

impl Local {
    async fn call(&self, kind: &str, path: &str, args: Value) -> Value {
        let calls = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        krnl_api::rpc::handle(self.app.clone(), calls).await["results"][0].clone()
    }

    async fn query(&self, path: &str, args: Value) -> Value {
        let r = self.call("query", path, args).await;
        assert_eq!(r["status"], "success", "{path}: {r}");
        r["value"].clone()
    }

    async fn mutation(&self, path: &str, args: Value) -> Value {
        let r = self.call("mutation", path, args).await;
        assert_eq!(r["status"], "success", "{path}: {r}");
        r["value"].clone()
    }

    /// A refusal's code and message.
    async fn refused(&self, path: &str, args: Value) -> (String, String) {
        let r = self.call("mutation", path, args.clone()).await;
        assert_eq!(r["status"], "error", "{path} {args}: {r}");
        let data = &r["errorData"];
        (data["code"].as_str().unwrap_or_default().to_owned(), data["message"].as_str().unwrap_or_default().to_owned())
    }

    fn insert(&self, table: Table, v: Value) -> String {
        self.app.store.write(|w| w.insert(table, doc(v))).unwrap()
    }

    fn patch(&self, table: Table, id: &str, v: Value) {
        self.app.store.write(|w| w.patch(table, id, doc(v))).unwrap();
    }

    fn row(&self, table: Table, id: &str) -> Doc {
        self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }

    /// Signed in, with a workspace of my own: its id, my membership and my user.
    async fn studio(&self) -> (String, String, String) {
        let user = self.mutation("users:ensure", json!({})).await.as_str().unwrap().to_owned();
        let ws = self.mutation("workspaces:create", json!({ "name": "Studio" })).await.as_str().unwrap().to_owned();
        let got = self.query("workspaces:get", json!({ "workspaceId": ws })).await;
        (ws, got["me"]["_id"].as_str().unwrap().to_owned(), user)
    }

    async fn project(&self, ws: &str, name: &str) -> String {
        self.mutation("projects:create", json!({ "workspaceId": ws, "name": name })).await.as_str().unwrap().to_owned()
    }

    fn key_of(&self, project: &str) -> String {
        self.row(Table::Projects, project)["key"].as_str().unwrap().to_owned()
    }

    /// The keys a project used to have, as the store keeps them.
    fn retired(&self, project: &str) -> Vec<Value> {
        self.app
            .store
            .read(|r| {
                let walk = r.scan(Table::RetiredKeys, &[("projectId", json!(project))], Order::Asc, None)?;
                let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
                let all = |_: &Viewer, _: &Doc| true;
                let (rows, _) = walk.visible_page(&viewer, &all, 10);
                Ok(rows.into_iter().map(|d| d.into_inner()["key"].clone()).collect())
            })
            .unwrap()
    }
}

#[tokio::test]
async fn an_account_makes_three_workspaces_and_is_then_refused_a_fourth() {
    let l = local();
    l.mutation("users:ensure", json!({})).await;
    for name in ["One", "Two", "Three"] {
        l.mutation("workspaces:create", json!({ "name": name })).await;
    }
    assert_eq!(
        l.refused("workspaces:create", json!({ "name": "Four" })).await,
        refusal(
            "limit_reached",
            "One account can create up to 3 workspaces, and you have 3. To make room for another, email support@krnl.studio. You can still join any workspace you are invited to."
        )
    );
    assert_eq!(l.query("workspaces:mine", json!({})).await.as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn an_account_already_over_the_cap_keeps_what_it_has() {
    let l = local();
    let (first, _, user) = l.studio().await;
    // Made before the cap existed: five more, written straight into the store.
    for name in ["Old 2", "Old 3", "Old 4", "Old 5", "Old 6"] {
        let ws = l.insert(Table::Workspaces, json!({ "name": name, "color": "blue", "createdBy": user }));
        l.insert(
            Table::Members,
            json!({ "workspaceId": ws, "kind": "human", "userId": user, "name": "Rohit", "role": "owner" }),
        );
    }
    assert_eq!(l.query("workspaces:mine", json!({})).await.as_array().unwrap().len(), 6);
    assert_eq!(l.query("workspaces:get", json!({ "workspaceId": first })).await["workspace"]["name"], "Studio");
    l.project(&first, "Still works").await;
    assert_eq!(l.refused("workspaces:create", json!({ "name": "Seventh" })).await.0, "limit_reached");
    assert_eq!(l.query("workspaces:mine", json!({})).await.as_array().unwrap().len(), 6);
}

#[tokio::test]
async fn an_old_key_stays_its_projects_until_it_takes_it_back() {
    let l = local();
    let (ws, _, _) = l.studio().await;
    let vale = l.project(&ws, "Vale").await;
    let ops = l.project(&ws, "Ops").await;
    l.mutation("projects:update", json!({ "projectId": vale, "key": "VAL" })).await;
    l.mutation("projects:update", json!({ "projectId": vale, "key": "VLE" })).await;

    // Nobody else can take VAL, by hand or by a new project's name; the refusal says whose it was.
    assert_eq!(
        l.refused("projects:update", json!({ "projectId": ops, "key": "val" })).await,
        refusal("conflict", "VAL was the key of Vale, and its old issue keys still name its issues. Pick another key.")
    );
    let valerie = l.project(&ws, "Valerie").await;
    assert_eq!(l.key_of(&valerie), "VAL2");

    // Vale may take its old key back; then VLE is the one kept for it.
    l.mutation("projects:update", json!({ "projectId": vale, "key": "VAL" })).await;
    let (code, message) = l.refused("projects:update", json!({ "projectId": ops, "key": "VLE" })).await;
    assert_eq!(code, "conflict");
    assert!(message.starts_with("VLE was the key of Vale"), "{message}");
    assert_eq!(l.retired(&vale), vec![json!("VLE")]);

    // A key another project has now is refused, naming it.
    assert_eq!(
        l.refused("projects:update", json!({ "projectId": ops, "key": "VAL2" })).await,
        refusal("conflict", "VAL2 is already the key of Valerie. Pick another key.")
    );
}

#[tokio::test]
async fn a_project_changes_only_for_its_issue_editors_owners_and_admins() {
    let l = local();
    let (ws, me, _) = l.studio().await;
    let p = l.project(&ws, "Launch").await;
    for (mut args, message) in [
        (json!({ "name": "   " }), "Name cannot be empty"),
        (json!({ "key": "!!" }), "Key needs a letter or digit"),
        (json!({ "color": "blue" }), "A colour is a hex value like #4f46e5"),
    ] {
        args["projectId"] = json!(p);
        assert_eq!(l.refused("projects:update", args).await, refusal("bad_request", message));
    }
    l.mutation(
        "projects:update",
        json!({ "projectId": p, "name": "  Launch day  ", "key": "launch-1", "color": "#ABCDEF", "status": "paused" }),
    )
    .await;
    let row = l.row(Table::Projects, &p);
    assert_eq!(
        [&row["name"], &row["key"], &row["color"], &row["status"]],
        [&json!("Launch day"), &json!("LAUNC"), &json!("#ABCDEF"), &json!("paused")]
    );

    // A member with no grant cannot change it, nor one who may only comment on its issues; one who
    // can edit its issues can.
    l.patch(Table::Members, &me, json!({ "role": "member" }));
    let cannot = refusal("forbidden", "You cannot change this project");
    assert_eq!(l.refused("projects:update", json!({ "projectId": p, "name": "Mine" })).await, cannot);
    let level =
        |issues: &str| json!({ "agents": "none", "boards": "none", "chat": "none", "docs": "none", "issues": issues });
    let grant = l
        .insert(Table::Grants, json!({ "workspaceId": ws, "memberId": me, "projectId": p, "perms": level("comment") }));
    assert_eq!(l.refused("projects:update", json!({ "projectId": p, "name": "Mine" })).await, cannot);
    l.patch(Table::Grants, &grant, json!({ "perms": level("edit") }));
    l.mutation("projects:update", json!({ "projectId": p, "name": "Mine" })).await;

    // A guest makes no project, and nobody changes one being deleted for good.
    l.patch(Table::Members, &me, json!({ "role": "guest" }));
    assert_eq!(
        l.refused("projects:create", json!({ "workspaceId": ws, "name": "Guest's" })).await,
        refusal("forbidden", "Guests cannot create projects")
    );
    l.patch(Table::Members, &me, json!({ "role": "owner" }));
    l.patch(Table::Projects, &p, json!({ "deletingAt": 1 }));
    assert_eq!(
        l.refused("projects:update", json!({ "projectId": p, "name": "Back" })).await,
        refusal("bad_request", "This project is being deleted for good")
    );
}

#[tokio::test]
async fn a_workspaces_settings_and_triage_are_for_owners_and_admins() {
    let l = local();
    let (ws, me, _) = l.studio().await;
    let long = format!("  {}  ", "Studio ".repeat(10));
    l.mutation("workspaces:update", json!({ "workspaceId": ws, "name": long, "color": "#123456" })).await;
    let row = l.row(Table::Workspaces, &ws);
    assert_eq!(row["name"].as_str().unwrap().len(), 60);
    assert_eq!(row["color"], "#123456");
    assert_eq!(
        l.refused("workspaces:update", json!({ "workspaceId": ws, "name": "  " })).await,
        refusal("bad_request", "Name cannot be empty")
    );
    l.mutation("workspaces:setAgentTriage", json!({ "workspaceId": ws, "on": true })).await;
    assert_eq!(l.row(Table::Workspaces, &ws)["agentTriage"], true);

    l.patch(Table::Members, &me, json!({ "role": "member" }));
    assert_eq!(
        l.refused("workspaces:update", json!({ "workspaceId": ws, "name": "Mine" })).await,
        refusal("forbidden", "Only an owner or admin can change the workspace")
    );
    assert_eq!(
        l.refused("workspaces:setAgentTriage", json!({ "workspaceId": ws, "on": false })).await,
        refusal("forbidden", "Only an owner or admin can change Triage")
    );

    // A workspace waiting to be deleted is read-only, even to an admin.
    l.patch(Table::Members, &me, json!({ "role": "admin" }));
    l.patch(
        Table::Workspaces,
        &ws,
        json!({ "deletion": { "at": 1762387200000.0_f64, "requestedAt": 1, "by": me, "job": "j" } }),
    );
    let closing = refusal(
        "read_only",
        "This workspace is read-only: it will be deleted on 6 November 2025. An owner can cancel in Settings.",
    );
    assert_eq!(l.refused("workspaces:setAgentTriage", json!({ "workspaceId": ws, "on": false })).await, closing);
    assert_eq!(l.refused("workspaces:update", json!({ "workspaceId": ws, "name": "Closing" })).await, closing);
    assert_eq!(l.row(Table::Workspaces, &ws)["agentTriage"], true);
}

#[tokio::test]
async fn a_new_name_reaches_every_workspace_and_terms_take_only_the_current_version() {
    let l = local();
    let (_, me, user) = l.studio().await;
    let other = l.mutation("workspaces:create", json!({ "name": "Elsewhere" })).await;
    assert_eq!(
        l.refused("users:rename", json!({ "name": "   " })).await,
        refusal("bad_request", "Name cannot be empty")
    );
    l.mutation("users:rename", json!({ "name": "  Rohit A  " })).await;
    assert_eq!(l.row(Table::Users, &user)["name"], "Rohit A");
    assert_eq!(l.row(Table::Members, &me)["name"], "Rohit A");
    assert_eq!(l.query("workspaces:get", json!({ "workspaceId": other })).await["me"]["name"], "Rohit A");

    assert_eq!(
        l.refused("users:acceptTerms", json!({ "version": 0 })).await,
        refusal("bad_request", "These Terms have changed. Reload the page to read the current ones.")
    );
    l.mutation("users:acceptTerms", json!({ "version": 1 })).await;
    let first = l.row(Table::Users, &user)["terms"].clone();
    assert_eq!(first["version"], 1);
    l.mutation("users:acceptTerms", json!({ "version": 1 })).await;
    assert_eq!(l.row(Table::Users, &user)["terms"], first, "accepting again keeps the first time");
}

/// The Terms are the hosted service's, and only the hosted UI asks for them (hub/src/app/App.tsx). The core
/// records an acceptance and never waits on one: an account that has accepted nothing does everything.
#[tokio::test]
async fn nothing_on_a_core_waits_on_the_terms() {
    let l = local();
    let (ws, _, user) = l.studio().await;
    let project = l.project(&ws, "Web").await;
    l.mutation("users:rename", json!({ "name": "Rohit B" })).await;
    assert!(!l.row(Table::Projects, &project).is_empty());
    assert!(l.row(Table::Users, &user).get("terms").is_none());
    assert!(l.query("users:me", json!({})).await.get("terms").is_none());
}

#[tokio::test]
async fn an_empty_email_hint_keeps_the_email_on_file() {
    let l = local_as(Identity { token_identifier: "local|bea".into(), name: String::new(), email: String::new() });
    let user = l.mutation("users:ensure", json!({ "email": "bea@example.com" })).await.as_str().unwrap().to_owned();
    l.mutation("users:ensure", json!({ "email": "" })).await;
    let row = l.row(Table::Users, &user);
    assert_eq!(row["email"], "bea@example.com");
    assert_eq!(row["name"], "bea");
}
