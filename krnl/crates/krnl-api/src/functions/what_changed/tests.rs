use super::*;
use crate::functions::find;
use crate::functions::world::{person, World};
use crate::Identity;
use krnl_core::id::new_id;

const PATH: &str = "whatChanged:status";

struct Fixture {
    w: World,
    project: String,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Releases" }));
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

    fn link(&self) -> Value {
        json!({ "productId": "product-a", "origin": "https://changes.example", "credential": "fixture-sealed-value",
            "tokenId": "fixture-token-id", "workspaceId": "fixture-remote-workspace", "change": "fixture-lease" })
    }
}

fn refused(result: AppResult<Value>, code: &str, message: &str) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": code, "message": message }));
}

// TS: whatChanged.test.ts:16-94, status assertions :69-71 and :93 only; delegatedRole :32-36.
#[test]
fn native_status_has_no_provisioning_and_roles_follow_both_grants() {
    let f = Fixture::new("changed-roles");
    assert!(matches!(find(PATH, "query"), Some(Run::Query(_))));
    assert!(find(PATH, "mutation").is_none());
    assert!(find(PATH, "action").is_none());
    assert_eq!(
        f.read(&f.w.owner).unwrap(),
        json!({ "linked": false, "products": [],
        "canManage": true, "role": "publisher", "provisioning": null })
    );
    let (who, id, grant) = f.member("editor", "edit", "edit");
    for issues in ["none", "view", "comment", "edit"] {
        for docs in ["none", "view", "comment", "edit"] {
            f.w.patch(
                Table::Grants,
                &grant,
                json!({ "perms": { "issues": issues, "docs": docs,
                "chat": "none", "boards": "none", "agents": "none" } }),
            );
            if issues == "none" || docs == "none" {
                refused(f.read(&who), "forbidden", "You need access to issues and knowledge in this project");
            } else {
                let expected = if issues == "edit" && docs == "edit" { "editor" } else { "viewer" };
                assert_eq!(
                    f.read(&who).unwrap(),
                    json!({ "linked": false, "products": [],
                    "canManage": false, "role": expected, "provisioning": null })
                );
            }
        }
    }
    f.w.patch(Table::Members, &id, json!({ "role": "admin" }));
    assert_eq!(f.read(&who).unwrap()["role"], "publisher");
    assert_eq!(f.read(&who).unwrap()["canManage"], true);
    // Even an admin's rights are narrowed by a closing workspace before role derivation.
    f.w.patch(Table::Workspaces, &f.w.ws, json!({ "deletion": { "at": 1 } }));
    assert_eq!(f.read(&who).unwrap()["role"], "publisher");
    f.w.patch(Table::Members, &id, json!({ "role": "member" }));
    assert_eq!(f.read(&who).unwrap()["role"], "viewer");
}

// TS: whatChanged.ts:43-53 (rights), :96 (validation). Native refusal/order regression controls.
#[test]
fn validation_live_project_membership_and_human_checks_keep_their_order() {
    let f = Fixture::new("changed-order");
    let unknown = person("unknown");
    for a in [
        json!({}),
        json!({ "projectId": null }),
        json!({ "projectId": f.w.ws }),
        json!({ "projectId": f.project, "caller": {} }),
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

// TS: whatChanged.test.ts:16-94, removed-member assertion :83-88; rights :50-54.
#[test]
fn grants_in_other_projects_or_workspaces_do_not_lend_access() {
    let f = Fixture::new("changed-grants");
    let (who, id, grant) = f.member("reader", "view", "view");
    let other = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Other" }));
    f.w.patch(Table::Grants, &grant, json!({ "projectId": other }));
    refused(f.read(&who), "forbidden", "You need access to issues and knowledge in this project");
    f.w.patch(Table::Grants, &grant, json!({ "projectId": f.project }));
    assert_eq!(f.read(&who).unwrap()["role"], "viewer");
    f.w.patch(Table::Members, &id, json!({ "removed": true }));
    refused(f.read(&who), "forbidden", "You are not in this workspace");
    f.w.patch(Table::Members, &id, json!({ "removed": false, "workspaceId": new_id(Table::Workspaces) }));
    refused(f.read(&who), "forbidden", "You are not in this workspace");
}

#[test]
fn a_foreign_projects_saved_links_are_not_disclosed() {
    let f = Fixture::new("changed-foreign");
    let (who, _, _) = f.member("reader", "view", "view");
    let workspace = f.w.ok(&f.w.owner, "workspaces:create", json!({ "name": "Foreign" }));
    let project = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": workspace, "name": "Foreign product" }));
    f.w.patch(Table::Projects, project.as_str().unwrap(), json!({ "whatChanged": f.link() }));
    refused(f.w.call(&who, PATH, json!({ "projectId": project })), "forbidden", "You are not in this workspace");
    assert_eq!(f.read(&who).unwrap()["products"], json!([]));
}

// TS: whatChanged.test.ts:65-71 (public status), whatChanged.ts:80-83 (legacy/list linksOf).
#[test]
fn legacy_and_array_links_preserve_order_labels_and_privacy() {
    let f = Fixture::new("changed-links");
    let (who, _, _) = f.member("reader", "view", "view");
    let first = f.link();
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": first }));
    assert_eq!(
        f.read(&who).unwrap(),
        json!({ "linked": true, "products": [
        { "productId": "product-a", "origin": "https://changes.example", "name": null, "slug": null } ],
        "canManage": false, "role": "viewer", "provisioning": null })
    );
    let mut second = f.link();
    second["productId"] = json!("product-b");
    second["name"] = json!("Second product");
    second["slug"] = json!("second");
    let saved = json!([second, first]);
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": saved }));
    let seen = f.read(&who).unwrap();
    assert_eq!(
        seen["products"],
        json!([
        { "productId": "product-b", "origin": "https://changes.example", "name": "Second product", "slug": "second" },
        { "productId": "product-a", "origin": "https://changes.example", "name": null, "slug": null } ])
    );
    let text = seen.to_string();
    for private in
        ["credential", "fixture-sealed-value", "fixture-token-id", "fixture-remote-workspace", "fixture-lease"]
    {
        assert!(!text.contains(private));
    }
    assert_eq!(
        f.w.app.store.read(|r| Ok(r.get(Table::Projects, &f.project)?.unwrap()["whatChanged"].clone())).unwrap(),
        saved
    );
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": [] }));
    assert_eq!(f.read(&who).unwrap()["linked"], false);
}

#[test]
fn malformed_optional_fields_do_not_fabricate_labels_or_hide_corrupt_required_fields() {
    let f = Fixture::new("changed-malformed");
    let mut link = f.link();
    link["name"] = json!({ "unexpected": true });
    link["slug"] = json!(42);
    link["tokenId"] = Value::Null;
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": link }));
    assert_eq!(
        f.read(&f.w.owner).unwrap()["products"],
        json!([
        { "productId": "product-a", "origin": "https://changes.example", "name": null, "slug": null } ])
    );
    for corrupt in [
        Value::Null,
        json!(42),
        json!([false]),
        json!({ "productId": "a" }),
        json!({ "productId": false, "origin": "https://changes.example" }),
    ] {
        // Store.patch(null) removes an optional field. Seed raw persisted corruption here so a
        // JSON null is tested as null, rather than accidentally testing an absent link again.
        f.w.app
            .store
            .write(|w| {
                w.conn().execute(
                    "update projects set doc = json_set(doc, '$.whatChanged', json(?1)) where id = ?2",
                    krnl_store::rusqlite::params![corrupt.to_string(), f.project],
                )?;
                Ok(())
            })
            .unwrap();
        assert!(matches!(f.read(&f.w.owner), Err(AppError::Internal(_))));
    }
    let (blocked, _, _) = f.member("blocked", "none", "none");
    refused(f.read(&blocked), "forbidden", "You need access to issues and knowledge in this project");
}
