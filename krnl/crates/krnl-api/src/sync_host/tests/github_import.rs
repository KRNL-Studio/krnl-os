use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::outbound::{Response as Upstream, Routes};

#[tokio::test]
async fn native_github_import_resumes_an_aborted_page_and_replays_the_authority_receipt() {
    let (mut a, workspace, project) = source(true).await;
    let who = call(&a, "query", "users:me", json!({})).await;
    crate::functions::github_device::tests::install_mock_github_authorization(
        Arc::get_mut(&mut a).unwrap(),
        who["value"]["_id"].as_str().unwrap(),
    );
    let issue = |number| {
        json!({
            "number":number,"title":format!("Issue {number}"),"body":"Steps","labels":["bug"],
            "html_url":format!("https://github.com/krnl/atlas/issues/{number}"),
            "user":{"login":"octocat"}, "created_at":"2026-11-20T00:00:00Z",
        })
    };
    let mut first = vec![json!({"pull_request":{}}); 99];
    first.push(issue(31));
    let aborted = AtomicBool::new(false);
    let second = issue(32);
    a.outbound.route(
        Routes::new()
            .json("GET https://api.github.com/user/installations?per_page=100&page=1",
                json!({"total_count":1,"installations":[{"id":77,"account":{"login":"krnl","type":"Organization"}}]}))
            .json("GET https://api.github.com/user/installations/77/repositories?per_page=100&page=1",
                json!({"total_count":1,"repositories":[{"id":501,"full_name":"krnl/atlas","default_branch":"main","private":true}]}))
            .json("GET https://api.github.com/repos/krnl/atlas/pulls?", json!([]))
            .json("GET https://api.github.com/repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=1",
                json!(first))
            .on("GET https://api.github.com/repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=2",
                move |_| {
                    if !aborted.swap(true, Ordering::SeqCst) {
                        return Ok(Upstream::of_json(500, &json!({"message":"mock interrupted page"})));
                    }
                    Ok(Upstream::of_json(200, &json!([second])))
                })
            .on("", |_| panic!("unexpected request in the isolated GitHub provider")),
    );
    let linked = call(&a, "action", "github:linkRepo", json!({"projectId":project,"installationId":77,"repoId":501}))
        .await["value"]
        .clone();
    let f = Enrolled::from_source(a, workspace, project).await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;

    let request = json!({"kind":"action","path":"github:importIssues","opId":"native-import-replay-2026",
                         "args":{"id":linked}});
    let run = || dispatch_rpc(f.b.clone(), f.b.identity.clone(), json!({"calls":[&request]}));
    let count = |number| {
        f.a.store
            .read(|r| r.count(Table::GithubLinks, &[("projectId", json!(f.project)), ("number", json!(number))]))
            .unwrap()
    };
    let failed = run().await;
    assert_eq!(failed["results"][0]["status"], "error", "{failed}");
    assert_eq!(count(31), 1);
    assert_eq!(count(32), 0);
    let retried = run().await;
    assert_eq!(retried["results"][0]["value"], json!({"created":2,"skipped":0,"more":false}), "{retried}");
    assert_eq!(run().await, retried);
    assert_eq!((count(31), count(32)), (1, 1));
    let local = call(&f.a, "action", "github:importIssues", json!({"id":linked})).await;
    assert_eq!(local["value"], json!({"created":0,"skipped":2,"more":false}));
    f.stop().await;
}

#[tokio::test]
async fn native_github_link_checks_legacy_installation_proof_and_keeps_one_repo() {
    let (mut a, workspace, project) = source(true).await;
    let who = call(&a, "query", "users:me", json!({})).await;
    crate::functions::github_device::tests::install_mock_github_authorization(
        Arc::get_mut(&mut a).unwrap(),
        who["value"]["_id"].as_str().unwrap(),
    );
    a.outbound.route(
        Routes::new()
            .json("GET https://api.github.com/user/installations?per_page=100&page=1",
                json!({"total_count":1,"installations":[{"id":77,"account":{"login":"krnl","type":"Organization"}}]}))
            .json("GET https://api.github.com/user/installations/77/repositories?per_page=100&page=1",
                json!({"total_count":1,"repositories":[{"id":501,"full_name":"krnl/atlas","default_branch":"main","private":true}]}))
            .on("GET https://api.github.com/user/installations/78/repositories?per_page=100&page=1",
                |_| Ok(Upstream::of_json(404, &json!({"message":"missing installation"}))))
            .on("", |_| panic!("unexpected request in the isolated GitHub provider")),
    );
    a.store
        .write(|w| {
            for (installation, name) in [(77, "krnl/atlas"), (78, "old/atlas")] {
                w.insert(Table::GithubInstallations, crate::functions::fields(json!({
                "workspaceId":workspace,"installationId":installation,"account":"krnl","accountType":"Organization",
            })))?;
                w.insert(
                    Table::GithubRepos,
                    crate::functions::fields(json!({
                        "workspaceId":workspace,"projectId":project,"repoId":501,"installationId":installation,
                        "fullName":name,"defaultBranch":"main","private":true,"automation":false,
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let f = Enrolled::from_source(a, workspace, project).await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;

    let args = json!({"projectId":f.project,"installationId":77,"repoId":501});
    let (first, second) = tokio::join!(
        call(&f.a, "action", "github:linkRepo", args.clone()),
        call(&f.b, "action", "github:linkRepo", args),
    );
    assert_eq!(first["value"], second["value"]);
    f.a.store
        .read(|r| {
            let row = r.get(Table::GithubRepos, first["value"].as_str().unwrap())?.unwrap();
            assert_eq!(row["installationId"], 77);
            assert_eq!(row["fullName"], "krnl/atlas");
            assert_eq!(r.count(Table::GithubRepos, &[("repoId", json!(501))])?, 1);
            assert_eq!(r.count(Table::GithubInstallations, &[("installationId", json!(77))])?, 1);
            Ok(())
        })
        .unwrap();
    f.stop().await;
}
