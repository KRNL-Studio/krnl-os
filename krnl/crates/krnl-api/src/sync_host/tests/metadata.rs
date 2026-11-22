use super::*;
use krnl_identity::{ControlFeature, ControlPlace, CutStream, Hash32, PolicyAddress, ScopeRight};

/// Retire the replica's author stream while leaving its document views readable.
pub(super) async fn cut_replica_doc_edits(f: &Enrolled) {
    let workspace = TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap();
    let address = PolicyAddress { place: ControlPlace::Project(f.project.clone()), feature: ControlFeature::Docs };
    let replica = f.bh.profile().device.id();
    let before = signed_state(f.ah.profile(), &workspace).unwrap();
    let epoch = before.controls.policies[&address].epoch;
    assert_eq!(before.scope_right(&replica, &address, epoch), Some(ScopeRight::Edit));
    let (_, user) = before.shared_principal(&replica).unwrap();
    let (member, mut perms) =
        f.a.store
            .read(|r| {
                let member = peer_member(r, &f.workspace, user)?["_id"].clone();
                let grant = project_grant(r, member.as_str().unwrap(), &f.project)?.unwrap();
                Ok((member, grant["perms"].clone()))
            })
            .unwrap();
    perms["docs"] = json!("view");
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":member,"projectId":f.project,"perms":perms})).await;
    let after = signed_state(f.ah.profile(), &workspace).unwrap();
    let stream = CutStream { address: address.clone(), epoch, device: replica };
    let cut = after.controls.cuts[&stream].clone();
    assert!(cut.sequence > 0);
    assert_ne!(cut.head, Hash32([0; 32]));
    assert_eq!(after.scope_right(&replica, &address, epoch + 1), Some(ScopeRight::View));

    pull(&f.bh, &f.a_address).await;
    let observed = signed_state(f.bh.profile(), &workspace).unwrap();
    assert_eq!(observed.controls.cuts[&stream], cut);
    assert_eq!(observed.scope_right(&replica, &address, epoch + 1), Some(ScopeRight::View));
}

#[tokio::test]
async fn signed_doc_cut_withdraws_speculative_metadata_and_preserves_the_accepted_details() {
    let f = Enrolled::new().await;
    let doc = f.doc("Cut metadata").await;
    f.round().await;
    let state = |app| call(app, "query", "knowledge:nativeMetadataState", json!({"docId":doc}));
    let read = |app| call(app, "query", "docs:get", json!({"docId":doc}));
    let first = state(&f.b).await;
    call(
        &f.b,
        "mutation",
        "knowledge:nativeMetadataWrite",
        json!({
            "docId":doc,"baseToken":first["value"]["baseToken"],"tags":["accepted"],
            "docType":"procedure","reviewDueAt":1893456000000_u64,
        }),
    )
    .await;
    seal(&f.bh);
    pull(&f.ah, &f.b_address).await;
    let accepted = state(&f.a).await;
    assert_eq!(read(&f.a).await["value"]["doc"]["tags"], json!(["accepted"]));

    let observed = state(&f.b).await;
    call(
        &f.b,
        "mutation",
        "knowledge:nativeMetadataWrite",
        json!({
            "docId":doc,"baseToken":observed["value"]["baseToken"],"tags":["speculative"],
            "docType":"decision","reviewDueAt":1893542400000_u64,
        }),
    )
    .await;
    seal(&f.bh);
    let speculative = read(&f.b).await;
    assert_eq!(speculative["value"]["doc"]["tags"], json!(["speculative"]));
    assert_eq!(speculative["value"]["doc"]["docType"], "decision");
    cut_replica_doc_edits(&f).await;

    for core in [&f.a, &f.b] {
        let page = read(core).await;
        let page = &page["value"]["doc"];
        assert_eq!(page["tags"], json!(["accepted"]));
        assert_eq!(page["docType"], "procedure");
        assert_eq!(page["reviewDueAt"], 1893456000000_u64);
    }
    assert_eq!(state(&f.a).await, accepted);
    let rejected = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({"calls":[{
            "kind":"mutation","path":"knowledge:nativeMetadataWrite",
            "args":{"docId":doc,"baseToken":observed["value"]["baseToken"],"tags":["after-cut"]},
        }]}),
    )
    .await;
    assert_eq!(rejected["results"][0]["status"], "error");
    f.stop().await;
}

#[tokio::test]
async fn native_metadata_probe_preserves_the_standalone_version_contract() {
    let (app, workspace, project) = source(false).await;
    let page = call(
        &app,
        "mutation",
        "docs:create",
        json!({
            "workspaceId":workspace,"projectId":project,"title":"Standalone metadata",
        }),
    )
    .await["value"]
        .clone();
    let state = call(&app, "query", "knowledge:nativeMetadataState", json!({"docId":page})).await;
    assert_eq!(state["value"], json!({"kind":"standalone"}));
    let changed = call(
        &app,
        "mutation",
        "knowledge:updateMetadata",
        json!({
            "docId":page,"expectedMetadataVersion":0,"tags":["plain"],"docType":"procedure",
        }),
    )
    .await;
    assert_eq!(changed["value"], json!({"metadataVersion":1}));
    let stale = dispatch_rpc(
        app.clone(),
        app.identity.clone(),
        json!({"calls":[{
            "kind":"mutation","path":"knowledge:updateMetadata",
            "args":{"docId":page,"expectedMetadataVersion":0,"tags":["stale"]},
        }]}),
    )
    .await;
    assert_eq!(
        stale["results"][0]["errorData"],
        json!({
            "code":"conflict", "message":"These details changed since you opened them; review the current details before saving",
        })
    );
}
