use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use krnl_api::remote_auth::{browser::random_token, cloud_profile};
use serde::{Deserialize, Serialize};
use tokio::time::{timeout, Instant};
use zeroize::Zeroizing;

use super::{accessible_target, one, Target};
use crate::{db, db_result, now, page, session_digest, Dashboard, HttpResult};

const HANDOFF_TTL: Duration = Duration::from_secs(60);
const MAX_PENDING: usize = 1024;
/// Handoffs one dashboard session, or one workspace, may have waiting at once. Each is redeemed
/// within seconds, so these leave room for retries while no single account can fill the map for
/// everyone else.
const MAX_PENDING_PER_SESSION: usize = 8;
const MAX_PENDING_PER_WORKSPACE: usize = 32;
const OPEN_SCRIPT: &str = include_str!("open.js");

pub(crate) struct Refresh {
    pub session: db::RefreshedSession,
    pub name: String,
    pub access_token: Zeroizing<String>,
    pub org_id: Option<String>,
}

impl Refresh {
    /// Sign once per handoff or desktop workspace token. If escrow is
    /// unavailable, keep the rotated refresh token and allow the old sign-in.
    ///
    /// `keep`: the session made with it ends when this gateway says so (browser.rs), not with the token.
    pub(crate) async fn profile(&self, state: &Dashboard, target: &Target, keep: bool) -> Option<String> {
        let worker = state.provisioning.as_ref()?;
        let workspace = target.id.parse().ok()?;
        let load = crate::providers::secrets::WorkspaceSecrets::load_escrowed(workspace, &*worker.keys);
        let Ok(Ok(keys)) = timeout(Duration::from_secs(3), load).await else {
            tracing::warn!("[gateway] {workspace}: its keys could not be read, so this sign-in brings no name");
            return None;
        };
        Some(cloud_profile::sign(
            keys.admin_token(),
            &self.access_token,
            &self.name,
            self.session.verified_email.as_deref(),
            keep,
        ))
    }
}

pub(super) fn insert_profile(headers: &mut HeaderMap, profile: Option<String>) {
    if let Some(mut value) = profile.and_then(|p| HeaderValue::from_str(&p).ok()) {
        value.set_sensitive(true);
        headers.insert(cloud_profile::HEADER, value);
    }
}

struct Handoff {
    revision: i64,
    target: Target,
    session: [u8; 32],
    token: Zeroizing<String>,
    profile: Option<String>,
    expires: Instant,
}

/// A browser receives only a one-use handle. The WorkOS token stays in the gateway process until
/// it sends the private request to the selected core.
#[derive(Default)]
pub(super) struct Pending(Mutex<HashMap<String, Handoff>>);

impl Pending {
    pub(super) fn clear(&self, workspace: &str, max_generation: Option<i64>) {
        self.0.lock().unwrap().retain(|_, handoff| {
            handoff.target.id != workspace || max_generation.is_some_and(|max| handoff.target.generation > max)
        });
    }

    fn insert(&self, handoff: Handoff) -> HttpResult<String> {
        let mut pending = self.0.lock().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let now = Instant::now();
        pending.retain(|_, handoff| handoff.expires > now);
        if pending.len() >= MAX_PENDING {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let (mut same_session, mut same_workspace) = (0, 0);
        for waiting in pending.values() {
            same_session += usize::from(waiting.session == handoff.session);
            same_workspace += usize::from(waiting.target.id == handoff.target.id);
        }
        if same_session >= MAX_PENDING_PER_SESSION || same_workspace >= MAX_PENDING_PER_WORKSPACE {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let handle = random_token();
        pending.insert(handle.clone(), handoff);
        Ok(handle)
    }

    fn take(&self, handle: &str, target: &Target) -> HttpResult<Handoff> {
        let mut pending = self.0.lock().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let now = Instant::now();
        pending.retain(|_, handoff| handoff.expires > now);
        if pending.get(handle).is_some_and(|handoff| &handoff.target == target) {
            return Ok(pending.remove(handle).expect("checked handoff under the same lock"));
        }
        Err(StatusCode::NOT_FOUND)
    }
}

pub(crate) fn can_open(workspace: &db::Workspace) -> bool {
    matches!((workspace.plan.as_str(), workspace.status.as_str()), ("solo", "active" | "ready") | ("team", "ready"))
}

/// The owner waits for a payment or for the set-up, so the status page asks until that changes.
pub(crate) fn waiting(workspace: &db::Workspace) -> bool {
    matches!(workspace.status.as_str(), "pending_checkout" | "provisioning" | "active") && !can_open(workspace)
}

pub(crate) fn open_link(workspace: &db::Workspace) -> String {
    if can_open(workspace) {
        format!(r#" <a href="/workspaces/{}/open">Open workspace</a>"#, crate::ui::attr(&workspace.id))
    } else {
        String::new()
    }
}

#[derive(Deserialize)]
pub(crate) struct Wanted {
    to: Option<String>,
}

/// Where a browser is sent to open a workspace, and the page of it that it asked for. open.js goes there
/// only if it is the workspace's own.
pub(super) fn open_path(workspace: &str, to: Option<&str>) -> String {
    let mut path = format!("/workspaces/{workspace}/open");
    if let Some(to) = to.filter(|to| to.len() <= 1024 && to.starts_with('/') && *to != "/") {
        path.push('?');
        path.push_str(&url::form_urlencoded::Serializer::new(String::new()).append_pair("to", to).finish());
    }
    path
}

pub(crate) async fn open_workspace(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    Query(page_wanted): Query<Wanted>,
    headers: HeaderMap,
    method: Method,
) -> HttpResult<Response> {
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let session = async {
        let digest = session_digest(&state, &headers)?;
        let owner = state.account(digest).await?;
        Ok((digest, owner))
    };
    let (digest, owner) = match session.await {
        Ok(session) => session,
        Err(StatusCode::UNAUTHORIZED) => {
            let id: uuid::Uuid = id.parse().map_err(|_| StatusCode::NOT_FOUND)?;
            let open = Some(open_path(&id.to_string(), page_wanted.to.as_deref()));
            let (url, cookie) =
                crate::start_flow(&state, false, false, db::AuthFlow { open, ..Default::default() }).await?;
            return Ok(([(header::SET_COOKIE, cookie)], Redirect::to(url.as_str())).into_response());
        }
        Err(status) => return Err(status),
    };
    let (target, _) = db_result(state.db.run(move |conn| accessible_target(conn, &owner, &id)).await)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let csrf = state.csrf_token(&digest);
    let view = page(
        "Opening workspace",
        &format!(
            r#"
<input type="hidden" id="csrf" value="{csrf}">
<p role="status" id="status">Signing you in…</p>
<p><a href="/">Back to your workspaces</a></p>
<noscript><p>Turn on JavaScript to open your workspace.</p></noscript>
<script src="/workspace-open.js" defer></script>"#
        ),
    );
    let tenant = state.gateway.host(&target.slug);
    let csp = HeaderValue::from_str(&format!(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'self'; connect-src 'self' https://{tenant}"
    ))
    .expect("a validated DNS hostname");
    Ok(([(header::CONTENT_SECURITY_POLICY, csp)], view).into_response())
}

pub(crate) async fn open_script() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], OPEN_SCRIPT)
}

#[derive(Serialize)]
pub(crate) struct Issued {
    origin: String,
    handoff: String,
}

pub(crate) async fn issue_handoff(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let digest = session_digest(&state, &headers)?;
    if one(&headers, "origin") != Some(state.origin.as_str()) {
        return Err(StatusCode::FORBIDDEN);
    }
    state.check_csrf(&digest, &headers, one(&headers, "x-csrf-token"))?;
    let lock = state.refresh_lock(digest)?;
    let _guard = lock.lock().await;
    let lookup_id = id.clone();
    let lookup = state
        .db
        .run(move |conn| {
            let Some(session) = db::session(conn, digest, now())? else { return Ok(None) };
            let target = accessible_target(conn, &session.account, &lookup_id)?;
            Ok(Some((session, target)))
        })
        .await;
    let (session, target) = db_result(lookup)?.ok_or(StatusCode::UNAUTHORIZED)?;
    let (target, revision) = target.ok_or(StatusCode::NOT_FOUND)?;
    // The sign-in goes to the core next. Wake it before the handoff's minute starts.
    let _using = match &state.provisioning {
        Some(worker) => match worker.engage(&state.db, &target.id).await {
            Ok(using) => Some(using),
            Err(_) => return Ok(super::idle::waking(5)),
        },
        None => None,
    };
    let refresh = state.refresh_session(digest, session, target.workos_org.as_deref()).await?;
    let profile = refresh.profile(&state, &target, true).await;
    let gateway = state.gateway.clone();
    db_result(
        state
            .db
            .run(move |conn| {
                let Some(owner) = db::keep_refresh(conn, digest, refresh.session)? else {
                    return Ok(Err(StatusCode::UNAUTHORIZED));
                };
                if accessible_target(conn, &owner, &id)?.as_ref() != Some(&(target.clone(), revision)) {
                    return Ok(Err(StatusCode::NOT_FOUND));
                }
                // Keep any rotated refresh token even when it cannot open the workspace.
                if target.workos_org.is_some() && target.workos_org != refresh.org_id {
                    return Ok(Err(StatusCode::FORBIDDEN));
                }
                let origin = format!("https://{}", gateway.host(&target.slug));
                let issued = gateway
                    .handoffs
                    .insert(Handoff {
                        revision,
                        target,
                        session: digest,
                        token: refresh.access_token,
                        profile,
                        expires: Instant::now() + HANDOFF_TTL,
                    })
                    .map(|handoff| Json(Issued { origin, handoff }).into_response());
                Ok(issued)
            })
            .await,
    )?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Redeem {
    handoff: String,
}

pub(super) async fn redeem(
    state: &Dashboard,
    target: &Target,
    req: Request,
) -> HttpResult<(Request, super::browser::Session)> {
    if one(req.headers(), "origin") != Some(state.origin.as_str()) {
        return Err(StatusCode::NOT_FOUND);
    }
    if one(req.headers(), "content-type") != Some("application/json") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (mut parts, body) = req.into_parts();
    let bytes = timeout(Duration::from_secs(10), to_bytes(body, 256))
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let Redeem { handoff } = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
    let Handoff { target: taken, session, token, profile, revision, .. } =
        state.gateway.handoffs.take(&handoff, target)?;
    let active = db_result(
        state
            .db
            .run(move |conn| {
                let Some(owner) = db::session_owner(conn, session, now())? else { return Ok(None) };
                Ok((accessible_target(conn, &owner, &taken.id)? == Some((taken, revision))).then_some(owner))
            })
            .await,
    )?;
    let account = active.ok_or(StatusCode::NOT_FOUND)?;
    #[derive(Serialize)]
    struct SessionRequest<'a> {
        token: &'a str,
    }
    let body = serde_json::to_vec(&SessionRequest { token: &token }).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    parts.headers.clear();
    insert_profile(&mut parts.headers, profile);
    parts.headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    parts.headers.insert(header::ORIGIN, HeaderValue::from_str(&state.origin).expect("validated dashboard origin"));
    Ok((
        Request::from_parts(parts, Body::from(body)),
        super::browser::Session { account, revision, dashboard: session },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handoff(workspace: &str, session: u8) -> Handoff {
        Handoff {
            revision: 0,
            target: Target {
                id: workspace.into(),
                slug: workspace.into(),
                upstream: "10.0.0.1:8080".parse().unwrap(),
                generation: 1,
                workos_org: None,
            },
            session: [session; 32],
            token: Zeroizing::new("token".into()),
            profile: None,
            expires: Instant::now() + HANDOFF_TTL,
        }
    }

    #[test]
    fn one_session_or_workspace_cannot_fill_the_map_for_everyone() {
        let pending = Pending::default();
        for _ in 0..MAX_PENDING_PER_SESSION {
            pending.insert(handoff("ws_a", 1)).unwrap();
        }
        assert_eq!(pending.insert(handoff("ws_a", 1)), Err(StatusCode::TOO_MANY_REQUESTS));
        // Another session, on another workspace, is untouched.
        pending.insert(handoff("ws_b", 2)).unwrap();

        // Many sessions on one workspace stop at that workspace's share.
        let pending = Pending::default();
        for session in 0..MAX_PENDING_PER_WORKSPACE {
            pending.insert(handoff("ws_a", session as u8)).unwrap();
        }
        assert_eq!(pending.insert(handoff("ws_a", 200)), Err(StatusCode::TOO_MANY_REQUESTS));
        pending.insert(handoff("ws_b", 200)).unwrap();
    }
}
