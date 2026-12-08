//! Route an assigned workspace host to its private core.

mod handoff;
mod proxy;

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
use krnl_store::rusqlite::{params, Connection, OptionalExtension};
use tokio::sync::watch;
use url::Url;

use crate::{db, db_result, Dashboard};

pub(crate) use handoff::{issue_handoff, open_link, open_script, open_workspace, Refresh};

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

type RouteKey = (String, i64);
type ActiveRoutes = Arc<Mutex<HashMap<RouteKey, ConnectionGroup>>>;

struct ConnectionGroup {
    signal: Arc<watch::Sender<bool>>,
    count: usize,
}

pub(crate) struct ConnectionGuard {
    routes: ActiveRoutes,
    key: RouteKey,
    group: Arc<watch::Sender<bool>>,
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
        let key = (workspace.to_owned(), generation);
        let mut routes = self.active.lock().unwrap();
        let group = routes
            .entry(key.clone())
            .or_insert_with(|| ConnectionGroup { signal: Arc::new(watch::Sender::new(false)), count: 0 });
        group.count += 1;
        ConnectionGuard { routes: self.active.clone(), key, group: group.signal.clone() }
    }

    pub(crate) fn disconnect_workspace(&self, workspace_id: &str, max_generation: Option<i64>) {
        self.handoffs.clear(workspace_id, max_generation);
        self.active.lock().unwrap().retain(|(id, generation), group| {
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

    fn client_ip(&self, req: &Request) -> Option<IpAddr> {
        let peer = req.extensions().get::<ConnectInfo<SocketAddr>>()?.0.ip().to_canonical();
        if self.config.trusted_fly_proxies.iter().any(|net| net.contains(peer)) {
            return one(req.headers(), "fly-client-ip")?.parse().ok();
        }
        Some(peer)
    }
}

pub(crate) async fn route_host(State(state): State<Arc<Dashboard>>, mut req: Request, next: Next) -> Response {
    let Some(host) = request_host(&req) else { return not_found() };
    if host == state.gateway.config.dashboard_host {
        return next.run(req).await;
    }
    let Some(slug) = state.gateway.slug(&host) else { return not_found() };
    if !req.uri().path().starts_with('/') || req.method() == Method::CONNECT || restricted(req.uri()) {
        return not_found();
    }
    let Some(client) = state.gateway.client_ip(&req) else { return not_found() };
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
    let router = state.clone();
    // Register before releasing the same control database lock used to close the route.
    let lookup = state.db.run(move |conn| {
        let Some(target) = by_slug(conn, &slug)? else { return Ok(None) };
        let device = match device {
            Some(sealed) if crate::device::grant_routes(conn, &sealed, &target)? => Some(Some(sealed)),
            Some(_) => None,
            None => Some(None),
        };
        let guard = router.gateway.track(&target.id, target.generation);
        Ok(Some((target, guard, device)))
    });
    let (target, guard, device) = match db_result(lookup.await) {
        Ok(Some(route)) => route,
        Ok(None) => return not_found(),
        Err(status) => return status.into_response(),
    };
    if krnl_api::remote_auth::has_workos_bearer(req.headers()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match device {
        // A token that is not this route's, or whose grant has ended.
        None => return StatusCode::UNAUTHORIZED.into_response(),
        Some(Some(sealed)) => {
            let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {}", sealed.t)) else {
                return StatusCode::UNAUTHORIZED.into_response();
            };
            req.headers_mut().insert(header::AUTHORIZATION, bearer);
        }
        Some(None) => {}
    }
    match req.uri().path() {
        "/signin" | "/auth/sign-in" if matches!(*req.method(), Method::GET | Method::HEAD) => {
            return Redirect::to(&format!("{}/workspaces/{}/open", state.origin, target.id)).into_response();
        }
        "/signin" | "/auth/sign-in" | "/auth/callback" => return not_found(),
        "/auth/session" if req.method() == Method::POST => {
            req = match handoff::redeem(&state, &target, req).await {
                Ok(req) => req,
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
    proxy::send(req, target.upstream, &host, client, guard).await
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

fn one<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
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

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Workspace not found.").into_response()
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub(crate) id: String,
    pub(crate) slug: String,
    upstream: SocketAddr,
    pub(crate) generation: i64,
    pub(crate) workos_org: Option<String>,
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

pub(crate) fn owned_target(conn: &Connection, owner: &str, id: &str) -> Result<Option<Target>> {
    Ok(conn
        .query_row(&format!("{ROUTABLE} AND w.id = ?1 AND w.owner_id = ?2"), params![id, owner], target_row)
        .optional()?
        .flatten())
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
