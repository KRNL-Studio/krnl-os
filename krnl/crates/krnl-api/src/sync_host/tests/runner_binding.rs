use super::*;
use crate::functions::agent_dispatch::tests::agent_tool;
use crate::functions::{live_key, sha256_hex, RUNNER_BINDING};

#[tokio::test]
async fn replica_runner_binds_its_local_credential_without_copying_the_bearer() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let issued =
        call(&f.b, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Replica runner"})).await;
    let key = issued["value"]["key"].as_str().unwrap();
    let key_id = issued["value"]["id"].as_str().unwrap();
    assert!(f.a.store.read(|r| r.get(Table::ApiKeys, key_id)).unwrap().is_none());

    let name = "codex@replica-runner";
    let poll = json!({
        "device":"replica-runner","agents":[name],"authorize":true,"sealed":true,"levels":true,
    });
    let (status, body) = agent_tool(&f.b, key, name, "runner_poll", poll.clone()).await;
    assert_eq!(status, 200, "{body}");
    let hash = sha256_hex(key);
    f.a.store
        .read(|read| {
            assert!(live_key(read, &hash)?.is_none());
            let binding = read.get(Table::ApiKeys, key_id)?.unwrap();
            assert_eq!(binding["createdBy"], member["_id"]);
            assert_eq!(binding[RUNNER_BINDING], hex::encode(f.bh.profile().device.id().0 .0));
            assert!(binding["tokenHash"].as_str().unwrap().starts_with("sync-runner:"));
            Ok(())
        })
        .unwrap();
    let listed = call(&f.a, "query", "keys:list", json!({"workspaceId":f.workspace})).await;
    assert!(!listed["value"].as_array().unwrap().iter().any(|row| row["_id"] == key_id));

    let agents = call(&f.a, "query", "runLimits:availability", json!({"workspaceId":f.workspace,"refreshAt":0})).await;
    let runner = agents["value"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["device"] == "replica-runner" && entry["runner"] == true)
        .unwrap();
    let run = queue_for_runner(&f, &runner["agentId"], &member["_id"]);
    let claim = json!({
        "id":run, "device":"replica-runner", "nonce":"9506a0f1-14e0-4201-8a4c-73ac15f69cc7",
        "hold":true,"levels":true,"authorityEpoch":1,"generation":0
    });
    let (status, result) = agent_tool(&f.b, key, name, "run_claim", claim.clone()).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["won"], true);
    assert_eq!(agent_tool(&f.b, key, name, "run_claim", claim).await, (status, result));

    call(&f.b, "mutation", "keys:revoke", json!({"keyId":key_id})).await;
    let (status, body) = agent_tool(&f.b, key, name, "runner_poll", poll).await;
    assert_eq!(status, 401, "{body}");
    f.stop().await;
}

// Here B is a different named member. Queue as that runner's owner so A's
// lack of permission to start B's jobs does not mask the claim being tested.
pub(super) fn queue_for_runner(f: &Enrolled, agent: &Value, member: &Value) -> String {
    f.a.store
        .write(|w| {
            w.insert(
                Table::Runs,
                crate::functions::fields(json!({
                    "workspaceId": f.workspace, "projectId": f.project, "agentId": agent,
                    "requesterOwnerId": member, "requestedBy": member, "starterId": member,
                    "status": "queued", "expiresAt": crate::functions::now_ms() + 300_000.0, "prompt": "Bound runner", "level": "chat",
                })),
            )
        })
        .unwrap()
}
