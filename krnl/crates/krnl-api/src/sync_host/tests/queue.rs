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

#[tokio::test]
async fn agent_queue_claim_and_result_use_the_authority_credential() {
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
    let raw = "test-queue-agent-key";
    let hash = crate::functions::sha256_hex(raw);
    f.a.store
        .write(|w| {
            w.insert(
                Table::ApiKeys,
                crate::functions::fields(json!({
                    "workspaceId":f.workspace,"createdBy":people[1],"label":"Queue agent","tokenHash":hash,
                    "perms":crate::access::Perms::ALL_EDIT
                })),
            )
        })
        .unwrap();
    let agent = "codex@queue";
    use crate::functions::agent_dispatch::tests::agent_tool;
    let (status, reply) = agent_tool(&f.a, raw, agent, "checkin", json!({})).await;
    assert_eq!(status, 200, "{reply}");
    let worker =
        f.a.store
            .read(|r| {
                Ok(crate::access::unique(
                    r,
                    Table::Members,
                    &[("workspaceId", json!(f.workspace)), ("name", json!(agent))],
                )?)
            })
            .unwrap()
            .unwrap()["_id"]
            .clone();
    let issue = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"title":"Agent claim","status":"todo","priority":2}),
    )
    .await["value"]["id"]
        .clone();
    call(
        &f.a,
        "mutation",
        "workQueue:configure",
        json!({
            "issueId":issue,"workerId":worker,"reviewerId":people[0],"dependsOn":[],"budgetMinutes":10,"maxAttempts":2,
        }),
    )
    .await;
    let (status, reply) =
        agent_tool(&f.b, raw, agent, "issue_update", json!({"id":issue,"claim":true,"revision":1})).await;
    assert_eq!(status, 200, "{reply}");
    let row = || f.a.store.read(|r| r.get(Table::Issues, issue.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row()["workQueue"]["claimedBy"], worker);
    assert_eq!(row()["workQueue"]["attempts"], 1);
    let (status, reply) = agent_tool(
        &f.b,
        raw,
        agent,
        "work_result",
        json!({
            "id":issue,"revision":2,"summary":"Agent completed the attempt",
            "pull_request":"https://github.com/example/project/pull/5","evidence_url":"https://example.com/result",
        }),
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    assert_eq!(row()["workQueue"]["state"], "in_review");
    assert!(f.b.store.read(|r| Ok(crate::functions::live_key(r, &hash)?)).unwrap().is_none());
    f.stop().await;
}

#[tokio::test]
async fn oauth_replica_queue_rechecks_the_authoritys_own_grant() {
    use crate::functions::agent_dispatch::tests::{agent_tool, mcp_result, mcp_tool};
    use crate::functions::{fields, sha256_hex, str_of};

    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let origin = "https://queue.example.test";
    f.a.set_mcp_origin(origin);
    f.b.set_mcp_origin(origin);
    let a_user = call(&f.a, "query", "users:me", json!({})).await["value"]["_id"].clone();
    let b_user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].clone();
    let member = |user: &Value| f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user.as_str().unwrap())?)).unwrap();
    let owner = member(&a_user);
    let replica = member(&b_user);
    let agent = "codex@oauth-queue";
    let token = "test-oauth-queue-access";
    let a_key = "test-authority-oauth-agent";
    let install_key = |app: &App, key: &str| {
        app.store
            .write(|w| {
                w.insert(
                    Table::ApiKeys,
                    fields(json!({
                        "workspaceId": f.workspace, "createdBy": replica["_id"], "label": agent,
                        "tokenHash": sha256_hex(key), "perms": crate::access::Perms::ALL_EDIT, "invited": true
                    })),
                )
            })
            .unwrap()
    };
    let a_key_id = install_key(&f.a, a_key);
    let b_key_id = install_key(&f.b, "test-replica-oauth-agent");
    assert_ne!(a_key_id, b_key_id);
    let stamp = crate::functions::now_ms();
    let grant =
        |app: &App, key: &str, member: &Doc| {
            app.store
                .write(|w| {
                    let grant = w.insert(
                        Table::McpGrants,
                        fields(json!({
                            "clientId":"queue-test", "userId":str_of(member, "userId"), "memberId":str_of(member,"_id"),
                            "workspaceId":f.workspace, "scope":"write", "resource":format!("{origin}/api/mcp"),
                            "createdAt":stamp, "agentName":agent, "agentKeyId":key,
                        })),
                    )?;
                    w.insert(Table::McpTokens, fields(json!({
                "tokenHash":sha256_hex(token), "grantId":grant, "kind":"access", "expiresAt":stamp+3_600_000.0,
                "family":sha256_hex("test-oauth-queue-family"),
            })))?;
                    Ok(grant)
                })
                .unwrap()
        };
    grant(&f.b, &b_key_id, &replica);

    let (status, body) = agent_tool(&f.a, a_key, agent, "checkin", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let worker =
        f.a.store
            .read(|r| {
                Ok(crate::access::unique(
                    r,
                    Table::Members,
                    &[("workspaceId", json!(f.workspace)), ("name", json!(agent))],
                )?)
            })
            .unwrap()
            .unwrap()["_id"]
            .clone();
    let issue = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"title":"OAuth claim","status":"todo","priority":2}),
    )
    .await["value"]["id"]
        .clone();
    call(
        &f.a,
        "mutation",
        "workQueue:configure",
        json!({
            "issueId":issue, "workerId": worker, "reviewerId": owner["_id"],
            "dependsOn":[], "budgetMinutes":10, "maxAttempts":2,
        }),
    )
    .await;
    let current =
        || f.a.store.read(|r| r.get(Table::Issues, issue.as_str().unwrap())).unwrap().unwrap()["workQueue"].clone();
    let claim = || mcp_tool(&f.b, token, None, "issue_update", json!({"id":issue,"claim":true,"revision":1}));
    let refused = |response: (u16, Value)| {
        assert_eq!(
            mcp_result(response.0, &response.1).unwrap_err(),
            crate::functions::agent_dispatch::REVOKED_CONNECTION
        );
    };
    refused(claim().await);
    assert_eq!(current()["attempts"], 0);
    let a_grant = grant(&f.a, &a_key_id, &owner);
    refused(claim().await);
    assert_eq!(current()["attempts"], 0);

    f.a.store
        .write(|w| {
            w.patch(
                Table::McpGrants,
                &a_grant,
                fields(json!({
                    "memberId":replica["_id"], "userId":replica["userId"],
                })),
            )
        })
        .unwrap();
    let (status, body) = claim().await;
    mcp_result(status, &body).unwrap();
    assert_eq!(current()["claimedBy"], worker);
    assert_eq!(current()["attempts"], 1);
    assert_eq!(current()["revision"], 2);
    assert!(f.b.store.read(|r| r.get(Table::Issues, issue.as_str().unwrap())).unwrap().is_none());

    f.a.store.write(|w| w.patch(Table::McpGrants, &a_grant, fields(json!({"revokedAt":stamp})))).unwrap();
    refused(
        mcp_tool(
            &f.b,
            token,
            None,
            "work_result",
            json!({
                "id":issue,"revision":2,"summary":"Attempt","pull_request":"https://github.com/example/project/pull/5",
                "evidence_url":"https://example.com/result",
            }),
        )
        .await,
    );
    assert_eq!(current()["state"], "working");
    assert_eq!(current()["revision"], 2);
    f.stop().await;
}
