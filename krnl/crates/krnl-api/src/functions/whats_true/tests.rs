use super::*;
use crate::functions::find;
use crate::functions::world::{person, World};
use crate::Identity;
use krnl_core::id::new_id;
use krnl_store::rusqlite::params;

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

    fn keep(&self, workspace: &str, created: i64, doc: Value) -> String {
        let id = format!("retained-{created}-{workspace}");
        self.w
            .app
            .store
            .write(|w| {
                w.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId)
                values (?1, 'whatsTrueLinks', ?2, ?3, ?4)",
                    params![id, created, doc.to_string(), workspace],
                )?;
                Ok(())
            })
            .unwrap();
        id
    }

    fn link(&self) -> Value {
        json!({ "workspaceId": self.w.ws, "projectId": self.project, "origin": "https://true.example",
            "name": "Guide", "slug": "guide", "productId": "docs", "credential": "fixture-sealed-value",
            "tokenId": "fixture-token-id", "remoteWorkspaceId": "fixture-remote-workspace" })
    }
}

fn refused(result: AppResult<Value>, code: &str, message: &str) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": code, "message": message }));
}

// TS: whatsTrue.test.ts:106-129 (status assertions only), :131-137 (unconfigured status only).
#[test]
fn native_configuration_and_management_capability_are_independent() {
    let f = Fixture::new("true-config");
    assert!(matches!(find(PATH, "query"), Some(Run::Query(_))));
    assert!(find(PATH, "mutation").is_none());
    assert!(find(PATH, "action").is_none());
    let empty = json!({ "product": null, "canManage": true, "available": false, "provisioning": null });
    assert_eq!(f.read(&f.w.owner).unwrap(), empty);
    let (member, id, _) = f.member("editor", "none", "view");
    assert_eq!(
        f.read(&member).unwrap(),
        json!({ "product": null, "canManage": false, "available": false, "provisioning": null })
    );
    f.w.patch(Table::Members, &id, json!({ "role": "admin" }));
    assert_eq!(f.read(&member).unwrap(), empty);
}

// TS: whatsTrue.ts:53-60, status validation :69. Native refusal/order regression controls.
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

// TS: whatsTrue.test.ts:139-153 (status refusal), rights :57-59. No issue grant is required.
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

// TS: whatsTrue.test.ts:119-129, :187-200 (status projection only). Native kept-row safety boundary.
#[test]
fn retained_links_are_projected_without_credentials_or_mutating_the_kept_data() {
    let f = Fixture::new("true-kept");
    let (who, _, _) = f.member("reader", "none", "view");
    let id = f.keep(&f.w.ws, 10, f.link());
    let before: String =
        f.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select doc from importedRows where id = ?1", [&id], |row| row.get(0))?))
            .unwrap();
    let seen = f.read(&who).unwrap();
    assert_eq!(
        seen,
        json!({ "product": { "name": "Guide", "slug": "guide", "appUrl": "https://true.example/app/p/guide",
        "provisioned": true }, "canManage": false, "available": false, "provisioning": null })
    );
    let text = seen.to_string();
    for private in ["credential", "fixture-sealed-value", "fixture-token-id", "fixture-remote-workspace", "productId"] {
        assert!(!text.contains(private));
    }
    let after: String =
        f.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select doc from importedRows where id = ?1", [&id], |row| row.get(0))?))
            .unwrap();
    assert_eq!(after, before);
    let mut manual = f.link();
    manual.as_object_mut().unwrap().remove("tokenId");
    f.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute("update importedRows set doc = ?1 where id = ?2", params![manual.to_string(), id])?)
        })
        .unwrap();
    assert_eq!(f.read(&who).unwrap()["product"]["provisioned"], false);
}

#[test]
fn both_workspace_stamps_and_the_project_match_before_the_first_row_is_selected() {
    let f = Fixture::new("true-stamps");
    let foreign = new_id(Table::Workspaces);
    let mut doc = f.link();
    doc["workspaceId"] = json!(foreign);
    f.keep(&f.w.ws, 1, doc);
    f.keep(&foreign, 2, f.link());
    let mut doc = f.link();
    doc["projectId"] = json!(new_id(Table::Projects));
    f.keep(&f.w.ws, 3, doc);
    assert_eq!(f.read(&f.w.owner).unwrap()["product"], Value::Null);
    f.keep(&f.w.ws, 5, f.link());
    let mut later = f.link();
    later["name"] = json!("Later");
    f.keep(&f.w.ws, 6, later);
    assert_eq!(f.read(&f.w.owner).unwrap()["product"]["name"], "Guide");
    // The lookup must use the existing project index, never scan all retained rows.
    f.w.app
        .store
        .read(|r| {
            let sql = format!(
                "explain query plan select id from importedRows where tbl = 'whatsTrueLinks'
            and workspaceId = ?1 and {} = ?2 and {} = ?1 order by created, id limit 1",
                kept_field("projectId"),
                kept_field("workspaceId")
            );
            let plan: String = r.conn().query_row(&sql, [&f.w.ws, &f.project], |row| row.get(3))?;
            assert!(plan.contains("importedRows_by_projectId"), "{plan}");
            Ok(())
        })
        .unwrap();
}

#[test]
fn malformed_optional_token_ids_cannot_claim_provisioning_and_corrupt_links_are_not_hidden() {
    let f = Fixture::new("true-malformed");
    let mut link = f.link();
    link["tokenId"] = json!({ "unexpected": true });
    let id = f.keep(&f.w.ws, 1, link.clone());
    assert_eq!(f.read(&f.w.owner).unwrap()["product"]["provisioned"], false);
    link["name"] = Value::Null;
    f.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute("update importedRows set doc = ?1 where id = ?2", params![link.to_string(), id])?)
        })
        .unwrap();
    assert!(matches!(f.read(&f.w.owner), Err(AppError::Internal(_))));
    let (blocked, _, _) = f.member("blocked", "none", "none");
    refused(f.read(&blocked), "forbidden", "You need access to knowledge in this project");
}
