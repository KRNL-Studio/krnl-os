use super::*;

#[tokio::test]
async fn existing_restricted_folder_grant_publishes_keys_and_projects_its_audience() {
    let (a, workspace, project) = source(true).await;
    let folder =
        call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Restricted"})).await["value"].clone();
    call(&a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[]})).await;
    let page = call(
        &a,
        "mutation",
        "docs:create",
        json!({
            "workspaceId":workspace,"projectId":project,"folderId":folder,"title":"Restricted page"
        }),
    )
    .await["value"]
        .clone();
    let f = Enrolled::from_source(a, workspace, project).await;
    let folder_id = folder.as_str().unwrap();
    for table in [Table::Folders, Table::Docs] {
        let id = if table == Table::Folders { folder_id } else { page.as_str().unwrap() };
        assert!(f.b.store.read(|r| r.get(table, id)).unwrap().is_none());
    }

    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member = &member["_id"];
    call(&f.a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[member]})).await;
    pull(&f.bh, &f.a_address).await;
    let doc = call(&f.b, "query", "docs:get", json!({"docId":page})).await;
    assert_eq!(doc["value"]["doc"]["title"], "Restricted page");
    let audience = |app: &Arc<App>| {
        app.store.read(|r| Ok(r.get(Table::Folders, folder_id)?.unwrap()["restrictedTo"].clone())).unwrap()
    };
    assert!(audience(&f.a).as_array().unwrap().contains(member));
    assert_eq!(audience(&f.a), audience(&f.b));
    assert!(f.bh.seal_next().unwrap().is_none());

    let reduced = dispatch_rpc(
        f.a.clone(),
        f.a.identity.clone(),
        json!({"calls":[{
            "kind":"mutation", "path":"folders:setAccess", "args":{"folderId":folder,"members":[]}
        }]}),
    )
    .await;
    assert_eq!(reduced["results"][0]["errorData"]["code"], "unavailable", "{reduced}");
    assert!(audience(&f.a).as_array().unwrap().contains(member));
    f.stop().await;
}

#[tokio::test]
async fn replica_admin_forwards_additive_scope_controls_with_stable_receipts() {
    let (a, workspace, project) = source(true).await;
    let folder =
        call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Restricted"})).await["value"].clone();
    call(&a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[]})).await;
    let f = Enrolled::from_source(a, workspace, project).await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member = member["_id"].as_str().unwrap();

    let mut levels = f.b.store.read(|r| Ok(project_grant(r, member, &f.project)?.unwrap()["perms"].clone())).unwrap();
    assert_eq!(levels["chat"], "none");
    levels["chat"] = json!("view");
    let grant = json!({"calls":[{
        "kind":"mutation", "path":ACCESS_PATH, "opId":"replica-project-grant-0001",
        "args":{"memberId":member, "projectId":f.project, "perms":levels}
    }]});
    let actor = f.b.identity.clone();
    let denied = dispatch_rpc(f.b.clone(), actor.clone(), grant.clone()).await;
    assert_eq!(denied["results"][0]["errorData"]["code"], "forbidden", "{denied}");
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member,"role":"admin"})).await;
    pull(&f.bh, &address).await;

    let folder_grant = json!({"calls":[{
        "kind":"mutation", "path":"folders:setAccess", "opId":"replica-folder-grant-0001",
        "args":{"folderId":folder,"members":[member]}
    }]});
    let denied = dispatch_rpc(f.b.clone(), actor.clone(), folder_grant.clone()).await;
    assert_eq!(denied["results"][0]["errorData"]["code"], "forbidden", "{denied}");
    call(&f.a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[member]})).await;
    pull(&f.bh, &address).await;

    let before = f.ah.profile().state().unwrap().controls.head;
    let first = dispatch_rpc(f.b.clone(), actor.clone(), grant.clone()).await;
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    let after = f.ah.profile().state().unwrap().controls.head;
    assert_ne!(before, after);
    assert_eq!(dispatch_rpc(f.b.clone(), actor.clone(), grant).await, first);
    assert_eq!(f.ah.profile().state().unwrap().controls.head, after);
    pull(&f.bh, &address).await;
    for app in [&f.a, &f.b] {
        let updated = app.store.read(|r| Ok(project_grant(r, member, &f.project)?.unwrap()["perms"].clone())).unwrap();
        assert_eq!(updated["chat"], "view");
    }

    let response = dispatch_rpc(f.b.clone(), actor, folder_grant).await;
    assert_eq!(response["results"][0]["status"], "success", "{response}");
    pull(&f.bh, &address).await;
    let address = krnl_identity::PolicyAddress {
        place: krnl_identity::ControlPlace::RestrictedFolder(folder.as_str().unwrap().to_owned()),
        feature: krnl_identity::ControlFeature::Chat,
    };
    let workspace = TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap();
    for host in [&f.ah, &f.bh] {
        let state = signed_state(host.profile(), &workspace).unwrap();
        let policy = &state.controls.policies[&address];
        assert_eq!(
            state.scope_right(&f.bh.profile().device.id(), &address, policy.epoch),
            Some(krnl_identity::ScopeRight::View)
        );
    }
    f.stop().await;
}
