mod attachments;
mod authority_handoff;
mod cross_audience;
mod folder_access;
mod formula_cut;
mod github_import;
mod github_webhook;
mod knowledge_import;
mod mentions;
mod metadata;
mod number_settlement;
mod places;
mod queue;
mod release_feeds;
mod removal;
mod runner_binding;
mod runner_move;

use super::*;

use std::{sync::Once, time::Duration};

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use krnl_core::new_id;
use krnl_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

const SYNC_WAIT: Duration = Duration::from_secs(300);

struct AppFixture {
    dir: std::path::PathBuf,
    root: krnl_identity::DeviceRoot,
}

impl AppFixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("krnl-host-{}", new_id(Table::Users)));
        std::fs::create_dir_all(&dir).unwrap();
        Self { dir, root: krnl_identity::DeviceRoot::generate() }
    }

    fn open(&self, sync: bool) -> Arc<App> {
        let store = Store::open(&self.dir.join("krnl.db"), &[8; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Host Test".into(),
            email: String::new(),
        };
        Arc::new(if sync {
            let root = krnl_identity::DeviceRoot::from_bytes(*self.root.to_bytes());
            App::with_sync(store, identity, None, &self.dir.join("sync"), root).unwrap()
        } else {
            App::new(store, identity, None)
        })
    }
}

fn app(sync: bool) -> Arc<App> {
    AppFixture::new().open(sync)
}

async fn call(app: &Arc<App>, kind: &str, path: &str, args: Value) -> Value {
    let answer =
        dispatch_rpc(app.clone(), app.identity.clone(), json!({"calls":[{"kind":kind,"path":path,"args":args}]})).await;
    let result = &answer["results"][0];
    assert_eq!(result["status"], "success", "{path}: {result}");
    result.clone()
}

async fn source(sync: bool) -> (Arc<App>, String, String) {
    let a = app(sync);
    call(&a, "mutation", "users:ensure", json!({})).await;
    let workspace = call(&a, "mutation", "workspaces:create", json!({"name":"Host Test"})).await["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let project = call(&a, "mutation", "projects:create", json!({"workspaceId":workspace,"name":"Sync"})).await
        ["value"]
        .as_str()
        .unwrap()
        .to_owned();
    (a, workspace, project)
}

#[tokio::test]
async fn shared_write_rolls_back_when_the_app_projection_does_not_match() {
    let f = Enrolled::new().await;
    f.a.store
        .write(|w| {
            w.conn().execute(
                "insert or replace into meta (key, value) values ('sync:capture-projection/2', 'wrong generation')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let before = f.a.store.read(|r| r.count(Table::Issues, &[])).unwrap();
    let answer = dispatch_rpc(
        f.a.clone(),
        f.a.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":"issues:create","args":{"projectId":f.project,"title":"Stale"}}]}),
    )
    .await;
    assert_ne!(answer["results"][0]["status"], "success", "{answer}");
    assert_eq!(f.a.store.read(|r| r.count(Table::Issues, &[])).unwrap(), before);
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
}

#[tokio::test]
async fn standalone_rpc_keeps_its_existing_membership_mutation() {
    let (a, workspace, _) = source(false).await;
    let member = a
        .store
        .write(|w| {
            w.insert(
                Table::Members,
                crate::functions::fields(json!({"workspaceId":workspace,"name":"Guest","kind":"human","role":"guest"})),
            )
        })
        .unwrap();
    assert!(
        call(&a, "mutation", "members:setRole", json!({"memberId":member,"role":"member"})).await["value"].is_null()
    );
    assert_eq!(a.store.read(|r| r.get(Table::Members, &member)).unwrap().unwrap()["role"], "member");
    assert!(a.store.read(|r| r.sync_capture_device_v2()).unwrap().is_none());
}

#[tokio::test]
async fn sync_control_requires_the_launch_token_and_the_profiles_own_identity() {
    let app = app(true);
    let router = testing::router().with_state(app.clone());
    for (token, person) in [(None, None), (Some("wrong"), None), (Some(&*app.token), Some("alice"))] {
        let mut request = Request::post("/api/test/sync");
        if let Some(token) = token {
            request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        if let Some(person) = person {
            request = request.header(crate::PERSON, person);
        }
        let response = router.clone().oneshot(request.body(Body::from(r#"{"action":"stop"}"#)).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(app.sync.0.lock().unwrap().upgrade().is_none());
    }
    let request = Request::post("/api/test/sync")
        .header(header::AUTHORIZATION, format!("Bearer {}", app.token))
        .body(Body::from(r#"{"action":"stop"}"#))
        .unwrap();
    assert_eq!(router.oneshot(request).await.unwrap().status(), StatusCode::OK);
}

struct Enrolled {
    a: Arc<App>,
    b: Arc<App>,
    ah: Arc<SyncHost>,
    bh: Arc<SyncHost>,
    a_address: EndpointAddr,
    b_address: EndpointAddr,
    workspace: String,
    project: String,
}

impl Enrolled {
    async fn new() -> Self {
        let (a, workspace, project) = source(true).await;
        Self::from_source(a, workspace, project).await
    }

    async fn from_source(a: Arc<App>, workspace: String, project: String) -> Self {
        Self::from_pair(a, app(true), workspace, project).await
    }

    async fn from_pair(a: Arc<App>, b: Arc<App>, workspace: String, project: String) -> Self {
        static TRACE: Once = Once::new();
        TRACE.call_once(|| {
            if let Ok(filter) = tracing_subscriber::EnvFilter::try_from_default_env() {
                let _ = tracing_subscriber::fmt().with_env_filter(filter).with_test_writer().try_init();
            }
        });
        let ah = SyncHost::prepare(&a).unwrap();
        let bh = SyncHost::prepare(&b).unwrap();
        let invite = testing::invite(&ah, &workspace).unwrap();
        let join = testing::join(&bh, &invite).unwrap();
        let welcome = testing::enroll(&ah, &workspace, &project, &join).unwrap();
        testing::install(&bh, &invite, &join, &welcome).unwrap();
        let a_address = ah.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
        let b_address = bh.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
        pull(&bh, &a_address).await;
        Self { a, b, ah, bh, a_address, b_address, workspace, project }
    }

    async fn round(&self) {
        seal(&self.ah);
        seal(&self.bh);
        pull(&self.ah, &self.b_address).await;
        pull(&self.bh, &self.a_address).await;
    }

    async fn stop(&self) {
        self.ah.stop().await.unwrap();
        self.bh.stop().await.unwrap();
    }

    async fn doc(&self, title: &str) -> String {
        call(
            &self.a,
            "mutation",
            "docs:create",
            json!({
                "workspaceId":self.workspace,"projectId":self.project,"title":title
            }),
        )
        .await["value"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

#[tokio::test]
async fn ordinary_shared_database_rows_use_native_origins() {
    let f = Enrolled::new().await;
    let database = call(
        &f.a,
        "mutation",
        "databases:create",
        json!({"workspaceId":f.workspace,"projectId":f.project,"name":"Rows",
               "properties":[{"id":"title","name":"Title","type":"title"}]}),
    )
    .await["value"]
        .clone();
    let added = call(
        &f.a,
        "mutation",
        "databases:rowsAdd",
        json!({"databaseId":database,"keyProperty":"title","rows":[{"title":"ordinary"},{"title":"ordinary"}]}),
    )
    .await["value"]
        .clone();
    let ids = added["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    assert_eq!(ids[0], ids[1]);
    f.round().await;
    let row = call(&f.b, "query", "databases:row", json!({"databaseId":database,"rowId":ids[0]})).await;
    assert_eq!(row["value"]["values"]["title"], "ordinary");
    f.stop().await;
}

#[tokio::test]
async fn shared_form_definitions_sync_with_device_local_actors_and_tokens() {
    let f = Enrolled::new().await;
    let database = call(
        &f.a,
        "mutation",
        "databases:create",
        json!({"workspaceId":f.workspace,"projectId":f.project,"name":"Forms",
               "properties":[{"id":"title","name":"Title","type":"title"}]}),
    )
    .await["value"]
        .clone();
    let input = |name: &str| {
        json!({
            "databaseId":database, "name":name, "fields":[
                {"propertyId":"title","label":"Title","help":"","required":true}
            ],"defaults":{},"thankYou":"Thanks",
        })
    };
    let form = call(&f.a, "mutation", "databaseForms:save", input("Shared form")).await["value"].clone();
    f.round().await;
    let mut changed = input("Renamed on the peer");
    changed["formId"] = form.clone();
    call(&f.b, "mutation", "databaseForms:save", changed).await;
    call(&f.a, "mutation", "databaseForms:publish", json!({"databaseId":database,"formId":form,"enabled":true})).await;
    f.round().await;

    let list_a = call(&f.a, "query", "databaseForms:list", json!({"databaseId":database})).await;
    let list_b = call(&f.b, "query", "databaseForms:list", json!({"databaseId":database})).await;
    assert_eq!(list_a["value"][0]["name"], "Renamed on the peer");
    assert_eq!(list_b["value"][0]["name"], "Renamed on the peer");
    assert_eq!(list_b["value"][0]["enabled"], true);
    assert!(list_a["value"][0]["token"].is_string());
    assert!(list_b["value"][0].get("token").is_none());
    let actor = list_b["value"][0]["actorId"].as_str().unwrap();
    assert_eq!(f.b.store.read(|r| r.get(Table::Members, actor)).unwrap().unwrap()["kind"], "human");

    call(&f.b, "mutation", "databaseForms:remove", json!({"databaseId":database,"formId":form})).await;
    let member = f.b.store.read(|r| r.get(Table::Members, actor)).unwrap().unwrap();
    assert_ne!(member.get("removed"), Some(&Value::Bool(true)));
    f.stop().await;
}

#[tokio::test]
async fn replica_runner_uses_authority_claim_redemption_and_signed_release() {
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    f.bh.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    // For this isolated fixture, authorize the same runner credential at each endpoint.
    let key = "test-runner-relay-token";
    let hash = crate::functions::sha256_hex(key);
    let user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].as_str().unwrap().to_owned();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, &user)?)).unwrap();
    let member = member["_id"].as_str().unwrap();
    for app in [&f.a, &f.b] {
        app.store
            .write(|w| {
                w.insert(
                    Table::ApiKeys,
                    crate::functions::fields(json!({
                        "workspaceId":f.workspace, "createdBy":member, "label":"Runner relay", "tokenHash":hash,
                        "perms":crate::access::Perms::ALL_EDIT
                    })),
                )
            })
            .unwrap();
    }
    let agent = "codex@relay";
    let poll = json!({
        "device":"relay", "agents":[agent], "authorize":true, "sealed":true, "levels":true
    });
    async fn runner(app: &Arc<App>, key: &str, agent: &str, action: &str, args: Value) -> Value {
        let (status, body) = crate::functions::agent_dispatch::tests::agent_tool(app, key, agent, action, args).await;
        assert_eq!(status, 200, "{action}: {body}");
        body["result"].clone()
    }
    runner(&f.b, key, agent, "runner_poll", poll.clone()).await;
    let agent_id =
        f.a.store
            .read(|r| {
                Ok(crate::access::unique(
                    r,
                    Table::Members,
                    &[("workspaceId", json!(f.workspace)), ("name", json!(agent))],
                )?)
            })
            .unwrap()
            .expect("the authority registered the runner")["_id"]
            .clone();
    let run =
        f.a.store
            .write(|w| {
                w.insert(
                    Table::Runs,
                    crate::functions::fields(json!({
                        "workspaceId":f.workspace, "projectId":f.project, "agentId":agent_id,
                        "requesterOwnerId":member, "requestedBy":member, "starterId":member, "status":"queued",
                        "expiresAt":now_ms() + 300_000, "prompt":"Report the relay test", "level":"chat",
                    })),
                )
            })
            .unwrap();
    let result = runner(&f.b, key, agent, "runner_poll", poll.clone()).await;
    assert_eq!(result["runs"][0]["id"], run);
    let nonce = "a02ec58a-63a3-4fc9-b756-444641f84323";
    let claim = json!({
        "id":run, "device":"relay", "nonce":nonce, "hold":true, "levels":true,
        "authorityEpoch":1, "generation":0
    });
    let won = runner(&f.b, key, agent, "run_claim", claim).await;
    assert_eq!(won["won"], true);
    assert!(won.get("token").is_none());
    let redeem = json!({
        "id":run, "nonce":nonce, "requestId":"0123456789abcdeffedcba9876543210",
        "fence":won["fence"], "operation":"redeem"
    });
    let grant = runner(&f.b, key, agent, "run_update", redeem.clone()).await;
    assert_eq!(grant["mayStart"], true);
    let replay = runner(&f.b, key, agent, "run_update", redeem).await;
    assert_eq!(replay["mayStart"], false);
    assert!(replay.get("token").is_none());

    // B has not pulled the run. The signed-in release uses the authority's current hold.
    assert!(f.b.store.read(|r| r.get(Table::Runs, &run)).unwrap().is_none());
    call(&f.b, "mutation", "runs:release", json!({"runId":run})).await;
    let released = f.a.store.read(|r| r.get(Table::Runs, &run)).unwrap().unwrap();
    assert_eq!(released["status"], "cancelled");
    assert!(released["releasedAt"].is_number());
    f.stop().await;
}

fn seal(host: &SyncHost) {
    for _ in 0..128 {
        if host.seal_next().unwrap().is_none() {
            return;
        }
    }
    panic!("outbox did not drain");
}

async fn pull(host: &Arc<SyncHost>, address: &EndpointAddr) {
    tokio::time::timeout(SYNC_WAIT, async {
        loop {
            if !host.pull_next(address.clone()).await.unwrap().more {
                return;
            }
        }
    })
    .await
    .expect("sync did not quiesce within five minutes");
}

#[tokio::test]
async fn an_incoming_issue_notifies_the_normal_live_query_after_commit() {
    let f = Enrolled::new().await;
    let Enrolled { a, b, ah, bh, a_address, project, .. } = &f;
    let result = async {
        assert!(matches!(
            ah.authority_rpc(
                iroh::SecretKey::generate().public(),
                [1; 16],
                1,
                AuthorityCommand::DismissStray { project: project.clone(), repo: 1, row: String::new() }
            ),
            Err(AppError::Unauthenticated)
        ));
        let command = || AuthorityCommand::DismissStray { project: project.clone(), repo: 1, row: String::new() };
        assert!(matches!(
            ah.authority_rpc(f.b_address.id, [2; 16], 1, command()),
            Err(AppError::App { code: "forbidden", .. })
        ));
        assert_eq!(ah.authority_rpc(f.a_address.id, [3; 16], 1, command()).unwrap(), Value::Null);
        assert_eq!(ah.authority_rpc(f.a_address.id, [3; 16], 1, command()).unwrap(), Value::Null);
        let listing = call(b, "query", "issues:list", json!({"projectId":project})).await;
        let mut notices = b.hub.subscribe();
        let created = call(
            a,
            "mutation",
            "issues:create",
            json!({"projectId":project,"title":"From the other core","status":"todo","priority":2}),
        )
        .await;
        let id = created["value"]["id"].as_str().unwrap();
        let mut sealed = 0;
        while let Some(count) = ah.seal_next().unwrap() {
            sealed += count;
        }
        let mut progress = Vec::new();
        for _ in 0..64 {
            let step = bh.pull_next(a_address.clone()).await.unwrap();
            progress.push(step);
            if !step.more {
                break;
            }
        }
        let store = krnl_sync::store::SyncDb::open(
            &b.store.path().parent().unwrap().join("sync/sync.db"),
            &bh.profile.device.sync_database_key(),
        )
        .unwrap();
        assert!(
            b.store.read(|r| r.get(Table::Issues, id)).unwrap().is_some(),
            "issue never reached the app store. Sealed {sealed}, progress {progress:?}, refused {:?}",
            store.refused().unwrap()
        );
        let answer = call(b, "query", "issues:get", json!({"issueId":id})).await;
        assert_eq!(answer["value"]["issue"]["title"], "From the other core");
        let deps = listing["deps"].as_array().unwrap();
        assert!(std::iter::from_fn(|| notices.try_recv().ok())
            .any(|notice| deps.iter().any(|dep| dep["topic"] == notice.topic)));
        assert!(b.store.read(|r| r.pending_sync_dirty_v2(1)).unwrap().is_empty());
        assert!(bh.seal_next().unwrap().is_none());
        Ok::<_, anyhow::Error>(())
    }
    .await;
    f.stop().await;
    result.unwrap();
}

#[test]
fn only_formula_and_rollup_cells_are_projected() {
    let app = app(false);
    let database = app
        .store
        .write(|w| {
            w.insert(
                Table::Databases,
                crate::functions::fields(json!({
                    "properties": [
                        {"id":"formula", "type":"formula"},
                        {"id":"rollup", "type":"rollup"},
                        {"id":"text", "type":"text"}
                    ]
                })),
            )
        })
        .unwrap();
    let candidate = crate::functions::fields(json!({"databaseId":database}));
    app.store
        .read(|r| {
            for key in ["formula", "rollup"] {
                assert!(computed_cell(r, &candidate, key)?);
            }
            for key in ["text", "unknown"] {
                assert!(!computed_cell(r, &candidate, key)?);
            }
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn accepted_editor_seed_refreshes_page_search_and_backlinks() {
    let f = Enrolled::new().await;
    let other = f.doc("Link target").await;
    let doc = f.doc("Seeded source").await;
    let markdown = format!("Discovery [target](atlas://doc/{other})");
    let blocks = krnl_docs::blocknote::markdown_to_blocks(&markdown).unwrap();
    let node = krnl_docs::document::blocks_node(&json!(blocks)).unwrap();
    f.a.store
        .write(|w| {
            doc_content::write_content(w, &doc, &f.workspace, None, &node, 1)?;
            Ok(())
        })
        .unwrap();

    f.round().await;
    let shown = call(&f.b, "query", "docs:get", json!({"docId":doc})).await;
    assert_eq!(shown["value"]["doc"]["markdown"], krnl_docs::document::document_markdown(&node).unwrap());
    let hits = call(
        &f.b,
        "query",
        "knowledge:search",
        json!({
            "workspaceId":f.workspace,"projectId":f.project,"q":"Discovery","type":"doc",
            "paginationOpts":{"numItems":10,"cursor":null}
        }),
    )
    .await;
    assert_eq!(hits["value"]["page"].as_array().unwrap().len(), 1);
    let target = call(&f.b, "query", "knowledge:details", json!({"docId":other})).await;
    assert_eq!(target["value"]["backlinks"][0]["_id"], doc);
    assert!(f.bh.seal_next().unwrap().is_none());
    f.stop().await;
}

#[tokio::test]
async fn remote_relation_cells_refresh_edges_and_rollups_without_outbound_writes() {
    use crate::functions::fields;
    let f = Enrolled::new().await;
    let (database, child, parent) = f.a.store.write(|w| {
        let database = w.insert(Table::Databases, fields(json!({"workspaceId":f.workspace,"projectId":f.project,"name":"Rows"})))?;
        let properties = json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Children","type":"relation","settings":{"relation":{"databaseId":database}}},
            {"id":"total","name":"Total","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}}
        ]);
        w.patch(Table::Databases, &database, fields(json!({"properties":properties})))?;
        w.insert(Table::DatabaseViews, fields(json!({"databaseId":database,"workspaceId":f.workspace,
            "config":{"sorts":[{"propertyId":"total","direction":"asc"}]}})))?;
        let child = w.insert(Table::DatabaseRows, fields(json!({
            "workspaceId":f.workspace,"databaseId":database,"values":{"title":"Child"}
        })))?;
        let parent = w.insert(Table::DatabaseRows, fields(json!({
            "workspaceId":f.workspace,"databaseId":database,"values":{"title":"Parent","rel":[child]}
        })))?;
        Ok((database, child, parent))
    }).unwrap();
    let counts = || {
        f.b.store
            .read(|r| {
                Ok((
                    r.get(Table::DatabaseRows, &parent)?.unwrap()["values"]["total"].as_f64(),
                    r.count(Table::DatabaseRelationEdges, &[])?,
                    r.pending_sync_dirty_v2(1)?.len(),
                ))
            })
            .unwrap()
    };
    f.round().await;
    assert_eq!(counts(), (Some(1.0), 1, 0));
    f.a.store
        .write(|w| w.patch(Table::DatabaseRows, &parent, fields(json!({"values":{"title":"Parent","rel":[]}}))))
        .unwrap();
    f.round().await;
    assert_eq!(counts(), (Some(0.0), 0, 0));
    assert!(f.b.store.read(|r| r.get(Table::Databases, &database)).unwrap().is_some());

    // Neither core has received the other's edit when both add the same link.
    for app in [&f.a, &f.b] {
        call(
            app,
            "mutation",
            "databases:rowsUpdate",
            json!({
                "databaseId":database,"edits":[{"rowId":parent,"values":{"rel":[child]}}]
            }),
        )
        .await;
    }
    f.round().await;
    let edges = |app: &Arc<App>| {
        use krnl_store::{Index, Order};
        app.store
            .read(|r| {
                let from = Index::get(Table::DatabaseRelationEdges, "by_sourceId_and_propertyId")?
                    .eq("sourceId", json!(parent))
                    .eq("propertyId", "rel");
                let to = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", json!(child));
                let ids = |index| -> anyhow::Result<Vec<Value>> {
                    Ok(crate::access::take(r.walk(index, Order::Asc, None)?, 2, |_| true)
                        .into_iter()
                        .map(|edge| edge["_id"].clone())
                        .collect())
                };
                Ok((ids(&from)?, ids(&to)?))
            })
            .unwrap()
    };
    for app in [&f.a, &f.b] {
        let (from, to) = edges(app);
        assert_eq!(from.len(), 1);
        assert_eq!(from, to);
    }
    assert_eq!(counts(), (Some(1.0), 1, 0));
    f.a.store.write(|w| w.delete(Table::DatabaseRows, &child)).unwrap();
    f.round().await;
    assert!(f.b.store.read(|r| r.get(Table::DatabaseRows, &child)).unwrap().is_none());
    assert_eq!(counts(), (Some(0.0), 0, 0));
    assert_eq!(edges(&f.b), (vec![], vec![]));
    assert!(f.bh.seal_next().unwrap().is_none());
    f.stop().await;
}

#[tokio::test]
async fn signed_member_changes_and_authority_label_project_on_the_peer() {
    let f = Enrolled::new().await;
    let ctx = Ctx::new(&f.b, &f.b.identity);
    let member = f.b.store.read(|r| Ok(crate::access::require_member(&ctx, r, &f.workspace)?)).unwrap();
    let id = &member["_id"];
    let grant = json!({"memberId":id,"projectId":f.project,
        "perms":{"chat":"view","issues":"edit","docs":"edit","boards":"none","agents":"none"}});
    call(&f.a, "mutation", ACCESS_PATH, grant).await;
    // The peer must fetch the new control before both sides request the newly shared scope.
    pull(&f.bh, &f.a_address).await;
    let actual = f.b.store.read(|r| Ok(project_grant(r, id.as_str().unwrap(), &f.project)?)).unwrap().unwrap();
    assert_eq!(actual["perms"]["chat"], "view");

    let body = json!({"calls":[{"kind":"mutation","path":ROLE_PATH,"opId":"signed-member-role-0001",
        "args":{"memberId":id,"role":"admin"}}]});
    let first = dispatch_rpc(f.a.clone(), f.a.identity.clone(), body.clone()).await;
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), body).await, first);
    f.round().await;
    let member = f.b.store.read(|r| r.get(Table::Members, id.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(member["role"], "admin");
    f.a.store
        .write(|w| {
            w.patch(
                Table::Projects,
                &f.project,
                crate::functions::fields(json!({
                    "whatChanged":[{"productId":"fixture","origin":"https://changes.example.test"}]
                })),
            )
        })
        .unwrap();
    f.round().await;
    let feeds = call(&f.b, "query", "releaseFeeds:list", json!({"projectId":f.project,"productId":"fixture"})).await;
    assert_eq!(feeds["value"]["authorityDevice"], "A");
    assert_eq!(feeds["value"]["canRetryHere"], false);
    let retry = json!({"calls":[{"kind":"mutation","path":"releaseFeeds:retry","args":{
        "projectId":f.project,"productId":"fixture","githubRepoId":new_id(Table::GithubRepos)
    }}]});
    let retry = dispatch_rpc(f.b.clone(), f.b.identity.clone(), retry).await;
    assert_eq!(retry["results"][0]["errorData"]["code"], "retry_on_device");
    assert_eq!(retry["results"][0]["errorData"]["device"], "A");
    assert_eq!(f.b.store.read(|r| r.count(Table::ReleaseFeedQueue, &[])).unwrap(), 0);
    f.stop().await;
}

#[tokio::test]
async fn shared_member_and_folder_revocations_cannot_commit_without_signed_cuts() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member = &member["_id"];
    let folder = call(&f.a, "mutation", "folders:create", json!({"projectId":f.project,"name":"Shared folder"})).await
        ["value"]
        .clone();
    let mut grant = json!({"memberId":member,"projectId":f.project,
        "perms":{"chat":"edit","issues":"edit","docs":"edit","boards":"none","agents":"none"}});
    call(&f.a, "mutation", ACCESS_PATH, grant.clone()).await;
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member,"role":"admin"})).await;
    pull(&f.bh, &f.a_address).await;
    assert_eq!(f.b.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap()["role"], "admin");
    let before = f.ah.profile().state().unwrap();
    grant["perms"]["chat"] = json!("view");
    for (app, path, args) in [
        (&f.a, ACCESS_PATH, grant),
        (&f.a, "members:remove", json!({"memberId":member})),
        (&f.b, "members:leave", json!({"workspaceId":f.workspace})),
        (&f.a, "folders:setAccess", json!({"folderId":folder,"members":[member]})),
    ] {
        let body = json!({"calls":[{"kind":"mutation", "path":path, "args":args}]});
        let results = if matches!(path, "members:remove" | "members:leave" | ACCESS_PATH) {
            // The normal mutation still refuses cutless changes even on the owner.
            crate::rpc::handle_as(app.clone(), app.identity.clone(), body).await
        } else {
            dispatch_rpc(app.clone(), app.identity.clone(), body).await
        };
        let (code, message) = match path {
            "folders:setAccess" => (
                "folder_audience_move_required",
                Some("Create a folder with the access you want and copy the items you need there."),
            ),
            "members:remove" => ("unavailable", Some("Changing shared access requires a signed control")),
            _ => ("unavailable", None),
        };
        assert_eq!(results["results"][0]["errorData"]["code"], code, "{path}: {results}");
        if let Some(message) = message {
            assert_eq!(results["results"][0]["errorData"]["message"], message, "{path}: {results}");
        }
    }
    assert_eq!(f.ah.profile().state().unwrap().heads, before.heads);
    assert!(f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).is_ok());
    assert!(f
        .a
        .store
        .read(|r| r.get(Table::Folders, folder.as_str().unwrap()))
        .unwrap()
        .unwrap()
        .get("restrictedTo")
        .is_none_or(Value::is_null));
    f.stop().await;
}
