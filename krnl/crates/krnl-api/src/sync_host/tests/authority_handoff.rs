use super::*;
use crate::functions::agent_dispatch::tests::agent_tool;
use krnl_store::sync_authority_store::Phase;

#[tokio::test]
async fn runner_handoff_transfers_the_retired_generation_and_allows_one_start() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    let peer = f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let credential = call(&f.b, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Runner"})).await;
    let key = credential["value"]["key"].as_str().unwrap();
    let name = "codex@handoff-runner";
    let poll = json!({"device":"handoff-runner","agents":[name],"authorize":true,"sealed":true,"levels":true});
    let send = |action, args| agent_tool(&f.b, key, name, action, args);
    let (status, body) = send("runner_poll", poll.clone()).await;
    assert_eq!(status, 200, "{body}");
    let agents = call(&f.a, "query", "runLimits:availability", json!({"workspaceId":f.workspace,"refreshAt":0})).await;
    let runner = agents["value"].as_array().unwrap().iter().find(|row| row["device"] == "handoff-runner").unwrap();
    let run = super::runner_binding::queue_for_runner(&f, &runner["agentId"], &member["_id"]);
    let claimant = |epoch, generation, nonce| {
        json!({
            "id":run, "device":"handoff-runner", "nonce":nonce, "hold":true, "levels":true,
            "authorityEpoch":epoch, "generation":generation
        })
    };
    let old_nonce = "a02ec58a-63a3-4fc9-b756-444641f84323";
    let old_claim = claimant(1, 0, old_nonce);
    let (status, held) = send("run_claim", old_claim.clone()).await;
    assert_eq!(status, 200, "{held}");
    assert_eq!(held["result"]["won"], true);
    assert!(f.ah.handoff_authority(peer.id, 1).is_err());

    // Age only the fixture; the ordinary runner sweep retires the unstarted fence.
    f.a.store
        .write(|w| {
            w.patch(
                Table::Runs,
                &run,
                crate::functions::fields(
                    json!({"startedAt":crate::functions::now_ms() - crate::access::STALE_RUN_MS - 1.0}),
                ),
            )
        })
        .unwrap();
    let (status, body) = send("runner_poll", poll.clone()).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["result"]["runs"].as_array().unwrap().iter().any(|row| row["id"] == run));
    seal(&f.ah);
    pull(&f.bh, &address).await;

    let ticket = f.ah.handoff_authority(peer.id, 1).unwrap();
    assert_eq!(f.ah.handoff_authority(peer.id, 1).unwrap(), ticket);
    assert!(f.ah.accept_authority_handoff(&ticket).is_err());
    pull(&f.bh, &address).await;
    let withheld = send("run_claim", claimant(2, 1, "fc3c12b9-aba4-43b9-bd37-f1bb02468f35")).await;
    assert_ne!(withheld.1["result"]["won"], true);
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    let pin = f.bh.sync.with_active_policy(|state| Ok(authority(state)?.0)).unwrap();
    let resource = format!("run:{}:{run}", runner["agentId"].as_str().unwrap());
    let retired = f.b.store.read(|r| r.authority_reservation(pin.workspace, resource.as_bytes())).unwrap().unwrap();
    assert_eq!((retired.fence.epoch, retired.fence.generation, retired.phase), (1, 1, Phase::Finished));

    f.stop().await;
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    assert_ne!(send("run_claim", old_claim).await.1["result"]["won"], true);
    let nonce = "3a78efd9-a340-407f-974c-ebb5edc48642";
    let (status, body) = send("run_claim", claimant(2, 1, nonce)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["result"]["won"], true);
    assert_eq!(body["result"]["fence"]["generation"], 2);
    let redeem = json!({
        "id":run, "nonce":nonce, "requestId":"0123456789abcdeffedcba9876543210",
        "fence":body["result"]["fence"], "operation":"redeem"
    });
    let (status, result) = send("run_update", redeem.clone()).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["mayStart"], true);
    let (status, result) = send("run_update", redeem).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["mayStart"], false);
    f.stop().await;
}

async fn policy_call(app: &Arc<App>, path: &str, op: &str, args: Value) -> Value {
    dispatch_rpc(
        app.clone(),
        app.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":path,"opId":op,"args":args}]}),
    )
    .await["results"][0]
        .clone()
}

#[tokio::test]
async fn policy_receipt_rejects_changed_intent() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    let op = "policy-changed-intent-01";
    let first = policy_call(&f.a, ROLE_PATH, op, json!({"memberId":member["_id"],"role":"admin"})).await;
    assert_eq!(first["status"], "success", "{first}");
    let entries = f.ah.profile().entries().unwrap();
    let changed = policy_call(&f.a, ROLE_PATH, op, json!({"memberId":member["_id"],"role":"guest"})).await;
    assert_eq!(changed["errorData"]["code"], "bad_request", "{changed}");
    assert_eq!(f.ah.profile().entries().unwrap(), entries);
    f.stop().await;
}

#[tokio::test]
async fn policy_receipt_survives_cleanup_and_authority_handoff() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    let peer = f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    let grant = |issues| {
        json!({"memberId":member["_id"],"perms":{
            "issues":issues,"docs":"none","chat":"none","boards":"none","agents":"none"
        }})
    };
    let op = "policy-expired-receipt-01";
    let first = policy_call(&f.a, ACCESS_PATH, op, grant("view")).await;
    assert_eq!(first["status"], "success", "{first}");
    f.a.store
        .write(|w| {
            w.conn().execute("update receipts set at=0 where op_id=?1", [op])?;
            Ok(())
        })
        .unwrap();
    let later = policy_call(&f.a, ACCESS_PATH, "policy-newer-receipt-01", grant("edit")).await;
    assert_eq!(later["status"], "success", "{later}");
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let ticket = f.ah.handoff_authority(peer.id, 1).unwrap();
    pull(&f.bh, &address).await;
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    pull(&f.ah, &peer).await;
    let count = f.bh.profile().entries().unwrap().len();
    assert_eq!(policy_call(&f.a, ACCESS_PATH, op, grant("view")).await, first);
    assert_eq!(f.bh.profile().entries().unwrap().len(), count);
    let access = f.b.store.read(|r| Ok(crate::access::granted_perms(r, &member, None)?.issues)).unwrap();
    assert_eq!(access, crate::access::Level::Edit);
    f.stop().await;
}

#[tokio::test]
async fn staged_policy_receipt_finishes_before_the_restarted_endpoint_serves() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = || f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let before = member();
    let op = "policy-staged-before-exit";
    let args = json!({"memberId":before["_id"],"role":"admin"});
    let peer = EndpointId::from_bytes(&f.ah.profile().endpoint_id()).unwrap();
    f.ah.stage_policy_change(&f.a, peer, 1, policy_commands::PolicyIntent::Role, Some(op), args.clone()).unwrap();
    assert_eq!(member()["role"], before["role"]);
    f.stop().await;
    f.ah.start_local_admission(Net::loopback()).await.unwrap();
    assert_eq!(member()["role"], "admin");
    let count = f.ah.profile().entries().unwrap().len();
    assert_eq!(policy_call(&f.a, ROLE_PATH, op, args).await["status"], "success");
    assert_eq!(f.ah.profile().entries().unwrap().len(), count);
    f.stop().await;
}
