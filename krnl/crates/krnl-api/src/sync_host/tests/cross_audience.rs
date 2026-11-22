use super::*;
use krnl_identity::ScopePolicy;

#[tokio::test]
async fn replica_cross_audience_move_preserves_source_metadata_and_receipt() {
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].as_str().unwrap().to_owned();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, &user)?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;

    let folder = call(&f.a, "mutation", "folders:create", json!({"projectId":f.project,"name":"New audience"})).await
        ["value"]
        .as_str()
        .unwrap()
        .to_owned();
    seal(&f.ah);
    pull(&f.bh, &address).await;

    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap(),
        place: Place::RestrictedFolder(TypedRowId::new(Table::Folders, folder.clone()).unwrap()),
        feature: Feature::Docs,
        epoch: 1,
    };
    let state = f.ah.profile().state().unwrap();
    let grants = [f.ah.profile().device.id(), f.bh.profile().device.id()]
        .map(|device| (state.shared_principal(&device).unwrap().0, ScopeRight::Edit))
        .into();
    f.ah.enrollment()
        .author_control(
            Control::SetPolicy { policy: ScopePolicy { address: v2_address(&scope), epoch: 1, grants }, cuts: vec![] },
            now_ms(),
        )
        .unwrap();
    f.ah.enrollment().publish_keys(&scope).unwrap();
    pull(&f.bh, &address).await;

    let import = json!({
        "workspaceId":f.workspace, "projectId":f.project, "title":"Moving a verified source",
        "markdown":"Preserve this page", "sourceId":"wiki:move-with-source", "sourceHash":"v1",
        "docType":"procedure", "tags":["sync","handoff"], "reviewDueAt":now_ms() + 600_000,
    });
    let original = call(&f.a, "action", IMPORT_PATH, import.clone()).await["value"]["docId"].clone();
    seal(&f.ah);
    pull(&f.bh, &address).await;

    let request = json!({
        "kind":"mutation", "path":"knowledge:move", "opId":"move-source-receipt-2026",
        "args":{"docId":original,"parentId":null,"folderId":folder},
    });
    let move_page = || dispatch_rpc(f.b.clone(), f.b.identity.clone(), json!({"calls":[&request]}));
    let first = move_page().await;
    let receipt = &first["results"][0];
    assert_eq!(receipt["status"], "success", "{receipt}");
    let new_id = receipt["value"]["docId"].as_str().unwrap();
    assert_ne!(original, new_id);
    seal(&f.ah);
    pull(&f.bh, &address).await;
    assert_eq!(move_page().await["results"][0]["value"], receipt["value"]);

    for app in [&f.a, &f.b] {
        let result = call(app, "query", "docs:get", json!({"docId":new_id})).await;
        let row = &result["value"]["doc"];
        for field in ["docType", "tags", "reviewDueAt"] {
            assert_eq!(row[field], import[field], "{field}");
        }
        assert_eq!(row["folderId"], folder);
    }
    assert!(f.a.store.read(|r| r.get(Table::Docs, original.as_str().unwrap())).unwrap().is_none());
    f.stop().await;
}
