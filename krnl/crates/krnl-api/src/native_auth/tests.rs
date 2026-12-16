//! New native-only tests, not a claimed port of hosted OS prompts. Exercise the real guard without
//! bypassing the guard; lifecycle integration below calls the real registered schedule mutations. The only fake provider is under cfg(test).

use super::*;
use crate::Identity;
use axum::body::Body;
use axum::http::{Method, Request};
use krnl_store::sign_in::{bind, Via};
use krnl_store::test_support::{test_dir, TempDir};
use krnl_store::Store;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::atomic::AtomicUsize;
use tokio::sync::oneshot;
use tower::ServiceExt;

// Private, scoped clock injection; absent from normal builds and test-identities builds. It
// changes the clock sample, never supplies proof. Every lifecycle case authenticates via the route.
type Reading = Result<Moment, VerificationError>;
thread_local! {
    static CLOCK: std::cell::RefCell<Option<Arc<Mutex<Reading>>>> = const { std::cell::RefCell::new(None) };
    static AFTER_PROFILE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn sample() -> Option<Reading> {
    CLOCK.with_borrow(|clock| clock.as_ref().map(|clock| *clock.lock().unwrap()))
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(super) fn sample() -> Option<Reading> {
    // Unsupported platforms still run the fake-verifier protocol tests with a TEST clock. The
    // production continuous_time() keeps returning Unavailable and has no Instant fallback.
    CLOCK.with_borrow(|clock| clock.as_ref().map(|clock| *clock.lock().unwrap())).or_else(|| {
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        Some(Ok(Moment { monotonic: START.get_or_init(std::time::Instant::now).elapsed(), wall: SystemTime::now() }))
    })
}
pub(super) fn after_profile_read() {
    let hook = AFTER_PROFILE.with_borrow_mut(Option::take);
    if let Some(hook) = hook {
        hook();
    }
}
struct Clock {
    time: Arc<Mutex<Reading>>,
    previous: Option<Arc<Mutex<Reading>>>,
}
impl Clock {
    fn new() -> Self {
        Self::install(Arc::new(Mutex::new(Ok(Moment {
            monotonic: Duration::from_secs(10_000),
            wall: SystemTime::UNIX_EPOCH + Duration::from_secs(100_000),
        }))))
    }
    fn install(time: Arc<Mutex<Reading>>) -> Self {
        let previous = CLOCK.with_borrow_mut(|clock| clock.replace(time.clone()));
        Self { time, previous }
    }
    fn set(&self, moment: Reading) {
        *self.time.lock().unwrap() = moment;
    }
}
impl Drop for Clock {
    fn drop(&mut self) {
        CLOCK.with_borrow_mut(|clock| *clock = self.previous.take());
        AFTER_PROFILE.with_borrow_mut(|hook| *hook = None);
    }
}

enum Step {
    Success,
    Receipt(Authenticated),
    Error(VerificationError),
    Panic,
    Deferred(oneshot::Sender<Challenge>, oneshot::Receiver<Result<Authenticated, VerificationError>>),
}
#[derive(Clone, Default)]
struct Fake {
    calls: Arc<AtomicUsize>,
    steps: Arc<Mutex<VecDeque<Step>>>,
}
impl Fake {
    fn push(&self, step: Step) {
        self.steps.lock().unwrap().push_back(step);
    }
    fn defer(&self) -> (oneshot::Receiver<Challenge>, oneshot::Sender<Result<Authenticated, VerificationError>>) {
        let (started_tx, started_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel();
        self.push(Step::Deferred(started_tx, reply_rx));
        (started_rx, reply_tx)
    }
}
impl Verifier for Fake {
    fn verify(
        &self,
        challenge: Challenge,
    ) -> Pin<Box<dyn Future<Output = Result<Authenticated, VerificationError>> + Send>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let step = self.steps.lock().unwrap().pop_front().unwrap_or(Step::Success);
        // Catch a panic even during future construction, before there is a future to poll.
        if matches!(step, Step::Panic) {
            panic!("test native verifier panic");
        }
        Box::pin(async move {
            match step {
                Step::Success => Ok(Authenticated::now()),
                Step::Receipt(receipt) => Ok(receipt),
                Step::Error(error) => Err(error),
                Step::Deferred(started, reply) => {
                    let _ = started.send(challenge);
                    reply.await.unwrap_or(Err(VerificationError::Cancelled))
                }
                Step::Panic => unreachable!(),
            }
        })
    }
}
fn app() -> (TempDir, App, String) {
    let dir = test_dir("krnl-native-auth-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[42; 32]).unwrap();
    let identity =
        Identity { token_identifier: format!("local|{}", store.device()), name: "Native".into(), email: String::new() };
    let user = store
        .write(|w| {
            let user = w.insert(
                Table::Users,
                json!({ "name": "Native", "email": "native@example.test" }).as_object().unwrap().clone(),
            )?;
            bind(w, &identity.token_identifier, &user, Via::Ensure)?;
            Ok(user)
        })
        .unwrap();
    let app = App::new(store, identity, None);
    app.port.set(12345).unwrap();
    (dir, app, user)
}
fn installed() -> (TempDir, Arc<App>, String, Fake) {
    let (dir, mut app, user) = app();
    let fake = Fake::default();
    app.install_native_verifier(fake.clone());
    (dir, Arc::new(app), user, fake)
}
async fn request(app: Arc<App>, method: Method, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    let mut req = Request::builder().method(method).uri(PATH);
    if !headers.iter().any(|(k, _)| *k == "host") {
        req = req.header("host", "127.0.0.1:12345");
    }
    for (key, value) in headers {
        req = req.header(*key, *value);
    }
    let res = crate::router(app).oneshot(req.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let json = res.headers().get(axum::http::header::CONTENT_TYPE).is_some_and(|t| t == "application/json");
    // Every answer with a body the UI reads is the route's own, or the host check's, through json_answer.
    if json {
        assert_eq!(res.headers().get(axum::http::header::CACHE_CONTROL).unwrap(), "no-store");
    }
    let bytes = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into())))
}
/// The route's refusal, as the desktop adapter (hub/desktop/authkit.tsx) reads it.
fn refused(status: u16, code: &str, message: &str) -> (u16, Value) {
    (status, json!({ "error": { "code": code, "message": message } }))
}
const DID_NOT_COMPLETE: &str = "OS authentication did not complete. Try again.";
const TIMED_OUT: &str = "OS authentication timed out. Try again.";
const UNAVAILABLE: &str = "OS authentication is unavailable on this platform.";
const NO_PROFILE: &str = "Open a valid local native profile before OS authentication.";
async fn authenticate(app: Arc<App>) -> (u16, Value) {
    let bearer = format!("Bearer {}", app.token);
    request(app, Method::POST, &[("authorization", &bearer)], "{}").await
}
fn guard(app: &App) -> AppResult<()> {
    app.store.read(|r| Ok(require_recent(&Ctx::new(app, &app.identity), r))).unwrap()
}
fn assert_reauth(result: AppResult<()>) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": "reauth", "message": REAUTH }));
}
// Complete users/bindings/ops of these small fixtures only. No file-byte or HLC claim.
fn rows(app: &App) -> Value {
    let mut value = app.store.read(|r| {
        let read = |name: &str, table| -> anyhow::Result<Vec<Doc>> {
            let mut query = r.conn().prepare(&format!("select id from {name} order by id"))?;
            let ids = query.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            ids.into_iter().map(|id| Ok(r.get(table, &id)?.unwrap())).collect()
        };
        Ok(json!({ "users": read("users", Table::Users)?, "bindings": read("deviceSignIns", Table::DeviceSignIns)? }))
    }).unwrap();
    value["ops"] = serde_json::to_value(app.store.ops_since(0, 10000).unwrap().0).unwrap();
    value
}
#[tokio::test]
async fn default_headless_is_unavailable_and_restart_has_no_proof() {
    let (_app_dir, app, _) = app();
    let app = Arc::new(app);
    let before = rows(&app);
    assert_reauth(guard(&app));
    assert_eq!(authenticate(app.clone()).await, refused(503, "unavailable", UNAVAILABLE));
    assert_reauth(guard(&app));
    assert_eq!(rows(&app), before);
    let (_native_dir, native, _, _) = installed();
    assert_eq!(authenticate(native.clone()).await, (200, json!({ "ok": true })));
    assert!(guard(&native).is_ok());
    let path = native.store.path().to_owned();
    let identity = native.identity.clone();
    drop(native);
    let restart = App::new(Store::open(&path, &[42; 32]).unwrap(), identity, None);
    assert_reauth(guard(&restart));
}
#[tokio::test]
async fn route_rejects_untrusted_credentials_people_hosts_methods_and_bodies_before_prompting() {
    let (_app_dir, app, _, fake) = installed();
    let before = rows(&app);
    for headers in [
        vec![],
        vec![("authorization", "Bearer wrong")],
        vec![("authorization", "Bearer atlas-device-key")],
        vec![("cookie", "krnl_signed_in=1")],
    ] {
        assert_eq!(
            request(app.clone(), Method::POST, &headers, "{}").await,
            refused(401, "unauthenticated", "Authenticate with this app's launch token.")
        );
    }
    let bearer = format!("Bearer {}", app.token);
    let with = |extra: (&'static str, &'static str)| vec![("authorization", bearer.clone()), (extra.0, extra.1.into())];
    let send = |headers: Vec<(&'static str, String)>| {
        let app = app.clone();
        async move {
            let headers: Vec<_> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
            request(app, Method::POST, &headers, "{}").await
        }
    };
    // The host check (lib.rs local_only) answers these before the route.
    assert_eq!(send(with(("host", "example.test:12345"))).await, (403, json!("Wrong host")));
    let person = send(with(("x-krnl-person", "bea"))).await;
    if crate::SERVES_TEST_PEOPLE {
        assert_eq!(person, refused(403, "forbidden", "Use this native profile's own window."));
    } else {
        assert_eq!(person, (400, json!({ "status": "error", "errorMessage": crate::ONE_PERSON })));
    }
    for body in
        ["", "null", "[]", "{", "{\"proof\":true}", "{\"timestamp\":0}", "{\"userId\":\"someone\"}", "{\"unknown\":1}"]
    {
        assert_eq!(
            request(app.clone(), Method::POST, &[("authorization", &bearer)], body).await,
            refused(400, "bad_request", "Send only an empty JSON object.")
        );
    }
    assert_eq!(
        request(app.clone(), Method::POST, &[("authorization", &bearer)], &" ".repeat(2048)).await,
        refused(413, "bad_request", "Send only an empty JSON object.")
    );
    for method in [Method::GET, Method::HEAD] {
        assert_eq!(request(app.clone(), method, &[("authorization", &bearer)], "{}").await.0, 405);
    }
    assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    assert_reauth(guard(&app));
    assert_eq!(rows(&app), before);
    // The launch bearer is the proof of the caller: an Origin header neither helps nor hinders.
    assert_eq!(
        request(app.clone(), Method::POST, &[("authorization", &bearer), ("origin", "http://127.0.0.1:12345")], "{}")
            .await,
        (200, json!({ "ok": true }))
    );
    assert!(guard(&app).is_ok());
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn missing_binding_live_user_or_matching_native_subject_never_prompts() {
    for missing in ["binding", "user", "subject"] {
        let (_app_dir, mut app, user) = app();
        let fake = Fake::default();
        app.install_native_verifier(fake.clone());
        if missing == "subject" {
            app.identity.token_identifier = "test|bea".into();
        }
        app.store
            .write(|w| {
                if missing == "binding" {
                    let binding = w.first(Table::DeviceSignIns, &[])?.unwrap();
                    w.delete(Table::DeviceSignIns, binding["_id"].as_str().unwrap())?;
                } else if missing == "user" {
                    w.delete(Table::Users, &user)?;
                }
                Ok(())
            })
            .unwrap();
        let app = Arc::new(app);
        let before = rows(&app);
        assert_eq!(authenticate(app.clone()).await, refused(403, "reauth", NO_PROFILE));
        assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
        assert_reauth(guard(&app));
        assert_eq!(rows(&app), before);
    }
}
#[tokio::test]
async fn proof_is_profile_bound_and_actual_guard_refuses_agent_credentials_and_other_identities() {
    let (_app_dir, app, _, _) = installed();
    let before = rows(&app);
    assert_eq!(authenticate(app.clone()).await.0, 200);
    app.store
        .read(|r| {
            let other = Identity { token_identifier: "test|bea".into(), ..app.identity.clone() };
            assert_reauth(require_recent(&Ctx::new(&app, &other), r));
            for mcp in [false, true] {
                let ctx = Ctx::new(&app, &app.identity).with_credential(crate::storage::StorageCredential {
                    token_hash: "device-or-api-key".into(),
                    agent: "Agent".into(),
                    mcp,
                    grant: mcp.then(|| "grant".into()),
                });
                assert_reauth(require_recent(&ctx, r));
            }
            Ok(())
        })
        .unwrap();
    assert!(guard(&app).is_ok());
    let (_other_app_dir, other_app, _, _) = installed();
    assert_reauth(guard(&other_app));
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn failure_cancel_unavailable_and_panic_clear_previous_proof() {
    let (_app_dir, app, _, fake) = installed();
    let before = rows(&app);
    for (step, answer) in [
        (Step::Error(VerificationError::Failed), refused(403, "reauth", DID_NOT_COMPLETE)),
        (Step::Error(VerificationError::Cancelled), refused(403, "reauth", DID_NOT_COMPLETE)),
        (Step::Error(VerificationError::Unavailable), refused(503, "unavailable", UNAVAILABLE)),
        (Step::Error(VerificationError::TimedOut), refused(408, "reauth", TIMED_OUT)),
        (Step::Panic, refused(403, "reauth", DID_NOT_COMPLETE)),
    ] {
        assert_eq!(authenticate(app.clone()).await.0, 200);
        assert!(guard(&app).is_ok());
        fake.push(step);
        assert_eq!(authenticate(app.clone()).await, answer);
        assert_reauth(guard(&app));
        assert!(!app.native_auth.state.lock().unwrap().pending);
        assert_eq!(rows(&app), before);
    }
}
#[tokio::test]
async fn linux_setup_refusals_clear_proof_and_leave_both_schedules_blocked() {
    let (_app_dir, app, _, fake) = installed();
    let workspace = proof_workspace(&app);
    for (error, code, message) in [
        (VerificationError::LinuxPolicyMissing, "linux_policy_missing", "The KRNL OS polkit policy is missing."),
        (
            VerificationError::LinuxSessionUnavailable,
            "linux_auth_session_unavailable",
            "System authentication is unavailable in this Linux session.",
        ),
    ] {
        assert_eq!(authenticate(app.clone()).await.0, 200);
        fake.push(Step::Error(error));
        assert_eq!(authenticate(app.clone()).await, refused(503, code, message));
        assert_reauth(guard(&app));
        let before = lifecycle_rows(&app);
        for (path, args) in schedule_calls(&workspace) {
            let failure = lifecycle_mutation(&app, &app.identity, false, path, args).unwrap_err();
            assert_reauth(Err(failure));
        }
        assert_eq!(lifecycle_rows(&app), before);
    }
}

#[tokio::test]
async fn one_challenge_per_app_busy_response_cannot_publish_proof_or_cancel_the_owner() {
    let (_app_dir, app, _, fake) = installed();
    let before = rows(&app);
    let (started, reply) = fake.defer();
    let request = tokio::spawn(authenticate(app.clone()));
    let challenge = started.await.unwrap();
    assert_eq!(authenticate(app.clone()).await, refused(409, "busy", "OS authentication is already in progress."));
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1);
    assert_reauth(guard(&app));
    assert!(!challenge.is_cancelled());
    reply.send(Ok(Authenticated::now())).unwrap();
    assert_eq!(request.await.unwrap().0, 200);
    assert!(guard(&app).is_ok());
    assert!(challenge.is_cancelled());
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn dropped_http_task_cancels_and_late_completion_never_grants() {
    let (_app_dir, app, _, fake) = installed();
    let before = rows(&app);
    let (started, reply) = fake.defer();
    let request = tokio::spawn(authenticate(app.clone()));
    let challenge = started.await.unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(challenge.is_cancelled());
    assert!(reply.send(Ok(Authenticated::now())).is_err());
    assert_reauth(guard(&app));
    assert!(!app.native_auth.state.lock().unwrap().pending);
    assert_eq!(authenticate(app.clone()).await.0, 200);
    assert!(guard(&app).is_ok());
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn timed_out_or_stale_callback_cannot_publish_and_the_slot_is_released() {
    let (_app_dir, mut app, _) = app();
    let fake = Fake::default();
    app.install_native_verifier(fake.clone());
    app.native_auth.limit = Duration::from_millis(200);
    let app = Arc::new(app);
    let before = rows(&app);
    let (started, reply) = fake.defer();
    let request = tokio::spawn(authenticate(app.clone()));
    let challenge = started.await.unwrap();
    assert_eq!(request.await.unwrap(), refused(408, "reauth", TIMED_OUT));
    assert!(challenge.is_cancelled());
    assert!(reply.send(Ok(Authenticated::now())).is_err());
    assert_reauth(guard(&app));
    assert!(!app.native_auth.state.lock().unwrap().pending);
    assert_eq!(rows(&app), before);
    // A stale answer is refused too. It is checked with the usual time limit, so a slow run cannot time out instead.
    let (_app_dir, mut app, _) = self::app();
    let fake = Fake::default();
    app.install_native_verifier(fake.clone());
    let app = Arc::new(app);
    let before = rows(&app);
    let old = Authenticated(Some(Moment {
        monotonic: Moment::now().unwrap().monotonic.saturating_sub(Duration::from_secs(1)),
        wall: SystemTime::now() - Duration::from_secs(1),
    }));
    let (started, reply) = fake.defer();
    let request = tokio::spawn(authenticate(app.clone()));
    started.await.unwrap();
    reply.send(Ok(old)).unwrap();
    assert_eq!(request.await.unwrap(), refused(403, "reauth", DID_NOT_COMPLETE));
    assert_reauth(guard(&app));
    assert!(!app.native_auth.state.lock().unwrap().pending);
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn profile_change_during_prompt_refuses_without_holding_the_store() {
    for change in ["binding", "user", "metadata"] {
        let (_app_dir, app, user, fake) = installed();
        let (started, reply) = fake.defer();
        let request = tokio::spawn(authenticate(app.clone()));
        started.await.unwrap();
        // The write completes during a prompt, proving that the prompt owns no database read/lock.
        app.store
            .write(|w| {
                if change == "binding" {
                    let other = w.insert(Table::Users, json!({ "name": "Other" }).as_object().unwrap().clone())?;
                    bind(w, &app.identity.token_identifier, &other, Via::Import)?;
                } else if change == "user" {
                    w.delete(Table::Users, &user)?;
                } else {
                    w.patch(Table::Users, &user, json!({ "name": "Changed" }).as_object().unwrap().clone())?;
                }
                Ok(())
            })
            .unwrap();
        let after_write = rows(&app);
        reply.send(Ok(Authenticated::now())).unwrap();
        assert_eq!(request.await.unwrap(), refused(403, "reauth", "The native profile changed. Authenticate again."));
        assert_reauth(guard(&app));
        assert_eq!(rows(&app), after_write);
    }
}
#[tokio::test]
async fn freshness_is_non_sliding_inclusive_at_ten_minutes_and_expires_on_either_clock() {
    let (_app_dir, app, _, _) = installed();
    let before = rows(&app);
    for (mono, wall, allowed) in [
        (0, 0, true),
        (599, 599, true),
        (600, 600, true),
        (601, 601, false),
        (10, 601, false),
        (601, 10, false),
        (0, -1, false),
    ] {
        assert_eq!(authenticate(app.clone()).await.0, 200);
        let at = app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at;
        let now = Moment {
            monotonic: at.monotonic + Duration::from_secs(mono),
            wall: if wall < 0 { at.wall - Duration::from_secs(1) } else { at.wall + Duration::from_secs(wall as u64) },
        };
        app.store
            .read(|r| {
                let ctx = Ctx::new(&app, &app.identity);
                for _ in 0..3 {
                    assert_eq!(require_recent_at(&ctx, r, now).is_ok(), allowed);
                }
                if allowed {
                    assert_eq!(
                        app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at.monotonic,
                        at.monotonic
                    );
                } else {
                    assert_reauth(require_recent_at(&ctx, r, at));
                }
                Ok(())
            })
            .unwrap();
    }
    assert_eq!(rows(&app), before);
}
#[tokio::test]
async fn guard_rereads_binding_after_success_instead_of_trusting_ctx_memo() {
    let (_app_dir, app, user, _) = installed();
    assert_eq!(authenticate(app.clone()).await.0, 200);
    app.store
        .write(|w| {
            w.delete(Table::Users, &user)?;
            Ok(())
        })
        .unwrap();
    assert_reauth(guard(&app));
}

#[tokio::test]
async fn a_live_device_key_for_this_profile_cannot_replace_the_launch_bearer() {
    let (_app_dir, app, _, fake) = installed();
    let world = crate::functions::agent_api::tests::World { app: app.clone(), _dir: None };
    let studio = world.studio("Native authentication");
    world.key(&studio, "Native device");
    let key = world.raw_key("Native device");
    assert!(app.store.read(|r| Ok(crate::rpc::agent_topic_access(r, &key)?.is_some())).unwrap());
    let before = rows(&app);
    let bearer = format!("Bearer {key}");
    assert_eq!(
        request(app.clone(), Method::POST, &[("authorization", &bearer)], "{}").await,
        refused(401, "unauthenticated", "Authenticate with this app's launch token.")
    );
    assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    assert_reauth(guard(&app));
    assert_eq!(rows(&app), before);
}

#[tokio::test]
async fn observed_wall_rollback_invalidates_instead_of_reviving_or_extending_proof() {
    let (_app_dir, app, _, _) = installed();
    assert_eq!(authenticate(app.clone()).await.0, 200);
    let at = app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at;
    app.store
        .read(|r| {
            let ctx = Ctx::new(&app, &app.identity);
            let later =
                Moment { monotonic: at.monotonic + Duration::from_secs(300), wall: at.wall + Duration::from_secs(300) };
            assert!(require_recent_at(&ctx, r, later).is_ok());
            let rollback = Moment {
                monotonic: later.monotonic + Duration::from_secs(1),
                wall: later.wall - Duration::from_secs(1),
            };
            assert_reauth(require_recent_at(&ctx, r, rollback));
            assert_reauth(require_recent_at(&ctx, r, later));
            Ok(())
        })
        .unwrap();
}
// The actual registered mutation, with its real transaction Read/Write and caller Ctx.
fn lifecycle_mutation(app: &App, who: &Identity, credential: bool, path: &str, a: Value) -> AppResult<Value> {
    let Some(crate::functions::Run::Mutation(m)) = crate::functions::find(path, "mutation") else {
        panic!("missing {path}")
    };
    let ctx = Ctx::new(app, who);
    let ctx = if credential {
        ctx.with_credential(crate::storage::StorageCredential {
            token_hash: "agent".into(),
            agent: "agent@fixture".into(),
            mcp: false,
            grant: None,
        })
    } else {
        ctx
    };
    app.store
        .write_tracked(|w| m(&ctx, w, a).map_err(anyhow::Error::from))
        .map(|(value, _)| value)
        .map_err(crate::rpc::app_error)
}
fn schedule_calls(workspace: &str) -> [(&'static str, Value); 2] {
    [
        ("accountDeletion:schedule", json!({ "confirm": "native@example.test" })),
        ("workspaceDeletion:schedule", json!({ "workspaceId": workspace, "confirm": "Proof fixture" })),
    ]
}
fn lifecycle_rows(app: &App) -> Value {
    let value = app
        .store
        .read(|r| {
            let mut all = serde_json::Map::new();
            for table in Table::ALL {
                let mut stmt = r.conn().prepare(&format!("select id, doc from {} order by id", table.name()))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                all.insert(table.name().into(), json!(rows));
            }
            Ok(Value::Object(all))
        })
        .unwrap();
    json!({ "rows": value, "ops": rows(app) })
}
fn proof_workspace(app: &Arc<App>) -> String {
    let world = crate::functions::agent_api::tests::World { app: app.clone(), _dir: None };
    world.ui("workspaces:create", json!({ "name": "Proof fixture" })).as_str().unwrap().to_owned()
}

// TS: hub/convex/accountDeletion.test.ts:65-84 and workspaceDeletion.test.ts:61-87, native guard controls.
#[tokio::test]
async fn actual_schedules_refuse_missing_foreign_agent_stale_and_changed_profile_proofs_without_writes() {
    let (_app_dir, app, user, _) = installed();
    let workspace = proof_workspace(&app);
    let other = Identity { token_identifier: "test|foreign".into(), ..app.identity.clone() };
    // A different subject reaching the same user does not acquire the native subject's proof.
    app.store.write(|w| bind(w, &other.token_identifier, &user, Via::Ensure)).unwrap();
    for (path, args) in schedule_calls(&workspace) {
        let before = lifecycle_rows(&app);
        assert_eq!(
            lifecycle_mutation(&app, &app.identity, false, path, args.clone()).unwrap_err().to_result()["errorData"],
            json!({ "code": "reauth", "message": REAUTH })
        );
        assert_eq!(lifecycle_rows(&app), before);
        assert_eq!(authenticate(app.clone()).await.0, 200);
        for (who, credential) in [(&other, false), (&app.identity, true)] {
            let before = lifecycle_rows(&app);
            assert_eq!(
                lifecycle_mutation(&app, who, credential, path, args.clone()).unwrap_err().to_result()["errorData"],
                json!({ "code": "reauth", "message": REAUTH })
            );
            assert_eq!(lifecycle_rows(&app), before);
        }
        {
            let mut state = app.native_auth.state.lock().unwrap();
            let proof = state.proof.as_mut().unwrap();
            proof.at = Moment {
                monotonic: Moment::now().unwrap().monotonic.saturating_sub(Duration::from_secs(601)),
                wall: SystemTime::now() - Duration::from_secs(601),
            };
            proof.observed_wall = proof.at.wall;
        }
        let before = lifecycle_rows(&app);
        assert_eq!(
            lifecycle_mutation(&app, &app.identity, false, path, args.clone()).unwrap_err().to_result()["errorData"],
            json!({ "code": "reauth", "message": REAUTH })
        );
        assert_eq!(lifecycle_rows(&app), before);
        assert_eq!(authenticate(app.clone()).await.0, 200);
        app.store
            .write(|w| {
                w.patch(
                    Table::Users,
                    &user,
                    json!({ "name": format!("Changed for {path}") }).as_object().unwrap().clone(),
                )
            })
            .unwrap();
        let before = lifecycle_rows(&app);
        assert_eq!(
            lifecycle_mutation(&app, &app.identity, false, path, args).unwrap_err().to_result()["errorData"],
            json!({ "code": "reauth", "message": REAUTH })
        );
        assert_eq!(lifecycle_rows(&app), before);
    }
}

// TS: hub/convex/lib/signIns.ts:10-23, native timing equivalent through BOTH registered schedules.
// Route authentication establishes real private proof; only the OS clock is scoped under cfg(test).
#[tokio::test]
async fn actual_schedules_enforce_exact_non_sliding_deadline_and_sleep_inclusive_time() {
    let (_app_dir, app, _, _) = installed();
    let workspace = proof_workspace(&app);
    let clock = Clock::new();
    for (path, args) in schedule_calls(&workspace) {
        for (elapsed, wall_elapsed, allowed) in [
            (Duration::from_secs(599), Duration::from_secs(599), true),
            (FRESH, FRESH, true),
            (FRESH + Duration::from_nanos(1), FRESH, false),
            (Duration::from_secs(601), Duration::from_secs(601), false),
            // Twenty minutes of suspend + an unobserved backwards wall-clock correction.
            (Duration::from_secs(1200), Duration::from_secs(300), false),
        ] {
            assert_eq!(authenticate(app.clone()).await.0, 200);
            let at = app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at;
            clock.set(Ok(Moment { monotonic: at.monotonic + elapsed, wall: at.wall + wall_elapsed }));
            let before = lifecycle_rows(&app);
            let out = lifecycle_mutation(&app, &app.identity, false, path, args.clone());
            if allowed {
                assert!(out.unwrap()["at"].is_number());
                assert_eq!(app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at.monotonic, at.monotonic);
                let cancel = path.replace(":schedule", ":cancel");
                let cancel_args =
                    if cancel.starts_with("workspace") { json!({ "workspaceId": workspace }) } else { json!({}) };
                assert_eq!(lifecycle_mutation(&app, &app.identity, false, &cancel, cancel_args).unwrap(), Value::Null);
                // An allowed use at 599/600 must not slide the deadline forward.
                clock.set(Ok(Moment {
                    monotonic: at.monotonic + FRESH + Duration::from_nanos(1),
                    wall: at.wall + FRESH,
                }));
                let before = lifecycle_rows(&app);
                assert_eq!(
                    lifecycle_mutation(&app, &app.identity, false, path, args.clone()).unwrap_err().to_result()
                        ["errorData"],
                    json!({ "code": "reauth", "message": REAUTH })
                );
                assert_eq!(lifecycle_rows(&app), before);
            } else {
                assert_eq!(out.unwrap_err().to_result()["errorData"], json!({ "code": "reauth", "message": REAUTH }));
                assert_eq!(lifecycle_rows(&app), before);
                assert!(app.native_auth.state.lock().unwrap().proof.is_none());
            }
        }
    }
}

#[tokio::test]
async fn actual_schedules_sample_after_profile_reads_and_mutex_waits() {
    let (_app_dir, app, _, _) = installed();
    let workspace = proof_workspace(&app);
    let clock = Clock::new();
    for (path, args) in schedule_calls(&workspace) {
        for mutex_wait in [false, true] {
            assert_eq!(authenticate(app.clone()).await.0, 200);
            let at = app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at;
            let expired = Moment { monotonic: at.monotonic + FRESH + Duration::from_nanos(1), wall: at.wall + FRESH };
            let before = lifecycle_rows(&app);
            let result = if mutex_wait {
                // Hold the real proof mutex until the mutation has completed its profile read.
                let locked = app.native_auth.state.lock().unwrap();
                std::thread::scope(|scope| {
                    let (read, reached) = std::sync::mpsc::channel();
                    let time = clock.time.clone();
                    let app = &app;
                    let args = args.clone();
                    let worker = scope.spawn(move || {
                        let _clock = Clock::install(time);
                        AFTER_PROFILE.with_borrow_mut(|hook| *hook = Some(Box::new(move || read.send(()).unwrap())));
                        lifecycle_mutation(app, &app.identity, false, path, args)
                    });
                    reached.recv_timeout(Duration::from_secs(10)).unwrap();
                    clock.set(Ok(expired));
                    drop(locked);
                    worker.join().unwrap()
                })
            } else {
                let time = clock.time.clone();
                AFTER_PROFILE
                    .with_borrow_mut(|hook| *hook = Some(Box::new(move || *time.lock().unwrap() = Ok(expired))));
                lifecycle_mutation(&app, &app.identity, false, path, args.clone())
            };
            assert_eq!(result.unwrap_err().to_result()["errorData"], json!({ "code": "reauth", "message": REAUTH }));
            assert_eq!(lifecycle_rows(&app), before);
            assert!(app.native_auth.state.lock().unwrap().proof.is_none());
        }
    }
}

#[tokio::test]
async fn failed_or_reversed_clock_cannot_grant_or_revive_proof() {
    let (_app_dir, app, _, fake) = installed();
    let workspace = proof_workspace(&app);
    let clock = Clock::new();
    for (path, args) in schedule_calls(&workspace) {
        for failure in [false, true] {
            assert_eq!(authenticate(app.clone()).await.0, 200);
            let at = app.native_auth.state.lock().unwrap().proof.as_ref().unwrap().at;
            clock.set(if failure {
                Err(VerificationError::Unavailable)
            } else {
                Ok(Moment { monotonic: at.monotonic - Duration::from_nanos(1), wall: at.wall })
            });
            let before = lifecycle_rows(&app);
            assert_eq!(
                lifecycle_mutation(&app, &app.identity, false, path, args.clone()).unwrap_err().to_result()
                    ["errorData"],
                json!({ "code": "reauth", "message": REAUTH })
            );
            assert_eq!(lifecycle_rows(&app), before);
            clock.set(Ok(at));
            assert_reauth(guard(&app));
        }
    }
    let valid = Moment::now().unwrap();
    clock.set(Err(VerificationError::Unavailable));
    let unusable = Authenticated::now();
    assert_eq!(authenticate(app.clone()).await, refused(503, "unavailable", UNAVAILABLE));
    assert!(!app.native_auth.state.lock().unwrap().pending);
    clock.set(Ok(valid));
    fake.push(Step::Receipt(unusable));
    assert_eq!(authenticate(app.clone()).await, refused(403, "reauth", DID_NOT_COMPLETE));
    assert_reauth(guard(&app));
    assert_eq!(authenticate(app.clone()).await.0, 200);
}

#[tokio::test]
async fn late_final_profile_read_cannot_publish_and_expired_challenges_stay_cancelled() {
    let (_app_dir, app, _, _) = installed();
    let clock = Clock::new();
    let at = Moment::now().unwrap();
    let time = clock.time.clone();
    AFTER_PROFILE.with_borrow_mut(|hook| {
        *hook = Some(Box::new(move || {
            *time.lock().unwrap() =
                Ok(Moment { monotonic: at.monotonic + CHALLENGE_LIMIT + Duration::from_nanos(1), wall: at.wall });
        }))
    });
    let before = rows(&app);
    assert_eq!(authenticate(app.clone()).await, refused(408, "reauth", TIMED_OUT));
    assert_reauth(guard(&app));
    assert!(!app.native_auth.state.lock().unwrap().pending);
    assert_eq!(rows(&app), before);
    let pending = app.native_auth.begin().unwrap().unwrap();
    clock.set(Ok(Moment {
        monotonic: pending.challenge.started.monotonic + CHALLENGE_LIMIT + Duration::from_nanos(1),
        wall: pending.challenge.started.wall,
    }));
    assert!(pending.challenge.is_cancelled());
    assert_eq!(pending.challenge.remaining(), Duration::ZERO);
    clock.set(Ok(pending.challenge.started));
    assert!(pending.challenge.is_cancelled());
    drop(pending);
    clock.set(Ok(at));
    assert_eq!(authenticate(app.clone()).await.0, 200);
}

#[test]
fn invalid_os_clock_fields_refuse_without_duration_normalization_or_panics() {
    for (seconds, nanos) in [(-1, 0), (0, -1), (0, 1_000_000_000), (i64::MAX, i64::MAX)] {
        assert_eq!(clock_duration(seconds, nanos), Err(VerificationError::Unavailable));
    }
    assert_eq!(clock_duration(1, 999_999_999), Ok(Duration::new(1, 999_999_999)));
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[test]
fn unsupported_production_clock_has_no_test_clock_fallback() {
    assert_eq!(continuous_time(), Err(VerificationError::Unavailable));
}

#[tokio::test]
async fn headless_actual_schedules_stay_unavailable_after_ensure_and_caller_proof_fields() {
    let (_app_dir, app, _) = app();
    let app = Arc::new(app);
    crate::functions::agent_api::tests::World { app: app.clone(), _dir: None }.ui("users:ensure", json!({}));
    let workspace = proof_workspace(&app);
    let before = lifecycle_rows(&app);
    assert_eq!(authenticate(app.clone()).await, refused(503, "unavailable", UNAVAILABLE));
    for (path, args) in schedule_calls(&workspace) {
        let mut forged = args.clone();
        forged["authenticatedAt"] = json!(crate::functions::now_ms());
        forged["proof"] = json!(true);
        assert!(matches!(lifecycle_mutation(&app, &app.identity, false, path, forged), Err(AppError::BadArgs(_))));
        assert_eq!(
            lifecycle_mutation(&app, &app.identity, false, path, args).unwrap_err().to_result()["errorData"],
            json!({ "code": "reauth", "message": REAUTH })
        );
    }
    assert_eq!(lifecycle_rows(&app), before);
}
