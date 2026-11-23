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
    assert_eq!(reduced["results"][0]["status"], "success", "{reduced}");
    assert!(!audience(&f.a).as_array().unwrap().contains(member));
    pull(&f.bh, &f.a_address).await;
    assert_eq!(audience(&f.a), audience(&f.b));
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

#[tokio::test]
async fn narrowing_a_restricted_folder_cuts_nested_streams_and_rotates_keys() {
    use krnl_identity::{ControlFeature, ControlPlace, CutStream, Hash32, PolicyAddress, ScopeRight};

    let (a, workspace, project) = source(true).await;
    let root = call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Restricted parent"})).await
        ["value"]
        .clone();
    let child =
        call(&a, "mutation", "folders:create", json!({"projectId":project,"parentId":root,"name":"Restricted child"}))
            .await["value"]
            .clone();
    let unrelated =
        call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Unrelated restricted folder"})).await
            ["value"]
            .clone();
    for folder in [&root, &child, &unrelated] {
        call(&a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[]})).await;
    }
    let issue = call(
        &a,
        "mutation",
        "issues:create",
        json!({"projectId":project,"folderId":child,"title":"Before replica edits"}),
    )
    .await["value"]["id"]
        .clone();
    let f = Enrolled::from_source(a, workspace, project).await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    for folder in [&root, &child] {
        call(&f.a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[member["_id"]]})).await;
    }
    pull(&f.bh, &f.a_address).await;
    let update = |app: &Arc<App>, title: &str| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{
                "kind":"mutation", "path":"issues:update", "args":{"issueId":issue,"title":title}
            }]}),
        )
    };
    let title = |app: &Arc<App>| {
        app.store.read(|r| Ok(r.get(Table::Issues, issue.as_str().unwrap())?.map(|row| row["title"].clone()))).unwrap()
    };

    assert_eq!(update(&f.b, "Accepted B edit").await["results"][0]["status"], "success");
    seal(&f.bh);
    pull(&f.ah, &f.b_address).await;
    assert_eq!(title(&f.a), Some(json!("Accepted B edit")));
    assert_eq!(update(&f.b, "B suffix beyond the cut").await["results"][0]["status"], "success");
    seal(&f.bh);
    assert_eq!(title(&f.b), Some(json!("B suffix beyond the cut")));

    let workspace = TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap();
    let device = f.bh.profile().device.id();
    let child_scope = PolicyAddress {
        place: ControlPlace::RestrictedFolder(child.as_str().unwrap().to_owned()),
        feature: ControlFeature::Issues,
    };
    let root_scope = PolicyAddress {
        place: ControlPlace::RestrictedFolder(root.as_str().unwrap().to_owned()),
        feature: ControlFeature::Workspace,
    };
    let unrelated_scope = PolicyAddress {
        place: ControlPlace::RestrictedFolder(unrelated.as_str().unwrap().to_owned()),
        feature: ControlFeature::Workspace,
    };
    let before = signed_state(f.ah.profile(), &workspace).unwrap();
    assert_eq!(before.scope_right(&device, &child_scope, 1), Some(ScopeRight::Edit));

    let request = json!({"calls":[{
        "kind":"mutation","path":"folders:setAccess","opId":"signed-folder-reduction-0001",
        "args":{"folderId":root,"members":[]}
    }]});
    let result = dispatch_rpc(f.a.clone(), f.a.identity.clone(), request.clone()).await;
    assert_eq!(result["results"][0]["status"], "success", "{result}");
    let after = signed_state(f.ah.profile(), &workspace).unwrap();
    for scope in [&root_scope, &child_scope] {
        assert_eq!(after.controls.policies[scope].epoch, 2);
        assert_eq!(after.scope_right(&device, scope, 2), None);
    }
    assert_eq!(after.controls.policies[&unrelated_scope].epoch, 1);
    let cut = &after.controls.cuts[&CutStream { address: child_scope.clone(), epoch: 1, device }];
    assert_eq!(cut.sequence, 1);
    assert_ne!(cut.head, Hash32([0; 32]));
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), request).await, result);
    assert_eq!(signed_state(f.ah.profile(), &workspace).unwrap().controls.head, after.controls.head);

    pull(&f.bh, &f.a_address).await;
    assert_eq!(title(&f.a), Some(json!("Accepted B edit")));
    assert_eq!(title(&f.b), title(&f.a));
    assert_eq!(update(&f.b, "Forbidden after cut").await["results"][0]["status"], "error");
    let secret = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"folderId":child,"title":"Private after rotation"}),
    )
    .await["value"]["id"]
        .clone();
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    assert!(f.b.store.read(|r| r.get(Table::Issues, secret.as_str().unwrap())).unwrap().is_none());
    let replica_state = signed_state(f.bh.profile(), &workspace).unwrap();
    assert_eq!(replica_state.controls.cuts[&cut.stream], *cut);
    f.stop().await;
}

#[tokio::test]
async fn sync_folder_audience_toggles_refuse_without_publishing_or_changing_visibility() {
    let (a, workspace, project) = source(true).await;
    let public = call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Public folder"})).await
        ["value"]
        .clone();
    let sealed = call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Restricted folder"})).await
        ["value"]
        .clone();
    call(&a, "mutation", "folders:setAccess", json!({"folderId":sealed,"members":[]})).await;
    let mut pages = Vec::new();
    for folder in [&public, &sealed] {
        let page = call(
            &a,
            "mutation",
            "docs:create",
            json!({"workspaceId":workspace,"projectId":project,"folderId":folder,"title":"A page"}),
        )
        .await["value"]
            .as_str()
            .unwrap()
            .to_owned();
        pages.push(page);
    }
    let f = Enrolled::from_source(a, workspace, project).await;
    let head = f.ah.profile().state().unwrap().controls.head;
    let entries = f.ah.profile().entries().unwrap().len();
    for (folder, members) in [(&public, json!([])), (&sealed, Value::Null)] {
        let reply = dispatch_rpc(
            f.a.clone(), f.a.identity.clone(),
            json!({"calls":[{"kind":"mutation","path":"folders:setAccess","args":{"folderId":folder,"members":members}}]}),
        ).await;
        assert_eq!(reply["results"][0]["errorData"]["code"], "folder_audience_move_required", "{reply}");
        assert_eq!(
            reply["results"][0]["errorData"]["message"],
            "Create a folder with the access you want and copy the items you need there."
        );
    }
    call(&f.a, "mutation", "folders:setAccess", json!({"folderId":public,"members":null})).await;
    assert_eq!(f.ah.profile().state().unwrap().controls.head, head);
    assert_eq!(f.ah.profile().entries().unwrap().len(), entries);
    pull(&f.bh, &f.a_address).await;
    for (index, page) in pages.iter().enumerate() {
        assert!(f.a.store.read(|r| r.get(Table::Docs, page)).unwrap().is_some());
        assert_eq!(f.b.store.read(|r| r.get(Table::Docs, page)).unwrap().is_some(), index == 0);
    }
    f.stop().await;
}
