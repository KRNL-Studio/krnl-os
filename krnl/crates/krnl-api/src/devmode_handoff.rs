//! A short code locates an iframe's request for the local window. Only the iframe's separate
//! polling proof can collect the connection. The attached profile owns the requests in memory.
use std::collections::VecDeque;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use krnl_core::AppResult;
use rand::{rngs::OsRng, Rng};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::functions::{devmode, keys::new_secret, str_of};
use crate::public_ingress::{self, Profile, RequestContext};
use crate::rpc::Ctx;
use crate::storage::constant_equal;
use crate::{json_answer, App};

pub(crate) const START: &str = "/api/devmode/handoff/start";
pub(crate) const POLL: &str = "/api/devmode/handoff/poll";
pub(crate) const BODY_LIMIT: usize = 4096;
pub(crate) const CONNECTION_PREFIX: &str = "krnl_dev_member_";
const NATIVE: &str = "/api/native/devmode";
const LIFE: Duration = Duration::from_secs(300);
const MINUTE: Duration = Duration::from_secs(60);
const STARTS_PER_IP: usize = 10;
const POLLS_PER_REQUEST: usize = 30;
const MAX_PENDING: usize = 8;

#[derive(Default)]
pub(crate) struct Handoff(Mutex<Requests>);

#[derive(Default)]
struct Requests {
    starts: VecDeque<(Instant, IpAddr)>,
    pending: Vec<Pending>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Site {
    site: String,
    origin: String,
}

struct Pending {
    id: String,
    proof: String,
    code: String,
    target: Site,
    started: Instant,
    wall: SystemTime,
    polls: VecDeque<Instant>,
    decision: Decision,
}

enum Decision {
    Waiting,
    Approved(String),
    Refused,
}

impl Pending {
    fn expired(&self) -> bool {
        self.started.elapsed() >= LIFE || !self.wall.elapsed().is_ok_and(|elapsed| elapsed < LIFE)
    }
}

impl Requests {
    fn prune(&mut self) {
        self.starts.retain(|(at, _)| at.elapsed() < MINUTE);
        self.pending.retain(|request| !request.expired());
    }

    fn start_turn(&mut self, address: IpAddr) -> bool {
        self.prune();
        if self.starts.iter().filter(|(_, ip)| *ip == address).count() >= STARTS_PER_IP {
            return false;
        }
        self.starts.push_back((Instant::now(), address));
        true
    }

    fn start(&mut self, target: Site) -> Response {
        if self.pending.len() >= MAX_PENDING {
            return limited();
        }
        let code = loop {
            let code = format!("{:08}", OsRng.gen_range(0..100_000_000));
            if self.pending.iter().all(|p| p.code != code) {
                break code;
            }
        };
        let id = new_secret("");
        let proof = new_secret("");
        let answer = ok(json!({ "id": id, "proof": proof, "code": code, "expiresIn": LIFE.as_secs() }));
        self.pending.push(Pending {
            id,
            proof,
            code,
            target,
            started: Instant::now(),
            wall: SystemTime::now(),
            polls: VecDeque::new(),
            decision: Decision::Waiting,
        });
        answer
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Poll {
    id: String,
    #[serde(default)]
    cancel: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Review {
    code: String,
    answer: Option<Answer>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    review: String,
    approve: bool,
}

fn ok(body: Value) -> Response {
    json_answer(StatusCode::OK, body)
}

fn gone() -> Response {
    json_answer(StatusCode::NOT_FOUND, json!({"state":"gone"}))
}

fn bad_request() -> Response {
    json_answer(StatusCode::BAD_REQUEST, json!({"state":"invalid"}))
}

fn limited() -> Response {
    let mut reply = json_answer(StatusCode::TOO_MANY_REQUESTS, json!({"state":"limited"}));
    reply.headers_mut().insert(header::RETRY_AFTER, header::HeaderValue::from_static("60"));
    reply
}

pub(crate) fn one_header(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    let all = headers.get_all(name);
    let mut entries = all.iter();
    let value = entries.next()?.to_str().ok()?;
    entries.next().is_none().then_some(value)
}

pub(crate) fn origin_matches(headers: &HeaderMap, context: &RequestContext) -> bool {
    one_header(headers, header::ORIGIN) == Some(&context.profile().origin())
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    one_header(headers, header::AUTHORIZATION)?.strip_prefix("Bearer ")
}

pub(crate) fn is_secret(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn is_json(headers: &HeaderMap) -> bool {
    one_header(headers, header::CONTENT_TYPE)
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
}

pub(crate) async fn public(app: Arc<App>, request: Request) -> Response {
    let Some(context) = request.extensions().get::<RequestContext>().cloned() else {
        return crate::no_route();
    };
    if !origin_matches(request.headers(), &context) {
        return json_answer(StatusCode::FORBIDDEN, json!({"state":"invalid"}));
    }
    if !is_json(request.headers()) {
        return bad_request();
    }
    let start = request.uri().path() == START;
    let proof = bearer(request.headers()).filter(|v| is_secret(v)).map(str::to_owned);
    let Ok(bytes) = to_bytes(request.into_body(), BODY_LIMIT).await else {
        return bad_request();
    };
    tokio::task::spawn_blocking(move || {
        if start {
            let Ok(site) = serde_json::from_slice::<Site>(&bytes) else { return bad_request() };
            start_request(&app, &context, site)
        } else {
            let Some(proof) = proof else { return gone() };
            let Ok(poll) = serde_json::from_slice::<Poll>(&bytes) else { return bad_request() };
            poll_request(&app, &context, &proof, poll)
        }
    })
    .await
    .unwrap_or_else(|_| public_ingress::unavailable())
}

fn start_request(app: &App, context: &RequestContext, site: Site) -> Response {
    app.store
        .read(|r| {
            let Some(_active) = context.enter() else { return Ok(public_ingress::unavailable()) };
            let mut requests = context.profile().devmode.0.lock().unwrap();
            if !requests.start_turn(context.client()) {
                return Ok(limited());
            }
            if devmode::member_site(r, context.workspace(), &site.site, &site.origin)?.is_none() {
                return Ok(gone());
            }
            Ok(requests.start(site))
        })
        .unwrap_or_else(|_| public_ingress::unavailable())
}

fn poll_request(app: &App, context: &RequestContext, proof: &str, poll: Poll) -> Response {
    let ctx = Ctx::new(app, &app.identity);
    let mut active = None;
    let result = app.store.write_tracked(|w| {
        active = context.enter();
        if active.is_none() {
            return Ok(public_ingress::unavailable());
        }
        let mut requests = context.profile().devmode.0.lock().unwrap();
        requests.prune();
        let Some(index) = requests.pending.iter().position(|p| p.id == poll.id && constant_equal(&p.proof, proof))
        else {
            return Ok(gone());
        };
        if poll.cancel {
            requests.pending.swap_remove(index);
            return Ok(ok(json!({"state":"cancelled"})));
        }
        let request = &mut requests.pending[index];
        request.polls.retain(|at| at.elapsed() < MINUTE);
        if request.polls.len() >= POLLS_PER_REQUEST {
            return Ok(limited());
        }
        request.polls.push_back(Instant::now());
        let Site { site, origin } = &request.target;
        let response = match &request.decision {
            Decision::Waiting => {
                if devmode::member_site(w, context.workspace(), site, origin)?.is_some() && !request.expired() {
                    return Ok(ok(json!({"state":"waiting"})));
                }
                gone()
            }
            Decision::Refused => ok(json!({"state":"refused"})),
            Decision::Approved(member) => match devmode::member_approval(&ctx, w, context.workspace(), site, origin)? {
                Some((site, me, _)) if str_of(&me, "_id") == member && !request.expired() => {
                    let token = devmode::connect_member(w, &site, &me, origin, Some(&context.profile().origin()))?;
                    if request.expired() {
                        return Err(krnl_core::AppError::app("gone", "This request has expired").into());
                    }
                    ok(json!({"state":"connected", "token":token}))
                }
                _ => gone(),
            },
        };
        requests.pending.swap_remove(index);
        Ok(response)
    });
    drop(active);
    match result {
        Ok((response, writes)) => {
            crate::scheduler::announce(app, &writes);
            response
        }
        Err(error) => match crate::rpc::app_error(error) {
            krnl_core::AppError::App { code: "rate_limited", .. } => limited(),
            krnl_core::AppError::App { code: "gone", .. } => gone(),
            _ => public_ingress::unavailable(),
        },
    }
}

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new().route(NATIVE, get(configuration).post(review))
}

fn local_profile(app: &App, headers: &HeaderMap) -> Result<Arc<Profile>, Box<Response>> {
    if !bearer(headers).is_some_and(|token| constant_equal(&app.token, token))
        || headers.contains_key(crate::PERSON)
        || headers.get_all("sec-fetch-site").iter().any(|site| site != "same-origin")
    {
        return Err(Box::new(json_answer(StatusCode::UNAUTHORIZED, json!({"state":"invalid"}))));
    }
    app.public_forms.lock().unwrap().as_ref().and_then(std::sync::Weak::upgrade).ok_or_else(|| Box::new(gone()))
}

async fn configuration(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    match local_profile(&app, &headers) {
        Ok(profile) => {
            let Some(_active) = profile.enter() else { return gone() };
            ok(
                json!({"origin":profile.origin(),"workspace":profile.workspace(),"signing":app.devmode_signing.is_some()}),
            )
        }
        Err(response) => *response,
    }
}

async fn review(State(app): State<Arc<App>>, request: Request) -> Response {
    let profile = match local_profile(&app, request.headers()) {
        Ok(profile) => profile,
        Err(response) => return *response,
    };
    if !is_json(request.headers()) {
        return bad_request();
    }
    let Ok(Ok(bytes)) = tokio::time::timeout(Duration::from_secs(5), to_bytes(request.into_body(), BODY_LIMIT)).await
    else {
        return bad_request();
    };
    let Ok(review) = serde_json::from_slice::<Review>(&bytes) else { return bad_request() };
    if review.code.len() != 8 || !review.code.bytes().all(|b| b.is_ascii_digit()) {
        return bad_request();
    }
    tokio::task::spawn_blocking(move || {
        app.store
            .read(|r| {
                let Some(_active) = profile.enter() else { return Ok(gone()) };
                let mut requests = profile.devmode.0.lock().unwrap();
                Ok(review_request(&app, &profile, r, &mut requests, review)?)
            })
            .unwrap_or_else(|_| public_ingress::unavailable())
    })
    .await
    .unwrap_or_else(|_| public_ingress::unavailable())
}

fn review_request(
    app: &App,
    profile: &Profile,
    r: &krnl_store::Read,
    requests: &mut Requests,
    input: Review,
) -> AppResult<Response> {
    requests.prune();
    let Some(index) =
        requests.pending.iter().position(|p| p.code == input.code && matches!(p.decision, Decision::Waiting))
    else {
        return Ok(gone());
    };
    let request = &mut requests.pending[index];
    if input.answer.as_ref().is_some_and(|answer| answer.review != request.id) {
        return Ok(gone());
    }
    let Site { site, origin } = &request.target;
    let ctx = Ctx::new(app, &app.identity);
    let approved = devmode::member_approval(&ctx, r, profile.workspace(), site, origin)?;
    let Some((site, me, project)) = approved.filter(|_| !request.expired()) else {
        request.decision = Decision::Refused;
        return Ok(gone());
    };
    if let Some(answer) = input.answer {
        request.decision =
            if answer.approve { Decision::Approved(str_of(&me, "_id").to_owned()) } else { Decision::Refused };
        return Ok(ok(json!({"state":if answer.approve {"approved"} else {"refused"}})));
    }
    Ok(ok(json!({
        "review":request.id, "site":site["name"], "origin":origin, "project":project["name"], "member":me["name"]
    })))
}

#[cfg(test)]
mod tests;
