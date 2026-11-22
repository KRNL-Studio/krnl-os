use super::*;

#[tokio::test]
async fn signed_knowledge_import_replays_success_and_saved_conflict() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;

    let mut args = json!({"workspaceId":f.workspace,"projectId":f.project,"title":"Replica source",
        "markdown":"First content","sourceId":"wiki:receipt","sourceHash":"v1"});
    let on_replica = |op_id: &str, args: &Value| {
        dispatch_rpc(
            f.b.clone(),
            f.b.identity.clone(),
            json!({"calls":[{
                "kind":"action", "path":IMPORT_PATH, "opId":op_id, "args": args
            }]}),
        )
    };
    let first = on_replica("source-create-0001", &args).await;
    let created = &first["results"][0]["value"];
    assert_eq!(created["changed"], true, "{first}");
    let doc = created["docId"].as_str().unwrap();

    f.ah.stop().await.unwrap();
    let restarted = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &restarted).await;
    assert_eq!(on_replica("source-create-0001", &args).await, first);
    let fresh_request = on_replica("source-create-0002", &args).await;
    assert_eq!(fresh_request["results"][0]["value"]["changed"], false, "{fresh_request}");
    assert_eq!(fresh_request["results"][0]["value"]["docId"], doc);

    args["sourceHash"] = json!("v2");
    args["markdown"] = json!("A different version");
    let reused = on_replica("source-create-0001", &args).await;
    assert_eq!(reused["results"][0]["status"], "error", "{reused}");
    assert!(reused["results"][0]["errorData"]["conflictDocId"].is_null(), "{reused}");
    let conflict = on_replica("source-conflict-0001", &args).await;
    let data = &conflict["results"][0]["errorData"];
    assert_eq!(data["code"], "conflict", "{conflict}");
    assert_eq!(data["docId"], doc);
    let candidate = data["conflictDocId"].as_str().unwrap();
    assert_ne!(candidate, doc);
    assert_eq!(on_replica("source-conflict-0001", &args).await, conflict);
    assert_eq!(f.a.store.read(|r| r.count(Table::Docs, &[])).unwrap(), 2);

    seal(&f.ah);
    pull(&f.bh, &restarted).await;
    let read = call(&f.b, "query", "docs:get", json!({"docId":doc})).await;
    assert_eq!(read["value"]["doc"]["title"], "Replica source");
    f.stop().await;
}
