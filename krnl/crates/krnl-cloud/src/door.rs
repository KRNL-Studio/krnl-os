//! The front door. Some networks take a long way round to Fly, so a host's address can point at a Cloudflare
//! Pages worker in a city near its visitor (`krnl/tools/cloud-door`). The worker sends each request down a
//! tunnel that `cloudflared` keeps open from this machine to a listener nothing else can reach.
//!
//! The tunnel's own host is public, so a request must carry the key the worker and this process share. With
//! it, two headers name the host that was asked for and who asked. The worker also calls Fly's address with the
//! same headers while the tunnel is down.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::gateway::one;

/// This machine only: `cloudflared` runs beside us.
const LISTEN: &str = "127.0.0.1:8081";
/// Where `krnl/Dockerfile.cloud` puts it. It starts with an empty environment, so a bare name would not be found.
const TUNNEL: &str = "/usr/local/bin/cloudflared";
const KEY: &str = "x-krnl-door-key";
const HOST: &str = "x-krnl-door-host";
const CALLER: &str = "x-krnl-door-caller";
/// What the way here said about itself. None of it is about the visitor.
const ROUTE: [&str; 7] = [
    "fly-client-ip",
    "x-forwarded-for",
    "x-forwarded-proto",
    "cf-connecting-ip",
    "cf-visitor",
    "cf-worker",
    "cdn-loop",
];
/// On every answer to a visit. Without it the worker knows that the tunnel is down.
const MARK: &str = "x-krnl-door";
/// Cloudflare reads this one and drops it.
const EDGE_CACHE: &str = "cloudflare-cdn-cache-control";

#[derive(Clone)]
pub struct Door {
    key: Arc<Zeroizing<String>>,
    token: Arc<Zeroizing<String>>,
}

impl Door {
    pub(crate) fn read(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>> {
        match (get("KRNL_CLOUD_DOOR_KEY"), get("KRNL_CLOUD_DOOR_TUNNEL_TOKEN")) {
            (None, None) => Ok(None),
            (Some(key), Some(token)) => {
                ensure!(key.len() >= 32, "KRNL_CLOUD_DOOR_KEY must be at least 32 characters");
                ensure!(!token.is_empty(), "KRNL_CLOUD_DOOR_TUNNEL_TOKEN is empty");
                Ok(Some(Self { key: Arc::new(Zeroizing::new(key)), token: Arc::new(Zeroizing::new(token)) }))
            }
            _ => bail!("set both KRNL_CLOUD_DOOR_KEY and KRNL_CLOUD_DOOR_TUNNEL_TOKEN, or neither"),
        }
    }

    /// Fly's address: the door's headers count when the key is right, and mean nothing otherwise.
    pub fn beside(&self, app: Router) -> Router {
        app.layer(from_fn_with_state(self.key.clone(), beside))
    }

    /// The tunnel's end: nothing is here without the key.
    fn behind(&self, app: Router) -> Router {
        app.layer(from_fn_with_state(self.key.clone(), behind))
    }

    /// Serve what comes down the tunnel until `stopped`.
    pub async fn serve(self, app: Router, stopped: impl Future<Output = ()> + Send + 'static) -> Result<()> {
        let listener = tokio::net::TcpListener::bind(LISTEN).await.context("binding the front door")?;
        let app = self.behind(app).into_make_service_with_connect_info::<SocketAddr>();
        tokio::select! {
            served = axum::serve(listener, app).with_graceful_shutdown(stopped) => served?,
            () = keep_tunnel(&self.token) => (),
        }
        Ok(())
    }
}

/// Never returns. `cloudflared` reconnects by itself, so an end is a crash or a refused token.
async fn keep_tunnel(token: &str) {
    loop {
        let tunnel = tokio::process::Command::new(TUNNEL)
            .args(["tunnel", "--no-autoupdate", "--loglevel", "warn", "run"])
            .env_clear()
            .env("HOME", "/tmp")
            .env("TUNNEL_TOKEN", token)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .status();
        match tunnel.await {
            Ok(status) => tracing::error!("[door] the tunnel stopped ({status}); starting it again"),
            Err(error) => tracing::error!("[door] the tunnel could not start: {error}"),
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}

fn admitted(key: &str, headers: &HeaderMap) -> Option<(HeaderValue, IpAddr)> {
    if !bool::from(one(headers, KEY)?.as_bytes().ct_eq(key.as_bytes())) {
        return None;
    }
    Some((one(headers, HOST)?.parse().ok()?, one(headers, CALLER)?.parse().ok()?))
}

async fn behind(State(key): State<Arc<Zeroizing<String>>>, req: Request, next: Next) -> Response {
    match admitted(&key, req.headers()) {
        Some(visit) => enter(visit, req, next).await,
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn beside(State(key): State<Arc<Zeroizing<String>>>, mut req: Request, next: Next) -> Response {
    match admitted(&key, req.headers()) {
        Some(visit) => enter(visit, req, next).await,
        None => {
            for name in [KEY, HOST, CALLER] {
                req.headers_mut().remove(name);
            }
            next.run(req).await
        }
    }
}

async fn enter((host, caller): (HeaderValue, IpAddr), mut req: Request, next: Next) -> Response {
    let headers = req.headers_mut();
    for name in [KEY, HOST, CALLER].into_iter().chain(ROUTE) {
        headers.remove(name);
    }
    headers.insert(header::HOST, host);
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(caller, 0)));
    let asset = req.uri().path().starts_with("/assets/");
    let mut response = next.run(req).await;
    // Cloudflare would keep a picture or a PDF by its address alone, and every host shares the tunnel's.
    // Only the app's own files may stay there: their names change with their content.
    let kept = asset
        && response.status() == StatusCode::OK
        && one(response.headers(), "cache-control").is_some_and(|value| value.contains("immutable"));
    response.headers_mut().insert(MARK, HeaderValue::from_static("1"));
    if !kept {
        response.headers_mut().insert(EDGE_CACHE, HeaderValue::from_static("no-store"));
    }
    response
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::routing::get;
    use tower::ServiceExt;

    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn the_tunnel_is_started_from_where_the_image_puts_it() {
        let image = include_str!("../../../Dockerfile.cloud");
        assert!(image.lines().any(|line| line.trim() == format!("{TUNNEL} {TUNNEL}")));
    }

    fn door() -> Door {
        let get = |name: &str| Some(if name.ends_with("KEY") { SECRET } else { "token" }.to_owned());
        Door::read(get).unwrap().unwrap()
    }

    /// Says what the rest of KRNL Cloud would see.
    fn app() -> Router {
        let seen = |ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap| async move {
            let mut names: Vec<_> = headers.keys().map(|name| name.as_str()).collect();
            names.sort_unstable();
            format!("{} {} {}", headers["host"].to_str().unwrap(), peer.ip(), names.join(","))
        };
        let file = || async { ([("cache-control", "public, max-age=31536000, immutable")], "") };
        Router::new()
            .route("/", get(seen))
            .route("/assets/app-1.js", get(file))
            .route("/assets/gone.js", get(|| async { StatusCode::NOT_FOUND }))
            .route("/api/storage/photo.png", get(file))
    }

    fn visit(path: &str, headers: &[(&'static str, &str)]) -> Request {
        let mut req = Request::get(path).header("host", "way-in.krnlcloud.test").body(Body::empty()).unwrap();
        for (name, value) in headers {
            req.headers_mut().append(*name, value.parse().unwrap());
        }
        req.extensions_mut().insert(ConnectInfo("172.16.0.9:4000".parse::<SocketAddr>().unwrap()));
        req
    }

    async fn said(app: Router, req: Request) -> (StatusCode, String) {
        let response = app.oneshot(req).await.unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    const VISIT: [(&str, &str); 5] = [
        (KEY, SECRET),
        (HOST, "acme.krnlcloud.test"),
        (CALLER, "203.0.113.7"),
        ("cf-connecting-ip", "198.51.100.1"),
        ("fly-client-ip", "198.51.100.2"),
    ];

    #[tokio::test]
    async fn a_visit_has_its_own_host_and_caller_and_nothing_about_the_way_here() {
        for app in [door().behind(app()), door().beside(app())] {
            let (status, seen) = said(app, visit("/", &VISIT)).await;
            assert_eq!((status, seen.as_str()), (StatusCode::OK, "acme.krnlcloud.test 203.0.113.7 host"));
        }
    }

    #[tokio::test]
    async fn without_the_key_the_tunnel_leads_nowhere_and_flys_address_stays_as_it_was() {
        let wrong = "0123456789abcdef0123456789abcdee";
        let named = [(HOST, "acme.krnlcloud.test"), (CALLER, "203.0.113.7")];
        let guesses: [Vec<(&str, &str)>; 5] = [
            named.to_vec(),
            [&named[..], &[(KEY, wrong)]].concat(),
            [&named[..], &[(KEY, SECRET), (KEY, SECRET)]].concat(),
            [&named[..], &[(KEY, SECRET), (HOST, "other.krnlcloud.test")]].concat(),
            vec![(KEY, SECRET), (HOST, "acme.krnlcloud.test"), (CALLER, "someone")],
        ];
        for guess in guesses {
            assert_eq!(said(door().behind(app()), visit("/", &guess)).await.0, StatusCode::NOT_FOUND, "{guess:?}");
            let guess = [&guess[..], &[("fly-client-ip", "198.51.100.2")]].concat();
            let (_, seen) = said(door().beside(app()), visit("/", &guess)).await;
            assert_eq!(seen, "way-in.krnlcloud.test 172.16.0.9 fly-client-ip,host", "{guess:?}");
        }
    }

    #[tokio::test]
    async fn cloudflare_may_keep_the_apps_own_files_and_nothing_else() {
        for (path, kept) in
            [("/assets/app-1.js", true), ("/assets/gone.js", false), ("/api/storage/photo.png", false), ("/", false)]
        {
            let response = door().behind(app()).oneshot(visit(path, &VISIT)).await.unwrap();
            assert_eq!(response.headers().get(EDGE_CACHE).is_none(), kept, "{path}");
            assert_eq!(response.headers()[MARK], "1");
        }
    }

    #[test]
    fn half_a_door_stops_the_start() {
        let with = |set: &'static [(&'static str, &'static str)]| {
            Door::read(|name| set.iter().find(|(key, _)| *key == name).map(|(_, value)| (*value).to_owned()))
        };
        assert!(with(&[]).unwrap().is_none());
        assert!(with(&[("KRNL_CLOUD_DOOR_KEY", SECRET)]).is_err());
        assert!(with(&[("KRNL_CLOUD_DOOR_TUNNEL_TOKEN", "token")]).is_err());
        assert!(with(&[("KRNL_CLOUD_DOOR_KEY", "short"), ("KRNL_CLOUD_DOOR_TUNNEL_TOKEN", "token")]).is_err());
    }
}
