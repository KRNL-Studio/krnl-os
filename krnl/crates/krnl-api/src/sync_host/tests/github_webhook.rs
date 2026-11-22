use super::*;
use crate::functions::github::tests::{pr, repo_sent, PR};
use crate::functions::github_http::tests::{delivery, webhook, SECRET};

#[tokio::test]
async fn signed_hosted_webhook_keeps_one_stray_across_replay_and_replication() {
    let f = Enrolled::new().await;
    call(&f.a, "mutation", "projects:update", json!({"projectId":f.project,"key":"ATL"})).await;
    let issue = call(&f.a, "mutation", "issues:create", json!({"projectId":f.project,"title":"Webhook issue"})).await;
    f.a.store
        .write(|w| {
            w.insert(
                Table::GithubInstallations,
                crate::functions::fields(json!({
                    "workspaceId":f.workspace,"installationId":77,"account":"krnl","accountType":"Organization"
                })),
            )
        })
        .unwrap();
    let app = f.a.clone();
    app.outbound.set_env(&[("GITHUB_WEBHOOK_SECRET", SECRET)]);
    let branch = format!("{}-webhook", issue["value"]["key"].as_str().unwrap().to_ascii_lowercase());
    tokio::task::spawn_blocking(move || {
        let body = delivery(77, &repo_sent(), &pr(crate::functions::github::tests::Pr { branch: &branch, ..PR }));
        assert_eq!(webhook(&app, "pull_request", "signed-stray-1", "wrong", &body).status, 401);
        for id in ["signed-stray-1", "signed-stray-1", "signed-stray-2"] {
            assert_eq!(webhook(&app, "pull_request", id, SECRET, &body).status, 200, "{id}");
        }
    })
    .await
    .unwrap();
    assert_eq!(f.a.store.read(|r| r.count(Table::GithubDeliveries, &[])).unwrap(), 2);
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    for app in [&f.a, &f.b] {
        assert_eq!(app.store.read(|r| r.count(Table::GithubStrays, &[])).unwrap(), 1);
    }
    assert_eq!(f.b.store.read(|r| r.count(Table::GithubDeliveries, &[])).unwrap(), 0);
    f.stop().await;
}
