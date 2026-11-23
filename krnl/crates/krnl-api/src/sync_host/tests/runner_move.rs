use super::*;
use krnl_store::sync_authority_store::Command;

#[tokio::test]
async fn replica_host_move_waits_for_authority_only_hold_to_finish() {
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let pin = authority(&f.ah.profile().state().unwrap()).unwrap().0;
    let (agent, old_host, new_host, resource, fence) =
        f.a.store
            .write(|w| {
                let device = |name, key| {
                    w.insert(
                        Table::Members,
                        crate::functions::fields(json!({
                            "workspaceId":f.workspace,"kind":"agent","name":name,"agent":{"keyId":key}
                        })),
                    )
                };
                let old_key = new_id(Table::ApiKeys);
                let new_key = new_id(Table::ApiKeys);
                let old_host = device("Old runner", &old_key)?;
                let new_host = device("New runner", &new_key)?;
                let agent = w.insert(
                    Table::Members,
                    crate::functions::fields(json!({
                        "workspaceId":f.workspace,"kind":"agent","name":"Bound agent",
                        "agent":{"keyId":old_key,"hostId":old_host}
                    })),
                )?;
                let resource = format!("run:{agent}:{}", new_id(Table::Runs));
                let first = Command {
                    request: [8; 16],
                    claimant: [4; 32],
                    resource: resource.as_bytes(),
                    intent: [7; 32],
                    action: Action::Reserve { expected_generation: 0 },
                };
                let reserved = w.execute_authority(pin, &first, |_, _| Ok(Value::Null))?;
                let fence = reserved.reply.reservation.unwrap().fence;
                let start = Command { request: [9; 16], action: Action::Start(fence), ..first };
                w.execute_authority(pin, &start, |_, _| Ok(Value::Null))?;
                Ok((agent, old_host, new_host, resource, fence))
            })
            .unwrap();

    let args = json!({"memberId":agent,"hostId":new_host,"authority":{
        "requestId":"01818181818181818181818181818181","expectedHostId":old_host
    }});
    let move_agent = |app: &Arc<App>, args: &Value| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{
                "kind":"mutation", "path":"agents:updateAgent", "opId":"host-move-exact-operation", "args":args,
            }]}),
        )
    };
    let blocked = move_agent(&f.b, &args).await;
    assert_eq!(blocked["results"][0]["errorData"]["code"], "conflict", "{blocked}");
    assert!(f.b.store.read(|r| r.get(Table::Members, &agent)).unwrap().is_none());
    f.a.store
        .write(|w| {
            let finished = Command {
                request: [10; 16],
                claimant: [4; 32],
                resource: resource.as_bytes(),
                intent: [6; 32],
                action: Action::FinishConfirmed(fence),
            };
            w.execute_authority(pin, &finished, |_, _| Ok(Value::Null))?;
            Ok(())
        })
        .unwrap();
    let moved = move_agent(&f.b, &args).await;
    assert_eq!(moved["results"][0]["status"], "success", "{moved}");
    assert_eq!(move_agent(&f.b, &args).await, moved);
    let row = f.a.store.read(|r| r.get(Table::Members, &agent)).unwrap().unwrap();
    assert_eq!(row["agent"]["hostId"], new_host);
    f.a.store
        .write(|w| {
            w.patch(Table::Members, &new_host, crate::functions::fields(json!({"archivedAt":1})))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(move_agent(&f.b, &args).await, moved);
    let mut different = args.clone();
    different["authority"]["requestId"] = json!("01919191919191919191919191919191");
    let refused = move_agent(&f.b, &different).await;
    assert_eq!(refused["results"][0]["errorData"]["code"], "bad_request", "{refused}");
    f.stop().await;
}
