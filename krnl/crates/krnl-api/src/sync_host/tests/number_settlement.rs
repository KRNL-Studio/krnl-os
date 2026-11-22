use super::*;

#[tokio::test]
async fn authority_settles_overlapping_offline_issue_numbers_after_restart() {
    let f = Enrolled::new().await;
    let create = |app: &Arc<App>, title| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{"kind":"mutation","path":"issues:create","args":{"projectId":f.project,"title":title}}]}),
        )
    };
    let original = create(&f.a, "First offline issue").await;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let overlap = create(&f.b, "Overlapping offline issue").await;
    assert_eq!(original["results"][0]["status"], "success", "{original}");
    assert_eq!(overlap["results"][0]["status"], "success", "{overlap}");
    let original = &original["results"][0]["value"];
    let overlap = &overlap["results"][0]["value"];
    assert_eq!(original["key"], overlap["key"]);
    let bare = original["key"].as_str().unwrap();
    let winner = original["id"].as_str().unwrap();
    let loser = overlap["id"].as_str().unwrap();
    assert_ne!(winner, loser);

    seal(&f.ah);
    seal(&f.bh);
    pull(&f.ah, &f.b_address).await;
    assert_eq!(call(&f.a, "query", "issues:get", json!({"issueId":loser})).await["value"]["key"], bare);
    f.ah.stop().await.unwrap();
    drop(f.ah);
    let reopened = SyncHost::prepare(&f.a).unwrap();
    let address = reopened.start_local_admission(Net::loopback()).await.unwrap();
    seal(&reopened);
    pull(&f.bh, &address).await;
    let adjust = |app: &Arc<App>, key: String| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{"kind":"query","path":"keys:resolveIssue","args":{
                "workspaceId":f.workspace,"key":key
            }}]}),
        )
    };
    let mut new = None;
    for core in [&f.a, &f.b] {
        let result = call(core, "query", "issues:get", json!({"issueId":loser})).await;
        let actual = result["value"]["key"].as_str().unwrap();
        assert_ne!(actual, bare);
        assert_eq!(*new.get_or_insert_with(|| actual.to_owned()), actual);
        assert_eq!(adjust(core, bare.to_owned()).await["results"][0]["value"], winner);
        assert_eq!(adjust(core, format!("{bare}~{loser}")).await["results"][0]["value"], loser);
        assert_eq!(adjust(core, actual.to_owned()).await["results"][0]["value"], loser);
        assert_eq!(core.store.read(|r| r.count(Table::IssueMoves, &[])).unwrap(), 1);
    }
    assert!(reopened.seal_next().unwrap().is_none());
    assert!(f.bh.seal_next().unwrap().is_none());
    reopened.stop().await.unwrap();
    f.bh.stop().await.unwrap();
}
