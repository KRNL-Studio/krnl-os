use super::*;

#[tokio::test]
async fn project_creation_captures_its_default_channel_with_new_signed_scopes() {
    let f = Enrolled::new().await;
    let peer_user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].clone();
    let peer_member = f.a.store.read(|read| read.first(Table::Members, &[("userId", peer_user)])).unwrap().unwrap();
    call(&f.a, "mutation", "members:setRole", json!({"memberId": peer_member["_id"], "role": "admin"})).await;
    pull(&f.bh, &f.a_address).await;
    let before = f.ah.profile.state().unwrap().controls.policies.len();
    let refused = dispatch_rpc(
        f.a.clone(),
        f.a.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":"projects:create","args":{"workspaceId":f.workspace,"name":" "}}]}),
    )
    .await;
    assert_eq!(refused["results"][0]["errorData"]["code"], "bad_request");
    assert_eq!(f.ah.profile.state().unwrap().controls.policies.len(), before);
    let args = json!({"workspaceId": f.workspace, "name": "New shared project"});
    let op = "place-create-project-0001";
    let create = || {
        dispatch_rpc(
            f.a.clone(),
            f.a.identity.clone(),
            json!({"calls":[{"kind":"mutation","path":"projects:create","args":args,"opId":op}]}),
        )
    };
    let answer = create().await;
    let project = answer["results"][0]["value"].as_str().unwrap_or_else(|| panic!("{answer}"));
    assert_eq!(create().await["results"][0]["value"], project);
    let state = f.ah.profile.state().unwrap();
    assert_eq!(state.controls.policies.len(), before + 5);
    for feature in [
        ControlFeature::Workspace,
        ControlFeature::Chat,
        ControlFeature::Issues,
        ControlFeature::Docs,
        ControlFeature::Boards,
    ] {
        let address = PolicyAddress { place: ControlPlace::Project(project.into()), feature };
        assert_eq!(state.controls.policies[&address].epoch, 1);
    }
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    f.b.store
        .read(|read| {
            assert_eq!(read.get(Table::Projects, project)?.unwrap()["name"], args["name"]);
            let channel = read.first(Table::Channels, &[("projectId", json!(project))])?.unwrap();
            assert_eq!(channel["name"], "general");
            assert_eq!(read.count(Table::Channels, &[("projectId", json!(project))])?, 1);
            Ok(())
        })
        .unwrap();
    f.stop().await;
}
