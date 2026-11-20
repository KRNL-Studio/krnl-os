//! release_status only; no provisioning, capture, remote commands or feeds are exercised here.
use super::tests::{sha256, Studio, World};
use super::{action_of, handle_read, Action, Answered, Call, READ_ACTIONS};
use crate::functions::{now_ms, what_changed};
use crate::rpc::Ctx;
use crate::Identity;
use krnl_core::id::new_id;
use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

const BOT: &str = "releases@test";

struct Fixture {
    w: World,
    s: Studio,
    project: String,
    key_id: String,
    key: String,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("Releases");
        let project = w.project(&s, "Tool");
        let (key_id, key) = w.key(&s, "Release device");
        Self { w, s, project, key_id, key }
    }

    fn read(&self) -> Value {
        self.w.ok(&self.key, BOT, "release_status", json!({ "project": self.project }))
    }

    fn bot(&self) -> String {
        self.w.member(&self.s, BOT)
    }

    fn grant(&self, member: &str, project: Option<&str>, issues: &str, docs: &str) {
        self.w.set_access(
            member,
            project,
            json!({ "chat": "none", "issues": issues,
            "docs": docs, "boards": "none", "agents": "none" }),
        );
    }

    fn person(&self, name: &str) -> String {
        let user = self.w.put(Table::Users, json!({ "tokenIdentifier": format!("local|{name}"), "name": name }));
        self.w.put(
            Table::Members,
            json!({ "workspaceId": self.s.ws, "userId": user,
            "name": name, "kind": "human", "role": "member" }),
        )
    }

    fn saved(&self, links: Value) {
        self.w.patch(Table::Projects, &self.project, json!({ "whatChanged": links }));
    }
}

fn refused(result: AppResult<Value>, code: &str, message: &str) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": code, "message": message }));
}

// TS: hub/convex/whatChangedEnable.test.ts:1108, status only, which expects `canEnable: true` with
// provisioning configured. TS answers `canEnable: r.canManage && !!provisioning()` (agentApi.ts:2501), and
// native always answers as TS does with `provisioning()` unset. Enable, products, capture, drafts and
// unlink assertions in this TS test are outside this unit.
#[test]
fn an_owners_agent_reads_unlinked_status_as_editor_on_both_dispatch_paths() {
    let f = Fixture::new("release-owner");
    let expected = json!({ "products": [], "role": "editor", "canManage": true, "canEnable": false });
    assert!(READ_ACTIONS.contains(&"release_status"));
    assert!(matches!(action_of("release_status"), Some(Action::Read(_))));
    assert_eq!(f.read(), expected);
    let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = Ctx::new(&f.w.app, &nobody);
    let a = json!({ "project": f.project });
    let read =
        f.w.app
            .store
            .read(|r| {
                Ok(handle_read(
                    &ctx,
                    r,
                    &Call { token_hash: &f.key, agent: BOT, action: "release_status", args: &a, session_id: None },
                ))
            })
            .unwrap()
            .unwrap();
    let Answered::Done(read) = read else { panic!("the agent already exists") };
    assert_eq!(read.into_inner(), expected);
    // The public human query retains its separate shape and publisher role.
    assert_eq!(
        f.w.ui("whatChanged:status", json!({ "projectId": f.project })),
        json!({ "linked": false, "products": [], "role": "publisher", "canManage": true, "provisioning": null })
    );
}

// TS: hub/convex/whatChangedEnable.test.ts:1121-1123; whatChanged.ts:74-77 (legacy/list links).
// Saved rows stand in for linking, which needs a remote service and is outside release_status.
#[test]
fn saved_links_keep_order_truthy_labels_and_addresses_without_credentials() {
    let f = Fixture::new("release-links");
    let legacy = json!({ "productId": "old", "origin": "https://changes.example",
        "credential": "fixture-private-credential", "tokenId": "fixture-private-token",
        "workspaceId": "fixture-private-workspace", "change": "fixture-private-lease" });
    f.saved(legacy.clone());
    assert_eq!(f.read()["products"], json!([{ "id": "old", "origin": "https://changes.example" }]));
    let saved = json!([
        { "productId": "new", "origin": "https://changes.example", "name": "Tool", "slug": "tool" },
        legacy,
        { "productId": "empty", "origin": "https://other.example/", "name": "", "slug": "" },
        { "productId": "spaces", "origin": "https://other.example/", "name": " ", "slug": " " },
        { "productId": "optional", "origin": "https://other.example", "name": null, "slug": null }
    ]);
    f.saved(saved.clone());
    let seen = f.read();
    assert_eq!(
        seen["products"],
        json!([
            { "id": "new", "name": "Tool", "slug": "tool", "url": "https://changes.example/tool" },
            { "id": "old", "origin": "https://changes.example" },
            { "id": "empty", "origin": "https://other.example/" },
            { "id": "spaces", "name": " ", "slug": " ", "url": "https://other.example// " },
            { "id": "optional", "origin": "https://other.example" }
        ])
    );
    let text = seen.to_string();
    for private in ["\"credential\"", "\"tokenId\"", "\"workspaceId\"", "\"change\"", "fixture-private"] {
        assert!(!text.contains(private));
    }
    assert_eq!(
        f.w.app.store.read(|r| Ok(r.get(Table::Projects, &f.project)?.unwrap()["whatChanged"].clone())).unwrap(),
        saved
    );
    f.saved(json!([]));
    assert_eq!(f.read()["products"], json!([]));
}

// TS: hub/tests/what-changed-policy.test.ts:12-18; whatChanged.ts:50-56 (rights).
#[test]
fn the_agents_own_features_determine_role_independently_of_its_owners_management_right() {
    let f = Fixture::new("release-features");
    f.read();
    for (issues, docs, role) in [("edit", "edit", "editor"), ("edit", "view", "viewer"), ("view", "edit", "viewer")] {
        f.grant(&f.bot(), None, issues, docs);
        assert_eq!(f.read(), json!({ "products": [], "role": role, "canManage": true, "canEnable": false }));
    }
    for (issues, docs) in [("none", "edit"), ("edit", "none")] {
        f.grant(&f.bot(), None, issues, docs);
        refused(
            f.w.call(&f.key, BOT, "release_status", json!({ "project": f.project })),
            "forbidden",
            "You need access to issues and knowledge in this project",
        );
    }
}

// TS: hub/convex/whatChangedEnable.test.ts:1127 (ordinary member's agent status).
#[test]
fn the_current_device_owner_narrows_the_agent_and_is_not_the_ui_identity() {
    let f = Fixture::new("release-device-owner");
    assert_eq!(f.read()["canManage"], true);
    let member = f.person("Reader");
    f.grant(&member, Some(&f.project), "edit", "edit");
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "createdBy": member }));
    assert_eq!(f.read(), json!({ "products": [], "role": "editor", "canManage": false, "canEnable": false }));
    f.grant(&member, Some(&f.project), "view", "view");
    assert_eq!(f.read()["role"], "viewer");
    // Changing the current owner changes management, while the agent still never becomes a publisher.
    f.w.patch(Table::Members, &member, json!({ "role": "admin" }));
    assert_eq!(f.read(), json!({ "products": [], "role": "editor", "canManage": true, "canEnable": false }));
}

// TS: agentApi.ts:2495-2496, whatChanged.ts:43-54. Refusal order controls.
#[test]
fn argument_project_visibility_and_live_rights_refuse_before_saved_links_are_read() {
    let f = Fixture::new("release-order");
    f.read();
    f.saved(json!({ "productId": false }));
    f.grant(&f.bot(), None, "none", "none");
    for (a, message) in [
        (json!({}), "project is required"),
        (json!({ "project": null }), "project is required"),
        (json!({ "project": 3 }), "project must be text"),
        (json!({ "project": "" }), "project is required"),
        (json!([]), "project is required"),
        (json!({ "project": "x".repeat(20001) }), "project is 20,001 characters; the limit is 20,000"),
    ] {
        refused(f.w.call(&f.key, BOT, "release_status", a), "bad_request", message);
    }
    refused(f.w.call(&f.key, BOT, "release_status", json!({ "project": "Tool" })), "not_found", "No project \"Tool\"");
    // Chat makes a project visible, but it does not supply either required feature.
    f.w.set_access(
        &f.bot(),
        Some(&f.project),
        json!({ "chat": "view", "issues": "none",
        "docs": "none", "boards": "none", "agents": "none" }),
    );
    refused(
        f.w.call(&f.key, BOT, "release_status", json!({ "project": f.project })),
        "forbidden",
        "You need access to issues and knowledge in this project",
    );
    let foreign = f.w.studio("Foreign");
    let foreign_project = f.w.project(&foreign, "Foreign tool");
    let foreign_result = f.w.call(&f.key, BOT, "release_status", json!({ "project": foreign_project }));
    assert!(matches!(foreign_result, Err(AppError::App { code: "not_found", .. })));
    f.w.patch(Table::Projects, &f.project, json!({ "deletingAt": 1 }));
    f.grant(&f.bot(), None, "edit", "edit");
    assert!(matches!(
        f.w.call(&f.key, BOT, "release_status", json!({ "project": f.project })),
        Err(AppError::App { code: "not_found", .. })
    ));
    // rights itself rechecks a resolved id, as the source does after projectFor.
    let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
    let bot = f.bot();
    let missing = new_id(Table::Projects);
    f.w.app
        .store
        .read(|r| {
            let me = r.get(Table::Members, &bot)?.unwrap();
            for project in [&f.project, &foreign_project, &missing] {
                let error = what_changed::rights(&ctx, r, project, Some(&me)).err().unwrap();
                assert_eq!(
                    error.to_result()["errorData"],
                    json!({ "code": "not_found", "message": "No such project" })
                );
            }
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/whatChangedEnable.test.ts:1152 (status in a run), plus source rights whatChanged.ts:45-56.
#[test]
fn a_verified_run_reads_as_its_starter_and_cannot_manage_even_on_the_owners_device() {
    let f = Fixture::new("release-run");
    f.read();
    let other = f.w.project(&f.s, "Private");
    let starter = f.person("Starter");
    f.grant(&starter, Some(&f.project), "view", "view");
    let hash = sha256("release-run-token");
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private folder" }));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner, f.bot()] }));
    let run = f.w.put(
        Table::Runs,
        json!({ "workspaceId": f.s.ws, "agentId": f.bot(), "deviceKeyId": f.key_id,
        "requestedBy": starter, "starterId": starter, "tokenHash": hash,
        "status": "running", "heartbeatAt": now_ms() }),
    );
    assert_eq!(
        f.w.ok(&hash, BOT, "release_status", json!({ "project": f.project })),
        json!({ "products": [], "role": "viewer", "canManage": false, "canEnable": false })
    );
    refused(
        f.w.call(&hash, BOT, "release_status", json!({ "project": "Private" })),
        "not_found",
        "No project \"Private\"",
    );
    // The agent's own folder membership cannot lend that folder to the run's starter.
    assert_eq!(f.w.ok(&hash, BOT, "folders", json!({ "project": f.project })), json!([]));
    // A foreign run on this key narrows its ordinary calls too, including without heldOn.
    refused(
        f.w.call(&f.key, BOT, "release_status", json!({ "project": "Private" })),
        "not_found",
        "No project \"Private\"",
    );
    f.w.patch(Table::Runs, &run, json!({ "status": "done", "endedAt": now_ms(), "releasedAt": now_ms() }));
    assert_eq!(f.w.ok(&f.key, BOT, "release_status", json!({ "project": other }))["canManage"], true);
    // Even an owner-started run cannot decide, while its project role stays capped at editor.
    let owner_hash = sha256("release-owner-run-token");
    f.w.put(
        Table::Runs,
        json!({ "workspaceId": f.s.ws, "agentId": f.bot(), "deviceKeyId": f.key_id,
        "requestedBy": f.s.owner, "starterId": f.s.owner, "tokenHash": owner_hash,
        "status": "running", "heartbeatAt": now_ms() }),
    );
    assert_eq!(
        f.w.ok(&owner_hash, BOT, "release_status", json!({ "project": f.project })),
        json!({ "products": [], "role": "editor", "canManage": false, "canEnable": false })
    );
}

// Stored corruption is a controlled read failure, never a fabricated id/address or an unlinked answer.
#[test]
fn malformed_required_link_fields_fail_after_authority_without_panicking() {
    let f = Fixture::new("release-corrupt");
    f.read();
    for saved in [
        json!({ "origin": "https://changes.example" }),
        json!({ "productId": 42, "origin": "https://changes.example" }),
        json!({ "productId": "a", "origin": false }),
        json!([false]),
    ] {
        f.saved(saved);
        assert!(matches!(
            f.w.call(&f.key, BOT, "release_status", json!({ "project": f.project })),
            Err(AppError::Internal(_))
        ));
    }
    // Empty required strings are still strings; neither side invents replacement identifiers or URLs.
    f.saved(json!({ "productId": "", "origin": "" }));
    assert_eq!(f.read()["products"], json!([{ "id": "", "origin": "" }]));
}
