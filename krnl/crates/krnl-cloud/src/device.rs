//! The desktop app's sign-in to KRNL Cloud (krnl-api `cloud_device` has the protocol and the app's side).
//!
//! 1. The app sends the system browser to `GET /device/authorize` with a loopback redirect, a state and a
//!    PKCE challenge. The page names the device and asks the person to continue. Its form posts back here
//!    (same origin only), which starts the dashboard's own WorkOS sign-in with the app's request kept in
//!    the sign-in flow.
//! 2. WorkOS returns to the dashboard's callback. For an app's flow, no browser session is made: the WorkOS
//!    session is sealed into a one-use code (two minutes) and the browser goes to the app's loopback address.
//! 3. The app trades the code, its PKCE verifier and a proof of its new key for a device grant
//!    (`POST /api/device/token`). The grant has its own WorkOS session, so signing out of the dashboard in a
//!    browser leaves the app signed in, and revoking the app leaves the browser signed in.
//! 4. With the grant and a fresh proof on each request, the app lists its owner's workspaces and asks for a
//!    workspace token for one (`POST /api/device/workspaces/{id}/token`). Each token refreshes the WorkOS
//!    session (for the workspace's organisation on Team) and seals the WorkOS access token for the gateway
//!    alone (`seal`), so the app never holds a WorkOS token. The gateway opens it (`open`) and checks the
//!    grant on every request (gateway.rs).
//!
//! A grant ends when WorkOS refuses its refresh, after thirty days unused or ninety in all, when the app
//! signs out, or when the owner revokes it on the dashboard. Its workspace tokens stop working at once.

use std::collections::HashMap;
use std::sync::Arc;

use aes_gcm::aead::{Aead, Payload};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::{Form, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_api::cloud_device::{
    clean_device_name, loopback_redirect, pkce_challenge, plain_secret, proof_message, GATEWAY_PREFIX, GRANT_PREFIX,
    PROOF_HEADER, PROOF_SKEW_SECS,
};
use krnl_api::remote_auth::browser::{keyed_hash, random_token, request_origin_allowed};
use krnl_api::remote_auth::DashboardAuthError;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::gateway::{accessible_target, Target};
use crate::ui::{attr, when};
use crate::{db, db_result, escape_html, now, page, provider_page, session_digest, Dashboard, HttpResult};

/// How long the app has to trade a code.
const CODE_SECS: i64 = 2 * 60;
/// A grant unused this long ends.
pub(crate) const GRANT_IDLE_SECS: i64 = 30 * 24 * 60 * 60;
/// A grant ends this long after sign-in, used or not.
pub(crate) const GRANT_MAX_SECS: i64 = 90 * 24 * 60 * 60;
/// How long an ended grant's row is kept before a later sign-in removes it.
const GRANT_KEPT_SECS: i64 = 90 * 24 * 60 * 60;
/// The longest a workspace token lasts. It never outlasts the WorkOS access token inside it.
pub(crate) const WORKSPACE_TOKEN_SECS: i64 = 10 * 60;
/// How often a grant's last use is written down.
const SEEN_EVERY: i64 = 60;
/// The most pages of workspaces the app is given (`db::WORKSPACE_PAGE_SIZE` each).
const DEVICE_LIST_PAGES: usize = 25;
const GATEWAY_AAD: &[u8] = b"krnl-cloud gateway token/v1";

/// What the app asked for, kept in the sign-in flow.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct DeviceRequest {
    redirect_uri: String,
    state: String,
    challenge: String,
    name: String,
}

fn read_request(args: &HashMap<String, String>) -> Option<DeviceRequest> {
    let redirect = Url::parse(args.get("redirect_uri")?).ok().filter(loopback_redirect)?;
    let state = args.get("state").filter(|s| plain_secret(s))?;
    let challenge = args.get("code_challenge").filter(|s| s.len() == 43 && plain_secret(s))?;
    (args.get("code_challenge_method").map(String::as_str) == Some("S256")).then_some(())?;
    Some(DeviceRequest {
        redirect_uri: redirect.to_string(),
        state: state.clone(),
        challenge: challenge.clone(),
        name: clean_device_name(args.get("device_name").map(String::as_str).unwrap_or_default()),
    })
}

fn bad_request() -> Response {
    (
        StatusCode::BAD_REQUEST,
        page(
            "This sign-in link is not valid",
            r#"<p role="alert">Go back to KRNL OS and choose Sign in to KRNL Cloud again.</p>"#,
        ),
    )
        .into_response()
}

/// `GET /device/authorize`: name the device and ask the person to continue.
pub(crate) async fn authorize_page(Query(args): Query<HashMap<String, String>>) -> Response {
    let Some(request) = read_request(&args) else {
        return bad_request();
    };
    let hidden = |name: &str, value: &str| format!(r#"<input type="hidden" name="{name}" value="{}">"#, attr(value));
    page(
        "Sign in to KRNL OS",
        &format!(
            r#"
<p>The KRNL OS app on <strong>{}</strong> asks to open your KRNL Cloud workspaces.</p>
<p>Continue only if you started this from the app on this computer just now.</p>
<form action="/device/authorize" method="post">{}{}{}{}<input type="hidden" name="code_challenge_method" value="S256">
<button type="submit">Continue to sign in</button></form>"#,
            escape_html(&request.name),
            hidden("redirect_uri", &request.redirect_uri),
            hidden("state", &request.state),
            hidden("code_challenge", &request.challenge),
            hidden("device_name", &request.name),
        ),
    )
    .into_response()
}

/// `POST /device/authorize`, the page's form: start WorkOS sign-in for the app.
pub(crate) async fn authorize(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Form(args): Form<HashMap<String, String>>,
) -> HttpResult<Response> {
    if !headers.contains_key(header::ORIGIN) || !request_origin_allowed(&headers, |origin| origin == state.origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    let Some(request) = read_request(&args) else {
        return Ok(bad_request());
    };
    let device = serde_json::to_string(&request).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let (url, cookie) = crate::start_sign_in(&state, false, None, false, Some(device), None).await?;
    Ok(([(header::SET_COOKIE, cookie)], provider_page(&url, "Continue to sign in")).into_response())
}

/// WorkOS came back for an app's sign-in (lib.rs `callback`): keep the WorkOS session under a one-use code
/// and send the browser to the app.
pub(crate) async fn finish(
    state: &Dashboard,
    code: Option<&str>,
    verifier: &str,
    device: &str,
) -> HttpResult<Response> {
    let request: DeviceRequest = serde_json::from_str(device).map_err(|_| StatusCode::BAD_REQUEST)?;
    let code = code.filter(|code| (1..=1024).contains(&code.len())).ok_or(StatusCode::BAD_REQUEST)?;
    let identity = state.auth.exchange(code, verifier).await.map_err(|error| match error {
        DashboardAuthError::Refused | DashboardAuthError::OrganisationDenied => StatusCode::UNAUTHORIZED,
        DashboardAuthError::Unavailable => StatusCode::BAD_GATEWAY,
    })?;
    let app_code = random_token();
    let digest = keyed_hash(&state.device_key, app_code.as_bytes());
    let refresh = Zeroizing::new(identity.refresh_token);
    let ciphertext = state.seal_refresh(&digest, refresh.as_bytes())?;
    let kept = request.clone();
    db_result(
        state
            .db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let now = now();
                let email = identity.verified_email.as_deref().and_then(crate::invites::normalise_email);
                let account = db::ensure_account(&tx, &identity.subject, email.as_deref(), now)?;
                tx.execute("DELETE FROM device_codes WHERE expires_at <= ?1", [now])?;
                tx.execute(
                    "INSERT INTO device_codes (digest, account_id, workos_sid, access_until, refresh_ciphertext,
                         code_challenge, redirect_uri, device_name, expires_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        digest,
                        account,
                        identity.sid,
                        identity.access_until,
                        ciphertext,
                        kept.challenge,
                        kept.redirect_uri,
                        kept.name,
                        now + CODE_SECS
                    ],
                )?;
                tx.commit()?;
                Ok(())
            })
            .await,
    )?;
    let mut back = Url::parse(&request.redirect_uri).map_err(|_| StatusCode::BAD_REQUEST)?;
    back.query_pairs_mut().append_pair("code", &app_code).append_pair("state", &request.state);
    Ok(Redirect::to(back.as_str()).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TokenRequest {
    code: String,
    code_verifier: String,
    redirect_uri: String,
    device_key: String,
    /// Sent by apps built before the name was taken from the authorize step only. Ignored: the name kept is
    /// the one the person saw and approved in the browser.
    #[serde(default, rename = "device_name")]
    _device_name: Option<String>,
}

/// Why a request with a device credential is refused.
enum Denied {
    Status(StatusCode),
    /// The proof was the key's, for this request, but its time was too far from this clock.
    Clock,
}

impl From<StatusCode> for Denied {
    fn from(status: StatusCode) -> Self {
        Denied::Status(status)
    }
}

impl IntoResponse for Denied {
    fn into_response(self) -> Response {
        match self {
            Denied::Status(status) => status.into_response(),
            // Still a 401, and nothing is done; the app signs again with this clock instead of thinking itself
            // signed out.
            Denied::Clock => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": krnl_api::cloud_device::PROOF_CLOCK_ERROR, "now": now() })),
            )
                .into_response(),
        }
    }
}

/// Whether `proof` (`{at}.{signature}`) is `public_key`'s, for this request, at about now. A good signature
/// at the wrong time is `Clock`.
fn check_proof(
    public_key: &[u8],
    proof: Option<&str>,
    method: &str,
    path: &str,
    credential: &str,
) -> Result<(), Denied> {
    let refused = Denied::Status(StatusCode::UNAUTHORIZED);
    let Some((at, sig)) = proof.and_then(|p| p.split_once('.')) else { return Err(refused) };
    let (Ok(at), Ok(sig)) = (at.parse::<i64>(), URL_SAFE_NO_PAD.decode(sig)) else { return Err(refused) };
    let signed = ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, public_key)
        .verify(proof_message(method, path, at, credential).as_bytes(), &sig)
        .is_ok();
    if !signed {
        return Err(refused);
    }
    if (now() - at).abs() > PROOF_SKEW_SECS {
        return Err(Denied::Clock);
    }
    Ok(())
}

fn proof_header(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(PROOF_HEADER).iter();
    let (Some(one), None) = (values.next(), values.next()) else { return None };
    one.to_str().ok()
}

fn grant_digest(state: &Dashboard, grant: &str) -> [u8; 32] {
    keyed_hash(&state.device_key, grant.as_bytes())
}

/// `POST /api/device/token`: the app's code, verifier and key for a grant bound to that key.
pub(crate) async fn token(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Json(request): Json<TokenRequest>,
) -> HttpResult<Response> {
    let public_key = URL_SAFE_NO_PAD.decode(&request.device_key).map_err(|_| StatusCode::BAD_REQUEST)?;
    if public_key.len() != 65
        || public_key[0] != 4
        || !plain_secret(&request.code)
        || !plain_secret(&request.code_verifier)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Checked before the code is taken: a proof refused for its time leaves the code to be traded again.
    if let Err(denied) =
        check_proof(&public_key, proof_header(&headers), "POST", krnl_api::cloud_device::TOKEN, &request.code)
    {
        return Ok(denied.into_response());
    }
    let code_digest = keyed_hash(&state.device_key, request.code.as_bytes());
    // The code is used up here, whatever follows.
    let taken = db_result(
        state
            .db
            .run(move |conn| {
                Ok(conn
                    .query_row(
                        "DELETE FROM device_codes WHERE digest = ?1 AND expires_at > ?2
                         RETURNING account_id, workos_sid, access_until, refresh_ciphertext, code_challenge,
                                   redirect_uri, device_name",
                        params![code_digest, now()],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                                row.get::<_, Vec<u8>>(3)?,
                                row.get::<_, String>(4)?,
                                row.get::<_, String>(5)?,
                                row.get::<_, String>(6)?,
                            ))
                        },
                    )
                    .optional()?)
            })
            .await,
    )?;
    let Some((account, sid, access_until, sealed, challenge, redirect_uri, name)) = taken else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    let pkce = pkce_challenge(&request.code_verifier);
    if !bool::from(pkce.as_bytes().ct_eq(challenge.as_bytes())) || request.redirect_uri != redirect_uri {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let refresh = state.open_refresh(&code_digest, &sealed)?;
    let grant = format!("{GRANT_PREFIX}{}", random_token());
    let digest = grant_digest(&state, &grant);
    let ciphertext = state.seal_refresh(&digest, &refresh)?;
    let id = format!("dev_{}", Uuid::new_v4().simple());
    let grant_id = id.clone();
    let email = db_result(
        state
            .db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let now = now();
                // Grants that ended long ago go; the audit table keeps their events.
                tx.execute(
                    "DELETE FROM device_grants
                      WHERE account_id = ?1
                        AND (revoked_at < ?2 - ?3 OR expires_at < ?2 - ?3 OR last_used_at < ?2 - ?3 - ?4)",
                    params![account, now, GRANT_KEPT_SECS, GRANT_IDLE_SECS],
                )?;
                tx.execute(
                    "INSERT INTO device_grants (id, digest, account_id, device_name, public_key, workos_sid,
                         access_until, refresh_ciphertext, created_at, last_used_at, expires_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)",
                    params![
                        grant_id,
                        digest,
                        account,
                        name,
                        public_key,
                        sid,
                        access_until,
                        ciphertext,
                        now,
                        now + GRANT_MAX_SECS
                    ],
                )?;
                db::audit(&tx, &account, None, "device.signed_in", now)?;
                let email: Option<String> =
                    tx.query_row("SELECT verified_email FROM accounts WHERE id = ?1", [&account], |row| row.get(0))?;
                tx.commit()?;
                Ok(email)
            })
            .await,
    )?;
    Ok(Json(json!({ "grant": grant, "grant_id": id, "email": email.unwrap_or_default() })).into_response())
}

/// A live grant a request was made with.
struct Grant {
    id: String,
    digest: [u8; 32],
    account: String,
    session: db::Session,
}

/// The grant a request carries, with a fresh proof of its key for this method and path.
async fn authenticate(state: &Dashboard, headers: &HeaderMap, method: &str, path: &str) -> Result<Grant, Denied> {
    let token = krnl_api::cloud_device::bearer(headers)
        .filter(|t| t.starts_with(GRANT_PREFIX) && krnl_api::remote_auth::check_token_syntax(t, "grant").is_ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let digest = grant_digest(state, &token);
    let row = db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                Ok(conn
                    .query_row(
                        "SELECT g.id, g.account_id, g.public_key, a.workos_subject, g.workos_sid, g.access_until,
                                g.refresh_ciphertext, g.last_used_at
                           FROM device_grants g JOIN accounts a ON a.id = g.account_id
                          WHERE g.digest = ?1 AND g.revoked_at IS NULL AND g.expires_at > ?2
                            AND g.last_used_at > ?2 - ?3",
                        params![digest, now, GRANT_IDLE_SECS],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, Vec<u8>>(2)?,
                                row.get::<_, i64>(7)?,
                                db::Session {
                                    account: row.get(1)?,
                                    subject: row.get(3)?,
                                    sid: row.get(4)?,
                                    access_until: row.get(5)?,
                                    refresh_ciphertext: row.get(6)?,
                                },
                            ))
                        },
                    )
                    .optional()?)
            })
            .await,
    )?;
    let Some((id, public_key, last_used, session)) = row else { return Err(StatusCode::UNAUTHORIZED.into()) };
    check_proof(&public_key, proof_header(headers), method, path, &token)?;
    if now() - last_used >= SEEN_EVERY {
        let seen = id.clone();
        db_result(
            state
                .db
                .run(move |conn| {
                    conn.execute("UPDATE device_grants SET last_used_at = ?2 WHERE id = ?1", params![seen, now()])?;
                    Ok(())
                })
                .await,
        )?;
    }
    Ok(Grant { id, digest, account: session.account.clone(), session })
}

/// End grant `id`. Its sealed WorkOS refresh token is dropped with it: an ended grant keeps nothing that
/// could be refreshed.
fn revoke(conn: &Connection, id: &str, account: &str, event: &str) -> anyhow::Result<bool> {
    let now = now();
    let changed = conn.execute(
        "UPDATE device_grants SET revoked_at = ?3, refresh_ciphertext = X''
          WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL",
        params![id, account, now],
    )?;
    if changed > 0 {
        db::audit(conn, account, None, event, now)?;
    }
    Ok(changed > 0)
}

/// `GET /api/device/workspaces`: the signed-in person and their workspaces.
pub(crate) async fn workspaces(State(state): State<Arc<Dashboard>>, headers: HeaderMap) -> HttpResult<Response> {
    let grant = match authenticate(&state, &headers, "GET", krnl_api::cloud_device::WORKSPACES).await {
        Ok(grant) => grant,
        Err(denied) => return Ok(denied.into_response()),
    };
    let account = grant.account.clone();
    let (workspaces, email) = db_result(
        state
            .db
            .run(move |conn| {
                // Every workspace, page by page: one left off here would never become a home in the app.
                let now = now();
                let mut workspaces: Vec<db::Workspace> = Vec::new();
                for _ in 0..DEVICE_LIST_PAGES {
                    let before = match workspaces.last() {
                        None => None,
                        Some(last) => Some(Uuid::parse_str(&last.id)?),
                    };
                    let mut page = db::workspaces(conn, &account, before, now)?;
                    let more = page.len() > db::WORKSPACE_PAGE_SIZE;
                    page.truncate(db::WORKSPACE_PAGE_SIZE);
                    workspaces.extend(page);
                    if !more {
                        break;
                    }
                }
                let email: Option<String> =
                    conn.query_row("SELECT verified_email FROM accounts WHERE id = ?1", [&account], |row| row.get(0))?;
                Ok((workspaces, email))
            })
            .await,
    )?;
    let billing = state.billing.is_some();
    let listed: Vec<_> = workspaces
        .into_iter()
        .map(|w| {
            let open = crate::gateway::can_open(&w);
            let origin = w
                .slug
                .as_deref()
                .filter(|_| open)
                .map(|slug| format!("https://{slug}.{}", state.gateway.base_domain()));
            json!({
                "id": w.id, "display_name": w.display_name, "slug": w.slug, "plan": w.plan, "status": w.status,
                "origin": origin, "billing_portal": billing && w.billing_portal_available,
            })
        })
        .collect();
    Ok(Json(json!({ "email": email.unwrap_or_default(), "dashboard": state.origin, "workspaces": listed }))
        .into_response())
}

/// What a workspace token carries, sealed for the gateway.
#[derive(Serialize, Deserialize)]
pub(crate) struct Sealed {
    /// The grant it was made with.
    pub g: String,
    /// The workspace and its route generation.
    pub w: String,
    pub n: i64,
    #[serde(default)]
    pub revision: i64,
    /// When it ends (unix seconds).
    pub e: i64,
    /// The WorkOS access token the core is given.
    pub t: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

impl std::fmt::Debug for Sealed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Sealed")
            .field("g", &self.g)
            .field("w", &self.w)
            .field("n", &self.n)
            .field("e", &self.e)
            .finish()
    }
}

pub(crate) fn seal(state: &Dashboard, mut sealed: Sealed) -> HttpResult<String> {
    let token = envelope(state, &sealed)?;
    // Existing desktop clients accept at most 4096 bytes. A large JWT
    // must still work if it fitted before profiles were added.
    if sealed.profile.is_some() && krnl_api::remote_auth::check_token_syntax(&token, "the workspace token").is_err() {
        sealed.profile = None;
        return envelope(state, &sealed);
    }
    Ok(token)
}

fn envelope(state: &Dashboard, sealed: &Sealed) -> HttpResult<String> {
    let plain = Zeroizing::new(serde_json::to_vec(sealed).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    let mut nonce = [0; 12];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
    let body = state
        .gateway_cipher
        .encrypt((&nonce).into(), Payload { msg: &plain, aad: GATEWAY_AAD })
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut envelope = nonce.to_vec();
    envelope.extend(body);
    Ok(format!("{GATEWAY_PREFIX}{}", URL_SAFE_NO_PAD.encode(envelope)))
}

/// A workspace token's contents, if this dashboard sealed it and it has not run out.
pub(crate) fn open(state: &Dashboard, token: &str) -> Option<Sealed> {
    let envelope = URL_SAFE_NO_PAD.decode(token.strip_prefix(GATEWAY_PREFIX)?).ok()?;
    let (nonce, body) = envelope.split_first_chunk::<12>()?;
    let plain =
        Zeroizing::new(state.gateway_cipher.decrypt(nonce.into(), Payload { msg: body, aad: GATEWAY_AAD }).ok()?);
    let sealed: Sealed = serde_json::from_slice(&plain).ok()?;
    (sealed.e > now()).then_some(sealed)
}

/// Check both the device grant and this admission, including its revision.
pub(crate) fn grant_actor(
    conn: &Connection,
    sealed: &Sealed,
    target: &Target,
    now: i64,
) -> anyhow::Result<Option<crate::people::Actor>> {
    if sealed.w != target.id || sealed.n != target.generation {
        return Ok(None);
    }
    let owner: Option<String> = conn
        .query_row(
            "SELECT account_id FROM device_grants
              WHERE id = ?1 AND revoked_at IS NULL AND expires_at > ?2 AND last_used_at > ?2 - ?3",
            params![sealed.g, now, GRANT_IDLE_SECS],
            |row| row.get(0),
        )
        .optional()?;
    let Some(owner) = owner else { return Ok(None) };
    Ok((crate::people::revision(conn, &target.id, &owner, now)? == Some(sealed.revision))
        .then_some(crate::people::Actor { account: owner, revision: sealed.revision }))
}

/// `POST /api/device/workspaces/{id}/token`: a workspace token for one of the person's workspaces.
pub(crate) async fn workspace_token(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    if Uuid::parse_str(&id).is_err() {
        return Err(StatusCode::NOT_FOUND);
    }
    let path = krnl_api::cloud_device::workspace_token_path(&id);
    let grant = match authenticate(&state, &headers, "POST", &path).await {
        Ok(grant) => grant,
        Err(denied) => return Ok(denied.into_response()),
    };
    let lock = state.refresh_lock(grant.digest)?;
    let _one = lock.lock().await;
    // Another request may have rotated the refresh token while this one waited.
    let (grant_id, account, lookup_id) = (grant.id.clone(), grant.account.clone(), id.clone());
    let current = db_result(
        state
            .db
            .run(move |conn| {
                let ciphertext: Option<(Vec<u8>, i64)> = conn
                    .query_row(
                        "SELECT refresh_ciphertext, access_until FROM device_grants WHERE id = ?1 AND revoked_at IS NULL",
                        [&grant_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                Ok(ciphertext.map(|c| (c, accessible_target(conn, &account, &lookup_id))))
            })
            .await,
    )?;
    let Some(((ciphertext, access_until), target)) = current else { return Err(StatusCode::UNAUTHORIZED) };
    let (target, revision) = db_result(target)?.ok_or(StatusCode::NOT_FOUND)?;
    let session = db::Session { refresh_ciphertext: ciphertext, access_until, ..grant.session };
    let refresh = match state.refresh_material(grant.digest, session, target.workos_org.as_deref()).await {
        Ok(refresh) => refresh,
        Err(StatusCode::UNAUTHORIZED) => {
            // WorkOS no longer signs this person in: the grant ends.
            let (id, account) = (grant.id.clone(), grant.account.clone());
            db_result(state.db.run(move |conn| revoke(conn, &id, &account, "device.refused")).await)?;
            return Err(StatusCode::UNAUTHORIZED);
        }
        Err(status) => return Err(status),
    };
    let (grant_id, account) = (grant.id.clone(), grant.account.clone());
    let profile = refresh.profile(&state, &target, false).await;
    let kept = refresh.session;
    let check_id = id.clone();
    let still = db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                if kept.access_until <= now {
                    revoke(conn, &grant_id, &account, "device.refused")?;
                    return Ok(None);
                }
                let changed = conn.execute(
                    "UPDATE device_grants SET refresh_ciphertext = ?2, access_until = ?3
                      WHERE id = ?1 AND revoked_at IS NULL",
                    params![grant_id, kept.ciphertext, kept.access_until],
                )?;
                if changed == 0 {
                    return Ok(None);
                }
                Ok(Some((accessible_target(conn, &account, &check_id)?, kept.access_until)))
            })
            .await,
    )?;
    let Some((now_target, workos_until)) = still else { return Err(StatusCode::UNAUTHORIZED) };
    if now_target != Some((target.clone(), revision)) {
        return Err(StatusCode::NOT_FOUND);
    }
    // Keep any rotated refresh token even when it cannot open the workspace.
    if target.workos_org.is_some() && target.workos_org != refresh.org_id {
        return Err(StatusCode::FORBIDDEN);
    }
    let expires = (now() + WORKSPACE_TOKEN_SECS).min(workos_until);
    let token = seal(
        &state,
        Sealed {
            g: grant.id,
            w: target.id.clone(),
            n: target.generation,
            revision,
            e: expires,
            t: refresh.access_token.to_string(),
            profile,
        },
    )?;
    let origin = format!("https://{}", state.gateway.host(&target.slug));
    Ok(Json(json!({ "token": token, "expires_at": expires, "origin": origin })).into_response())
}

/// `POST /api/device/signout`: the app ends its own grant.
pub(crate) async fn sign_out(State(state): State<Arc<Dashboard>>, headers: HeaderMap) -> HttpResult<Response> {
    let grant = match authenticate(&state, &headers, "POST", krnl_api::cloud_device::SIGN_OUT).await {
        Ok(grant) => grant,
        Err(denied) => return Ok(denied.into_response()),
    };
    db_result(state.db.run(move |conn| revoke(conn, &grant.id, &grant.account, "device.signed_out")).await)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The owner's signed-in apps, for the dashboard: id, name, when signed in and last used.
pub(crate) fn listed(conn: &Connection, account: &str) -> anyhow::Result<Vec<(String, String, i64, i64)>> {
    let now = now();
    let mut stmt = conn.prepare(
        "SELECT id, device_name, created_at, last_used_at FROM device_grants
          WHERE account_id = ?1 AND revoked_at IS NULL AND expires_at > ?2 AND last_used_at > ?2 - ?3
          ORDER BY created_at DESC LIMIT 50",
    )?;
    let rows = stmt.query_map(params![account, now, GRANT_IDLE_SECS], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The dashboard's list of signed-in apps, each with a form to sign it out. Two apps on one system have the same name,
/// so the times say which is which.
pub(crate) fn section(devices: &[(String, String, i64, i64)], csrf: &str) -> String {
    if devices.is_empty() {
        return String::new();
    }
    let mut list = String::new();
    for (id, name, created, used) in devices {
        list.push_str(&format!(
            r#"<li><div><strong>{name}</strong><div class="facts" id="app-{id}">Signed in {} · Last used {}</div></div>
<form action="/devices/{id}/revoke" method="post"><input type="hidden" name="csrf_token" value="{csrf}"><button type="submit" aria-describedby="app-{id}">Sign out of {name}</button></form></li>"#,
            when(*created),
            when(*used),
            id = attr(id),
            name = escape_html(name),
        ));
    }
    format!(r#"<section class="devices"><h2>Signed-in apps</h2><ul>{list}</ul></section>"#)
}

/// `POST /devices/{id}/revoke`: the owner signs one of their apps out.
pub(crate) async fn revoke_page(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Form(form): Form<crate::LogoutForm>,
) -> HttpResult<Response> {
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    let owner = state.account(digest).await?;
    db_result(state.db.run(move |conn| revoke(conn, &id, &owner, "device.revoked")).await)?;
    Ok(Redirect::to("/").into_response())
}
