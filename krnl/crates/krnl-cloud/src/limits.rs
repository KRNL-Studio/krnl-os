//! Short, per-address windows for the single control plane process. Keep this
//! traffic out of the control database and bound the number of entries in memory.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;
use tokio::time::Instant;

use crate::gateway::Gateway;

pub(crate) const PAGES: usize = 240;
pub(crate) const STARTS: usize = 20;
const WINDOW: Duration = Duration::from_secs(crate::db::ATTEMPT_WINDOW_SECS as u64);
const MAX_ENTRIES: usize = 65_536;

#[derive(Default)]
struct Window {
    events: VecDeque<(Instant, Option<IpAddr>)>,
    counts: HashMap<Option<IpAddr>, usize>,
}

impl Window {
    fn admit(&mut self, address: Option<IpAddr>, limit: usize, now: Instant) -> bool {
        while self.events.front().is_some_and(|(at, _)| now.duration_since(*at) >= WINDOW) {
            let (_, old) = self.events.pop_front().unwrap();
            let count = self.counts.get_mut(&old).unwrap();
            *count -= 1;
            if *count == 0 {
                self.counts.remove(&old);
            }
        }
        if self.events.len() >= MAX_ENTRIES {
            return false;
        }
        let count = self.counts.entry(address).or_default();
        if *count >= limit {
            return false;
        }
        *count += 1;
        self.events.push_back((now, address));
        true
    }
}

#[derive(Clone)]
pub(crate) struct Limit {
    gateway: Arc<Gateway>,
    window: Arc<Mutex<Window>>,
    limit: usize,
}

impl Limit {
    pub(crate) fn new(gateway: &Arc<Gateway>, limit: usize) -> Self {
        Self { gateway: gateway.clone(), window: Arc::default(), limit }
    }

    pub(crate) fn apply<S: Clone + Send + Sync + 'static>(&self, routes: Router<S>) -> Router<S> {
        routes.route_layer(middleware::from_fn_with_state(self.clone(), check))
    }
}

async fn check(State(limit): State<Limit>, req: Request, next: Next) -> Response {
    // Missing or ambiguous proxy information shares one allowance. Never use
    // a forwarded address supplied by an untrusted peer.
    let address = limit.gateway.client_ip(&req).map(|ip| ip.to_canonical());
    if limit.window.lock().unwrap().admit(address, limit.limit, Instant::now()) {
        return next.run(req).await;
    }
    let status = StatusCode::TOO_MANY_REQUESTS;
    let mut response = if req.method() != Method::HEAD && crate::ui::wants_html(&req) {
        (status, crate::ui::error(status)).into_response()
    } else {
        status.into_response()
    };
    response.headers_mut().insert(header::RETRY_AFTER, WINDOW.as_secs().into());
    response
}
