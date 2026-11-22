use super::*;

#[tokio::test]
async fn signed_replica_queue_retries_one_attempt_and_refuses_stale_submit() {
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;

    let mut people = Vec::new();
    for app in [&f.a, &f.b] {
        let who = call(app, "query", "users:me", json!({})).await;
        let user = who["value"]["_id"].as_str().unwrap();
        people.push(f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap()["_id"].clone());
    }
    let issue = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project, "title":"Authority queue", "status":"todo", "priority":2}),
    )
    .await["value"]["id"]
        .clone();
    call(
        &f.a,
        "mutation",
        "workQueue:configure",
        json!({
            "issueId":issue, "workerId":people[1], "reviewerId":people[0],
            "dependsOn":[], "budgetMinutes":10, "maxAttempts":2,
        }),
    )
    .await;

    let claim = json!({
        "path":"workQueue:claim", "kind":"mutation", "opId":"relay-queue-claim-0002",
        "args":{"issueId":issue,"revision":1},
    });
    let claim_from_replica = || dispatch_rpc(f.b.clone(), f.b.identity.clone(), json!({"calls":[&claim]}));
    let first = claim_from_replica().await["results"][0].clone();
    assert_eq!(first["status"], "success", "{first}");
    assert_eq!(first["value"]["revision"], 2);
    assert_eq!(claim_from_replica().await["results"][0], first);
    let row = |app: &App| app.store.read(|r| r.get(Table::Issues, issue.as_str().unwrap())).unwrap();
    assert_eq!(row(&f.a).unwrap()["workQueue"]["attempts"], 1);
    assert!(row(&f.b).is_none(), "the replica submits by issue ID without its copy");

    let result = |revision: u32| {
        json!({
            "issueId":issue,"revision":revision,"summary":"Completed",
            "pullRequest":"https://github.com/example/project/pull/3","evidenceUrl":"https://example.com/evidence"
        })
    };
    let stale = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({"calls":[
            {"path":"workQueue:submit","kind":"mutation","args":result(1)}
        ]}),
    )
    .await;
    assert_eq!(stale["results"][0]["errorData"]["code"], "conflict", "{stale}");
    call(&f.b, "mutation", "workQueue:submit", result(2)).await;
    call(&f.a, "mutation", "workQueue:review", json!({"issueId":issue,"revision":3,"accept":true,"note":"Verified"}))
        .await;
    assert_eq!(row(&f.a).unwrap()["workQueue"]["state"], "accepted");
    seal(&f.ah);
    pull(&f.bh, &address).await;
    assert_eq!(row(&f.b).unwrap()["workQueue"]["state"], "accepted");
    f.stop().await;
}
