use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use axum::body::Body;
use krnl_store::test_support::{test_dir, TempDir};
use krnl_store::Store;
use tower::ServiceExt;

use super::*;
use crate::functions::{find, Run};
use crate::Identity;

/// A host that keeps what it is given in memory, as the desktop keeps it in the keychain.
#[derive(Default)]
struct FakeHost {
    held: Mutex<Option<Held>>,
    /// Workspace keys handed over, in order.
    keys: Mutex<Vec<String>>,
    saves: Mutex<Vec<String>>,
    refuse: AtomicBool,
    /// Holds each save open a moment, as the keychain does, so two saves sent together overlap.
    slow: AtomicBool,
}

impl ConnectorsHost for FakeHost {
    fn held(&self) -> HostFuture<'_, Option<Held>> {
        Box::pin(async move { Ok(self.held.lock().unwrap().clone()) })
    }

    fn handle(&self, request: HostRequest) -> HostFuture<'_, HostReply> {
        Box::pin(async move {
            match request {
                HostRequest::Status => Ok(json!({ "connectors": [] }).into()),
                HostRequest::Save(setup) => {
                    if self.refuse.load(Ordering::SeqCst) {
                        return Err(HostError::new(
                            "connector_invalid",
                            "GitHub needs the rate in rupees per US dollar.",
                        ));
                    }
                    if self.slow.load(Ordering::SeqCst) {
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    }
                    if let Some(c) = setup.credential {
                        self.keys.lock().unwrap().push(c.key);
                        *self.held.lock().unwrap() = Some(Held {
                            workspace_id: setup.workspace_id.clone(),
                            project_id: setup.project_id.clone(),
                            key_id: c.key_id,
                        });
                    }
                    let secrets: Vec<&str> = setup.secrets.keys().map(String::as_str).collect();
                    self.saves.lock().unwrap().push(format!(
                        "{} in {} with {}",
                        setup.connector,
                        setup.project_name,
                        secrets.join(",")
                    ));
                    Ok(json!({ "saved": setup.connector }).into())
                }
                HostRequest::Renew(c) => {
                    self.keys.lock().unwrap().push(c.key);
                    let mut held = self.held.lock().unwrap();
                    let old = held.as_mut().map(|h| std::mem::replace(&mut h.key_id, c.key_id));
                    Ok(HostReply { value: Value::Null, release: old })
                }
                HostRequest::Enable { connector, enabled } => Ok(json!({ "enabled": [connector, enabled] }).into()),
                HostRequest::Sync { connector } => Ok(json!({ "started": connector }).into()),
                HostRequest::InstallNode => Ok(json!({ "installing": true }).into()),
                HostRequest::Remove { .. } => {
                    let release = self.held.lock().unwrap().take().map(|h| h.key_id);
                    Ok(HostReply { value: json!({ "removed": true }), release })
                }
            }
        })
    }
}

struct Fixture {
    app: Arc<App>,
    host: Arc<FakeHost>,
    workspace: String,
    projects: [String; 2],
    _dir: TempDir,
}

fn mutate(app: &App, path: &str, args: Value) -> Value {
    let Some(Run::Mutation(call)) = find(path, "mutation") else { panic!("missing {path}") };
    ActionCtx::new(app, Some(&app.identity)).mutation(|ctx, w| call(ctx, w, args)).unwrap()
}

impl Fixture {
    fn new(install: bool) -> Self {
        let dir = test_dir("krnl-native-connectors-");
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[41; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Rohan".into(),
            email: String::new(),
        };
        let mut app = App::new(store, identity, None);
        let host = Arc::new(FakeHost::default());
        if install {
            app.install_connectors(host.clone());
        }
        app.port.set(9999).unwrap();
        mutate(&app, "users:ensure", json!({}));
        let workspace = mutate(&app, "workspaces:create", json!({ "name": "KRNL" })).as_str().unwrap().to_owned();
        let project = |name: &str| {
            mutate(&app, "projects:create", json!({ "workspaceId": workspace, "name": name }))
                .as_str()
                .unwrap()
                .to_owned()
        };
        let projects = [project("Finance"), project("Ops")];
        Fixture { app: Arc::new(app), host, workspace, projects, _dir: dir }
    }

    async fn call(&self, launch: bool, body: Value) -> (StatusCode, Value) {
        let mut req = HttpRequest::builder().method("POST").uri(PATH).header("host", "127.0.0.1:9999");
        if launch {
            req = req.header("authorization", format!("Bearer {}", self.app.token));
        }
        let response =
            crate::router(self.app.clone()).oneshot(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn save(&self, project: usize) -> Value {
        json!({
            "operation": "save", "workspaceId": self.workspace, "projectId": self.projects[project],
            "connector": "github", "enabled": true,
            "config": { "owner": "acme", "usdToInrRate": 84 }, "secrets": { "pat": "github_pat_dummy_0001" },
        })
    }

    fn key(&self, id: &str) -> krnl_store::Doc {
        ActionCtx::new(&self.app, Some(&self.app.identity))
            .query(|_, r| Ok(r.get(Table::ApiKeys, id)?))
            .unwrap()
            .unwrap()
    }

    fn held(&self) -> Held {
        self.host.held.lock().unwrap().clone().unwrap()
    }
}

#[tokio::test]
async fn a_core_without_a_host_has_no_route() {
    let f = Fixture::new(false);
    let (status, _) = f.call(true, json!({ "operation": "status" })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn only_the_launch_token_reaches_the_host() {
    let f = Fixture::new(true);
    assert_eq!(f.call(false, json!({ "operation": "status" })).await.0, StatusCode::UNAUTHORIZED);
    let mut req = HttpRequest::builder()
        .method("POST")
        .uri(PATH)
        .header("host", "127.0.0.1:9999")
        .header("authorization", format!("Bearer {}", f.app.token))
        .header(crate::PERSON, "someone");
    req = req.header("content-type", "application/json");
    let response =
        crate::router(f.app.clone()).oneshot(req.body(Body::from(r#"{"operation":"status"}"#)).unwrap()).await.unwrap();
    // Refused before it reaches the route: a caller may not name a person.
    assert!(response.status().is_client_error(), "{}", response.status());
    assert_eq!(f.call(true, json!({ "operation": "status" })).await, (StatusCode::OK, json!({ "connectors": [] })));
    let (status, body) = f.call(true, json!({ "operation": "explode" })).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::BAD_REQUEST, Some("bad_request")));
    let (status, body) = f.call(true, json!({ "operation": "sync", "connector": "github" })).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "started": "github" })));
    let (status, body) = f.call(true, json!({ "operation": "installNode" })).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "installing": true })));
}

#[tokio::test]
async fn setup_makes_one_scoped_key_and_never_returns_it() {
    let f = Fixture::new(true);
    let (status, body) = f.call(true, f.save(0)).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "saved": "github" })));
    let keys = f.host.keys.lock().unwrap().clone();
    assert_eq!(keys.len(), 1);
    let key = f.key(&f.held().key_id);
    assert_eq!(key["scope"]["projects"], json!([f.projects[0]]));
    assert_eq!(key["scope"]["level"], "write");
    assert_eq!(key["label"], "Connectors");
    assert_eq!(f.host.saves.lock().unwrap().as_slice(), ["github in Finance with pat"]);

    // A second setup in the same project keeps the key.
    f.call(true, f.save(0)).await;
    assert_eq!(f.host.keys.lock().unwrap().len(), 1);
    assert!(!f.host.saves.lock().unwrap().join(" ").contains("github_pat_dummy"));
}

#[tokio::test]
async fn moving_project_or_a_revoked_key_makes_a_new_key_and_revokes_the_old() {
    let f = Fixture::new(true);
    f.call(true, f.save(0)).await;
    let first = f.held().key_id;
    f.call(true, f.save(1)).await;
    let second = f.held().key_id;
    assert_ne!(first, second);
    assert_eq!(f.key(&first)["revoked"], true);
    assert_eq!(f.key(&second)["scope"]["projects"], json!([f.projects[1]]));
    assert_eq!(f.key(&second)["label"], "Connectors 2");

    // Revoked by a person in Settings: the next setup makes another.
    mutate(&f.app, "keys:revoke", json!({ "keyId": second }));
    f.call(true, f.save(1)).await;
    assert_ne!(f.held().key_id, second);
    assert_eq!(f.host.keys.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn a_refused_setup_revokes_the_key_made_for_it() {
    let f = Fixture::new(true);
    f.host.refuse.store(true, Ordering::SeqCst);
    let (status, body) = f.call(true, f.save(0)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["code"], "connector_invalid");
    assert_eq!(body["error"]["message"], "GitHub needs the rate in rupees per US dollar.");
    let made = ActionCtx::new(&f.app, Some(&f.app.identity))
        .query(|_, r| Ok(r.first(Table::ApiKeys, &[("workspaceId", json!(f.workspace))])?))
        .unwrap()
        .expect("a key was made for the setup");
    assert_eq!(made["revoked"], true);
    assert!(f.host.held.lock().unwrap().is_none());
}

#[tokio::test]
async fn setup_checks_the_workspace_and_project() {
    let f = Fixture::new(true);
    let mut body = f.save(0);
    body["projectId"] = json!("not-a-project");
    let (status, reply) = f.call(true, body).await;
    assert_eq!(
        (status, reply["error"]["message"].as_str()),
        (StatusCode::BAD_REQUEST, Some("Choose a workspace and a project."))
    );
    let other = mutate(&f.app, "workspaces:create", json!({ "name": "Other" })).as_str().unwrap().to_owned();
    let elsewhere = mutate(&f.app, "projects:create", json!({ "workspaceId": other, "name": "Elsewhere" }))
        .as_str()
        .unwrap()
        .to_owned();
    let mut body = f.save(0);
    body["projectId"] = json!(elsewhere);
    let (status, reply) = f.call(true, body).await;
    assert_eq!(
        (status, reply["error"]["message"].as_str()),
        (StatusCode::BAD_REQUEST, Some("That project is not in this workspace."))
    );
    assert!(f.host.keys.lock().unwrap().is_empty());
}

/// How many of the workspace's keys are not revoked.
fn live_keys(f: &Fixture) -> u64 {
    ActionCtx::new(&f.app, Some(&f.app.identity))
        .query(|_, r| Ok(r.count(Table::ApiKeys, &[("workspaceId", json!(f.workspace)), ("revoked", json!(false))])?))
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn two_saves_at_once_leave_one_live_key() {
    let f = Fixture::new(true);
    f.host.slow.store(true, Ordering::SeqCst);
    let (a, b) = tokio::join!(f.call(true, f.save(0)), f.call(true, f.save(0)));
    assert_eq!((a.0, b.0), (StatusCode::OK, StatusCode::OK));
    // The second save found the first's key and kept it.
    assert_eq!(f.host.keys.lock().unwrap().len(), 1);
    assert_eq!(live_keys(&f), 1);
}

/// Sets the held key to end in `days` days.
fn ends_in(f: &Fixture, key_id: &str, days: f64) {
    let mut scope = f.key(key_id)["scope"].clone();
    scope["expiresAt"] = json!(now_ms() + days * 24.0 * 60.0 * 60_000.0);
    ActionCtx::new(&f.app, Some(&f.app.identity))
        .mutation(|_, w| {
            let mut fields = krnl_store::Doc::new();
            fields.insert("scope".into(), scope);
            Ok(w.patch(Table::ApiKeys, key_id, fields)?)
        })
        .unwrap();
}

#[tokio::test]
async fn a_key_near_its_end_is_renewed_and_the_old_one_revoked() {
    let f = Fixture::new(true);
    f.call(true, f.save(0)).await;
    let first = f.held().key_id;

    // Months left: nothing changes.
    ends_in(&f, &first, 200.0);
    f.call(true, json!({ "operation": "status" })).await;
    assert_eq!(f.held().key_id, first);

    // A week left: the page's next look renews it, for the same project.
    ends_in(&f, &first, 7.0);
    let (status, _) = f.call(true, json!({ "operation": "status" })).await;
    assert_eq!(status, StatusCode::OK);
    let second = f.held().key_id;
    assert_ne!(second, first);
    assert_eq!(f.key(&first)["revoked"], true);
    assert_eq!(f.key(&second)["scope"]["projects"], json!([f.projects[0]]));
    assert_eq!(f.key(&second)["label"], "Connectors 2");
    assert_eq!(live_keys(&f), 1);

    // The desktop's own check, with no page open, does the same.
    ends_in(&f, &second, 1.0);
    renew_if_due(&f.app).await;
    let third = f.held().key_id;
    assert_ne!(third, second);
    assert_eq!(f.key(&second)["revoked"], true);

    // A key a person revoked is not brought back.
    mutate(&f.app, "keys:revoke", json!({ "keyId": third }));
    ends_in(&f, &third, 1.0);
    renew_if_due(&f.app).await;
    assert_eq!(f.held().key_id, third);
    assert_eq!(live_keys(&f), 0);
}

#[tokio::test]
async fn removing_the_last_connector_revokes_its_key() {
    let f = Fixture::new(true);
    f.call(true, f.save(0)).await;
    let key = f.held().key_id;
    let (status, _) = f.call(true, json!({ "operation": "remove", "connector": "github" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(f.key(&key)["revoked"], true);
}
