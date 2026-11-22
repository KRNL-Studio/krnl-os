use super::*;

#[tokio::test]
async fn two_products_keep_one_authority_feed_each_and_the_replica_has_no_queue() {
    use crate::functions::github::tests::{pr, MERGED};
    use crate::functions::github_http::tests::{delivery, webhook, SECRET};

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
        for _ in 0..2 {
            assert_eq!(webhook(&a, "pull_request", "one-merge-two-feeds", SECRET, &body).status, 200);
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
