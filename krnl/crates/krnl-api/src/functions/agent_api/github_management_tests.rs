//! github.test.ts:904-906 no-repository assertions only; agentDecisions.test.ts:327-328
//! with device/run authority from :10-48. No repository/network/action-neighbour assertions.
use super::tests::{sha256, Studio, World};
use crate::access::{Perms, DECIDE_IN_A_RUN, WORKSPACE_KEY_DECIDES};
use crate::functions::github_management::tests::{post, seed_kept, snapshot, unchanged_except_flag};
use crate::functions::{github_management::set_no_repository_for, now_ms};
use crate::rpc::Ctx;
use krnl_core::{new_id, Table};
use serde_json::{json, Value};

const BOT: &str = "codex@github";
const ACTION: &str = "github_no_repository";
const REFUSAL: &str = "Only an owner or admin can connect GitHub";

struct Fixture {
    w: World,
    s: Studio,
    p: String,
    kid: String,
    raw: String,
    hash: String,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let p = w.project(&s, "Atlas");
        let (kid, hash) = w.key(&s, "Github flag");
        let raw = w.raw_key("Github flag");
        seed_kept(&w.app, &s.ws, &p);
        Self { w, s, p, kid, raw, hash }
    }

    async fn call(&self, raw: &str, a: Value) -> (u16, Value) {
        post(&self.w.app, "/api/agent", Some(raw), json!({ "agent": if raw == self.raw || raw == "github-flag-own-run" { BOT } else { "codex@githubpeer" }, "action": ACTION, "args": a })).await
    }

    fn human(&self, name: &str, role: &str) -> String {
        let user = self.w.put(Table::Users, json!({ "tokenIdentifier": format!("local|{name}"), "name": name }));
        let member = self.w.put(
            Table::Members,
            json!({ "workspaceId": self.s.ws, "userId": user,
            "kind": "human", "name": name, "role": role }),
        );
        self.w.set_access(&member, None, json!(Perms::ALL_EDIT));
        member
    }

    async fn deny(&self, raw: &str, a: Value, status: u16, code: &str, message: &str) {
        let before = snapshot(&self.w.app);
        let (got, reply) = self.call(raw, a).await;
        assert_eq!((got, reply["error"].clone()), (status, json!({ "code": code, "message": message })), "{reply}");
        assert_eq!(before, snapshot(&self.w.app), "refusal must roll back all change-log writes");
    }
}

#[tokio::test]
async fn public_agent_uses_device_owner_not_app_owner_and_removes_false() {
    let f = Fixture::new("github-agent-roles");
    let member = f.human("Priya", "member");
    let (pkid, _) = f.w.key(&f.s, "Member flag");
    f.w.patch(Table::ApiKeys, &pkid, json!({ "createdBy": member }));
    let raw = f.w.raw_key("Member flag");
    // App owns the workspace, but this actual member's device must refuse, including its first call.
    f.deny(&raw, json!({ "project": f.p, "no_repository": true }), 403, "forbidden", REFUSAL).await;
    f.w.patch(Table::Members, &member, json!({ "role": "admin" }));
    // Management requires a visible project, not issues-view permission on the key.
    f.w.patch(
        Table::ApiKeys,
        &pkid,
        json!({ "perms": { "chat": "none", "issues": "none",
        "docs": "view", "boards": "none", "agents": "none" } }),
    );
    for flag in [true, true, false, false] {
        let before = snapshot(&f.w.app);
        let (status, reply) = f.call(&raw, json!({ "project": "Atlas", "no_repository": flag })).await;
        assert_eq!((status, reply), (200, json!({ "result": { "project": "Atlas", "noRepository": flag } })));
        let after = snapshot(&f.w.app);
        unchanged_except_flag(&before, &after);
        let project = f.w.app.store.read(|r| r.get(Table::Projects, &f.p)).unwrap().unwrap();
        assert_eq!(project.get("noRepository"), flag.then_some(&Value::Bool(true)));
        assert_eq!(f.w.ui("github:forProject", json!({ "projectId": f.p }))["noRepository"], flag);
    }
    // Owner's device is also exercised through the same HTTP dispatch.
    assert_eq!(f.call(&f.raw, json!({ "project": f.p, "no_repository": true })).await.0, 200);
}

#[tokio::test]
async fn public_agent_argument_order_and_boolean_shapes_match_source() {
    let f = Fixture::new("github-agent-args");
    for (args, message) in [
        (json!({}), "project is required"),
        (json!({ "project": 3 }), "project must be text"),
        (json!({ "project": "Atlas" }), "no_repository is required: true or false"),
        (json!({ "project": "Atlas", "no_repository": null }), "no_repository must be true or false; got null"),
        (json!({ "project": "Atlas", "no_repository": "true" }), "no_repository must be true or false; got \"true\""),
        (json!({ "project": "Atlas", "no_repository": 1 }), "no_repository must be true or false; got 1"),
    ] {
        f.deny(&f.raw, args, 400, "bad_request", message).await;
    }
    // Name resolution precedes the required boolean and authority check.
    let (status, reply) = f.call(&f.raw, json!({ "project": "Absent" })).await;
    assert_eq!(status, 404);
    assert_eq!(reply["error"]["code"], "not_found");
    assert!(reply["error"]["message"].as_str().unwrap().starts_with("No project \"Absent\""));
}

#[tokio::test]
async fn public_agent_hidden_foreign_missing_and_deleting_projects_do_not_write() {
    let f = Fixture::new("github-agent-projects");
    // Create this agent before narrowing its actual grants. Device owner remains an owner.
    f.w.ok(&f.hash, BOT, "checkin", json!({}));
    let agent = f.w.member(&f.s, BOT);
    f.w.set_access(&agent, None, Value::Null);
    f.deny(
        &f.raw,
        json!({ "project": f.p, "no_repository": true }),
        404,
        "not_found",
        &format!("No project \"{}\"", f.p),
    )
    .await;
    f.w.set_access(&agent, None, json!(Perms::ALL_EDIT));
    let foreign = f.w.studio("Foreign");
    let foreign_project = f.w.project(&foreign, "Other");
    for project in [foreign_project, new_id(Table::Projects)] {
        let before = snapshot(&f.w.app);
        let (status, reply) = f.call(&f.raw, json!({ "project": project, "no_repository": true })).await;
        assert_eq!(status, 404, "{reply}");
        assert_eq!(reply["error"]["code"], "not_found");
        assert_eq!(before, snapshot(&f.w.app));
    }
    // The shared helper itself checks explicit-agent workspace mismatch before any authority.
    let before = snapshot(&f.w.app);
    let err =
        f.w.app
            .store
            .write(|w| {
                let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
                let mut me = w.get(Table::Members, &agent)?.unwrap();
                me.insert("workspaceId".into(), json!(foreign.ws));
                set_no_repository_for(&ctx, w, &f.p, true, Some(&me)).map_err(anyhow::Error::from)
            })
            .unwrap_err();
    assert_eq!(err.to_string(), "No such project");
    assert_eq!(before, snapshot(&f.w.app));
    f.w.patch(Table::Projects, &f.p, json!({ "deletingAt": 1 }));
    f.deny(&f.raw, json!({ "project": f.p, "no_repository": true }), 404, "not_found", "No such project").await;
}

#[tokio::test]
async fn public_agent_sealed_and_foreign_starter_runs_cannot_decide() {
    let f = Fixture::new("github-agent-runs");
    f.w.ok(&f.hash, BOT, "checkin", json!({}));
    let agent = f.w.member(&f.s, BOT);
    let raw_run = "github-flag-own-run";
    let run = f.w.put(
        Table::Runs,
        json!({ "workspaceId": f.s.ws, "agentId": agent,
        "deviceKeyId": f.kid, "requestedBy": f.s.owner, "starterId": f.s.owner,
        "tokenHash": sha256(raw_run), "status": "running", "heartbeatAt": now_ms() }),
    );
    f.deny(raw_run, json!({ "project": "Atlas", "no_repository": true }), 403, "forbidden", DECIDE_IN_A_RUN).await;
    let starter = f.human("Sam", "member");
    f.w.patch(Table::Runs, &run, json!({ "requestedBy": starter, "starterId": starter }));
    f.deny(&f.raw, json!({ "project": "Atlas", "no_repository": true }), 403, "forbidden",
        "A run someone else started is going on this device, so it cannot make an owner’s or admin’s decision until that run ends.").await;
    f.w.set_access(&starter, None, Value::Null);
    f.deny(
        &f.raw,
        json!({ "project": f.p, "no_repository": true }),
        404,
        "not_found",
        &format!("No project \"{}\"", f.p),
    )
    .await;
}

#[tokio::test]
async fn public_agent_workspace_key_revoked_key_and_no_key_cannot_decide() {
    let f = Fixture::new("github-agent-credentials");
    f.w.ok(&f.hash, BOT, "checkin", json!({}));
    f.w.patch(Table::ApiKeys, &f.kid, json!({ "scope": { "projects": [f.p], "level": "write", "expiresAt": 4.0e12 } }));
    f.deny(&f.raw, json!({ "project": "Atlas", "no_repository": true }), 403, "forbidden", WORKSPACE_KEY_DECIDES).await;
    f.w.patch(Table::ApiKeys, &f.kid, json!({ "scope": null, "revoked": true }));
    f.deny(&f.raw, json!({ "project": "Atlas", "no_repository": true }), 401, "unauthorized", "That key is not valid")
        .await;
    let before = snapshot(&f.w.app);
    let (status, _) = post(
        &f.w.app,
        "/api/agent",
        None,
        json!({ "agent": BOT, "action": ACTION, "args": { "project": "Atlas", "no_repository": true } }),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(before, snapshot(&f.w.app));
}
