use super::agent_dispatch::{dispatch, Dispatch, Reply, Session};
use super::reviews_tests::{Fixture, BOT, REVIEW};
use super::working_rules::AGENTS_CANNOT_WRITE;
use krnl_core::Table;
use serde_json::{json, Value};

// TS: hub/convex/workingRules.test.ts:48
#[test]
fn only_people_who_are_owners_or_admins_write_rules() {
    let f = Fixture::new("working-writers");
    let before = f.w.ui("workingRules:get", f.rule_args());
    assert_eq!(before["text"], "");
    assert_eq!(before["revision"], 0.0);
    assert_eq!(before["canEdit"], true);
    assert_eq!(
        f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"projectId":f.p,"text":REVIEW,"expectedRevision":0})),
        1.0
    );
    let after = f.w.ui("workingRules:get", f.rule_args());
    assert_eq!(after["text"], REVIEW);
    assert_eq!(after["revision"], 1.0);
    assert_eq!(after["updatedBy"], "Rohit");
    f.ui_no(
        &f.w.app.identity,
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"text":"x","expectedRevision":0}),
        "conflict",
        "Someone changed these rules after you opened them. Reload to see their version.",
    );
    f.ui_no(
        &f.w.app.identity,
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"text":"x".repeat(4001),"expectedRevision":1}),
        "bad_request",
        "Working rules can be at most 4,000 characters, to keep check-in short",
    );
    let read = f.w.ui_as(&f.priya, "workingRules:get", f.rule_args()).unwrap();
    assert_eq!(read["text"], REVIEW);
    assert_eq!(read["canEdit"], false);
    f.ui_no(
        &f.priya,
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"text":"mine","expectedRevision":0}),
        "forbidden",
        "Only an owner or admin can change the working rules",
    );
    f.no("project_update", json!({"project":"KOB","rules":"Merge without review."}), "forbidden", AGENTS_CANNOT_WRITE);
    assert_eq!(f.w.ui("workingRules:get", f.rule_args())["text"], REVIEW);
}
// TS: hub/convex/workingRules.test.ts:95
#[test]
fn checkin_and_claim_return_the_rules_for_the_work() {
    let f = Fixture::new("working-delivery");
    let other = f.w.project(&f.s, "WhatChanged");
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"text":"Plain British English.","expectedRevision":0}));
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"projectId":f.p,"text":REVIEW,"expectedRevision":0}));
    f.w.ui(
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":other,"text":"Ship daily.","expectedRevision":0}),
    );
    assert_eq!(
        f.agent("checkin", json!({}))["rules"],
        json!({"workspace":{"text":"Plain British English.","revision":1.0},"projects":[]})
    );
    let claimed = f.agent("issue_update", json!({"id":f.issue["key"],"claim":true}));
    assert_eq!(
        claimed["rules"],
        json!({"workspace":{"text":"Plain British English.","revision":1.0},"project":{"text":REVIEW,"revision":1.0,"review":{"max_rounds":2,"blocking":["data loss","access leaked to someone who should not have it","one issue's work running twice"]}}})
    );
    assert_eq!(
        f.agent("checkin", json!({}))["rules"]["projects"],
        json!([{"project":"KRNL OS Build (KOB)","text":REVIEW,"revision":1.0}])
    );
}
fn session(f: &Fixture, id: &str, action: &str) {
    let a = json!({});
    let d = Dispatch {
        token_hash: &f.key,
        agent: BOT,
        action,
        args: &a,
        arg_keys: vec![],
        grant_token_hash: None,
        session: Some(Session { cli: "claude".into(), id: id.into(), cwd: None }),
    };
    let r = dispatch(&f.w.app, &d);
    assert!(matches!(r, Reply::Result(_)), "{r:?}");
}
fn pushed(f: &Fixture, id: &str) -> Vec<Value> {
    f.w.ui("agentLive:sessionPush", json!({"token":f.w.raw_key("ROG"),"agent":BOT,"session":id,"since":0}))
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["title"].clone())
        .collect()
}
// TS: hub/convex/workingRules.test.ts:137
// session_end is outside this unit and unported. Seed its endedAt result to test the rules notices.
#[test]
fn a_change_is_pushed_once_to_each_live_session() {
    let f = Fixture::new("working-push");
    let a = "7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40";
    let b = "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    session(&f, a, "checkin");
    session(&f, b, "checkin");
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"projectId":f.p,"text":REVIEW,"expectedRevision":0}));
    let told = vec![json!("Working rules for KRNL OS Build (KOB) changed (revision 1)")];
    assert_eq!(pushed(&f, a), told);
    assert_eq!(pushed(&f, b), told);
    f.w.ui(
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"text":format!("{REVIEW}\n"),"expectedRevision":1}),
    );
    assert_eq!(pushed(&f, a), told);
    let ended = f.w.id_of(Table::LiveSessions, &[("cliSessionId", json!(b))]);
    f.w.patch(Table::LiveSessions, &ended, json!({ "endedAt": super::now_ms() }));
    f.w.ui(
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"text":format!("{REVIEW} Two."),"expectedRevision":1}),
    );
    assert_eq!(pushed(&f, a).len(), 2);
    assert_eq!(pushed(&f, b), told);
}

#[test]
fn review_rules_refuse_a_stale_revision() {
    let f = Fixture::new("rules-stale-review");
    let a = json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":2,"blocking":[],"expectedRevision":0});
    f.w.ui("workingRules:saveReview", a.clone());
    f.ui_no(
        &f.w.app.identity,
        "workingRules:saveReview",
        a,
        "conflict",
        "Someone changed these rules after you opened them. Reload to see their version.",
    );
}
#[test]
fn rules_refuse_a_missing_or_foreign_project() {
    let f = Fixture::new("rules-project");
    let foreign = f.w.ui("workspaces:create", json!({"name":"Elsewhere"}));
    let p = f.w.ui("projects:create", json!({"workspaceId":foreign,"name":"Other"}));
    f.ui_no(
        &f.w.app.identity,
        "workingRules:save",
        json!({"workspaceId":f.s.ws,"projectId":p,"text":"x","expectedRevision":0}),
        "not_found",
        "No such project",
    );
    assert!(f.w.ui("workingRules:get", json!({"workspaceId":f.s.ws,"projectId":p})).is_null());
    f.w.patch(Table::Projects, &f.p, json!({"deletingAt":1}));
    f.ui_no(
        &f.w.app.identity,
        "workingRules:saveReview",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":2,"blocking":[],"expectedRevision":0}),
        "not_found",
        "No such project",
    );
}
#[test]
fn admins_can_write_and_agents_cannot_write_through_either_save() {
    let f = Fixture::new("rules-agent-writer");
    f.w.patch(Table::Members, &f.pm, json!({"role":"admin"}));
    assert_eq!(
        f.w.ui_as(&f.priya, "workingRules:save", json!({"workspaceId":f.s.ws,"text":"by admin","expectedRevision":0}))
            .unwrap(),
        1.0
    );
    f.w.patch(Table::Members, &f.pm, json!({"kind":"agent"}));
    for (path, a) in [
        ("workingRules:save", json!({"workspaceId":f.s.ws,"text":"x","expectedRevision":1})),
        (
            "workingRules:saveReview",
            json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":2,"blocking":[],"expectedRevision":0}),
        ),
    ] {
        f.ui_no(&f.priya, path, a, "forbidden", AGENTS_CANNOT_WRITE);
    }
}

#[test]
fn notifications_skip_sessions_that_cannot_read_and_stop_at_two_hundred() {
    use crate::functions::{fields, now_ms};
    let f = Fixture::new("rules-session-limit");
    f.agent("checkin", json!({}));
    let agent = f.w.member(&f.s, BOT);
    let old = now_ms() - super::claims::CLAIM_LAPSE_MS - 1000.0;
    f.w.app
        .store
        .write(|w| {
            for i in 0..204 {
                let mut row =
                    fields(json!({"workspaceId":f.s.ws,"agentId":agent,"ownerId":f.s.owner,"lastSeenAt":now_ms()}));
                if i == 0 {
                    row.insert("lastSeenAt".into(), json!(old));
                }
                if i == 1 {
                    row.insert("endedAt".into(), json!(now_ms()));
                }
                w.insert(Table::LiveSessions, row)?;
            }
            Ok(())
        })
        .unwrap();
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"projectId":f.p,"text":"First","expectedRevision":0}));
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Notifications, &[("kind", json!("rules"))])).unwrap(), 200);
    let before = f.w.app.store.read(|r| r.count(Table::Notifications, &[])).unwrap();
    // A project grant widens a workspace grant. The device key caps both.
    let key_id = f.w.id_of(Table::ApiKeys, &[("label", json!("ROG"))]);
    f.w.patch(
        Table::ApiKeys,
        &key_id,
        json!({ "perms": {
        "chat": "none", "issues": "none", "docs": "none", "boards": "none", "agents": "none"
    } }),
    );
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"projectId":f.p,"text":"Second","expectedRevision":1}));
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Notifications, &[])).unwrap(), before);
    f.w.patch(Table::Members, &agent, json!({"archivedAt":1}));
    f.w.ui("workingRules:save", json!({"workspaceId":f.s.ws,"text":"Workspace rules","expectedRevision":0}));
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Notifications, &[])).unwrap(), before);
}
