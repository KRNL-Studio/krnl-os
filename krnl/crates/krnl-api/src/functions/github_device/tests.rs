use krnl_store::test_support::{test_dir, TempDir};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};

use axum::body::Body;
use axum::extract::Request as HttpRequest;
use krnl_store::Store;
use tower::ServiceExt;

use super::*;
use crate::functions::{find, Run};
use crate::outbound::{Failure, Response as Upstream, Routes};
use crate::Identity;

const CODE: &str = "POST https://github.com/login/device/code";
const TOKEN: &str = "POST https://github.com/login/oauth/access_token";
const ACCOUNT: &str = "GET https://api.github.com/user";
const DEVICE_CODE: &str = "secret-device-code";
const ACCESS: &str = "ghu_secret_access";
const REFRESH: &str = "ghr_secret_refresh";

#[derive(Default)]
struct Memory {
    record: Mutex<Option<String>>,
    locked: AtomicBool,
    refuse_save: AtomicBool,
}

impl Keychain for Arc<Memory> {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(GitHubKeychainError::Refused);
        }
        Ok(self.record.lock().unwrap().clone())
    }

    fn save(&self, record: &str) -> Result<(), GitHubKeychainError> {
        if self.locked.load(Ordering::SeqCst) || self.refuse_save.load(Ordering::SeqCst) {
            return Err(GitHubKeychainError::Refused);
        }
        *self.record.lock().unwrap() = Some(record.into());
        Ok(())
    }

    fn remove(&self) -> Result<(), GitHubKeychainError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(GitHubKeychainError::Refused);
        }
        *self.record.lock().unwrap() = None;
        Ok(())
    }
}

struct Fixture {
    app: Option<Arc<App>>,
    dir: TempDir,
    keychain: Arc<Memory>,
    workspace: String,
    project: String,
    /// The App's Client ID this build was given; None for a build made without it.
    client_id: Option<&'static str>,
}

const INSTALL_URL: &str = "https://github.com/apps/atlas-krnl/installations/new";

fn open_browser(url: &str) -> bool {
    matches!(url, VERIFY_URL | INSTALL_URL)
}

impl Fixture {
    fn new() -> Self {
        Self::built_with(Some("Iv23TestClient"))
    }

    fn built_with(client_id: Option<&'static str>) -> Self {
        let dir = test_dir("krnl-github-device-");
        let mut f = Self {
            app: None,
            dir,
            keychain: Arc::default(),
            workspace: String::new(),
            project: String::new(),
            client_id,
        };
        f.open();
        f.mutate("users:ensure", json!({}));
        f.workspace = f.mutate("workspaces:create", json!({ "name": "KRNL" })).as_str().unwrap().into();
        f.project = f
            .mutate("projects:create", json!({ "workspaceId": f.workspace, "name": "Atlas" }))
            .as_str()
            .unwrap()
            .into();
        f
    }

    fn open(&mut self) {
        drop(self.app.take());
        let store = Store::open_for_test(&self.dir.path().join("krnl.db"), &[31; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Rohit".into(),
            email: String::new(),
        };
        let mut app = App::new(store, identity, None);
        app.github_desktop = true;
        app.github_device = Some(Device::new(self.client_id, None, self.keychain.clone(), open_browser));
        app.outbound.set_env(&[]);
        // A fixture never falls through to the live outbound client.
        app.outbound.route(Routes::new().on("", |_| panic!("unexpected GitHub request")));
        self.app = Some(Arc::new(app));
    }

    fn app(&self) -> &Arc<App> {
        self.app.as_ref().unwrap()
    }

    fn ctx(&self) -> ActionCtx<'_> {
        ActionCtx::new(self.app(), Some(&self.app().identity))
    }

    fn mutate(&self, path: &str, args: Value) -> Value {
        let Some(Run::Mutation(call)) = find(path, "mutation") else { panic!("missing {path}") };
        self.ctx().mutation(|ctx, w| call(ctx, w, args)).unwrap()
    }

    fn action(&self, path: &str, args: Value) -> AppResult<Value> {
        let Some(Run::Action(call)) = find(path, "action") else { panic!("missing {path}") };
        call(&self.ctx(), args)
    }

    fn device(&self) -> &Device {
        self.app().github_device.as_ref().unwrap()
    }

    fn cmd(&self, cmd: Command) -> AppResult<Value> {
        let ctx = self.ctx();
        self.device().command(&ctx, target(&ctx, &self.project)?, cmd)
    }

    fn flow_id(&self) -> String {
        let waiting = self.cmd(Command::Start).unwrap();
        assert_eq!(waiting["state"], "waiting");
        waiting["flowId"].as_str().unwrap().into()
    }

    fn poll(&self, id: &str) -> Value {
        self.cmd(Command::Poll { id: id.into() }).unwrap()
    }

    fn due(&self) {
        let mut state = self.device().flow.lock().unwrap();
        let Step::Waiting(code) = &mut state.as_mut().unwrap().step else { panic!("no code") };
        code.next_poll = Instant::now();
    }

    fn connect(&self) {
        self.app().outbound.route(successful(47));
        let id = self.flow_id();
        self.due();
        assert_eq!(self.poll(&id)["state"], "confirm");
        assert_eq!(self.cmd(Command::Confirm { id }).unwrap()["state"], "connected");
    }

    fn needs_refresh(&self) {
        let mut record = self.device().record().unwrap().unwrap();
        record.pair().unwrap().access_until = now() - 1;
        self.device().save(&record).unwrap();
    }
}

fn code() -> Value {
    json!({
        "device_code": DEVICE_CODE, "user_code": "AB12-CD34", "verification_uri": VERIFY_URL,
        "expires_in": 900, "interval": 5,
    })
}

fn pair(access: &str, refresh: &str) -> Value {
    json!({
        "access_token": access, "expires_in": 28_800, "refresh_token": refresh,
        "refresh_token_expires_in": 15_897_600, "token_type": "bearer",
    })
}

fn successful(account_id: u64) -> Routes {
    Routes::new()
        .json(CODE, code())
        .json(TOKEN, pair(ACCESS, REFRESH))
        .json(ACCOUNT, json!({ "id": account_id, "login": "user-name" }))
}

fn error_code(error: AppError) -> &'static str {
    let AppError::App { code, .. } = error else { panic!("{error}") };
    code
}

#[test]
fn pending_slowdown_transient_retry_and_expiry_obey_the_deadline() {
    let f = Fixture::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let attempts = calls.clone();
    let routes = f.app().outbound.route(Routes::new().json(CODE, code()).on(TOKEN, move |_| {
        let reply = match attempts.fetch_add(1, Ordering::SeqCst) {
            0 => json!({ "error": "authorization_pending" }),
            1 => json!({ "error": "slow_down", "interval": 13 }),
            2 => return Err(Failure::Timeout),
            _ => panic!("polled past the deadline"),
        };
        Ok(Upstream::of_json(200, &reply))
    }));
    let id = f.flow_id();
    assert_eq!(f.flow_id(), id);
    assert_eq!(f.poll(&id)["state"], "waiting");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.cmd(Command::Open { id: id.clone() }).unwrap()["verificationUri"], VERIFY_URL);
    for (i, secs) in [5, 13, 26].into_iter().enumerate() {
        f.due();
        assert_eq!(f.poll(&id)["state"], "waiting");
        assert_eq!(f.poll(&id)["state"], "waiting");
        assert_eq!(calls.load(Ordering::SeqCst), i + 1);
        let mut state = f.device().flow.lock().unwrap();
        let Step::Waiting(wait) = &mut state.as_mut().unwrap().step else { panic!("no code") };
        assert_eq!(wait.interval.as_secs(), secs);
        if i == 2 {
            wait.deadline = Deadline::after(Duration::ZERO);
        }
    }
    assert_eq!(f.poll(&id)["code"], "github_device_expired");
    assert!(routes.seen()[0].text().contains("scope=offline_access"));
    assert!(routes.seen().iter().all(|req| !req.text().contains("client_secret")));
}

#[test]
fn denial_disabled_malformed_destination_and_terminal_errors_stop() {
    for (reply, expected) in [
        (json!({ "error": "access_denied" }), "github_device_denied"),
        (json!({ "error": "device_flow_disabled" }), "github_device_disabled"),
        (json!({ "error": "expired_token" }), "github_device_expired"),
        (json!({ "error": "incorrect_device_code" }), "github_device_failed"),
    ] {
        let f = Fixture::new();
        let routes = f.app().outbound.route(Routes::new().json(CODE, code()).json(TOKEN, reply));
        let id = f.flow_id();
        f.due();
        assert_eq!(f.poll(&id)["code"], expected);
        assert_eq!(f.poll(&id)["code"], expected);
        assert_eq!(routes.keys(), [CODE, TOKEN]);
    }
    let f = Fixture::new();
    f.app().outbound.route(Routes::new().json(CODE, json!({ "error": "device_flow_disabled" })));
    assert_eq!(f.cmd(Command::Start).unwrap()["code"], "github_device_disabled");
    for uri in ["https://github.com.evil.example/login/device", "https://github.com/login/device?code=example"] {
        let mut unverified = code();
        unverified["verification_uri"] = json!(uri);
        f.app().outbound.route(Routes::new().json(CODE, unverified));
        assert_eq!(f.cmd(Command::Start).unwrap()["code"], "github_device_failed");
    }
}

#[test]
fn cancellation_discards_late_success_and_stale_commands_cannot_cancel_a_new_flow() {
    let f = Fixture::new();
    let (sent, started) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let wait = Mutex::new(wait);
    let routes = f.app().outbound.route(
        Routes::new()
            .json(CODE, code())
            .on(TOKEN, move |_| {
                sent.send(()).unwrap();
                wait.lock().unwrap().recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(Upstream::of_json(200, &pair(ACCESS, REFRESH)))
            })
            .json(ACCOUNT, json!({ "id": 47, "login": "user-name" })),
    );
    let first = f.flow_id();
    f.due();
    std::thread::scope(|threads| {
        let pending = threads.spawn(|| f.poll(&first));
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(f.cmd(Command::Cancel { id: first.clone() }).unwrap()["state"], "disconnected");
        let second = f.flow_id();
        assert_ne!(first, second);
        f.cmd(Command::Cancel { id: first.clone() }).unwrap();
        resume.send(()).unwrap();
        assert_eq!(pending.join().unwrap()["state"], "cancelled");
        assert_eq!(f.cmd(Command::Status).unwrap()["flowId"], second);
    });
    assert!(f.device().record().unwrap().is_none());
    assert_eq!(routes.keys(), [CODE, TOKEN, CODE]);
}

#[test]
fn verifies_and_confirms_an_account_explicitly_and_refuses_wrong_account() {
    let f = Fixture::new();
    f.app().outbound.route(successful(47));
    let id = f.flow_id();
    f.due();
    assert_eq!(f.poll(&id), json!({ "state": "confirm", "flowId": id, "login": "user-name" }));
    assert!(f.device().record().unwrap().is_none());
    assert_eq!(f.cmd(Command::Confirm { id }).unwrap()["state"], "connected");
    f.app().outbound.route(successful(99));
    let id = f.flow_id();
    f.due();
    f.poll(&id);
    assert_eq!(f.cmd(Command::Confirm { id }).unwrap()["code"], "github_wrong_account");
    assert_eq!(f.device().record().unwrap().unwrap().account.id, 47);
}

#[test]
fn refused_keychain_never_reports_connection_and_can_retry_after_unlock() {
    let f = Fixture::new();
    f.app().outbound.route(successful(47));
    let id = f.flow_id();
    f.due();
    f.poll(&id);
    f.keychain.locked.store(true, Ordering::SeqCst);
    assert_eq!(error_code(f.cmd(Command::Confirm { id: id.clone() }).unwrap_err()), "github_keychain_locked");
    f.keychain.locked.store(false, Ordering::SeqCst);
    f.keychain.refuse_save.store(true, Ordering::SeqCst);
    assert_eq!(error_code(f.cmd(Command::Confirm { id: id.clone() }).unwrap_err()), "github_keychain_locked");
    assert!(f.keychain.record.lock().unwrap().is_none());
    f.keychain.refuse_save.store(false, Ordering::SeqCst);
    assert_eq!(f.cmd(Command::Confirm { id }).unwrap()["state"], "connected");
}

#[test]
fn restart_reopens_only_the_confirmed_pair_and_disconnect_removes_it() {
    let mut f = Fixture::new();
    f.connect();
    f.app().outbound.route(successful(47));
    let _ = f.flow_id();
    f.open();
    assert_eq!(
        f.cmd(Command::Status).unwrap(),
        json!({ "state": "connected", "login": "user-name", "via": "app", "appSignIn": true, "appInstall": true })
    );
    f.device()
        .with_credential(&f.ctx(), &f.project, |credential, _| {
            assert_eq!((credential.token, credential.kind), (ACCESS, Kind::App));
            Ok(())
        })
        .unwrap();
    assert_eq!(f.cmd(Command::Disconnect).unwrap()["state"], "disconnected");
    f.open();
    assert_eq!(f.cmd(Command::Status).unwrap()["state"], "disconnected");
}

#[test]
fn rotates_pair_once_and_disconnect_wins_over_an_in_flight_refresh() {
    let f = Fixture::new();
    f.connect();
    f.needs_refresh();
    let (sent, started) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let wait = Mutex::new(wait);
    let routes = f.app().outbound.route(
        Routes::new()
            .on(TOKEN, move |request| {
                assert_eq!(
                    request.text(),
                    format!("client_id=Iv23TestClient&grant_type=refresh_token&refresh_token={REFRESH}")
                );
                sent.send(()).unwrap();
                wait.lock().unwrap().recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(Upstream::of_json(200, &pair("ghu_rotated", "ghr_rotated")))
            })
            .json(ACCOUNT, json!({ "id": 47, "login": "renamed" })),
    );
    std::thread::scope(|threads| {
        let rotate = threads.spawn(|| {
            f.device().with_credential(&f.ctx(), &f.project, |credential, _| {
                assert_eq!(credential.token, "ghu_rotated");
                let mut record = f.device().record()?.unwrap();
                let saved = record.pair().unwrap();
                assert_eq!((saved.access.as_str(), saved.refresh.as_str()), ("ghu_rotated", "ghr_rotated"));
                Ok(())
            })
        });
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(f.device().record().unwrap().unwrap().pair().is_none());
        let disconnect = threads.spawn(|| f.cmd(Command::Disconnect));
        resume.send(()).unwrap();
        rotate.join().unwrap().unwrap();
        assert_eq!(disconnect.join().unwrap().unwrap()["state"], "disconnected");
    });
    assert_eq!(routes.keys(), [TOKEN, ACCOUNT]);
    assert!(f.device().record().unwrap().is_none());
}

#[test]
fn ambiguous_revoked_expired_and_wrong_owner_refresh_require_reauthorization() {
    let mut f = Fixture::new();
    for wrong_owner in [false, true] {
        f.connect();
        f.needs_refresh();
        let routes = f.app().outbound.route(if wrong_owner {
            Routes::new()
                .json(TOKEN, pair("ghu_rotated", "ghr_rotated"))
                .json(ACCOUNT, json!({ "id": 99, "login": "other-user" }))
        } else {
            Routes::new().on(TOKEN, |_| Err(Failure::Timeout))
        });
        let use_token = || f.device().with_credential::<()>(&f.ctx(), &f.project, |_, _| panic!("used a stale token"));
        assert_eq!(error_code(use_token().unwrap_err()), "github_reconnect");
        assert_eq!(error_code(use_token().unwrap_err()), "github_reconnect");
        assert_eq!(routes.keys().iter().filter(|key| *key == TOKEN).count(), 1);
        f.open();
        assert_eq!(f.cmd(Command::Status).unwrap()["state"], "reconnect");
    }

    f.connect();
    let revoked = f.device().with_credential(&f.ctx(), &f.project, |_, _| Err::<(), _>(reconnect()));
    assert_eq!(error_code(revoked.unwrap_err()), "github_reconnect");
    assert!(f.device().record().unwrap().unwrap().pair().is_none());

    f.connect();
    let mut record = f.device().record().unwrap().unwrap();
    record.pair().unwrap().refresh_until = now() - 1;
    f.device().save(&record).unwrap();
    let routes = f.app().outbound.route(Routes::new());
    let refused = f.device().with_credential(&f.ctx(), &f.project, |_, _| Ok(()));
    assert_eq!(error_code(refused.unwrap_err()), "github_reconnect");
    assert!(routes.keys().is_empty());
}

#[tokio::test]
async fn loopback_route_requires_launch_token_and_redacts_github_details() {
    let mut f = Fixture::new();
    f.app().port.set(9999).unwrap();
    let http = |app: Arc<App>, launch: Option<String>, body: Value| async move {
        let mut req = HttpRequest::builder().method("POST").uri(PATH).header("host", "127.0.0.1:9999");
        if let Some(launch) = launch {
            req = req.header("authorization", format!("Bearer {launch}"));
        }
        let response = crate::router(app).oneshot(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice::<Value>(&body).unwrap())
    };
    let input = json!({ "projectId": f.project, "command": { "operation": "start" } });
    assert_eq!(http(f.app().clone(), None, input.clone()).await.0, StatusCode::UNAUTHORIZED);
    f.app().outbound.route(successful(47));
    let (status, body) = http(f.app().clone(), Some(f.app().token.clone()), input.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["userCode"], "AB12-CD34");
    assert_eq!(body["verificationUri"], VERIFY_URL);
    assert!(!body.to_string().contains(DEVICE_CODE));
    let id = body["flowId"].as_str().unwrap();
    f.due();
    let (reply, log) = crate::rpc::logged(|| f.poll(id));
    assert_eq!(reply["state"], "confirm");
    for secret in [DEVICE_CODE, ACCESS, REFRESH] {
        assert!(!reply.to_string().contains(secret));
        assert!(!log.contains(secret));
    }
    let id = id.to_owned();
    f.cmd(Command::Cancel { id }).unwrap();
    f.app().outbound.route(Routes::new().json(
        CODE,
        json!({
            "error": "unknown_code", "error_description": [DEVICE_CODE, ACCESS, REFRESH],
        }),
    ));
    let (_, body) = http(f.app().clone(), Some(f.app().token.clone()), input.clone()).await;
    assert_eq!(body["code"], "github_device_failed");
    for secret in [DEVICE_CODE, ACCESS, REFRESH] {
        assert!(!body.to_string().contains(secret));
    }
    Arc::get_mut(f.app.as_mut().unwrap()).unwrap().github_device = None;
    assert_eq!(http(f.app().clone(), Some(f.app().token.clone()), input).await.0, StatusCode::NOT_FOUND);
}

const INSTALLATIONS: &str = "GET https://api.github.com/user/installations?per_page=100&page=";
const REPOS_77: &str = "GET https://api.github.com/user/installations/77/repositories?per_page=100&page=";
const REPOS_78: &str = "GET https://api.github.com/user/installations/78/repositories?per_page=100&page=";
const PULLS: &str = "GET https://api.github.com/repos/krnl/atlas/pulls?";
const ISSUES: &str = "GET https://api.github.com/repos/krnl/atlas/issues?";

impl Fixture {
    fn link(&self, id: u32, repo: u32) -> AppResult<Value> {
        self.action("github:linkRepo", json!({ "projectId": self.project, "installationId": id, "repoId": repo }))
    }

    fn available(&self, project: &str) -> AppResult<Value> {
        self.action("github:availableRepos", json!({ "projectId": project }))
    }

    fn read_row(&self, table: krnl_core::Table, fields: &[(&str, Value)]) -> Option<krnl_store::Doc> {
        self.app().store.read(|r| r.first(table, fields)).unwrap()
    }
}

fn installed(id: u32) -> Value {
    json!({ "id": id, "account": { "login": "krnl", "type": "Organization" } })
}

fn repo(id: u32, name: &str) -> Value {
    json!({ "id": id, "full_name": name, "default_branch": "main", "private": true })
}

fn repository_routes() -> Routes {
    Routes::new()
        .json(INSTALLATIONS, json!({ "total_count": 1, "installations": [installed(77)] }))
        .json(REPOS_77, json!({ "total_count": 1, "repositories": [repo(501, "krnl/atlas")] }))
}

fn issue() -> Value {
    json!({
        "number": 31, "title": "An issue to import", "body": "Steps", "labels": ["bug"],
        "html_url": "https://github.com/krnl/atlas/issues/31", "user": { "login": "octocat" },
        "created_at": "2026-11-20T00:00:00Z"
    })
}

#[test]
fn lists_pages_of_installations_and_repositories_using_only_the_user_token() {
    let f = Fixture::new();
    f.connect();
    let routes = f.app().outbound.route(
        Routes::new()
            .json(&format!("{INSTALLATIONS}1"), json!({ "total_count": 2, "installations": [installed(77)] }))
            .json(&format!("{INSTALLATIONS}2"), json!({ "total_count": 2, "installations": [installed(78)] }))
            .json(&format!("{REPOS_77}1"), json!({ "total_count": 2, "repositories": [repo(501, "krnl/atlas")] }))
            .json(&format!("{REPOS_77}2"), json!({ "total_count": 2, "repositories": [repo(502, "krnl/board")] }))
            .json(&format!("{REPOS_78}1"), json!({ "total_count": 1, "repositories": [repo(503, "krnl/changelog")] })),
    );
    let got = f.available(&f.project).unwrap();
    assert_eq!(
        got[0],
        json!({
            "installationId": 77, "account": "krnl", "repoId": 501, "fullName": "krnl/atlas", "private": true, "linked": false,
        })
    );
    let names: Vec<_> = got.as_array().unwrap().iter().map(|r| r["fullName"].as_str().unwrap()).collect();
    assert_eq!(names, ["krnl/atlas", "krnl/board", "krnl/changelog"]);
    assert_eq!(routes.keys().len(), 5);
    assert!(routes.seen().iter().all(|r| r.header_value("Authorization") == Some("Bearer ghu_secret_access")));
}

#[test]
fn links_with_proposals_and_imports_only_once_from_the_keychain_connection() {
    use krnl_core::Table;
    let f = Fixture::new();
    f.connect();
    f.mutate("projects:update", json!({ "projectId": f.project, "key": "ATL" }));
    f.mutate("issues:create", json!({ "projectId": f.project, "title": "Existing issue" }));
    let merged_at = jiff::Timestamp::now().to_string();
    let routes = f.app().outbound.route(
        repository_routes()
            .json(
                PULLS,
                json!([{
                    "number": 7, "title": "ATL-1: Resolve the issue", "body": "", "head": { "ref": "work" },
                    "html_url": "https://github.com/krnl/atlas/pull/7", "user": { "login": "octocat" },
                    "merged_at": merged_at, "updated_at": merged_at,
                }]),
            )
            .json(ISSUES, json!([issue()])),
    );
    let id = f.link(77, 501).unwrap();
    assert_eq!(f.link(77, 501).unwrap(), id);
    assert_eq!(f.available(&f.project).unwrap()[0]["linked"], true);
    let repo_row = f.read_row(Table::GithubRepos, &[("repoId", json!(501))]).unwrap();
    // Moving issues starts on, as on the hosted app: the poller hears about merges now.
    assert_eq!(repo_row["automation"], true);
    assert_eq!(f.read_row(Table::GithubProposals, &[("projectId", json!(f.project))]).unwrap()["number"], 7);
    let import = || f.action("github:importIssues", json!({ "id": id })).unwrap();
    assert_eq!(import(), json!({ "created": 1, "skipped": 0, "more": false }));
    assert_eq!(import(), json!({ "created": 0, "skipped": 1, "more": false }));
    assert!(f.read_row(Table::GithubLinks, &[("projectId", json!(f.project)), ("number", json!(31))]).is_some());
    for (i, key) in routes.keys().iter().enumerate() {
        if key.starts_with(PULLS) || key.starts_with(ISSUES) {
            let keys = routes.keys();
            assert!(keys[i - 1].starts_with(REPOS_77));
            assert!(keys[i + 1].starts_with(INSTALLATIONS));
            assert!(keys[i + 2].starts_with(REPOS_77));
        }
    }
    assert!(routes.seen().iter().all(|r| r.header_value("Authorization") == Some("Bearer ghu_secret_access")));
}

#[test]
fn rejects_wrong_installation_and_cross_workspace_claims() {
    let mut f = Fixture::new();
    f.connect();
    let routes = f.app().outbound.route(
        Routes::new()
            .json(INSTALLATIONS, json!({ "total_count": 2, "installations": [installed(77), installed(78)] }))
            .json(REPOS_77, json!({ "total_count": 1, "repositories": [repo(501, "krnl/atlas")] }))
            .json(REPOS_78, json!({ "total_count": 1, "repositories": [repo(502, "krnl/private")] }))
            .json(PULLS, json!([])),
    );
    assert_eq!(error_code(f.link(78, 501).unwrap_err()), "github_access");
    assert_eq!(routes.keys().iter().filter(|k| k.starts_with(PULLS)).count(), 0);
    f.link(77, 501).unwrap();

    let other = f.mutate("workspaces:create", json!({ "name": "Other" }));
    f.project = f
        .mutate("projects:create", json!({ "workspaceId": other, "name": "Other project" }))
        .as_str()
        .unwrap()
        .to_owned();
    let count = routes.keys().len();
    assert_eq!(error_code(f.link(77, 501).unwrap_err()), "conflict");
    assert_eq!(routes.keys().len(), count);
    let available = f.available(&f.project).unwrap();
    assert_eq!(available.as_array().unwrap().len(), 1);
    assert_eq!(available[0]["installationId"], 78);
}

#[test]
fn permission_lost_before_link_or_import_commit_leaves_no_new_rows() {
    use krnl_core::Table;
    let f = Fixture::new();
    f.connect();
    let count = Arc::new(AtomicUsize::new(0));
    let requests = count.clone();
    let lose_access = move |_: &crate::outbound::Request| {
        let repos =
            if requests.fetch_add(1, Ordering::SeqCst) == 0 { vec![repo(501, "krnl/atlas")] } else { Vec::new() };
        Ok(Upstream::of_json(200, &json!({ "total_count": repos.len(), "repositories": repos })))
    };
    f.app().outbound.route(
        Routes::new()
            .json(INSTALLATIONS, json!({ "total_count": 1, "installations": [installed(77)] }))
            .on(REPOS_77, lose_access.clone())
            .json(PULLS, json!([])),
    );
    assert_eq!(error_code(f.link(77, 501).unwrap_err()), "github_access");
    assert!(f.read_row(Table::GithubInstallations, &[("installationId", json!(77))]).is_none());
    assert!(f.read_row(Table::GithubRepos, &[("repoId", json!(501))]).is_none());

    f.app().outbound.route(repository_routes().json(PULLS, json!([])));
    let id = f.link(77, 501).unwrap();
    count.store(0, Ordering::SeqCst);
    f.app().outbound.route(
        Routes::new()
            .json(INSTALLATIONS, json!({ "total_count": 1, "installations": [installed(77)] }))
            .on(REPOS_77, lose_access)
            .json(ISSUES, json!([issue()])),
    );
    assert_eq!(error_code(f.action("github:importIssues", json!({ "id": id })).unwrap_err()), "github_access");
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert!(f.read_row(Table::GithubLinks, &[("projectId", json!(f.project)), ("number", json!(31))]).is_none());
}

#[test]
fn distinguishes_missing_app_private_repository_access_locked_keychain_and_reconnect() {
    let f = Fixture::new();
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_reconnect");
    f.connect();
    f.keychain.locked.store(true, Ordering::SeqCst);
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_keychain_locked");
    f.keychain.locked.store(false, Ordering::SeqCst);
    f.app().outbound.route(Routes::new().json(INSTALLATIONS, json!({ "total_count": 0, "installations": [] })));
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_app_not_installed");
    for status in [403, 404] {
        f.app().outbound.route(
            Routes::new()
                .json(INSTALLATIONS, json!({ "total_count": 1, "installations": [installed(77)] }))
                .on(REPOS_77, move |_| Ok(Upstream::new(status, "private repository unavailable"))),
        );
        assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_access");
        assert_eq!(error_code(f.link(77, 501).unwrap_err()), "github_access");
    }
    f.app().outbound.route(repository_routes().json(PULLS, json!([])));
    f.link(77, 501).unwrap();
    f.app().outbound.route(Routes::new().json(INSTALLATIONS, json!({ "total_count": 0, "installations": [] })));
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_access");
    f.app().outbound.route(Routes::new().on(INSTALLATIONS, |_| Ok(Upstream::new(401, "revoked"))));
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_reconnect");
    assert_eq!(f.cmd(Command::Status).unwrap()["state"], "reconnect");
}

#[test]
fn unconfigured_headless_actions_keep_the_port_contract() {
    let mut f = Fixture::new();
    let app = Arc::get_mut(f.app.as_mut().unwrap()).unwrap();
    app.github_device = None;
    app.github_desktop = false;
    let routes = f.app().outbound.route(Routes::new());
    let direct = f.available(&f.project).unwrap_err();
    assert_eq!(direct.to_string(), "GitHub is not set up here yet");
    assert_eq!(error_code(direct), "bad_request");
    let Some(Run::Query(query)) = find("github:forProject", "query") else { panic!("missing GitHub status") };
    assert_eq!(
        f.ctx().query(|ctx, r| query(ctx, r, json!({ "projectId": f.project }))).unwrap().into_inner()["configured"],
        false
    );
    assert!(routes.keys().is_empty());
}

#[tokio::test]
async fn desktop_never_uses_inherited_hosted_configuration() {
    let f = Fixture::new();
    f.app().outbound.set_env(&super::super::github::tests::ENV);
    f.app().port.set(9999).unwrap();
    let Some(Run::Mutation(connect)) = find("github:connectUrl", "mutation") else { panic!("missing hosted connect") };
    let refused = f.ctx().mutation(|ctx, w| connect(ctx, w, json!({ "projectId": f.project })));
    assert_eq!(refused.unwrap_err().to_string(), "GitHub is not set up here yet");

    let webhook = HttpRequest::builder()
        .method("POST")
        .uri("/api/github/webhook")
        .header("host", "127.0.0.1:9999")
        .body(Body::from("{}"))
        .unwrap();
    let response = crate::router(f.app().clone()).oneshot(webhook).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[test]
fn a_member_who_loses_manager_access_cannot_confirm() {
    use krnl_core::Table;
    let f = Fixture::new();
    f.app().outbound.route(successful(47));
    let id = f.flow_id();
    f.due();
    assert_eq!(f.poll(&id)["state"], "confirm");
    let member = f.read_row(Table::Members, &[("workspaceId", json!(f.workspace))]).unwrap();
    f.app()
        .store
        .write(|w| {
            w.patch(Table::Members, str_of(&member, "_id"), crate::functions::fields(json!({ "role": "member" })))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(error_code(f.cmd(Command::Confirm { id }).unwrap_err()), "forbidden");
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "forbidden");
    assert!(f.device().record().unwrap().is_none());
}

/* ------------------------------------------------------------ a personal access token */

const PAT: &str = "github_pat_11AAAAAAA0secretTokenValue_0123456789abcdefghij";
const USER_REPOS: &str = "GET https://api.github.com/user/repos?per_page=100&page=";
const ISSUES_SOLO: &str = "GET https://api.github.com/repos/solo/notes/issues?";
const PULLS_SOLO: &str = "GET https://api.github.com/repos/solo/notes/pulls?";

fn owned_repo(id: u32, name: &str, owner: u64) -> Value {
    let login = name.split('/').next().unwrap();
    json!({
        "id": id, "full_name": name, "default_branch": "main", "private": true,
        "owner": { "id": owner, "login": login, "type": "User" },
    })
}

fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

impl Fixture {
    fn use_token(&self, token: &str) -> AppResult<Value> {
        self.cmd(Command::UseToken { token: token.into() })
    }

    fn token_account(&self, account: u64) -> Arc<Routes> {
        self.app().outbound.route(Routes::new().json(ACCOUNT, json!({ "id": account, "login": "solo" })))
    }

    fn link_owned(&self, owner: i64, repo: u32) -> AppResult<Value> {
        self.action("github:linkRepo", json!({ "projectId": self.project, "installationId": owner, "repoId": repo }))
    }
}

#[test]
fn a_build_without_the_client_id_says_why_and_still_takes_a_token() {
    let f = Fixture::built_with(None);
    let status = f.cmd(Command::Status).unwrap();
    assert_eq!(status["state"], "disconnected");
    assert_eq!(status["appSignIn"], false);
    assert!(status["appSignInUnavailable"].as_str().unwrap().contains("KRNL_GITHUB_APP_CLIENT_ID"));
    let routes = f.app().outbound.route(Routes::new());
    for refused in [Command::Start, Command::Install, Command::Poll { id: "x".into() }] {
        assert_eq!(error_code(f.cmd(refused).unwrap_err()), "github_app_unavailable");
    }
    assert!(routes.keys().is_empty());

    f.token_account(47);
    let connected = f.use_token(PAT).unwrap();
    assert_eq!(connected["state"], "connected");
    assert_eq!(connected["via"], "token");
    assert_eq!(connected["login"], "solo");
    assert_eq!(f.cmd(Command::Status).unwrap()["via"], "token");
    f.device()
        .with_credential(&f.ctx(), &f.project, |credential, _| {
            assert_eq!((credential.token, credential.kind), (PAT, Kind::Token));
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_malformed_app_slug_keeps_one_click_sign_in_with_the_default_install_link() {
    let default = format!("https://github.com/apps/{DEFAULT_APP_SLUG}/installations/new");
    for slug in [None, Some(""), Some("Not A Slug"), Some("../evil")] {
        let app = AppSignIn::new(Some("Iv23liClientId"), slug).expect("the Client ID still signs in");
        assert_eq!(app.install_url.as_deref(), Some(default.as_str()), "{slug:?}");
    }
    let own = AppSignIn::new(Some("Iv23liClientId"), Some("my-krnl")).unwrap();
    assert_eq!(own.install_url.as_deref(), Some("https://github.com/apps/my-krnl/installations/new"));
    assert!(AppSignIn::new(None, Some("my-krnl")).is_none());
}

#[test]
fn a_token_is_checked_before_saving_and_never_leaves_the_core() {
    let f = Fixture::new();
    let routes = f.app().outbound.route(Routes::new());
    for wrong in
        ["", "hunter2", "ghu_userToken0123456789abcdef", "github_pat_short", "github_pat_has spaces 0123456789"]
    {
        assert_eq!(error_code(f.use_token(wrong).unwrap_err()), "github_token_invalid");
    }
    assert!(routes.keys().is_empty());

    f.app().outbound.route(Routes::new().on(ACCOUNT, |_| Ok(Upstream::new(401, "Bad credentials"))));
    assert_eq!(error_code(f.use_token(PAT).unwrap_err()), "github_token_refused");
    assert!(f.keychain.record.lock().unwrap().is_none());

    let routes = f.token_account(47);
    let (reply, log) = crate::rpc::logged(|| f.use_token(&format!("  {PAT}\n")).unwrap());
    assert!(!reply.to_string().contains(PAT));
    assert!(!log.contains(PAT));
    assert_eq!(routes.seen()[0].header_value("Authorization"), Some(bearer(PAT).as_str()));
    assert!(f.keychain.record.lock().unwrap().as_deref().unwrap().contains(PAT));
    assert!(!f.cmd(Command::Status).unwrap().to_string().contains(PAT));

    // Another account's token waits until this one is disconnected.
    f.token_account(99);
    assert_eq!(error_code(f.use_token(PAT).unwrap_err()), "github_wrong_account");
    assert_eq!(f.cmd(Command::Disconnect).unwrap()["state"], "disconnected");
    assert_eq!(f.use_token(PAT).unwrap()["state"], "connected");
}

#[test]
fn a_token_lists_connects_and_imports_its_own_repositories() {
    use krnl_core::Table;
    let f = Fixture::built_with(None);
    f.token_account(47);
    f.use_token(PAT).unwrap();
    let routes = f.app().outbound.route(
        Routes::new()
            .json(&format!("{USER_REPOS}1"), json!([owned_repo(601, "solo/notes", 47), owned_repo(602, "krnl/..", 9)]))
            .json(PULLS_SOLO, json!([]))
            .json(ISSUES_SOLO, json!([issue()])),
    );
    let got = f.available(&f.project).unwrap();
    assert_eq!(
        got,
        json!([{
            "installationId": -47, "account": "solo", "repoId": 601, "fullName": "solo/notes", "private": true,
            "linked": false,
        }])
    );
    assert_eq!(error_code(f.link_owned(0, 601).unwrap_err()), "bad_request");
    let id = f.link_owned(-47, 601).unwrap();
    let installation = f.read_row(Table::GithubInstallations, &[("installationId", json!(-47))]).unwrap();
    assert_eq!((installation["account"].as_str(), installation["accountType"].as_str()), (Some("solo"), Some("User")));
    assert_eq!(f.read_row(Table::GithubRepos, &[("repoId", json!(601))]).unwrap()["automation"], true);
    assert_eq!(
        f.action("github:importIssues", json!({ "id": id })).unwrap(),
        json!({ "created": 1, "skipped": 0, "more": false })
    );
    assert!(routes.seen().iter().all(|r| r.header_value("Authorization") == Some(bearer(PAT).as_str())));
    assert!(routes.keys().iter().all(|k| !k.contains("/user/installations")));

    // A repository taken off the token is refused, not imported.
    f.app().outbound.route(Routes::new().json(&format!("{USER_REPOS}1"), json!([])).json(ISSUES_SOLO, json!([])));
    assert_eq!(error_code(f.action("github:importIssues", json!({ "id": id })).unwrap_err()), "github_access");
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_no_repositories");

    // GitHub refusing the token leaves a reconnect state that asks for a new one, and forgets it.
    f.app().outbound.route(Routes::new().on(USER_REPOS, |_| Ok(Upstream::new(401, "Bad credentials"))));
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_reconnect");
    let status = f.cmd(Command::Status).unwrap();
    assert_eq!((status["state"].as_str(), status["via"].as_str()), (Some("reconnect"), Some("token")));
    assert!(!f.keychain.record.lock().unwrap().as_deref().unwrap().contains(PAT));
}

#[test]
fn a_repository_connected_one_way_is_not_reached_the_other() {
    let f = Fixture::new();
    f.token_account(47);
    f.use_token(PAT).unwrap();
    f.app().outbound.route(
        Routes::new()
            .json(&format!("{USER_REPOS}1"), json!([owned_repo(601, "solo/notes", 47)]))
            .json(PULLS_SOLO, json!([])),
    );
    let id = f.link_owned(-47, 601).unwrap();
    f.cmd(Command::Disconnect).unwrap();
    f.connect();
    let routes = f.app().outbound.route(Routes::new());
    assert_eq!(
        error_code(f.action("github:importIssues", json!({ "id": id })).unwrap_err()),
        "github_other_credential"
    );
    assert_eq!(error_code(f.link_owned(-47, 601).unwrap_err()), "github_other_credential");
    assert!(routes.keys().is_empty());
    // The token's row is not an App installation: with none on GitHub, the App path says so.
    f.app().outbound.route(Routes::new().json(INSTALLATIONS, json!({ "total_count": 0, "installations": [] })));
    assert_eq!(error_code(f.available(&f.project).unwrap_err()), "github_app_not_installed");
}

#[test]
fn a_record_saved_before_tokens_existed_still_reads_as_an_app_sign_in() {
    let mut f = Fixture::new();
    f.connect();
    let saved: Value = serde_json::from_str(f.keychain.record.lock().unwrap().as_deref().unwrap()).unwrap();
    let mut old = serde_json::Map::new();
    for key in ["owner", "client_id", "account", "pair"] {
        old.insert(key.into(), saved[key].clone());
    }
    assert_eq!(saved.as_object().unwrap().len(), old.len(), "an App record keeps its old shape");
    *f.keychain.record.lock().unwrap() = Some(Value::Object(old).to_string());
    assert_eq!(f.cmd(Command::Status).unwrap()["via"], "app");
    f.device()
        .with_credential(&f.ctx(), &f.project, |credential, _| {
            assert_eq!((credential.token, credential.kind), (ACCESS, Kind::App));
            Ok(())
        })
        .unwrap();

    // The same record in a build without the Client ID asks for a new sign-in instead of failing.
    f.client_id = None;
    f.open();
    let status = f.cmd(Command::Status).unwrap();
    assert_eq!((status["state"].as_str(), status["appSignIn"].as_bool()), (Some("reconnect"), Some(false)));
    let refused = f.device().with_credential(&f.ctx(), &f.project, |_, _| Ok(()));
    assert_eq!(error_code(refused.unwrap_err()), "github_reconnect");
}

/* ------------------------------------------------------------ KRNL OS's own OAuth App */

const OAUTH_CLIENT: &str = "Ov23TestClient";

#[test]
fn the_desktop_signs_in_with_krnl_os_oauth_app_unless_built_with_another() {
    for unset in [None, Some(""), Some("  ")] {
        assert_eq!(client_id_for(unset), DEFAULT_CLIENT_ID);
    }
    assert_eq!(client_id_for(Some(" Iv23liOwnApp ")), "Iv23liOwnApp");
    let ours = AppSignIn::new(Some(DEFAULT_CLIENT_ID), None).expect("KRNL OS's own Client ID is well formed");
    assert_eq!((ours.install_url.as_deref(), ours.scope()), (None, "repo offline_access"));
    let older_oauth = AppSignIn::new(Some("0123456789abcdef0123"), None).unwrap();
    assert_eq!((older_oauth.install_url.as_deref(), older_oauth.scope()), (None, "repo offline_access"));
    for github_app in ["Iv23liClientId", "Iv1.0123456789abcdef"] {
        let app = AppSignIn::new(Some(github_app), None).unwrap();
        assert_eq!(app.scope(), "offline_access", "{github_app}");
        assert!(app.install_url.is_some(), "{github_app}");
    }
}

#[test]
fn an_oauth_app_asks_for_repo_offers_no_install_and_reaches_repositories_as_a_token_does() {
    let f = Fixture::built_with(Some(OAUTH_CLIENT));
    let status = f.cmd(Command::Status).unwrap();
    assert_eq!((&status["appSignIn"], &status["appInstall"]), (&json!(true), &json!(false)));
    let sign_in = f.app().outbound.route(
        Routes::new()
            .json(CODE, code())
            .json(TOKEN, pair("gho_secret_access", "ghr_secret_refresh"))
            .json(ACCOUNT, json!({ "id": 47, "login": "solo" })),
    );
    let id = f.flow_id();
    f.due();
    assert_eq!(f.poll(&id)["state"], "confirm");
    assert_eq!(f.cmd(Command::Confirm { id }).unwrap()["state"], "connected");
    let status = f.cmd(Command::Status).unwrap();
    assert_eq!((&status["via"], &status["appInstall"]), (&json!("app"), &json!(false)));
    assert_eq!(sign_in.seen()[0].text(), "client_id=Ov23TestClient&scope=repo+offline_access");
    assert!(sign_in.seen().iter().all(|req| !req.text().contains("client_secret")));
    assert_eq!(error_code(f.cmd(Command::Install).unwrap_err()), "github_no_install");

    // An OAuth App token has no installations to go through: it lists and links the account's own
    // repositories, under the owner's negated account id, as a personal access token does.
    let routes = f.app().outbound.route(
        Routes::new()
            .json(&format!("{USER_REPOS}1"), json!([owned_repo(601, "solo/notes", 47)]))
            .json(PULLS_SOLO, json!([]))
            .json(ISSUES_SOLO, json!([])),
    );
    assert_eq!(f.available(&f.project).unwrap()[0]["installationId"], -47);
    f.link_owned(-47, 601).unwrap();
    assert!(routes.seen().iter().all(|r| r.header_value("Authorization") == Some("Bearer gho_secret_access")));
    assert!(routes.keys().iter().all(|k| !k.contains("/user/installations")));

    // The expiring token is renewed without a client secret, and still reaches repositories as before.
    f.needs_refresh();
    let refresh = f.app().outbound.route(
        Routes::new()
            .json(TOKEN, pair("gho_rotated", "ghr_rotated"))
            .json(ACCOUNT, json!({ "id": 47, "login": "solo" })),
    );
    f.device()
        .with_credential(&f.ctx(), &f.project, |credential, _| {
            assert_eq!((credential.token, credential.kind), ("gho_rotated", Kind::Token));
            Ok(())
        })
        .unwrap();
    assert_eq!(
        refresh.seen()[0].text(),
        "client_id=Ov23TestClient&grant_type=refresh_token&refresh_token=ghr_secret_refresh"
    );
}

#[test]
fn a_github_app_token_still_reaches_repositories_through_its_installations() {
    let f = Fixture::new();
    assert_eq!(f.cmd(Command::Status).unwrap()["appInstall"], true);
    f.connect();
    f.device()
        .with_credential(&f.ctx(), &f.project, |credential, _| {
            assert_eq!((credential.token, credential.kind), (ACCESS, Kind::App));
            Ok(())
        })
        .unwrap();
}
