use super::*;
use crate::functions::fields;
use crate::sync_control::{build_app, Control as Shell};
use crate::sync_host::admission::Stage;
use krnl_identity::{DeviceRoot, Join, Role, UserId};
use krnl_store::{sign_in, Store};
use krnl_sync::{invite::InviteLink, net::Net};
use std::{path::PathBuf, time::Duration};

mod native_baseline;

struct TestProfile {
    path: PathBuf,
    database_key: [u8; 32],
    device_root: [u8; 32],
}

impl TestProfile {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("krnl-admission-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        Self { path: dir.join("app.db"), database_key: rand::random(), device_root: rand::random() }
    }

    async fn open(&self, source: bool) -> Arc<Shell> {
        self.open_fixture(source, true).await
    }

    async fn open_fixture(&self, source: bool, with_project: bool) -> Arc<Shell> {
        let store = Store::open(&self.path, &self.database_key).unwrap();
        let identity = crate::Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Owner".into(),
            email: String::new(),
        };
        let workspace = if read_meta::<Settings>(&store, SETTINGS).unwrap().is_none() {
            write_meta(&store, SETTINGS, &Settings { opted_in: true, ..Settings::default() }).unwrap();
            if source {
                Some(store.write(|w| {
                    let user = w.insert(Table::Users, fields(json!({"name":"Owner"})))?;
                    sign_in::bind(w, &identity.token_identifier, &user, sign_in::Via::Ensure)?;
                    let workspace = w.insert(Table::Workspaces, fields(json!({"name":"Workspace","createdBy":user})))?;
                    w.insert(
                        Table::Members,
                        fields(json!({"workspaceId":workspace,"userId":user,"name":"Owner","role":"owner","kind":"human"})),
                    )?;
                    if with_project {
                        w.insert(Table::Projects, fields(json!({
                            "workspaceId": workspace, "name": "Follow-ups", "key": "FU",
                            "status": "active", "nextIssueNumber": 1
                        })))?;
                    }
                    Ok(workspace)
                }).unwrap())
            } else {
                None
            }
        } else {
            None
        };
        let app = build_app(store, identity, None, |_, _| Ok(DeviceRoot::from_bytes(self.device_root))).unwrap();
        let shell = Shell::open(Arc::new(app), Net::loopback(), true, true).await.unwrap();
        if let Some(workspace_id) = workspace {
            shell.execute(Action::Create { workspace_id, device_name: "Source".into() }).await.unwrap();
        }
        if source {
            tokio::time::timeout(Duration::from_secs(20), async {
                let mut status = shell.subscribe();
                status.wait_for(|status| status.active && status.address.is_some()).await.unwrap();
            })
            .await
            .unwrap();
        }
        shell
    }
}

#[tokio::test]
async fn exclusive_enrollment_waiting_for_work_leaves_the_app_gate_open() {
    use std::{
        future::{poll_fn, Future},
        task::Poll,
    };

    let fixture = TestProfile::new();
    let shell = fixture.open(true).await;
    let workspace_id = shell.status().workspace_id.unwrap();
    let work = shell.work.lock().await;
    let enrollment = shell.execute(Action::Create { workspace_id, device_name: "Retry".into() });
    tokio::pin!(enrollment);
    poll_fn(|cx| {
        assert!(enrollment.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(shell.requests.try_read().is_ok(), "an exclusive command queued for a round closed the app gate");
    drop(work);
    enrollment.await.unwrap();
}

#[tokio::test]
async fn leave_releases_the_app_gate_before_endpoint_teardown() {
    let shell = TestProfile::new().open(true).await;
    let host = shell.host().unwrap();
    let endpoint = host.hold_endpoint().await;
    let mut status = shell.subscribe();
    let leaving = tokio::spawn({
        let shell = shell.clone();
        async move { shell.execute(Action::Leave).await }
    });
    tokio::time::timeout(Duration::from_secs(3), status.wait_for(|status| status.state == SyncState::Removed))
        .await
        .unwrap()
        .unwrap();
    assert!(!status.borrow().active);
    assert!(shell.requests.try_read().is_ok(), "endpoint teardown still holds the app gate");
    drop(endpoint);
    leaving.await.unwrap().unwrap();
}

async fn add_invite(shell: &Shell, role: Role, expires_ms: u64) -> InviteLink {
    let _work = shell.work.lock().await;
    let settings = read_meta::<Settings>(&shell.app.store, SETTINGS).unwrap().unwrap();
    let state = shell.active_graph(&settings).unwrap();
    let host = shell.host().unwrap();
    let profile = host.profile();
    let link = InviteLink::new(state.workspace, &state.name, profile.endpoint_id(), expires_ms);
    host.enrollment()
        .retain_controls(&signed_body(
            profile,
            &state,
            Body::Invite { key: link.key().public(), role, expires_ms, license: None },
        ))
        .unwrap();
    link
}

fn request(shell: &Shell, link: &InviteLink, user: &UserKeys, name: &str) -> Join {
    let profile = shell.host().unwrap().profile();
    Join::new(link.workspace, &link.key(), user, name, profile.pairing_card(user.id(), "New device").unwrap())
}

fn accept(request: &Join) -> Action {
    Action::Accept {
        invitation: None,
        person_name: None,
        device_name: None,
        request: Some(encode(request).unwrap()),
        welcome: None,
    }
}

async fn refusal(shell: &Arc<Shell>, join: &Join) -> Failure {
    match shell.execute(accept(join)).await {
        Err(error) => error,
        Ok(_) => panic!("admission unexpectedly succeeded"),
    }
}

fn rows_for(shell: &Shell, user: UserId) -> (usize, usize) {
    let state = shell.host().unwrap().profile().state().unwrap();
    let Some(id) = state.controls.bindings.get(&user) else { return (0, 0) };
    shell
        .app
        .store
        .read(|r| {
            let users = usize::from(r.get(Table::Users, id)?.is_some());
            let members = r.count(Table::Members, &[("userId", json!(id))])? as usize;
            Ok((users, members))
        })
        .unwrap()
}

#[test]
fn sync_admission_resumes_after_each_durable_stage_and_reuses_the_welcome() {
    for stopped in [Stage::Journaled, Stage::ControlsRetained, Stage::UserCommitted, Stage::KeysPublished] {
        let source = TestProfile::new();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (join, prepared) = runtime.block_on(async {
            let a = source.open(true).await;
            let b = TestProfile::new().open(false).await;
            let link = add_invite(&a, Role::Member, now_ms() + EXPIRY_MS).await;
            let join = request(&b, &link, &UserKeys::create().0, "New Member");
            let baseline: Baseline = read_meta(&a.app.store, BASELINE).unwrap().unwrap();
            let mut prepared = None;
            {
                let _work = a.work.lock().await;
                let interrupted = a.host().unwrap().admit_with_checkpoint(
                    link.workspace,
                    &join,
                    &baseline.scopes,
                    None,
                    |state, entries, device| {
                        let welcome = a.welcome_from_entries(state, device, entries)?;
                        let artifact = seal(device, state, &welcome)?;
                        prepared = Some(artifact.clone());
                        Ok(artifact)
                    },
                    |stage| {
                        ensure!(stage != stopped, "interrupted admission");
                        Ok(())
                    },
                );
                assert!(interrupted.is_err_and(|error| error.to_string() == "interrupted admission"));
                let expected = match stopped {
                    Stage::Journaled => (0, 0),
                    Stage::ControlsRetained => (0, 1),
                    Stage::UserCommitted | Stage::KeysPublished => (1, 1),
                };
                assert_eq!(rows_for(&a, join.user.user), expected);
            }
            a.shutdown().await.unwrap();
            b.shutdown().await.unwrap();
            (join, prepared)
        });
        // The scheduler owns its App until the runtime ends, including the app database lock.
        drop(runtime);
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let a = source.open(true).await;
            let first = a.execute(accept(&join)).await.unwrap();
            let retry = a.execute(accept(&join)).await.unwrap();
            assert!(first["welcome"] == retry["welcome"]);
            assert!(first["welcome"].as_str() == prepared.as_deref());
            let entries = a.host().unwrap().profile().entries().unwrap();
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| {
                        matches!(entry.open().unwrap().body, Body::Admit { join: admitted } if *admitted == join)
                    })
                    .count(),
                1
            );
            assert_eq!(rows_for(&a, join.user.user), (1, 1));
            a.shutdown().await.unwrap();
        });
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_admission_refuses_invalid_spent_replayed_expired_revoked_or_overpowered_requests() {
    let a = TestProfile::new().open(true).await;
    let b = TestProfile::new().open(false).await;
    let c = TestProfile::new().open(false).await;
    let (person, _) = UserKeys::create();
    let link = add_invite(&a, Role::Member, now_ms() + EXPIRY_MS).await;
    let join = request(&b, &link, &person, "New Member");
    let mut altered = join.clone();
    altered.user.name = "Tampered".into();
    assert_eq!(refusal(&a, &altered).await, (StatusCode::BAD_REQUEST, "invalid_join_request"));
    altered = join.clone();
    altered.workspace = WorkspaceId(Hash32::of(b"a different workspace"));
    assert_eq!(refusal(&a, &altered).await.1, "wrong_workspace");
    a.execute(accept(&join)).await.unwrap();
    let state = a.host().unwrap().profile().state().unwrap();
    let baseline: Baseline = read_meta(&a.app.store, BASELINE).unwrap().unwrap();
    let device = join.device.card.device;
    for scope in &baseline.scopes {
        let expected = if scope.place == Place::Workspace { ScopeRight::View } else { ScopeRight::Edit };
        assert_eq!(state.scope_right(&device, &v2_address(scope), scope.epoch), Some(expected));
    }
    let replay = request(&c, &link, &person, "New Member");
    let spent = request(&c, &link, &UserKeys::create().0, "Different person");
    assert_eq!(refusal(&a, &replay).await.1, "join_device_replay");
    assert_eq!(refusal(&a, &spent).await.1, "invitation_spent");

    let expired = add_invite(&a, Role::Member, now_ms().saturating_sub(1)).await;
    let expired = request(&c, &expired, &UserKeys::create().0, "Late arrival");
    assert_eq!(refusal(&a, &expired).await.1, "invitation_expired");
    let owner = add_invite(&a, Role::Owner, now_ms() + EXPIRY_MS).await;
    let owner = request(&c, &owner, &UserKeys::create().0, "Would-be owner");
    assert_eq!(refusal(&a, &owner).await, (StatusCode::FORBIDDEN, "invitation_role_forbidden"));

    {
        let _work = a.work.lock().await;
        let host = a.host().unwrap();
        let profile = host.profile();
        let state = profile.state().unwrap();
        host.enrollment()
            .retain_controls(&signed_body(profile, &state, Body::Remove { user: person.id(), cuts: vec![] }))
            .unwrap();
    }
    assert_eq!(refusal(&a, &join).await.1, "invitation_revoked");
    assert_eq!(rows_for(&a, join.user.user), (1, 1));
    for shell in [&a, &b, &c] {
        shell.shutdown().await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_admitted_profile_refuses_writes_after_receiving_a_signed_removal() {
    let a = TestProfile::new().open(true).await;
    let b = TestProfile::new().open(false).await;
    let invitation = a.execute(Action::Invite).await.unwrap();
    let request = b
        .execute(Action::Accept {
            invitation: Some(invitation["invitation"].as_str().unwrap().to_owned()),
            person_name: Some("New Member".into()),
            device_name: Some("Replica".into()),
            request: None,
            welcome: None,
        })
        .await
        .unwrap();
    let join: Join = decode(request["request"].as_str().unwrap()).unwrap();
    let welcome = a.execute(accept(&join)).await.unwrap();
    b.execute(Action::Accept {
        invitation: None,
        person_name: None,
        device_name: None,
        request: None,
        welcome: Some(welcome["welcome"].as_str().unwrap().to_owned()),
    })
    .await
    .unwrap();
    let address = b.status().address.unwrap();
    a.execute(Action::Peer { address }).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut status = b.subscribe();
        status.wait_for(|value| value.state == SyncState::UpToDate).await.unwrap();
    })
    .await
    .unwrap_or_else(|error| {
        panic!("replica did not catch up: {error}; source={}; replica={}", json!(a.status()), json!(b.status()))
    });

    // The existing transport refuses removed peers before serving control history. Exercise the
    // receiver with signed records directly and leave the shared removal RPC guard in place.
    let removal = {
        let profile = a.host().unwrap().profile();
        let state = profile.state().unwrap();
        signed_body(profile, &state, Body::Remove { user: join.user.user, cuts: vec![] })
    };
    {
        let _work = b.work.lock().await;
        b.host().unwrap().enrollment().retain_controls(&removal).unwrap();
    }
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut status = b.subscribe();
        status.wait_for(|value| value.state == SyncState::Removed).await.unwrap();
    })
    .await
    .unwrap();
    use axum::{
        body::{to_bytes, Body as HttpBody},
        http::Request,
        middleware,
    };
    use tower::ServiceExt;

    let guarded = crate::router(b.app.clone()).layer(middleware::from_fn_with_state(b.clone(), super::super::guard));
    let response = guarded
        .oneshot(
            Request::post("/api/rpc")
                .header("authorization", format!("Bearer {}", b.app.token))
                .header("content-type", "application/json")
                .body(HttpBody::from(
                    json!({"calls":[{"kind":"mutation","path":"users:rename","args":{"name":"Too late"}}]}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "sync_profile_unavailable");
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_readmitting_the_same_person_uses_the_same_app_member_without_reviving_grants() {
    let a = TestProfile::new().open_fixture(true, false).await;
    let b = TestProfile::new().open(false).await;
    let c = TestProfile::new().open(false).await;
    let (person, _) = UserKeys::create();
    let invite = add_invite(&a, Role::Member, now_ms() + EXPIRY_MS).await;
    let joined = request(&b, &invite, &person, "Returning");
    a.execute(accept(&joined)).await.unwrap();
    let state = a.host().unwrap().profile().state().unwrap();
    let user = &state.controls.bindings[&person.id()];
    let workspace = a.status().workspace_id.unwrap();
    let (member, grant) = a
        .app
        .store
        .write(|w| {
            let row = w.first(Table::Members, &[("workspaceId", json!(workspace)), ("userId", json!(user))])?.unwrap();
            let member = row["_id"].as_str().unwrap().to_owned();
            let grant = w.insert(Table::McpGrants, fields(json!({"userId":user,"memberId":member})))?;
            Ok((member, grant))
        })
        .unwrap();
    let removed = crate::sync_host::dispatch_rpc(
        a.app.clone(),
        a.app.identity.clone(),
        json!({
            "calls":[{"kind":"mutation","path":"members:remove","args":{"memberId":member}}]
        }),
    )
    .await;
    assert_eq!(removed["results"][0]["status"], "success", "{removed}");
    let revoked = a.app.store.read(|r| r.get(Table::McpGrants, &grant)).unwrap().unwrap();
    assert!(revoked["revokedAt"].is_number());

    let invite = add_invite(&a, Role::Member, now_ms() + EXPIRY_MS).await;
    let rejoining = request(&c, &invite, &person, "Returning");
    a.execute(accept(&rejoining)).await.unwrap();
    let state = a.host().unwrap().profile().state().unwrap();
    assert!(state.live_device(&joined.device.card.device).is_none());
    assert!(state.live_device(&rejoining.device.card.device).is_some());
    assert_eq!(&state.controls.bindings[&person.id()], user);
    a.app
        .store
        .read(|r| {
            assert!(r.get(Table::Members, &member)?.unwrap().get("removed").is_none_or(Value::is_null));
            assert_eq!(r.get(Table::McpGrants, &grant)?.unwrap(), revoked);
            Ok(())
        })
        .unwrap();
    for shell in [&a, &b, &c] {
        shell.shutdown().await.unwrap();
    }
}
