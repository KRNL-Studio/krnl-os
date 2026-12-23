//! Browser approval for a standalone WorkOS home. Pending requests and codes live only
//! in this process. A grant refers to the approving session by hash. It cannot become a
//! browser session and has neither a WorkOS token nor a copy of the browser cookie.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Form, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_core::access::{Role, Viewer};
use krnl_store::rusqlite::params;
use krnl_store::{Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::browser::{cookie, http_only_cookie, random_token, request_origin_allowed};
use super::{invites, session, sha256, Verified};
use crate::cloud_device as protocol;
use crate::{json_answer, App};

const CODE_SECONDS: i64 = 120;
const IDLE: i64 = 30 * 86400;
const LIFETIME: i64 = 90 * 86400;
const RESUME: &str = "/device/resume";
const MAX_PENDING: usize = 2048;
// Reserve half the places for approvals and codes bound to a signed-in session.
const MAX_LOGINS: usize = MAX_PENDING / 2;

pub(crate) fn enabled(app: &App) -> bool {
    app.provisioned_workspace.is_none() && app.remote_auth.has_authkit() && app.public_origin.get().is_some()
}

#[derive(Default)]
pub(crate) struct Devices {
    limit: invites::Limiter,
    pending: Mutex<HashMap<String, Pending>>,
    #[cfg(test)]
    pub(crate) clock: std::sync::atomic::AtomicI64,
}

struct Pending {
    request: Authorize,
    step: Step,
    expires: i64,
}

#[derive(PartialEq)]
enum Step {
    Login,
    Approval([u8; 32], String),
    Exchange([u8; 32], String),
}

impl Devices {
    fn now(&self) -> i64 {
        #[cfg(test)]
        if let now @ 1.. = self.clock.load(std::sync::atomic::Ordering::Relaxed) {
            return now;
        }
        jiff::Timestamp::now().as_second()
    }

    fn keep(&self, request: Authorize, step: Step) -> Result<String, StatusCode> {
        let now = self.now();
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, p| p.expires > now);
        let logins_full =
            step == Step::Login && pending.values().filter(|p| p.step == Step::Login).count() >= MAX_LOGINS;
        if logins_full || pending.len() >= MAX_PENDING {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let expires = now + if matches!(step, Step::Exchange(..)) { CODE_SECONDS } else { 600 };
        let id = random_token();
        pending.insert(id.clone(), Pending { request, step, expires });
        Ok(id)
    }

    fn take(&self, id: &str) -> Result<Pending, StatusCode> {
        self.pending.lock().unwrap().remove(id).filter(|p| p.expires > self.now()).ok_or(StatusCode::BAD_REQUEST)
    }
}

pub(crate) fn routes(app: Arc<App>) -> Router<Arc<App>> {
    Router::new()
        .route(protocol::AUTHORIZE, get(authorize).post(approve))
        .route(RESUME, get(resume))
        .route(protocol::TOKEN, post(exchange))
        .route_layer(middleware::from_fn_with_state(app, limited))
        // A busy sign-in route must never stop a verified caller revoking a grant.
        .route(protocol::SIGN_OUT, post(sign_out))
        .route(invites::ADMIN_DEVICES, get(list))
        .route(&format!("{}/{{id}}", invites::ADMIN_DEVICES), delete(revoke))
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::map_response(private_response))
}

async fn limited(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|p| p.0);
    let ip = crate::pair::client_address(peer).unwrap_or_default();
    if !app.remote_auth.desktop.limit.take(&ip, 60) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    next.run(req).await
}

async fn private_response(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.entry(header::REFERRER_POLICY).or_insert(HeaderValue::from_static("no-referrer"));
    res
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Authorize {
    redirect_uri: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
    device_name: String,
    device_key: String,
}

fn resume_cookie(app: &App) -> &'static str {
    if session::insecure(app) {
        "krnl_desktop"
    } else {
        "__Host-krnl_desktop"
    }
}

fn continuation(app: &App, id: &str, age: u64) -> HeaderValue {
    let attrs = if session::insecure(app) { "Path=/; SameSite=Lax" } else { "Path=/; Secure; SameSite=Lax" };
    http_only_cookie(resume_cookie(app), id, attrs, age)
}

pub(super) fn after_login(app: &App, headers: &HeaderMap, mut res: Response) -> Response {
    if enabled(app)
        && cookie(headers, resume_cookie(app)).is_some_and(|id| {
            app.remote_auth.desktop.pending.lock().unwrap().get(id).is_some_and(|p| p.step == Step::Login)
        })
    {
        res.headers_mut().insert(header::LOCATION, HeaderValue::from_static(RESUME));
    }
    res
}

type Answer = Result<Response, StatusCode>;

async fn authorize(State(app): State<Arc<App>>, Query(mut request): Query<Authorize>, headers: HeaderMap) -> Answer {
    let redirect = Url::parse(&request.redirect_uri).map_err(|_| StatusCode::BAD_REQUEST)?;
    if !protocol::loopback_redirect(&redirect)
        || redirect.host_str() != Some("127.0.0.1")
        || redirect.as_str() != request.redirect_uri
        || !protocol::plain_secret(&request.state)
        || request.code_challenge_method != "S256"
        || !URL_SAFE_NO_PAD.decode(&request.code_challenge).is_ok_and(|k| k.len() == 32)
        || !URL_SAFE_NO_PAD.decode(&request.device_key).is_ok_and(|k| k.len() == 65 && k[0] == 4)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    request.device_name = protocol::clean_device_name(&request.device_name);
    if !session::has_authkit_session(&app, &headers) {
        let id = app.remote_auth.desktop.keep(request, Step::Login)?;
        let mut res = Redirect::to(session::SIGN_IN).into_response();
        res.headers_mut().append(header::SET_COOKIE, continuation(&app, &id, 600));
        return Ok(res);
    }
    review(&app, &headers, request).await
}

async fn resume(State(app): State<Arc<App>>, headers: HeaderMap) -> Answer {
    let id = cookie(&headers, resume_cookie(&app)).ok_or(StatusCode::BAD_REQUEST)?;
    let Pending { request, step: Step::Login, .. } = app.remote_auth.desktop.take(id)? else {
        return Err(StatusCode::BAD_REQUEST);
    };
    let mut res = review(&app, &headers, request).await?;
    res.headers_mut().append(header::SET_COOKIE, continuation(&app, "", 0));
    Ok(res)
}

fn origin(app: &App) -> String {
    app.public_origin.get().expect("desktop routes have a public origin").origin().ascii_serialization()
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

async fn review(app: &Arc<App>, headers: &HeaderMap, request: Authorize) -> Answer {
    let current = match session::current(app, headers).await {
        Ok(c) => c,
        Err(res) => return Ok(res),
    };
    let device = escape(&request.device_name);
    let server = escape(&origin(app));
    let person = escape(&current.verified.identity.email);
    let ticket = app
        .remote_auth
        .desktop
        .keep(request, Step::Approval(current.id_hash, current.verified.identity.token_identifier.clone()))?;
    let mut res = Html(crate::theme::page(
        "Sign in to KRNL OS",
        "",
        &format!(
            r#"<h1 class="long">Sign in to the desktop app<i>?</i></h1>
<p><strong><bdi>{device}</bdi></strong> wants to open <strong>{server}</strong> as <bdi>{person}</bdi>.</p>
<p>Only approve if you started this sign-in on this computer.</p>
<form method="post" action="/device/authorize" class="actions"><input type="hidden" name="ticket" value="{ticket}">
<button name="decision" value="deny">Cancel</button><button name="decision" value="allow">Approve</button>
</form>"#
        ),
    ))
    .into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        crate::theme::policy("frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    );
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("same-origin"));
    Ok(current.with_renewed_cookie(app, headers, res))
}

#[derive(Deserialize)]
struct Decision {
    ticket: String,
    decision: String,
}

async fn approve(State(app): State<Arc<App>>, headers: HeaderMap, Form(form): Form<Decision>) -> Answer {
    let issuer = origin(&app);
    if !headers.contains_key(header::ORIGIN) || !request_origin_allowed(&headers, |o| o == issuer) {
        return Err(StatusCode::FORBIDDEN);
    }
    let current = match session::current(&app, &headers).await {
        Ok(c) => c,
        Err(res) => return Ok(res),
    };
    let devices = &app.remote_auth.desktop;
    let pending = devices.take(&form.ticket)?;
    if pending.step != Step::Approval(current.id_hash, current.verified.identity.token_identifier.clone())
        || app.remote_auth.sessions.authkit_caller(&current.id_hash).is_none()
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let mut url = Url::parse(&pending.request.redirect_uri).map_err(|_| StatusCode::BAD_REQUEST)?;
    url.query_pairs_mut().append_pair("state", &pending.request.state).append_pair("iss", &issuer);
    if form.decision == "allow" {
        let code = devices
            .keep(pending.request, Step::Exchange(current.id_hash, current.verified.identity.token_identifier))?;
        url.query_pairs_mut().append_pair("code", &code);
    } else {
        url.query_pairs_mut().append_pair("error", "access_denied");
    }
    // Chromium checks form-action at each redirect. End the form here and let a new
    // document navigate to the loopback listener, even when the person cancelled.
    let callback = escape(url.as_str()).replace('"', "&quot;");
    let mut res = Html(crate::theme::page(
        "Return to KRNL OS",
        &format!(r#"<meta http-equiv="refresh" content="0;url={callback}">"#),
        &format!(
            r#"{}<p>The app opens on its own. If it does not, use the button.</p>
<p class="primary"><a href="{callback}">Return to the KRNL OS desktop app</a></p>"#,
            crate::theme::title("Return to KRNL OS")
        ),
    ))
    .into_response();
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        crate::theme::policy("frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
    );
    Ok(res)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Exchange {
    code: String,
    code_verifier: String,
    redirect_uri: String,
    device_key: String,
}

enum Refusal {
    Invalid,
    Clock(i64),
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::Invalid => json_answer(StatusCode::UNAUTHORIZED, json!({"error":"unauthenticated"})),
            Self::Clock(now) => {
                let mut res =
                    json_answer(StatusCode::UNAUTHORIZED, json!({"error":protocol::PROOF_CLOCK_ERROR,"now":now}));
                res.headers_mut().insert(protocol::CLOCK_HEADER, now.into());
                res
            }
        }
    }
}

fn check_proof(
    headers: &HeaderMap,
    key: &[u8],
    method: &str,
    target: &str,
    credential: &str,
    now: i64,
) -> Result<Option<[u8; 32]>, Refusal> {
    let mut proofs = headers.get_all(protocol::PROOF_HEADER).iter();
    let Some(proof) = proofs.next().and_then(|p| p.to_str().ok()) else {
        return Err(Refusal::Invalid);
    };
    if proofs.next().is_some() {
        return Err(Refusal::Invalid);
    }
    let (digest, at, signature) = if let Some(rest) = proof.strip_prefix("v2.") {
        let (at, rest) = rest.split_once('.').ok_or(Refusal::Invalid)?;
        let (text, signature) = rest.split_once('.').ok_or(Refusal::Invalid)?;
        let mut digest = [0; 32];
        hex::decode_to_slice(text, &mut digest).map_err(|_| Refusal::Invalid)?;
        (Some(digest), at, signature)
    } else {
        // Remove standalone v1 after one compatibility release, once 0.1.1 apps retire.
        let (at, signature) = proof.split_once('.').ok_or(Refusal::Invalid)?;
        (None, at, signature)
    };
    let at = at.parse::<i64>().map_err(|_| Refusal::Invalid)?;
    let signature = URL_SAFE_NO_PAD.decode(signature).map_err(|_| Refusal::Invalid)?;
    let message = match &digest {
        Some(hash) => protocol::proof_message_v2(method, target, at, credential, hash),
        None => protocol::proof_message(method, target, at, credential),
    };
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, key)
        .verify(message.as_bytes(), &signature)
        .map_err(|_| Refusal::Invalid)?;
    if now.abs_diff(at) > protocol::PROOF_SKEW_SECS as u64 {
        return Err(Refusal::Clock(now));
    }
    Ok(digest)
}

fn digest(token: &str) -> String {
    hex::encode(sha256(token.as_bytes()))
}

fn person(r: &Read, subject: &str) -> anyhow::Result<Option<Viewer>> {
    let krnl_store::sign_in::Binding::Bound { user_id, .. } = krnl_store::sign_in::bound_user(r, subject)? else {
        return Ok(None);
    };
    let Some(user) = r.get(krnl_core::Table::Users, &user_id)? else { return Ok(None) };
    Ok(Some(crate::access::viewer_of(r, &user)?))
}

/// An account with no membership history may still be setting up its first workspace.
fn allowed(r: &Read, subject: &str) -> anyhow::Result<bool> {
    use krnl_store::sign_in::{bound_user, Binding};
    let Binding::Bound { user_id, .. } = bound_user(r, subject)? else { return Ok(true) };
    let Some(user) = r.get(krnl_core::Table::Users, &user_id)? else { return Ok(false) };
    if user.contains_key("deletion") {
        return Ok(false);
    }
    Ok(r.first(krnl_core::Table::Members, &[("userId", json!(user_id))])?.is_none()
        || !crate::access::viewer_of(r, &user)?.memberships.is_empty())
}

/// Called inside the membership change. Rejoining later cannot revive a grant.
pub(crate) fn remove_person(app: &App, w: &Write, user: &str) -> anyhow::Result<()> {
    delete_grants(
        app,
        w,
        "delete from desktopGrants where subject in
        (select doc ->> '$.tokenIdentifier' from deviceSignIns where doc ->> '$.userId' = ?1) returning id",
        [user],
    )
}

fn delete_grants(app: &App, w: &Write, sql: &str, args: impl krnl_store::rusqlite::Params) -> anyhow::Result<()> {
    let ids = w.conn().prepare(sql)?.query_map(args, |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    if !ids.is_empty() {
        let hub = app.hub.clone();
        w.on_commit(move || hub.revoke_devices(&ids));
    }
    Ok(())
}

async fn exchange(State(app): State<Arc<App>>, req: Request) -> Answer {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 8192).await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let headers = parts.headers.clone();
    let Json(input) = Json::<Exchange>::from_request(Request::from_parts(parts, Body::from(bytes.clone())), &())
        .await
        .map_err(|e| e.status())?;
    let devices = &app.remote_auth.desktop;
    let now = devices.now();
    let key = URL_SAFE_NO_PAD.decode(&input.device_key).map_err(|_| StatusCode::BAD_REQUEST)?;
    if !protocol::plain_secret(&input.code) || !protocol::plain_secret(&input.code_verifier) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Check the signature and time first. A clock correction must not spend the code.
    match check_proof(&headers, &key, "POST", protocol::TOKEN, &input.code, now) {
        Err(reason) => return Ok(reason.into_response()),
        Ok(Some(hash)) if hash != sha256(&bytes) => return Ok(Refusal::Invalid.into_response()),
        _ => {}
    }
    let Pending { request, step: Step::Exchange(session, subject), .. } = devices.take(&input.code)? else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if request.redirect_uri != input.redirect_uri
        || request.device_key != input.device_key
        || request.code_challenge != protocol::pkce_challenge(&input.code_verifier)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let caller = session::desktop(&app, session).await;
    let caller = match caller {
        Ok(v) => v,
        Err(res) => return Ok(res),
    };
    if caller.identity.token_identifier != subject {
        return Err(StatusCode::FORBIDDEN);
    }
    let grant = format!("{}{}", protocol::HOME_PREFIX, random_token());
    let hash = digest(&grant);
    let id = invites::public_id("dev");
    let answer = json!({"grant":grant,"grant_id":id,"email":caller.identity.email});
    let saved = session::blocking(&app, move |app| app.store.write(|w| {
        if !allowed(w, &subject)? || !app.remote_auth.sessions.live(&session) {
            return Ok(false);
        }
        let db = w.conn();
        delete_grants(app, w, "delete from desktopGrants where created <= ?1 or seen <= ?2 or session not in (select id_hash from browserSessions) returning id",
            params![now-LIFETIME, now-IDLE])?;
        Ok(db.execute("insert into desktopGrants(hash,id,session,subject,device,public,created,seen)
             select ?1,?2,?3,?4,?5,?6,?7,?7 where (select count(*) from desktopGrants where subject = ?4) < 1000",
             params![hash,id,hex::encode(session),subject,request.device_name,key,now])? == 1)
    })).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if !saved {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(json_answer(StatusCode::OK, answer))
}

struct Grant {
    id: String,
    subject: String,
    session: [u8; 32],
    key: Vec<u8>,
    seen: i64,
}

fn session_hash(text: &str) -> anyhow::Result<[u8; 32]> {
    let mut bytes = [0; 32];
    hex::decode_to_slice(text, &mut bytes)?;
    Ok(bytes)
}

fn grant(r: &Read, hash: &str, now: i64) -> anyhow::Result<Option<Grant>> {
    let mut stmt = r.conn().prepare(
        "select id,subject,session,public,seen from desktopGrants
        where hash = ?1 and created > ?2 and seen > ?3",
    )?;
    let mut rows = stmt.query(params![hash, now - LIFETIME, now - IDLE])?;
    let Some(row) = rows.next()? else { return Ok(None) };
    Ok(Some(Grant {
        id: row.get(0)?,
        subject: row.get(1)?,
        session: session_hash(&row.get::<_, String>(2)?)?,
        key: row.get(3)?,
        seen: row.get(4)?,
    }))
}

#[derive(Clone)]
pub(crate) struct DeviceId {
    pub(crate) id: String,
    pub(crate) session: [u8; 32],
}

/// Verify against the original request target before the router normalises it. Check again
/// after any WorkOS round trip in case the device was revoked while it waited.
pub(super) async fn authenticate(app: &Arc<App>, req: &mut Request, token: &str) -> Result<Verified, Response> {
    let refused = || Refusal::Invalid.into_response();
    let unavailable = |_| StatusCode::SERVICE_UNAVAILABLE.into_response();
    let devices = &app.remote_auth.desktop;
    let now = devices.now();
    let hash = digest(token);
    let found = session::blocking(app, move |app| app.store.read(|r| grant(r, &hash, now)))
        .await
        .map_err(unavailable)?
        .ok_or_else(refused)?;
    let target = req.uri().path_and_query().map_or("/", |v| v.as_str());
    if let Some(expected) = check_proof(req.headers(), &found.key, req.method().as_str(), target, token, now)
        .map_err(IntoResponse::into_response)?
    {
        // Match the desktop request cap. Route extractors still enforce their own smaller limits.
        let bytes = axum::body::to_bytes(std::mem::take(req.body_mut()), 32 * 1024 * 1024)
            .await
            .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE.into_response())?;
        if sha256(&bytes) != expected {
            return Err(refused());
        }
        *req.body_mut() = Body::from(bytes);
    }
    let caller = session::desktop(app, found.session).await?;
    if caller.identity.token_identifier != found.subject {
        return Err(refused());
    }
    let device = DeviceId { id: found.id.clone(), session: found.session };
    let live = session::blocking(app, move |app| {
        let check = |r: &Read| -> anyhow::Result<bool> {
            Ok(r.conn().query_row("select exists(select 1 from desktopGrants where id=?1)", [&found.id], |row| {
                row.get::<_, bool>(0)
            })? && allowed(r, &found.subject)?)
        };
        if now - found.seen < 300 || app.read_only() {
            app.store.read(check)
        } else {
            app.store.write(|w| {
                if !check(w)? {
                    return Ok(false);
                }
                w.conn().execute("update desktopGrants set seen=max(seen,?1) where id=?2", params![now, found.id])?;
                Ok(true)
            })
        }
    })
    .await
    .map_err(unavailable)?;
    if !live {
        return Err(refused());
    }
    req.extensions_mut().insert(device);
    Ok(caller)
}

async fn sign_out(State(app): State<Arc<App>>, device: Option<Extension<DeviceId>>) -> Answer {
    let Some(Extension(DeviceId { id, .. })) = device else { return Err(StatusCode::UNAUTHORIZED) };
    session::blocking(&app, move |app| {
        app.store.write(|w| {
            delete_grants(app, w, "delete from desktopGrants where id=?1 returning id", [id])?;
            Ok(())
        })
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(json_answer(StatusCode::OK, json!({"ok":true})))
}

#[derive(Deserialize)]
struct DeviceScope {
    #[serde(default)]
    mine: bool,
}

async fn list(State(app): State<Arc<App>>, headers: HeaderMap, Query(scope): Query<DeviceScope>) -> Answer {
    manage(&app, &headers, scope, None).await
}

async fn revoke(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(scope): Query<DeviceScope>,
) -> Answer {
    manage(&app, &headers, scope, Some(id)).await
}

/// A person can manage their own devices. A workspace owner can also manage devices
/// belonging to a member of that workspace. A server admin can manage all of them.
async fn manage(app: &Arc<App>, headers: &HeaderMap, scope: DeviceScope, remove: Option<String>) -> Answer {
    let who = super::verified_caller(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let answer = session::blocking(app, move |app| {
        let visible = |r: &Read| -> anyhow::Result<Vec<Value>> {
            let now = app.remote_auth.desktop.now();
            let caller = &who.identity.token_identifier;
            let me = person(r, caller)?;
            let mut stmt = r.conn().prepare(
                "select id,session,subject,device,created,seen from desktopGrants
                where created > ?1 and seen > ?2 and (?3 is null or id=?3) order by seen desc",
            )?;
            let mut rows = stmt.query(params![now - LIFETIME, now - IDLE, remove])?;
            let mut devices = Vec::new();
            while let Some(row) = rows.next()? {
                let session = session_hash(&row.get::<_, String>(1)?)?;
                let Some(v) = app.remote_auth.sessions.authkit_caller(&session) else { continue };
                let subject: String = row.get(2)?;
                if subject != v.identity.token_identifier || (scope.mine && &subject != caller) {
                    continue;
                }
                if !who.is_admin && &subject != caller {
                    let Some(me) = &me else { continue };
                    let Some(other) = person(r, &subject)? else { continue };
                    if me.user_id != other.user_id
                        && !me.memberships.iter().any(|(ws, m)| m.role == Role::Owner && other.membership(ws).is_some())
                    {
                        continue;
                    }
                }
                devices.push(json!({"id":row.get::<_,String>(0)?, "device":row.get::<_,String>(3)?,
                    "createdAt":row.get::<_,i64>(4)? * 1000,"lastUsedAt":row.get::<_,i64>(5)? * 1000,
                    "user":{"id":subject,"name":v.identity.name,"email":v.identity.email,"admin":v.is_admin}}));
            }
            Ok(devices)
        };
        if let Some(id) = &remove {
            app.store.write(|w| {
                if visible(w)?.is_empty() {
                    return Ok(None);
                }
                delete_grants(app, w, "delete from desktopGrants where id=?1 returning id", [id])?;
                Ok(Some(json!({"ok":true})))
            })
        } else {
            app.store.read(|r| Ok(Some(json!({"devices":visible(r)?}))))
        }
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    .ok_or(StatusCode::NOT_FOUND)?;
    Ok(json_answer(StatusCode::OK, answer))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_in_approval_and_exchange_have_room_when_logins_are_full() {
        let devices = Devices::default();
        devices.clock.store(2_000_000_000, std::sync::atomic::Ordering::Relaxed);
        let key = protocol::client::DeviceKey::generate().unwrap().public();
        let request = || Authorize {
            redirect_uri: "http://127.0.0.1:47515/callback".into(),
            state: random_token(),
            code_challenge: protocol::pkce_challenge(&random_token()),
            code_challenge_method: "S256".into(),
            device_name: "Laptop".into(),
            device_key: key.clone(),
        };
        for _ in 0..MAX_LOGINS {
            devices.keep(request(), Step::Login).unwrap();
        }
        assert_eq!(devices.keep(request(), Step::Login), Err(StatusCode::TOO_MANY_REQUESTS));
        let ticket = devices.keep(request(), Step::Approval([1; 32], "person".into())).unwrap();
        let approved = devices.take(&ticket).unwrap();
        let code = devices.keep(approved.request, Step::Exchange([1; 32], "person".into())).unwrap();
        assert!(matches!(devices.take(&code).unwrap().step, Step::Exchange(..)));
        devices.clock.fetch_add(600, std::sync::atomic::Ordering::Relaxed);
        devices.keep(request(), Step::Login).unwrap();
    }
}
