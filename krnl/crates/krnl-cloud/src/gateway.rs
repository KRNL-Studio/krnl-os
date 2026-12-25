//! Route an assigned workspace host to its private core.

pub(crate) mod browser;
mod handoff;
pub(crate) mod idle;
mod proxy;
mod storage;

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};

use anyhow::{ensure, Result};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri, Version};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use krnl_api::hosted::ProxyNet;
use krnl_store::rusqlite::{Connection, OptionalExtension};
use tokio::sync::watch;
use tower::ServiceExt;
use url::Url;

use crate::provisioning::sleep::InUse;
use crate::{db, db_result, Dashboard};

pub(crate) use handoff::{can_open, issue_handoff, open_link, open_script, open_workspace, waiting, Refresh};

pub(crate) struct Config {
    base_domain: String,
    dashboard_host: String,
    trusted_fly_proxies: Vec<ProxyNet>,
}

impl Config {
    pub(crate) fn new(base_domain: String, callback: &Url, trusted_proxies: Option<&str>) -> Result<Self> {
        let label = |s: &str| {
            (1..=63).contains(&s.len())
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        };
        ensure!(
            base_domain.len() <= 212
                && base_domain.contains('.')
                && base_domain.split('.').all(label)
                && matches!(Url::parse(&format!("https://{base_domain}"))?.host(), Some(url::Host::Domain(_))),
            "KRNL_CLOUD_BASE_DOMAIN must be a lowercase DNS domain"
        );
        let dashboard_host = format!("app.{base_domain}");
        ensure!(
            callback.host_str() == Some(&dashboard_host) && callback.port().is_none(),
            "KRNL_CLOUD_CALLBACK_URL must use app.<KRNL_CLOUD_BASE_DOMAIN> on the standard HTTPS port"
        );
        let mut trusted_fly_proxies = Vec::<ProxyNet>::new();
        if let Some(proxies) = trusted_proxies {
            for net in proxies.split(',') {
                let error = "KRNL_CLOUD_TRUSTED_FLY_PROXIES must contain explicit proxy CIDRs";
                let net: ProxyNet = net.parse().map_err(|_| anyhow::anyhow!("{error}"))?;
                ensure!(
                    !net.contains(std::net::Ipv4Addr::UNSPECIFIED.into())
                        && !net.contains(std::net::Ipv6Addr::UNSPECIFIED.into()),
                    "{error}"
                );
                trusted_fly_proxies.push(net);
            }
        }
        Ok(Self { base_domain, dashboard_host, trusted_fly_proxies })
    }

    pub(crate) fn base_domain(&self) -> &str {
        &self.base_domain
    }
}

type RouteKey = (String, i64, Vec<String>);
type ActiveRoutes = Arc<Mutex<HashMap<RouteKey, ConnectionGroup>>>;

struct ConnectionGroup {
    signal: Arc<watch::Sender<bool>>,
    count: usize,
}

pub(crate) struct ConnectionGuard {
    routes: ActiveRoutes,
    key: RouteKey,
    group: Arc<watch::Sender<bool>>,
    /// Keeps a trial awake until the response has been sent (provisioning/sleep.rs).
    using: Option<InUse>,
}

impl ConnectionGuard {
    pub(crate) fn revoked(&self) -> impl Future<Output = ()> + use<> {
        proxy::disconnected(self.group.subscribe())
    }

    pub(crate) fn wrap(self, body: axum::body::Body) -> axum::body::Body {
        proxy::revocable_body(body, self)
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let mut routes = self.routes.lock().unwrap();
        if let Some(group) = routes.get_mut(&self.key).filter(|group| Arc::ptr_eq(&group.signal, &self.group)) {
            group.count -= 1;
            if group.count == 0 {
                routes.remove(&self.key);
            }
        }
    }
}

pub(crate) struct Gateway {
    config: Config,
    handoffs: handoff::Pending,
    active: ActiveRoutes,
}

impl Gateway {
    pub(crate) fn new(config: Config) -> Self {
        Self { config, handoffs: Default::default(), active: Default::default() }
    }

    pub(crate) fn track(&self, workspace: &str, generation: i64) -> ConnectionGuard {
        self.track_people(workspace, generation, Vec::new())
    }

    pub(crate) fn track_people(&self, workspace: &str, generation: i64, accounts: Vec<String>) -> ConnectionGuard {
        let key = (workspace.to_owned(), generation, accounts);
        let mut routes = self.active.lock().unwrap();
        let group = routes
            .entry(key.clone())
            .or_insert_with(|| ConnectionGroup { signal: Arc::new(watch::Sender::new(false)), count: 0 });
        group.count += 1;
        ConnectionGuard { routes: self.active.clone(), key, group: group.signal.clone(), using: None }
    }

    pub(crate) fn disconnect_person(&self, workspace: &str, account: &str) {
        self.active.lock().unwrap().retain(|(id, _, accounts), group| {
            if id == workspace && accounts.iter().any(|a| a == account) {
                group.signal.send_replace(true);
                return false;
            }
            true
        });
    }

    /// Cut off someone, or one of their AIs, in every workspace.
    pub(crate) fn disconnect_everywhere(&self, account: &str) {
        self.active.lock().unwrap().retain(|(_, _, accounts), group| {
            if accounts.iter().any(|a| a == account) {
                group.signal.send_replace(true);
                return false;
            }
            true
        });
    }

    /// Agent keys and pairing codes only name a person inside the core.
    pub(crate) fn disconnect_unattributed(&self, workspace: &str) {
        self.active.lock().unwrap().retain(|(id, _, accounts), group| {
            if id == workspace && accounts.is_empty() {
                group.signal.send_replace(true);
                return false;
            }
            true
        });
    }

    pub(crate) fn disconnect_workspace(&self, workspace_id: &str, max_generation: Option<i64>) {
        self.handoffs.clear(workspace_id, max_generation);
        self.drop_connections(workspace_id, max_generation);
    }

    /// Close what is open and keep a sign-in that is on its way.
    pub(crate) fn drop_connections(&self, workspace_id: &str, max_generation: Option<i64>) {
        self.active.lock().unwrap().retain(|(id, generation, _), group| {
            if id == workspace_id && max_generation.is_none_or(|max| *generation <= max) {
                group.signal.send_replace(true);
                return false;
            }
            true
        });
    }

    pub(crate) fn dashboard_host(&self) -> &str {
        &self.config.dashboard_host
    }

    fn slug(&self, host: &str) -> Option<String> {
        let label = host.strip_suffix(&self.config.base_domain)?.strip_suffix('.')?;
        if !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
            return None;
        }
        db::normalise_slug(label)
    }

    pub(crate) fn base_domain(&self) -> &str {
        &self.config.base_domain
    }

    pub(crate) fn host(&self, slug: &str) -> String {
        format!("{slug}.{}", self.config.base_domain)
    }

    pub(crate) fn client_ip(&self, req: &Request) -> Option<IpAddr> {
        let peer = req.extensions().get::<ConnectInfo<SocketAddr>>()?.0.ip().to_canonical();
        if self.config.trusted_fly_proxies.iter().any(|net| net.contains(peer)) {
            return one(req.headers(), "fly-client-ip")?.parse().ok();
        }
        Some(peer)
    }
}

pub(crate) async fn route_host(
    State((state, apex)): State<(Arc<Dashboard>, axum::Router)>,
    mut req: Request,
    next: Next,
) -> Response {
    let html = crate::ui::wants_html(&req);
    let not_found = || {
        if html {
            crate::ui::gateway_error(StatusCode::NOT_FOUND, &state.origin)
        } else {
            (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Workspace not found.").into_response()
        }
    };
    let Some(host) = request_host(&req) else { return not_found() };
    if host == state.gateway.config.dashboard_host {
        return next.run(req).await;
    }
    let domain = state.gateway.base_domain();
    if host == domain {
        return apex.oneshot(req).await.expect("infallible public router");
    }
    if host.strip_prefix("www.") == Some(domain) {
        let Some(path) = req.uri().path_and_query().filter(|path| path.path().starts_with('/')) else {
            return not_found();
        };
        return Redirect::permanent(&format!("https://{domain}{path}")).into_response();
    }
    let Some(slug) = state.gateway.slug(&host) else { return not_found() };
    if !req.uri().path().starts_with('/') || req.method() == Method::CONNECT || restricted(req.uri()) {
        return not_found();
    }
    let Some(client) = state.gateway.client_ip(&req) else { return not_found() };
    req = match crate::ais::at_workspace(&state, &host, req).await {
        Ok(response) => return response,
        Err(req) => req,
    };
    // A desktop app's workspace token (device.rs): opened here, and checked against the route and its grant
    // under the same lock as the route.
    let device = match krnl_api::cloud_device::bearer(req.headers()) {
        Some(token) if token.starts_with(krnl_api::cloud_device::GATEWAY_PREFIX) => {
            let Some(sealed) = crate::device::open(&state, &token) else {
                return StatusCode::UNAUTHORIZED.into_response();
            };
            Some(sealed)
        }
        _ => None,
    };
    if krnl_api::remote_auth::has_workos_bearer(req.headers()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let router = state.clone();
    let credentials = browser::Credentials::read(&req);
    let cookie = credentials.cookie_digest();
    let management = device.as_ref().map(|d| crate::keyed_hash(&state.session_key, d.g.as_bytes())).or(cookie);
    let logout =
        cookie.filter(|_| device.is_none() && req.method() == Method::POST && req.uri().path() == "/api/auth/signout");
    // A page's way to a new access token, which every one of them asks for within ten minutes.
    let trade =
        cookie.filter(|_| device.is_none() && req.method() == Method::POST && req.uri().path() == "/api/auth/token");
    let link = storage::Link::read(&req);
    let personal = matches!(req.uri().path(), "/api/rpc" | "/api/auth/token" | "/api/auth/signout")
        && req.method() == Method::POST;
    let lookup = state.db.run(move |conn| {
        let Some(target) = by_slug(conn, &slug)? else { return Ok(None) };
        let at = crate::now();
        let actor = if let Some(sealed) = &device {
            crate::device::grant_actor(conn, sealed, &target, at)?.map(Some)
        } else {
            credentials.check(conn, &target, at)?
        };
        let mut accounts = actor.iter().flatten().map(|a| a.account.clone()).collect();
        let allowed = match link {
            Some(link) => link.allowed(conn, &target.id, at, &mut accounts)?,
            None => true,
        };
        // While the private write is uncertain, block requests that could
        // carry a key, pairing or pass the gateway cannot attribute.
        let other = actor.as_ref().and_then(Option::as_ref).filter(|_| personal).map(|a| &a.account);
        let pending = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_people WHERE workspace=? AND pending_core IS NOT NULL
              AND (?2 IS NULL OR account=?2))",
            krnl_store::rusqlite::params![target.id, other],
            |r| r.get::<_, bool>(0),
        )?;
        let kept = trade.map(|digest| browser::Kept::read(conn, digest)).transpose()?.flatten();
        let guard = router.gateway.track_people(&target.id, target.generation, accounts);
        let using = router.provisioning.as_ref().map(|w| w.power.enter(conn, &target.id)).transpose()?;
        Ok(Some((target, guard, using, device, actor, allowed, pending, kept)))
    });
    let (target, mut guard, using, device, actor, allowed, pending, kept) = match db_result(lookup.await) {
        Ok(Some(route)) => route,
        Ok(None) => return not_found(),
        Err(status) => return status.into_response(),
    };
    match req.uri().path() {
        "/signin" | "/auth/sign-in" if matches!(*req.method(), Method::GET | Method::HEAD) => {
            let query = req.uri().query().unwrap_or_default();
            let to = url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "return").map(|(_, to)| to);
            let open = handoff::open_path(&target.id, to.as_deref());
            return Redirect::to(&format!("{}{open}", state.origin)).into_response();
        }
        "/signin" | "/auth/sign-in" | "/auth/callback" => return not_found(),
        _ => {}
    }
    let page = req.uri().path_and_query().map(|page| page.as_str().to_owned()).filter(|_| html);
    let Some(actor) = actor else { return browser::refused(page.as_deref()) };
    // Everything under /w/ needs a person. The rest has pages anyone may open.
    if actor.is_none() && html && req.uri().path().starts_with("/w/") {
        return browser::refused(page.as_deref());
    }
    if !allowed {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let (Some(kept), Some(actor)) = (kept, &actor) {
        match kept.confirm(&state, &target, &actor.account).await {
            Ok(()) => {}
            Err(StatusCode::UNAUTHORIZED) => return browser::refused(None),
            Err(status) => return status.into_response(),
        }
    }
    if crate::ais::is_app_path(req.uri().path()) {
        // The person's list of spaces, and their other spaces. Neither is a use of this one.
        if let Some(using) = using {
            using.ignore();
        }
        let Some(actor) = actor else { return StatusCode::UNAUTHORIZED.into_response() };
        return crate::ais::handle_app(&state, &target, actor.account, &host, req).await;
    }
    (req, guard.using) = match idle::awake(&state, &target, req, using, html).await {
        Ok(awake) => awake,
        Err(response) => return response,
    };
    if req.uri().path() == crate::people::PATH {
        let (Some(session), Some(actor)) = (management, actor) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let mut response = crate::people::handle(&state, target, actor, session, req)
            .await
            .unwrap_or_else(IntoResponse::into_response);
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    if pending {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    req.headers_mut().remove(krnl_api::remote_auth::cloud_profile::HEADER);
    if let Some(sealed) = device {
        handoff::insert_profile(req.headers_mut(), sealed.profile);
        let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {}", sealed.t)) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        req.headers_mut().insert(header::AUTHORIZATION, bearer);
    }
    let mut session = None;
    match req.uri().path() {
        "/auth/session" if req.method() == Method::POST => {
            req = match handoff::redeem(&state, &target, req).await {
                Ok((req, issued)) => {
                    session = Some(issued);
                    req
                }
                Err(StatusCode::NOT_FOUND) => return not_found(),
                Err(status) => return status.into_response(),
            };
        }
        "/auth/session" if req.method() == Method::OPTIONS => {
            if one(req.headers(), "origin") != Some(state.origin.as_str()) {
                return not_found();
            }
        }
        "/auth/session" => return not_found(),
        _ => {}
    }
    let sleeps = guard.using.as_ref().is_some_and(|using| using.sleeps(&state.trials));
    let sent = proxy::send(req, target.upstream, &host, client, guard).await;
    if let (Err(_), true, Some(worker)) = (&sent, sleeps, state.provisioning.clone()) {
        let (db, id) = (state.db.clone(), target.id.clone());
        tokio::spawn(async move { worker.unanswered(&db, &id).await });
    }
    let response = match sent {
        Ok(response) => response,
        Err(status) if html => return crate::ui::gateway_error(status, &state.origin),
        Err(status) => {
            return (status, [(header::CACHE_CONTROL, "no-store")], "Workspace unavailable.").into_response()
        }
    };
    // The core checks Origin and content type. A rejected sign-out changes nothing.
    if let Some(digest) = logout.filter(|_| response.status().is_success()) {
        if let Err(status) = db_result(
            state.db.run(move |c| Ok(c.execute("DELETE FROM cloud_browsers WHERE digest=?", [digest])?)).await,
        ) {
            return status.into_response();
        }
    }
    if let Some(digest) = trade.filter(|_| response.status().is_success()) {
        if let Err(status) = browser::renewed(&state, digest, response.headers()).await {
            return status.into_response();
        }
    }
    if let Some(issued) = session.filter(|_| response.status().is_success()) {
        if let Err(status) = issued.record(&state, target, response.headers()).await {
            return status.into_response();
        }
    }
    response
}

fn request_host(req: &Request) -> Option<String> {
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let host = hosts.next();
    if hosts.next().is_some() {
        return None;
    }
    let authority = req.uri().authority();
    // HTTP/1 accepts origin-form requests only. HTTP/2 may supply :authority in place of Host.
    if authority.is_some() && req.version() != Version::HTTP_2 {
        return None;
    }
    let host = match host {
        Some(host) => host.to_str().ok()?,
        None => authority?.as_str(),
    };
    if authority.is_some_and(|authority| !host.eq_ignore_ascii_case(authority.as_str())) {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

pub(crate) fn one<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let (one, None) = (values.next()?, values.next()) else { return None };
    one.to_str().ok()
}

fn restricted(uri: &Uri) -> bool {
    let private = |path: &str| {
        let billing_page =
            path.trim_end_matches('/').strip_prefix("/workspaces/").and_then(|rest| rest.split_once('/')).is_some_and(
                |(_, action)| {
                    matches!(
                        action.split('/').next(),
                        Some("checkout" | "billing-portal" | "export" | "exports" | "delete")
                    )
                },
            );
        billing_page
            || matches!(path.trim_end_matches('/'), "/webhooks/dodo" | "/reauth" | "/auth/invite")
            // A provisioned core's invites: none can be made through the gateway, so none is used there.
            || ["/api/admin", "/api/internal", "/api/maintenance", "/api/test", "/api/invites"]
                .iter()
                .any(|prefix| path.strip_prefix(prefix).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')))
    };
    let mut normalized = Url::parse("https://workspace.invalid").expect("valid origin");
    normalized.set_path(uri.path());
    let query = || url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes());
    let health = [uri.path(), normalized.path()]
        .iter()
        .any(|path| matches!(path.trim_end_matches('/'), "/api/health" | "/healthz"));
    private(uri.path())
        || private(normalized.path())
        || query().any(|(key, _)| key == "__path")
        || krnl_api::is_hosted_sign_in_alias(uri)
        || health && query().any(|(key, value)| key == "deep" && value == "1")
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub(crate) id: String,
    pub(crate) slug: String,
    pub(crate) upstream: SocketAddr,
    pub(crate) generation: i64,
    pub(crate) workos_org: Option<String>,
}

impl Target {
    /// One owner and their guests, with no WorkOS organisation.
    pub(crate) fn solo(&self) -> bool {
        self.workos_org.is_none()
    }
}

const ROUTABLE: &str = "
    SELECT w.id, w.slug, r.upstream_addr, w.generation, w.workos_org_id
      FROM workspaces w JOIN resources r ON r.workspace_id = w.id
     WHERE w.access_state = 'active' AND w.slug IS NOT NULL AND r.upstream_addr IS NOT NULL
       AND (
         (r.provision_step IS NULL AND (w.billing_access_until IS NULL OR w.billing_access_until > unixepoch())
           AND NOT EXISTS (
           SELECT 1 FROM jobs j WHERE j.action = 'provision' AND j.workspace_id = w.id
         ))
         OR (r.provision_step = 'complete' AND r.provision_generation = w.generation
           AND w.billing_access_until IS NOT NULL AND w.billing_access_until > unixepoch())
       )
       AND (w.plan = 'solo' OR (w.plan = 'team' AND w.workos_org_id IS NOT NULL AND r.provision_step = 'complete'))
       AND NOT EXISTS (SELECT 1 FROM bring_ins WHERE workspace_id = w.id AND operator_held)
       AND r.provision_review IS NULL";

fn target_row(row: &krnl_store::rusqlite::Row<'_>) -> krnl_store::rusqlite::Result<Option<Target>> {
    let id: String = row.get(0)?;
    let slug: String = row.get(1)?;
    let addr: String = row.get(2)?;
    let Some(upstream) = private_upstream(&addr) else { return Ok(None) };
    if uuid::Uuid::parse_str(&id).is_err() || db::normalise_slug(&slug).as_deref() != Some(&slug) {
        return Ok(None);
    }
    Ok(Some(Target { id, slug, upstream, generation: row.get(3)?, workos_org: row.get(4)? }))
}

fn private_upstream(text: &str) -> Option<SocketAddr> {
    let addr: SocketAddr = text.parse().ok()?;
    let ip = addr.ip();
    let private = match ip {
        IpAddr::V4(ip) => ip.is_private() || ip.is_loopback(),
        IpAddr::V6(ip) => ip.is_unique_local() || ip.is_loopback(),
    };
    (private && addr.port() != 0 && addr.to_string() == text).then_some(addr)
}

fn by_slug(conn: &Connection, slug: &str) -> Result<Option<Target>> {
    Ok(conn.query_row(&format!("{ROUTABLE} AND w.slug = ?1"), [slug], target_row).optional()?.flatten())
}

#[cfg(test)]
pub(crate) fn test_route(conn: &Connection, slug: &str) -> Result<Option<String>> {
    Ok(by_slug(conn, slug)?.map(|target| target.upstream.to_string()))
}

pub(crate) fn routed(conn: &Connection, id: &str) -> Result<Option<Target>> {
    Ok(conn.query_row(&format!("{ROUTABLE} AND w.id=?1"), [id], target_row).optional()?.flatten())
}
pub(crate) fn accessible_target(conn: &Connection, account: &str, id: &str) -> Result<Option<(Target, i64)>> {
    let Some(target) = routed(conn, id)? else { return Ok(None) };
    Ok(crate::people::revision(conn, id, account, crate::now())?.map(|rev| (target, rev)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarding_identity_requires_an_explicit_trusted_peer_and_one_valid_address() {
        let callback = Url::parse("https://app.krnlcloud.test/auth/callback").unwrap();
        let config = Config::new("krnlcloud.test".into(), &callback, Some("192.0.2.0/24")).unwrap();
        let gateway = Gateway::new(config);
        let mut req = Request::default();
        req.extensions_mut().insert(ConnectInfo("127.0.0.1:8080".parse::<SocketAddr>().unwrap()));
        req.headers_mut().insert("fly-client-ip", "198.51.100.9".parse().unwrap());
        assert_eq!(gateway.client_ip(&req), Some("127.0.0.1".parse().unwrap()));
        req.extensions_mut().insert(ConnectInfo("192.0.2.3:8080".parse::<SocketAddr>().unwrap()));
        assert_eq!(gateway.client_ip(&req), Some("198.51.100.9".parse().unwrap()));
        req.headers_mut().append("fly-client-ip", "198.51.100.10".parse().unwrap());
        assert_eq!(gateway.client_ip(&req), None);
        assert!(Config::new("krnlcloud.test".into(), &callback, Some("0.0.0.0/0")).is_err());
        assert!(Config::new("other.test".into(), &callback, None).is_err());
    }
}
