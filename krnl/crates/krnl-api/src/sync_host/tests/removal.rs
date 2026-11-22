use super::*;

#[tokio::test]
async fn sync_member_removal_is_owner_only_retryable_and_projected() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member_id = member["_id"].as_str().unwrap();
    let removal = json!({"calls":[{"kind":"mutation","path":"members:remove","opId":"signed-remove-test-01",
        "args":{"memberId":member_id}}]});
    let refused = dispatch_rpc(f.b.clone(), f.b.identity.clone(), removal.clone()).await;
    assert_eq!(refused["results"][0]["errorData"]["code"], "unavailable");
    let first = dispatch_rpc(f.a.clone(), f.a.identity.clone(), removal.clone()).await;
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    let after = f.ah.profile().entries().unwrap();
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), removal).await, first);
    assert_eq!(f.ah.profile().entries().unwrap(), after);
    let projected = f.a.store.read(|r| r.get(Table::Members, member_id)).unwrap().unwrap();
    assert_eq!(projected["removed"], true);
    assert_eq!(projected["userId"], user);

    let progress = f.bh.pull_next(f.a_address.clone()).await.unwrap();
    assert!(progress.committed > 0);
    let retired = f.bh.profile().device.id();
    let workspace = TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap();
    let state = signed_state(f.bh.profile(), &workspace).unwrap();
    assert!(state.live_device(&retired).is_none());
    assert!(state.devices[&retired].removed_by.is_some());
    assert!(f.b.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).is_err());
    f.stop().await;
}

#[tokio::test]
async fn sync_project_grant_reduction_projects_view_on_both_profiles() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let id = member["_id"].as_str().unwrap();
    let mut grant = f.a.store.read(|r| Ok(project_grant(r, id, &f.project)?.unwrap()["perms"].clone())).unwrap();
    assert_eq!(grant["issues"], "edit");
    grant["issues"] = json!("view");
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":id,"projectId":f.project,"perms":grant})).await;
    pull(&f.bh, &f.a_address).await;
    for app in [&f.a, &f.b] {
        let perm =
            app.store.read(|r| Ok(project_grant(r, id, &f.project)?.unwrap()["perms"]["issues"].clone())).unwrap();
        assert_eq!(perm, "view");
    }
    let first = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"title":"Readable by viewers","status":"todo","priority":2}),
    )
    .await;
    f.round().await;
    let id = &first["value"]["id"];
    assert_eq!(
        call(&f.b, "query", "issues:get", json!({"issueId":id})).await["value"]["issue"]["title"],
        "Readable by viewers"
    );
    let denied = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":"issues:update","args":{"issueId":id,"title":"Denied"}}]}),
    )
    .await;
    assert_eq!(denied["results"][0]["status"], "error", "{denied}");
    f.stop().await;
}
