use super::*;
use crate::functions::find;
use crate::functions::world::{person, World};
use crate::Identity;
use krnl_core::id::new_id;

const PATH: &str = "whatsTrue:status";

struct Fixture {
    w: World,
    project: String,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Docs" }));
        Self { w, project: project.as_str().unwrap().into() }
    }

    fn read(&self, who: &Identity) -> AppResult<Value> {
        self.w.call(who, PATH, json!({ "projectId": self.project }))
    }

    fn member(&self, name: &str, issues: &str, docs: &str) -> (Identity, String, String) {
        let who = person(name);
        let user = self.w.ok(&who, "users:ensure", json!({}));
        let member = self.w.put(
            Table::Members,
            json!({ "workspaceId": self.w.ws, "userId": user,
            "name": who.name, "kind": "human", "role": "member" }),
        );
        let grant = self.w.put(
            Table::Grants,
            json!({ "workspaceId": self.w.ws, "memberId": member,
            "projectId": self.project, "perms": { "issues": issues, "docs": docs,
            "chat": "none", "boards": "none", "agents": "none" } }),
        );
        (who, member, grant)
    }

    fn keep(&self, doc: Value) -> String {
        self.w.put(Table::WhatsTrueLinks, doc)
    }

    /// A link as an export carries it: without `credential` and `tokenId` (purge.ts:316-318).
    fn link(&self) -> Value {
        json!({ "workspaceId": self.w.ws, "projectId": self.project, "origin": "https://true.example",
            "name": "Guide", "slug": "guide", "productId": "docs", "remoteWorkspaceId": "fixture-remote-workspace" })
    }
}

fn refused(result: AppResult<Value>, code: &str, message: &str) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": code, "message": message }));
}

// TS: whatsTrue.test.ts:131-137 (configuration status). A native profile can hold a local token.
// Hosted provisioning is unavailable on native.
#[test]
fn native_configuration_and_management_capability_are_independent() {
    let f = Fixture::new("true-config");
    assert!(matches!(find(PATH, "query"), Some(Run::Query(_))));
    assert!(find(PATH, "mutation").is_none());
    assert!(find(PATH, "action").is_none());
    let empty = |available| json!({ "product": null, "canManage": true, "available": available, "provisioning": null });
    assert_eq!(f.read(&f.w.owner).unwrap(), empty(false));
    let (member, id, _) = f.member("editor", "none", "view");
    assert_eq!(
        f.read(&member).unwrap(),
        json!({ "product": null, "canManage": false, "available": false, "provisioning": null })
    );
    f.w.patch(Table::Members, &id, json!({ "role": "admin" }));
    assert_eq!(f.read(&member).unwrap(), empty(false));
    let _key = lib::TestKey::set();
    assert_eq!(f.read(&f.w.owner).unwrap(), empty(true));
    assert_eq!(f.read(&member).unwrap(), empty(true));
}

// TS: whatsTrue.ts:50-58 (rights), status validation :63. Native refusal/order regression controls.
#[test]
fn validation_and_live_project_precede_membership_and_human_checks() {
    let f = Fixture::new("true-order");
    let unknown = person("unknown");
    for a in [
        json!({}),
        json!({ "projectId": null }),
        json!({ "projectId": f.w.ws }),
        json!({ "projectId": f.project, "extra": true }),
        json!([]),
    ] {
        assert!(matches!(f.w.call(&unknown, PATH, a), Err(AppError::BadArgs(_))));
    }
    refused(f.w.call(&unknown, PATH, json!({ "projectId": new_id(Table::Projects) })), "not_found", "No such project");
    refused(f.read(&unknown), "forbidden", "You are not in this workspace");
    let (agent, id, _) = f.member("agent", "none", "none");
    f.w.patch(Table::Members, &id, json!({ "kind": "agent", "role": "admin" }));
    refused(f.read(&agent), "forbidden", "Use a human session");
    f.w.patch(Table::Projects, &f.project, json!({ "deletingAt": 1 }));
    refused(f.read(&agent), "not_found", "No such project");
    refused(f.read(&f.w.owner), "not_found", "No such project");
}

// TS: whatsTrue.test.ts:149 (status refusal), rights :55-56. No issue grant is required.
#[test]
fn knowledge_permissions_are_project_scoped_and_membership_must_be_live() {
    let f = Fixture::new("true-permissions");
    let (who, id, grant) = f.member("reader", "edit", "none");
    refused(f.read(&who), "forbidden", "You need access to knowledge in this project");
    let other = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Elsewhere" }));
    f.w.patch(
        Table::Grants,
        &grant,
        json!({ "projectId": other, "perms": {
        "issues": "edit", "docs": "edit", "chat": "none", "boards": "none", "agents": "none" } }),
    );
    refused(f.read(&who), "forbidden", "You need access to knowledge in this project");
    for level in ["view", "comment", "edit"] {
        f.w.patch(
            Table::Grants,
            &grant,
            json!({ "projectId": f.project, "perms": {
            "issues": "none", "docs": level, "chat": "none", "boards": "none", "agents": "none" } }),
        );
        assert_eq!(f.read(&who).unwrap()["canManage"], false);
    }
    f.w.patch(Table::Members, &id, json!({ "removed": true }));
    refused(f.read(&who), "forbidden", "You are not in this workspace");
    f.w.patch(Table::Members, &id, json!({ "removed": false }));
    f.w.patch(
        Table::Users,
        f.w.ok(&who, "users:ensure", json!({})).as_str().unwrap(),
        json!({ "deletion": { "at": 1 } }),
    );
    refused(f.read(&who), "forbidden", "You are not in this workspace");
}

// TS: whatsTrue.test.ts:197-198 (a link without tokenId is not provisioned), :124 (one with it is). An export
// leaves out every link's credential and tokenId, so a link it brought is never provisioned. Reading never
// changes the link.
#[test]
fn links_are_projected_without_private_fields_or_changing_the_link() {
    let f = Fixture::new("true-kept");
    let (who, _, _) = f.member("reader", "none", "view");
    let id = f.keep(f.link());
    let stored = || f.w.app.store.read(|r| r.get(Table::WhatsTrueLinks, &id)).unwrap();
    let before = stored();
    let seen = f.read(&who).unwrap();
    assert_eq!(
        seen,
        json!({ "product": { "name": "Guide", "slug": "guide", "appUrl": "https://true.example/app/p/guide",
        "provisioned": false }, "canManage": false, "available": false, "provisioning": null })
    );
    let text = seen.to_string();
    for private in ["fixture-remote-workspace", "productId"] {
        assert!(!text.contains(private));
    }
    assert_eq!(stored(), before);
    f.w.patch(Table::WhatsTrueLinks, &id, json!({ "credential": "sealed", "tokenId": "tok_1" }));
    let seen = f.read(&who).unwrap();
    assert_eq!(seen["product"]["provisioned"], true);
    for private in ["sealed", "tok_1"] {
        assert!(!seen.to_string().contains(private));
    }
}

// TS: whatsTrue.ts:45-47 linkOf, the first by `by_projectId` in creation order. Only the project is matched:
// another project's link is not this one's.
#[test]
fn the_project_matches_before_the_first_link_is_selected() {
    let f = Fixture::new("true-first");
    let mut doc = f.link();
    doc["projectId"] = json!(new_id(Table::Projects));
    f.keep(doc);
    assert_eq!(f.read(&f.w.owner).unwrap()["product"], Value::Null);
    f.keep(f.link());
    let mut later = f.link();
    later["name"] = json!("Later");
    f.keep(later);
    assert_eq!(f.read(&f.w.owner).unwrap()["product"]["name"], "Guide");
}

#[test]
fn hosted_pruning_does_not_bring_back_a_deleted_link_from_an_archive() {
    let mut f = Fixture::new("true-hosted-prune");
    let doc = f.link();
    let id = f.keep(doc.clone());
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'whatsTrueLinks', 1, ?2, ?3)",
                (id.as_str(), doc.to_string(), f.w.ws.as_str()),
            )?;
            Ok(())
        })
        .unwrap();
    let store = &mut std::sync::Arc::get_mut(&mut f.w.app).unwrap().store;
    store.stop_recording_legacy_ops().unwrap();
    store.write(|w| w.delete(Table::WhatsTrueLinks, &id)).unwrap();
    assert!(store.prune_legacy_ops_batch(true).unwrap().deleted > 0);
    assert_eq!(f.read(&f.w.owner).unwrap()["product"], Value::Null);
}

// TS: whatsTrue.ts:65, the returns validator: a product's name is text, so a link without one fails.
#[test]
fn corrupt_links_are_errors_not_hidden() {
    let f = Fixture::new("true-malformed");
    let mut link = f.link();
    link["name"] = Value::Null;
    f.keep(link);
    assert!(matches!(f.read(&f.w.owner), Err(AppError::Internal(_))));
    let (blocked, _, _) = f.member("blocked", "none", "none");
    refused(f.read(&blocked), "forbidden", "You need access to knowledge in this project");
}

// TS: tests/purge-map.test.ts:158-188 (a project reaches every table that carries a projectId), for this
// module's two tables.
#[test]
fn a_project_reaches_its_docs_link_and_events() {
    let reached = crate::functions::purge::reachable_from(Table::Projects);
    assert!(reached.contains(&Table::WhatsTrueLinks) && reached.contains(&Table::WhatsTrueEvents));
}
