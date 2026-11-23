use super::*;

#[tokio::test]
async fn replica_release_links_use_the_authority_lease_and_keep_credentials_local() {
    use crate::outbound::{Response, Routes};
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let origin = "https://changes.example.com";
    f.a.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", origin)]);
    let routes =
        f.a.outbound.route(Routes::new().on("POST https://changes.example.com/api/integration/krnl", |request| {
            let body: Value = serde_json::from_str(&request.text()).unwrap();
            assert_eq!(body["command"], "workspace.get");
            let product = &body["productId"];
            Ok(Response::of_json(
                200,
                &json!({"ok":true,"data":{"products":[{"id":product,"name":product,"slug":product}]}}),
            ))
        }));
    let link = |app: &Arc<App>, product: &str| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{
                "kind":"action", "path":"whatChanged:link", "args":{
                    "projectId":f.project,"origin":origin,"productId":product,"token":"test-scoped-release-credential"
                }
            }]}),
        )
    };
    let denied = link(&f.b, "secondary").await;
    assert_eq!(denied["results"][0]["errorData"]["code"], "forbidden", "{denied}");
    assert!(routes.seen().is_empty());
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let (first, second) = tokio::join!(link(&f.a, "primary"), link(&f.b, "secondary"));
    for (app, product, result) in [(&f.a, "primary", first), (&f.b, "secondary", second)] {
        if result["results"][0]["status"] != "success" {
            assert_eq!(result["results"][0]["errorData"]["code"], "conflict", "{result}");
            let retried = link(app, product).await;
            assert_eq!(retried["results"][0]["status"], "success", "{retried}");
        }
    }
    seal(&f.ah);
    pull(&f.bh, &address).await;
    let links = call(&f.b, "query", "whatChanged:status", json!({"projectId":f.project})).await;
    assert_eq!(links["value"]["products"].as_array().unwrap().len(), 2);
    let credentials = |app: &Arc<App>| {
        app.store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select count(*) from productCredentials where integration = 'releases'",
                    [],
                    |row| row.get::<_, u32>(0),
                )?)
            })
            .unwrap()
    };
    assert_eq!((credentials(&f.a), credentials(&f.b)), (2, 0));

    call(&f.b, "action", "whatChanged:unlink", json!({"projectId":f.project,"productId":"secondary"})).await;
    let links = call(&f.a, "query", "whatChanged:status", json!({"projectId":f.project})).await;
    assert_eq!(links["value"]["products"].as_array().unwrap().len(), 1);
    assert_eq!(links["value"]["products"][0]["productId"], "primary");
    assert_eq!((credentials(&f.a), credentials(&f.b)), (1, 0));
    f.stop().await;
}

#[tokio::test]
async fn two_products_keep_one_authority_feed_each_and_the_replica_has_no_queue() {
    use crate::functions::github::tests::{pr, MERGED};
    use crate::functions::github_http::tests::{delivery, webhook, SECRET};
    use crate::functions::Job;

    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    use crate::functions::fields;
    let repo =
        f.a.store
            .write(|w| {
                let links = ["first", "second"].map(|product| {
                    json!({
                        "productId":product,"name":product,"origin":"https://releases.example.com","slug":product
                    })
                });
                w.patch(Table::Projects, &f.project, fields(json!({"whatChanged":links})))?;
                w.insert(
                    Table::GithubInstallations,
                    fields(json!({
                        "workspaceId":f.workspace,"installationId":59,"account":"example","accountType":"Organization"
                    })),
                )?;
                w.insert(
                    Table::GithubRepos,
                    fields(json!({
                        "workspaceId":f.workspace,"projectId":f.project,"repoId":571,"installationId":59,
                        "fullName":"example/repository","defaultBranch":"main","automation":false,
                    })),
                )
            })
            .unwrap();
    seal(&f.ah);
    pull(&f.bh, &address).await;

    let set = |app: &Arc<App>, product, op| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{
                "kind":"mutation","path":"releaseFeeds:set","opId":op,
                "args":{"projectId":f.project,"githubRepoId":repo,"productId":product,"mode":"pulls"},
            }]}),
        )
    };
    let (first, second) =
        tokio::join!(set(&f.a, "first", "configure-release-feed-a"), set(&f.b, "second", "configure-release-feed-b"),);
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    assert_eq!(second["results"][0]["status"], "success", "{second}");
    assert_eq!(set(&f.b, "second", "configure-release-feed-b").await, second);
    assert_eq!(set(&f.b, "first", "configure-existing-feed-b").await, first);
    for product in ["first", "second"] {
        assert_eq!(
            f.a.store
                .read(|r| r.count(Table::ReleaseFeeds, &[("githubRepoId", json!(repo)), ("productId", json!(product))]))
                .unwrap(),
            1
        );
    }
    let a = f.a.clone();
    a.outbound.set_env(&[("GITHUB_WEBHOOK_SECRET", SECRET)]);
    tokio::task::spawn_blocking(move || {
        let repo = json!({"id":571,"full_name":"example/repository","default_branch":"main","private":false});
        let body = delivery(59, &repo, &pr(MERGED));
        for delivery_id in ["one-merge-two-feeds", "one-merge-two-feeds", "same-merge-new-delivery"] {
            assert_eq!(webhook(&a, "pull_request", delivery_id, SECRET, &body).status, 200);
        }
    })
    .await
    .unwrap();
    assert_eq!(f.a.store.read(|r| r.count(Table::ReleaseFeedQueue, &[])).unwrap(), 2);
    seal(&f.ah);
    pull(&f.bh, &address).await;
    let list = call(&f.b, "query", "releaseFeeds:list", json!({"projectId":f.project,"productId":"second"})).await;
    assert_eq!(list["value"]["authorityDevice"], "A");
    assert_eq!(f.b.store.read(|r| r.count(Table::ReleaseFeedQueue, &[])).unwrap(), 0);

    let feed =
        f.a.store
            .read(|r| {
                Ok(crate::access::unique(
                    r,
                    Table::ReleaseFeeds,
                    &[("githubRepoId", json!(repo)), ("productId", json!("second"))],
                )?
                .unwrap())
            })
            .unwrap();
    let feed_id = feed["_id"].as_str().unwrap();
    let queued = || {
        f.a.store
            .read(|r| {
                let rows =
                    r.scan(Table::ReleaseFeedQueue, &[("feedId", json!(feed_id))], krnl_store::Order::Asc, None)?;
                Ok(crate::access::take(rows, 10, |_| true))
            })
            .unwrap()
    };
    let before = queued();
    assert_eq!(before.len(), 1);
    let mode = |mode, op| {
        json!({"calls":[{
            "kind":"mutation","path":"releaseFeeds:set","opId":op,
            "args":{"projectId":f.project,"githubRepoId":repo,"productId":"second","mode":mode}
        }]})
    };
    let off = mode("off", "release-feed-pause-b");
    let result = dispatch_rpc(f.b.clone(), f.b.identity.clone(), off).await;
    assert_eq!(result["results"][0]["status"], "success", "{result}");
    seal(&f.ah);
    pull(&f.bh, &address).await;
    let paused = call(&f.b, "query", "releaseFeeds:list", json!({"projectId":f.project,"productId":"second"})).await;
    assert_eq!(paused["value"]["repos"][0]["mode"], "off");
    assert_eq!(paused["value"]["repos"][0]["waiting"], 0);
    assert_eq!(queued(), before, "turning off delivery must keep its queued row");
    let feed_is_reenabled = mode("pulls", "release-feed-reenable-b");
    let Job::Action(forward) = crate::functions::job("releaseFeeds:forward").unwrap() else {
        panic!("release delivery is an action");
    };
    let app = f.a.clone();
    let queue_id = before[0]["_id"].clone();
    tokio::task::spawn_blocking(move || {
        forward(&crate::rpc::ActionCtx::new(&app, None), json!({"queueId":queue_id})).unwrap();
    })
    .await
    .unwrap();
    let result = dispatch_rpc(f.b.clone(), f.b.identity.clone(), feed_is_reenabled.clone()).await;
    assert_eq!(result["results"][0]["status"], "success", "{result}");
    assert_eq!(dispatch_rpc(f.b.clone(), f.b.identity.clone(), feed_is_reenabled).await, result);
    assert_eq!(queued(), before, "recreating the same feed must preserve its queued change and IDs");
    let restored = f.a.store.read(|r| r.get(Table::ReleaseFeeds, feed_id)).unwrap().unwrap();
    assert_eq!(restored["mode"], "pulls");
    assert_eq!(restored["githubRepoId"], repo);
    assert_eq!(restored["productId"], "second");
    seal(&f.ah);
    pull(&f.bh, &address).await;
    assert_eq!(f.b.store.read(|r| r.count(Table::ReleaseFeedQueue, &[])).unwrap(), 0);
    f.stop().await;
}

#[tokio::test]
async fn replica_project_purge_respects_an_indeterminate_authority_send() {
    use krnl_store::sync_authority_store::Command;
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
    let resource = format!("release-project/2/{}", f.project);
    f.a.store
        .write(|w| {
            w.patch(Table::Projects, &f.project, crate::functions::fields(json!({"status":"archived"})))?;
            let first = Command {
                request: [8; 16],
                claimant: [4; 32],
                resource: resource.as_bytes(),
                intent: [7; 32],
                action: Action::Reserve { expected_generation: 0 },
            };
            w.execute_authority(pin, &first, |_, _| Ok(Value::Null))?;
            let fence = w.authority_reservation(pin.workspace, resource.as_bytes())?.unwrap().fence;
            let start = Command { request: [9; 16], action: Action::Start(fence), ..first };
            w.execute_authority(pin, &start, |_, _| Ok(Value::Null))?;
            Ok(())
        })
        .unwrap();
    let answer = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({"calls":[{
            "path":"deleteForever:remove", "kind":"mutation",
            "args":{"target":{"kind":"project","id":f.project},"confirm":"Sync"},
        }]}),
    )
    .await;
    assert_eq!(answer["results"][0]["errorData"]["code"], "conflict", "{answer}");
    assert!(answer["results"][0]["errorData"]["message"].as_str().unwrap().contains("in flight"));
    assert!(f.a.store.read(|r| r.get(Table::Projects, &f.project)).unwrap().is_some());
    f.stop().await;
}

#[tokio::test]
async fn sync_release_links_replay_accepted_link_and_unlink_operations() {
    use crate::outbound::{Response, Routes};

    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;

    let origin = "https://changes.example.com";
    f.a.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", origin)]);
    let routes =
        f.a.outbound.route(Routes::new().on("POST https://changes.example.com/api/integration/krnl", |request| {
            let body: Value = serde_json::from_str(&request.text()).unwrap();
            assert_eq!(body["command"], "workspace.get");
            Ok(Response::of_json(200, &json!({"ok":true,"data":{"products":[{"id":body["productId"]}]}})))
        }));
    let send = |app: &Arc<App>, path, op, args| {
        dispatch_rpc(
            app.clone(),
            app.identity.clone(),
            json!({"calls":[{"kind":"action","path":path,"opId":op,"args":args}]}),
        )
    };
    let args =
        |product| json!({"projectId":f.project,"productId":product,"origin":origin,"token":"fixture-release-token"});
    let unlink = |product| json!({"projectId":f.project,"productId":product});
    let linked = send(&f.b, "whatChanged:link", "original-link-operation", args("first")).await;
    assert_eq!(linked["results"][0]["status"], "success", "{linked}");
    let other = send(&f.a, "whatChanged:link", "other-link-operation", args("second")).await;
    assert_eq!(other["results"][0]["status"], "success", "{other}");
    let before = routes.seen().len();
    assert_eq!(send(&f.b, "whatChanged:link", "original-link-operation", args("first")).await, linked);
    assert_eq!(routes.seen().len(), before, "replay must not re-read the provider");

    let browser_unlink = || {
        dispatch_rpc(
            f.b.clone(),
            f.b.identity.clone(),
            json!({"calls":[{
                "kind":"action", "path":"whatChanged:unlink",
                "args":{"projectId":f.project,"productId":"first","operationId":"replica-unlink-operation"},
            }]}),
        )
    };
    let replica = browser_unlink().await;
    assert_eq!(replica["results"][0]["status"], "success", "{replica}");
    assert_eq!(browser_unlink().await, replica);

    let relink = send(&f.a, "whatChanged:link", "relink-first-operation", args("first")).await;
    assert_eq!(relink["results"][0]["status"], "success", "{relink}");
    // A replay from before relinking must leave the new link alone.
    assert_eq!(browser_unlink().await, replica);
    let operations = [(&f.a, "authority-unlink-operation"), (&f.b, "racing-unlink-operation")];
    let (one, two) = tokio::join!(
        send(operations[0].0, "whatChanged:unlink", operations[0].1, unlink("first")),
        send(operations[1].0, "whatChanged:unlink", operations[1].1, unlink("first")),
    );
    let outcomes = [one, two];
    let winners: Vec<_> = outcomes
        .iter()
        .enumerate()
        .filter(|(_, answer)| answer["results"][0]["status"] == "success")
        .map(|(index, _)| index)
        .collect();
    assert_eq!(winners.len(), 1, "{outcomes:?}");
    let winner = winners[0];
    let (app, op) = operations[winner];
    assert_eq!(send(app, "whatChanged:unlink", op, unlink("first")).await, outcomes[winner]);
    let changed_intent = send(app, "whatChanged:unlink", op, unlink("second")).await;
    assert_eq!(changed_intent["results"][0]["errorData"]["code"], "bad_request", "{changed_intent}");
    seal(&f.ah);
    pull(&f.bh, &address).await;
    for app in [&f.a, &f.b] {
        let status = call(app, "query", "whatChanged:status", json!({"projectId":f.project})).await;
        let products = status["value"]["products"].as_array().unwrap();
        assert_eq!(products.len(), 1, "{status}");
        assert_eq!(products[0]["productId"], "second");
    }
    f.stop().await;
}
