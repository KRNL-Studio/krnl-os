use super::*;
use crate::functions::agent_dispatch::tests::agent_tool;
use crate::functions::fields;

#[tokio::test]
async fn accepted_late_run_mention_reconciles_once_across_host_restart() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let requester = member["_id"].as_str().unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":requester,"role":"admin"})).await;
    let key = "test-late-mention-runner";
    f.a.store
        .write(|w| {
            w.insert(
                Table::ApiKeys,
                fields(json!({
                    "workspaceId":f.workspace,"createdBy":requester,"label":"Late mention runner",
                    "tokenHash":crate::functions::sha256_hex(key),"perms":crate::access::Perms::ALL_EDIT
                })),
            )
        })
        .unwrap();
    let name = "codex@late";
    let run_tool = |action, args| agent_tool(&f.a, key, name, action, args);
    assert_eq!(
        run_tool(
            "runner_poll",
            json!({
                "device":"late","agents":[name],"authorize":true,"sealed":true,"levels":true
            })
        )
        .await
        .0,
        200
    );
    let run =
        f.a.store
            .write(|w| {
                let agent = crate::access::unique(
                    w,
                    Table::Members,
                    &[("workspaceId", json!(f.workspace)), ("name", json!(name))],
                )?
                .unwrap();
                w.insert(
                    Table::Runs,
                    fields(json!({
                        "workspaceId":f.workspace,"projectId":f.project,"agentId":agent["_id"],
                        "requestedBy":requester,"requesterOwnerId":requester,"starterId":requester,"status":"queued",
                        "expiresAt":now_ms()+300_000,"prompt":"Initial prompt","level":"chat"
                    })),
                )
            })
            .unwrap();
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    let nonce = "a02ec58a-63a3-4fc9-b756-444641f84323";
    let (status, claim) = run_tool(
        "run_claim",
        json!({
            "id":run,"device":"late","nonce":nonce,"hold":true,"levels":true,"authorityEpoch":1,"generation":0
        }),
    )
    .await;
    assert_eq!(status, 200, "{claim}");
    let fence = &claim["result"]["fence"];
    let (status, grant) = run_tool(
        "run_update",
        json!({
            "id":run,"nonce":nonce,"requestId":"31313131313131313131313131313131","fence":fence,"operation":"redeem"
        }),
    )
    .await;
    assert_eq!(status, 200, "{grant}");
    let (status, done) = run_tool(
        "run_update",
        json!({
            "id":run,"nonce":nonce,"requestId":"32323232323232323232323232323232","fence":fence,
            "status":"done","stopped":true,"release":grant["result"]["release"]
        }),
    )
    .await;
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["result"]["status"], "done");

    f.b.store
        .write(|w| {
            assert_eq!(w.get(Table::Runs, &run)?.unwrap()["status"], "queued");
            w.patch(
                Table::Runs,
                &run,
                fields(json!({"syncMentionV1:late-mention":{
                    "source":"late-mention","requester":requester,"addition":"\nLater", "prompt":"Later"
                }})),
            )
        })
        .unwrap();
    seal(&f.bh);
    pull(&f.ah, &f.b_address).await;
    let follow_up = || {
        f.a.store
            .read(|r| Ok(r.get(Table::Runs, &run)?.unwrap()["syncMentionFollowUpV1:late-mention"].clone()))
            .unwrap()
    };
    let id = follow_up();
    assert!(id.is_string(), "{id}");
    f.ah.stop().await.unwrap();
    drop(f.ah);
    let reopened = SyncHost::prepare(&f.a).unwrap();
    reopened.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    pull(&reopened, &f.b_address).await;
    assert_eq!(follow_up(), id);
    assert_eq!(f.a.store.read(|r| r.count(Table::Runs, &[("afterRunId", json!(run))])).unwrap(), 1);
    reopened.stop().await.unwrap();
    f.bh.stop().await.unwrap();
}
