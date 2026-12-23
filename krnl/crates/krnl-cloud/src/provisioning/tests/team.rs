use axum::body::to_bytes;
use axum::extract::{Request, State as AxumState};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde_json::Value;

use super::*;

const ORG: &str = "org_123";

#[derive(Default)]
struct WorkosState {
    org: Option<Value>,
    org_posts: usize,
    org_creates: usize,
    org_deletes: usize,
    delay_org_delete: bool,
    org_key: Option<String>,
    expire_org_key: bool,
    membership: Option<Value>,
    membership_posts: usize,
    unavailable: bool,
}

pub(crate) struct WorkosDouble {
    state: Arc<Mutex<WorkosState>>,
    task: tokio::task::JoinHandle<()>,
    address: std::net::SocketAddr,
}

impl WorkosDouble {
    pub(crate) fn attach(f: &mut Fixture, export_router: Option<axum::Router>) {
        f.worker.core = Box::new(CoreDouble {
            upgrade: None,
            fail_backup: false,
            cloud: f.cloud.clone(),
            escrow: f.escrow.clone(),
            workspace: WORKSPACE,
            workos_org: Some(ORG),
            export_router,
        });
    }

    pub(crate) async fn start(f: &mut Fixture) -> Self {
        f.sql(|conn| {
            conn.execute("UPDATE workspaces SET plan = 'team', seats = 2", [])?;
            Ok(())
        });
        Self::attach(f, None);
        let state = Arc::new(Mutex::new(WorkosState::default()));
        let router = Router::new().fallback(workos_request).with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        f.worker.workos = workos::Client::loopback(address);
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self { state, task, address }
    }

    pub(crate) fn remove_owner(&self) {
        assert!(self.state.lock().unwrap().membership.take().is_some());
    }
}

impl Drop for WorkosDouble {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn workos_request(AxumState(state): AxumState<Arc<Mutex<WorkosState>>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    assert_eq!(parts.headers[header::AUTHORIZATION], "Bearer test-workos-key");
    let key = parts.headers.get("idempotency-key").map(|v| v.to_str().unwrap());
    let body = to_bytes(body, 4096).await.unwrap();
    let mut state = state.lock().unwrap();
    if state.unavailable {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    match (&parts.method, parts.uri.path()) {
        (&Method::POST, "/organizations") => {
            state.org_posts += 1;
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"name": "Hello", "external_id": WORKSPACE.to_string()})
            );
            assert_eq!(key, Some(format!("krnl-cloud-org-{WORKSPACE}").as_str()));
            if let Some(org) = &state.org {
                if !state.expire_org_key && state.org_key.as_deref() == key {
                    return Json(org.clone()).into_response();
                }
                return StatusCode::CONFLICT.into_response();
            }
            state.org_key = key.map(str::to_owned);
            let org = json!({"id": ORG, "external_id": WORKSPACE.to_string()});
            state.org_creates += 1;
            state.org = Some(org.clone());
            (StatusCode::CREATED, Json(org)).into_response()
        }
        (&Method::GET, path)
            if path == format!("/organizations/external_id/{WORKSPACE}") || path == format!("/organizations/{ORG}") =>
        {
            match &state.org {
                Some(org) => Json(org.clone()).into_response(),
                None => StatusCode::NOT_FOUND.into_response(),
            }
        }
        (&Method::DELETE, path) if path == format!("/organizations/{ORG}") => {
            state.org_deletes += 1;
            if !state.delay_org_delete {
                state.org = None;
            }
            StatusCode::NO_CONTENT.into_response()
        }
        (&Method::GET, "/user_management/organization_memberships") => {
            let query: std::collections::HashMap<_, _> =
                url::form_urlencoded::parse(parts.uri.query().unwrap().as_bytes()).collect();
            assert_eq!(query["organization_id"], ORG);
            assert_eq!(query["user_id"], "user_owner");
            let statuses = query.get("statuses").map_or("active", |value| value.as_ref());
            let members: Vec<_> = state
                .membership
                .iter()
                .filter(|member| statuses.split(',').any(|status| member["status"] == status))
                .collect();
            Json(json!({"data": members, "list_metadata": {"after": null, "before": null}})).into_response()
        }
        (&Method::POST, "/user_management/organization_memberships") => {
            state.membership_posts += 1;
            let payload: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                payload,
                json!({
                    "organization_id": ORG, "user_id": "user_owner", "role_slug": "admin"
                })
            );
            assert!(state.org.is_some());
            if state.membership.as_ref().is_some_and(|membership| membership["status"] != "inactive") {
                return StatusCode::CONFLICT.into_response();
            }
            let membership = json!({
                "id": "om_123", "organization_id": ORG, "user_id": "user_owner",
                "status": "active", "role": {"slug": payload["role_slug"]},
            });
            state.membership = Some(membership.clone());
            (StatusCode::CREATED, Json(membership)).into_response()
        }
        _ => panic!("unexpected WorkOS request {} {}", parts.method, parts.uri),
    }
}

fn claim_step(f: &Fixture, expected: Step) -> (Lease, State) {
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
        panic!("expected runnable step");
    };
    assert_eq!(state.step, expected);
    (lease, state)
}

fn restart(f: &mut Fixture, workos: &WorkosDouble) {
    f.now += 91;
    f.db = ControlDb::open(&f.path, &[7; 32]).unwrap();
    f.worker.workos = crate::providers::workos::Client::loopback(workos.address);
}

#[tokio::test]
async fn team_provisions_after_replaying_organisation_and_owner_checkpoints() {
    let mut f = Fixture::new(Escrow::default(), false);
    let workos = WorkosDouble::start(&mut f).await;
    let (_, step) = claim_step(&f, Step::WorkosOrganisation);
    let id = f.worker.workos.create_organisation(WORKSPACE, &step.display_name).await.unwrap();
    assert_eq!(id, ORG);
    // Simulate an exit after the reply and before the binding commit.
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces"), None);
    restart(&mut f, &workos);

    let (lease, step) = claim_step(&f, Step::WorkosOrganisation);
    f.worker.advance(&lease, &step).await.unwrap();
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));
    assert_eq!(f.step(), Some(Step::WorkosOrganisation));
    // Simulate an exit between the binding commit and the step checkpoint.
    drop(lease);
    restart(&mut f, &workos);
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::WorkosOwner));
    {
        let state = workos.state.lock().unwrap();
        assert_eq!(state.org_creates, 1);
        assert_eq!(state.org_posts, 2);
        assert_eq!(state.membership_posts, 0);
    }

    let (lease, step) = claim_step(&f, Step::WorkosOwner);
    f.worker.advance(&lease, &step).await.unwrap();
    assert_eq!(f.cloud.creates(Resource::App), 0);
    drop(lease);
    restart(&mut f, &workos);
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::App));
    {
        let state = workos.state.lock().unwrap();
        assert_eq!(state.membership_posts, 1);
        assert_eq!(state.membership.as_ref().unwrap()["role"]["slug"], "admin");
    }
    f.run_to(Step::Complete).await;
    f.assert_once();
    assert_eq!(f.status()["status"], "ready");
    assert!(f.route().is_some());
}

#[tokio::test]
async fn team_recovers_the_unrecorded_organisation_after_workos_forgets_the_key() {
    let mut f = Fixture::new(Escrow::default(), false);
    let workos = WorkosDouble::start(&mut f).await;
    f.worker.workos.create_organisation(WORKSPACE, "Hello").await.unwrap();
    workos.state.lock().unwrap().expire_org_key = true;
    assert!(f.tick().await);
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));
    let state = workos.state.lock().unwrap();
    assert_eq!(state.org_creates, 1);
    assert_eq!(state.org_posts, 2);
}

#[tokio::test]
async fn team_reviews_a_missing_or_mismatched_recorded_organisation() {
    for (org, reason) in [
        (None, "recorded WorkOS organisation is missing"),
        (Some(json!({"id": ORG, "external_id": Uuid::nil()})), "WorkOS organisation does not match the workspace"),
        (Some(json!({"id": "org_456", "external_id": WORKSPACE})), "WorkOS organisation does not match the workspace"),
    ] {
        let mut f = Fixture::new(Escrow::default(), false);
        let workos = WorkosDouble::start(&mut f).await;
        assert!(f.tick().await);
        assert_eq!(f.step(), Some(Step::WorkosOwner));
        workos.state.lock().unwrap().org = org;
        assert!(f.tick().await);
        assert_eq!(f.status()["status"], "needs_attention");
        assert_eq!(f.text("SELECT provision_review FROM resources").as_deref(), Some(reason));
        assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));
        assert_eq!(workos.state.lock().unwrap().org_posts, 1);
        assert_eq!(workos.state.lock().unwrap().membership_posts, 0);
        assert_eq!(f.cloud.creates(Resource::App), 0);
        assert!(!f.tick().await);
    }
}

#[tokio::test]
async fn retries_never_create_over_a_non_admin_or_non_active_owner_membership() {
    for (status, role) in [("inactive", "admin"), ("pending", "admin"), ("active", "member")] {
        let mut f = Fixture::new(Escrow::default(), false);
        let workos = WorkosDouble::start(&mut f).await;
        f.run_to(Step::WorkosOwner).await;
        workos.state.lock().unwrap().membership = Some(json!({
            "organization_id": ORG, "user_id": "user_owner", "status": status, "role": {"slug": role}
        }));
        assert!(f.tick().await);
        assert_eq!(f.status()["status"], "needs_attention");
        assert_eq!(workos.state.lock().unwrap().membership_posts, 0);
        assert_eq!(f.cloud.creates(Resource::App), 0);
    }
}

#[tokio::test]
async fn opening_a_team_rechecks_its_organisation_and_active_admin() {
    for change in ["deleted org", "different external id", "deleted membership", "inactive owner", "different role"] {
        let mut f = Fixture::new(Escrow::default(), false);
        let workos = WorkosDouble::start(&mut f).await;
        f.run_to(Step::Open).await;
        {
            let mut state = workos.state.lock().unwrap();
            match change {
                "deleted org" => state.org = None,
                "different external id" => state.org.as_mut().unwrap()["external_id"] = json!(Uuid::nil()),
                "deleted membership" => state.membership = None,
                "inactive owner" => state.membership.as_mut().unwrap()["status"] = json!("inactive"),
                "different role" => state.membership.as_mut().unwrap()["role"]["slug"] = json!("member"),
                _ => unreachable!(),
            }
        }
        assert!(f.tick().await);
        assert_eq!(f.status()["status"], "needs_attention", "{change}");
        assert!(f.route().is_none());
        assert_eq!(workos.state.lock().unwrap().membership_posts, 1);
    }
}

#[tokio::test]
async fn a_transient_workos_failure_while_opening_is_retryable() {
    let mut f = Fixture::new(Escrow::default(), false);
    let workos = WorkosDouble::start(&mut f).await;
    f.run_to(Step::Open).await;
    workos.state.lock().unwrap().unavailable = true;
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::Open));
    assert!(f.route().is_none());
    assert!(f.text("SELECT provision_review FROM resources").is_none());
    workos.state.lock().unwrap().unavailable = false;
    f.now += 91;
    f.run_to(Step::Complete).await;
    assert_eq!(f.status()["status"], "ready");
}

#[test]
fn migration_requeues_previously_blocked_teams_and_protects_the_binding() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let old = krnl_store::open_encrypted_connection(&path, &[7; 32]).unwrap();
    for sql in [
        include_str!("../../../migrations/001-control.sql"),
        include_str!("../../../migrations/002-workos-session.sql"),
        include_str!("../../../migrations/003-workspace-invites.sql"),
        include_str!("../../../migrations/004-workspace-attempt-quota.sql"),
        include_str!("../../../migrations/005-resources.sql"),
        include_str!("../../../migrations/006-billing.sql"),
        include_str!("../../../migrations/007-billing-review.sql"),
        include_str!("../../../migrations/008-provisioning.sql"),
        include_str!("../../../migrations/009-email-outbox.sql"),
    ] {
        old.execute_batch(sql).unwrap();
    }
    old.pragma_update(None, "application_id", 0x4b434c44).unwrap();
    old.pragma_update(None, "user_version", 8).unwrap();
    old.execute_batch(
        "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'user_owner', 1);
         INSERT INTO billing_installation VALUES (1, 'test');
         INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
             billing_state, access_state, observed_state, generation, created_at)
         VALUES ('team-one', 'team-one', 'owner', 'Team One', 'team', 2, 'sin', 'trialing', 'active', 'unprovisioned', 1, 1),
                ('team-two', 'team-two', 'owner', 'Team Two', 'team', 2, 'sin', 'trialing', 'active', 'unprovisioned', 1, 1),
                ('solo-one', 'solo-one', 'owner', 'Solo One', 'solo', 1, 'sin', 'trialing', 'active', 'unprovisioned', 1, 1);
         INSERT INTO resources (workspace_id, provision_step, provision_generation, provision_review)
         VALUES ('team-one', 'app', 1, 'workspace has no WorkOS organisation binding'),
                ('team-two', 'app', 1, 'unrelated provider conflict'),
                ('solo-one', 'app', 1, NULL);",
    ).unwrap();
    drop(old);
    let db = ControlDb::open(&path, &[7; 32]).unwrap();
    db.with_connection(|conn| {
        let at = crate::now();
        let job = queue::claim(conn, "test", at, true)?.unwrap();
        assert_eq!(job.reference, "team-one");
        assert!(queue::claim(conn, "test", at, true)?.is_none());
        for (id, step, review) in [
            ("team-one", "workos_organisation", None),
            ("team-two", "app", Some("unrelated provider conflict")),
            ("solo-one", "app", None),
        ] {
            let (actual_step, actual_review): (String, Option<String>) = conn.query_row(
                "SELECT provision_step, provision_review FROM resources WHERE workspace_id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(actual_step, step);
            assert_eq!(actual_review.as_deref(), review);
        }
        conn.execute("UPDATE workspaces SET workos_org_id = ?1 WHERE id = 'team-one'", [ORG])?;
        for (id, org) in
            [("team-two", Some(ORG)), ("team-one", Some("org_456")), ("team-one", None), ("solo-one", Some("org_solo"))]
        {
            assert!(conn.execute("UPDATE workspaces SET workos_org_id = ?2 WHERE id = ?1", params![id, org]).is_err());
        }
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn deletion_verifies_the_workos_organisation_binding_and_waits_for_absence() {
    let mut f = Fixture::new(Escrow::default(), false);
    let workos = WorkosDouble::start(&mut f).await;
    assert!(f.tick().await);
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));
    workos.state.lock().unwrap().org.as_mut().unwrap()["external_id"] = json!(Uuid::nil());
    expire_for_removal(&f);
    finish_removal(&f).await;
    assert_eq!(workos.state.lock().unwrap().org_deletes, 0);
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));
    assert!(f.text("SELECT CAST(workos_deleted_at AS TEXT) FROM deletion_journal").is_none());

    {
        let mut state = workos.state.lock().unwrap();
        state.org.as_mut().unwrap()["external_id"] = json!(WORKSPACE);
        state.delay_org_delete = true;
    }
    f.now += 15;
    finish_removal(&f).await;
    assert_eq!(workos.state.lock().unwrap().org_deletes, 1);
    assert!(f.text("SELECT CAST(completed_at AS TEXT) FROM deletion_journal").is_none());
    assert_eq!(f.text("SELECT workos_org_id FROM workspaces").as_deref(), Some(ORG));

    workos.state.lock().unwrap().delay_org_delete = false;
    f.now += 30;
    finish_removal(&f).await;
    assert!(workos.state.lock().unwrap().org.is_none());
    assert!(f.text("SELECT CAST(workos_deleted_at AS TEXT) FROM deletion_journal").is_some());
    assert!(f.text("SELECT CAST(completed_at AS TEXT) FROM deletion_journal").is_some());
    assert!(f.text("SELECT workos_org_id FROM workspaces").is_none());
}
