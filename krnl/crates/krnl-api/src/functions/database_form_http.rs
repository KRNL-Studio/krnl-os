//! Public form HTTP controller. TS: hub/convex/databaseFormHttp.ts.
//! The existing loopback listener and Host/person/HEAD boundaries still apply. Every form helper
//! runs as nobody; this profile's token lookup and the current publisher's access decide what is available.
//! Loopback takes its address from the socket. The tunnel supplies a typed address and workspace scope
//! after checking the request on its separate Unix socket.
use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use futures_util::StreamExt;
use krnl_core::{AppError, AppResult};
use krnl_store::Write;
use serde_json::{Map, Value};

use super::database_form_html::{
    form_html, Feedback, FORM_ANSWER_PREFIX, FORM_BODY_LIMIT, FORM_ENCODED_LIMIT, TURNSTILE_ORIGIN,
};
use super::database_form_limits::{limit, FORM_PAGE};
use super::database_forms::{self, FormLink};
use super::form_turnstile::{challenge, verdict, Setup, Verdict, TURNSTILE_FIELD};
use super::keys::caller_key;
use super::now_ms;
#[cfg(unix)]
use crate::public_ingress::RequestContext;
use crate::rpc::{Ctx, Identity};
use crate::{App, BASELINE_HEADERS};

/// Where the routes read Turnstile's keys: the process environment, as lib/turnstile.ts reads `process.env`.
type Env = dyn Fn(&str) -> Option<String> + Sync;

pub(crate) fn router() -> Router<Arc<App>> {
    routes(|name: &str| std::env::var(name).ok(), verdict)
}

#[cfg(unix)]
pub(crate) async fn serve_public_form(app: Arc<App>, request: Request) -> Response {
    if request.extensions().get::<RequestContext>().is_none() {
        return crate::no_route();
    }
    handle(app, request, &|name| std::env::var(name).ok(), verdict).await
}

/// The routes, given the environment and the call that asks Siteverify: the process's and Cloudflare's for
/// the app, fixtures in tests.
fn routes<E, V, F>(env: E, check: V) -> Router<Arc<App>>
where
    E: Fn(&str) -> Option<String> + Clone + Send + Sync + 'static,
    V: Fn(String, String) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = Verdict> + Send + 'static,
{
    let page = move |State(app): State<Arc<App>>, request: Request| {
        let (env, check) = (env.clone(), check.clone());
        async move { handle(app, request, &env, check).await }
    };
    Router::new()
        .route("/api/forms", any(|| async { crate::no_route() }))
        .route("/api/forms/", any(|| async { crate::no_route() }))
        .route("/api/forms/{*path}", any(page))
}

// TS: hub/convex/databaseFormHttp.ts:9 policy, :11 response.
fn response(body: String, status: StatusCode, check: bool) -> Response {
    let body =
        body.replacen("<html lang=\"en\">", &format!(r#"<html lang="en"{}>"#, crate::theme::attribute()), 1).replacen(
            "</head><body>",
            &format!(
                r#"<style>{}</style>{}</head><body class="task public">"#,
                *crate::theme::CONTROLS,
                crate::theme::style(&crate::theme::extra())
            ),
            1,
        );
    let allowed = if check {
        format!("script-src {TURNSTILE_ORIGIN}; frame-src {TURNSTILE_ORIGIN}; connect-src {TURNSTILE_ORIGIN}; ")
    } else {
        String::new()
    };
    let policy = format!(
        "default-src 'none'; {allowed}style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
    );
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8".to_owned()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::CONTENT_SECURITY_POLICY, policy),
            (header::REFERRER_POLICY, "no-referrer".to_owned()),
        ],
        body,
    )
        .into_response();
    response
        .headers_mut()
        .extend(BASELINE_HEADERS.map(|(name, value)| (name, header::HeaderValue::from_static(value))));
    response
}

const NO_INDEX: &str = r#"<meta name="robots" content="noindex,nofollow">"#;

fn unavailable() -> Response {
    let title = crate::theme::title("Form unavailable");
    let words = "<p>This form is no longer available. Ask the person who sent you the link for a new one.</p>";
    let page = crate::theme::page("Form unavailable · KRNL OS", NO_INDEX, &format!("{title}{words}"));
    response(page, StatusCode::NOT_FOUND, false)
}
fn notice(answers: Map<String, Value>, message: &str, errors: Map<String, Value>) -> Feedback {
    Feedback { answers, errors, notice: Some(message.into()) }
}
fn success(form: &Value, token: &str) -> Response {
    if let Some(redirect) = form.get("redirect").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return (
            StatusCode::SEE_OTHER,
            [
                (header::LOCATION, redirect),
                (header::CACHE_CONTROL, "no-store"),
                (header::REFERRER_POLICY, "no-referrer"),
            ],
        )
            .into_response();
    }
    response(form_html(Some(form), token, true, None, None), StatusCode::OK, false)
}
const UNREADABLE: &str = "We could not read your submission. Reload the page and try again.";

enum ReadError {
    TooLarge,
    Malformed,
}

// TS: hub/convex/databaseFormHttp.ts:26 (encoded).
fn encoded(request: &Request) -> bool {
    url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "answers")
        .is_some_and(|(_, value)| value == "1")
}

// TS: hub/convex/databaseFormHttp.ts:27 readValues. Ignore Content-Length: count actual streamed bytes,
// dropping the reader at the first excess chunk, before asking for another.
async fn read_values(request: Request) -> Result<Map<String, Value>, ReadError> {
    let limit = if encoded(&request) { FORM_ENCODED_LIMIT } else { FORM_BODY_LIMIT };
    // `Headers` holds each value without the HTTP whitespace around it (Fetch, "normalize").
    let kind = krnl_mcp::header_text(request.headers(), "content-type").unwrap_or_default();
    let kind = kind.trim_matches(['\t', '\n', '\r', ' ']);
    let mut stream = request.into_body().into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ReadError::Malformed)?;
        if chunk.len() > limit - bytes.len() {
            return Err(ReadError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| ReadError::Malformed)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw = match kind.split(';').next().unwrap_or_default() {
        "application/json" => serde_json::from_str::<Value>(text).map_err(|_| ReadError::Malformed)?,
        "application/x-www-form-urlencoded" => {
            let mut values = Map::new();
            // `new URLSearchParams(text)` drops one leading "?".
            let text = text.strip_prefix('?').unwrap_or(text);
            for (key, value) in url::form_urlencoded::parse(text.as_bytes()) {
                let value = Value::String(value.into_owned());
                match values.entry(key.into_owned()) {
                    serde_json::map::Entry::Vacant(entry) => {
                        entry.insert(value);
                    }
                    serde_json::map::Entry::Occupied(mut entry) => {
                        if let Value::Array(previous) = entry.get_mut() {
                            previous.push(value);
                        } else {
                            let old = entry.get().clone();
                            entry.insert(Value::Array(vec![old, value]));
                        }
                    }
                }
            }
            Value::Object(values)
        }
        _ => return Err(ReadError::Malformed),
    };
    match raw {
        Value::Object(values) => Ok(values),
        _ => Err(ReadError::Malformed),
    }
}

#[derive(Clone)]
struct Link {
    token: String,
    #[cfg(unix)]
    ingress: Option<RequestContext>,
}

impl Link {
    fn scoped(&self) -> FormLink<'_> {
        FormLink {
            token: &self.token,
            #[cfg(unix)]
            workspace: self.ingress.as_ref().map(RequestContext::workspace),
            #[cfg(not(unix))]
            workspace: None,
        }
    }

    fn enter(&self) -> AppResult<Option<std::sync::RwLockReadGuard<'_, ()>>> {
        #[cfg(unix)]
        if let Some(ingress) = &self.ingress {
            return ingress
                .enter()
                .map(Some)
                .ok_or_else(|| AppError::app("profile_unavailable", "Profile unavailable"));
        }
        Ok(None)
    }
}

struct Controller {
    app: Arc<App>,
    link: Link,
    ip: Option<String>,
}
impl Controller {
    async fn form(&self) -> AppResult<Option<Value>> {
        let (app, link) = (self.app.clone(), self.link.clone());
        tokio::task::spawn_blocking(move || {
            let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
            let ctx = Ctx::new(&app, &nobody);
            app.store
                .read(|r| {
                    let _active = link.enter()?;
                    Ok(database_forms::public_form(&ctx, r, link.scoped())?)
                })
                .map(|v| (!v.is_null()).then_some(v))
                .map_err(crate::rpc::app_error)
        })
        .await
        .map_err(|e| AppError::Internal(e.into()))?
    }

    // Each source internal mutation commits independently. Announce only committed domain writes;
    // private limiter turns have no domain operations to announce.
    async fn mutate<T: Send + 'static>(
        &self,
        run: impl FnOnce(&Ctx, &Write, FormLink<'_>) -> AppResult<T> + Send + 'static,
    ) -> AppResult<T> {
        let (app, link) = (self.app.clone(), self.link.clone());
        tokio::task::spawn_blocking(move || {
            let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
            let ctx = Ctx::new(&app, &nobody);
            let mut active = None;
            let (value, writes) = app
                .store
                .write_tracked(|w| {
                    active = link.enter()?;
                    Ok(run(&ctx, w, link.scoped())?)
                })
                .map_err(crate::rpc::app_error)?;
            drop(active);
            crate::scheduler::announce(&app, &writes);
            Ok(value)
        })
        .await
        .map_err(|e| AppError::Internal(e.into()))?
    }

    // TS: hub/convex/databaseFormHttp.ts:71 rerender. Read current questions and publisher access again.
    async fn rerender(&self, status: StatusCode, feedback: Feedback, site_key: Option<&str>) -> AppResult<Response> {
        let Some(form) = self.form().await? else {
            return Ok(unavailable());
        };
        Ok(response(
            form_html(Some(&form), &self.link.token, false, Some(&feedback), site_key),
            status,
            site_key.is_some(),
        ))
    }

    // TS: hub/convex/databaseFormHttp.ts:100 page.
    async fn page<V, F>(&self, request: Request, env: &Env, check: V) -> AppResult<Response>
    where
        V: Fn(String, String) -> F,
        F: Future<Output = Verdict>,
    {
        if request.method() == Method::GET {
            let key = caller_key(self.ip.as_deref());
            let turn = self.mutate(move |_, w, _| limit(w, &FORM_PAGE, &key, 1.0, now_ms())).await?;
            if let Err(retry) = turn {
                let title = crate::theme::title("Too many requests");
                let page = crate::theme::page(
                    "Too many requests",
                    NO_INDEX,
                    &format!("{title}<p>Wait a minute, then open the form again.</p>"),
                );
                let mut busy = response(page, StatusCode::TOO_MANY_REQUESTS, false);
                if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() {
                    busy.headers_mut().insert(header::RETRY_AFTER, value);
                }
                return Ok(busy);
            }
        }
        let Some(form) = self.form().await? else {
            return Ok(unavailable());
        };
        let setup = match challenge(env) {
            Setup::Incomplete => {
                tracing::error!("[forms] Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither. Forms take no answers until then.");
                return self
                    .rerender(
                        StatusCode::SERVICE_UNAVAILABLE,
                        notice(
                            Map::new(),
                            "This form cannot take responses right now. Please try again later.",
                            Map::new(),
                        ),
                        None,
                    )
                    .await;
            }
            Setup::Off => None,
            Setup::On(on) => Some(on),
        };
        let site_key = setup.as_ref().map(|c| c.site_key.as_str());
        if request.method() == Method::GET {
            return Ok(response(
                form_html(Some(&form), &self.link.token, false, None, site_key),
                StatusCode::OK,
                setup.is_some(),
            ));
        }
        let encoded = encoded(&request);
        let mut values = match read_values(request).await {
            Ok(v) => v,
            Err(e) => {
                let (status, message) = match e {
                    ReadError::TooLarge => (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Your answers are too long to submit. Shorten the longest answers and try again.",
                    ),
                    ReadError::Malformed => (StatusCode::BAD_REQUEST, UNREADABLE),
                };
                return self.rerender(status, notice(Map::new(), message, Map::new()), site_key).await;
            }
        };
        if values.get("_atlas_contact").is_some_and(|v| v != &Value::String(String::new())) {
            self.mutate(move |ctx, w, link| database_forms::trap(ctx, w, link, now_ms())).await?;
            return Ok(success(&form, &self.link.token));
        }
        values.remove("_atlas_contact");
        // TS: hub/convex/databaseFormHttp.ts:157. Legacy pages used the same name for both values.
        let legacy_question = !encoded
            && form["fields"]
                .as_array()
                .is_some_and(|fields| fields.iter().any(|field| field["propertyId"] == TURNSTILE_FIELD));
        let proof = if setup.is_some() || !legacy_question { values.remove(TURNSTILE_FIELD) } else { None };
        if legacy_question && setup.is_some() {
            return self
                .rerender(
                    StatusCode::BAD_REQUEST,
                    notice(
                        values,
                        "Re-enter the marked answer, complete the check and submit again.",
                        Map::from_iter([(TURNSTILE_FIELD.into(), Value::String("Re-enter this answer.".into()))]),
                    ),
                    site_key,
                )
                .await;
        }
        // Only pages with the encoded action rewrite names.
        if encoded {
            let answer_count = values.len();
            values = values
                .into_iter()
                .map(|(key, value)| (key.strip_prefix(FORM_ANSWER_PREFIX).map(str::to_owned).unwrap_or(key), value))
                .collect();
            if values.len() != answer_count {
                return self
                    .rerender(StatusCode::BAD_REQUEST, notice(Map::new(), UNREADABLE, Map::new()), site_key)
                    .await;
            }
        }
        if setup.is_some() && proof.as_ref().and_then(Value::as_str).is_none_or(|s| s.is_empty()) {
            return self
                .rerender(
                    StatusCode::BAD_REQUEST,
                    notice(values, "Complete the check, then submit again.", Map::new()),
                    site_key,
                )
                .await;
        }
        let ip = self.ip.clone();
        let allowed =
            self.mutate(move |ctx, w, link| database_forms::attempt(ctx, w, ip.as_deref(), link, now_ms())).await?;
        match allowed.as_str() {
            Some("unavailable") => return Ok(unavailable()),
            Some("limited") => {
                return self
                    .rerender(
                        StatusCode::TOO_MANY_REQUESTS,
                        notice(
                            values,
                            "Too many submissions from your network. Wait a minute, then try again.",
                            Map::new(),
                        ),
                        site_key,
                    )
                    .await
            }
            _ => {}
        }
        if let Some(on) = &setup {
            match check(on.secret.clone(), proof.as_ref().and_then(Value::as_str).unwrap_or_default().to_owned()).await
            {
                Verdict::Passed => {}
                Verdict::Failed => {
                    return self
                        .rerender(
                            StatusCode::FORBIDDEN,
                            notice(values, "The check did not pass. Try it again, then submit.", Map::new()),
                            site_key,
                        )
                        .await
                }
                Verdict::Unavailable => {
                    return self
                        .rerender(
                            StatusCode::SERVICE_UNAVAILABLE,
                            notice(
                                values,
                                "We could not run the check. Your answers are still here. Please try again.",
                                Map::new(),
                            ),
                            site_key,
                        )
                        .await
                }
            }
        }
        let answers = Value::Object(values.clone());
        match self.mutate(move |ctx, w, link| database_forms::submit(ctx, w, link, &answers, now_ms())).await {
            Ok(result) => {
                let errors = result.get("errors").and_then(Value::as_object);
                if let Some(errors) = errors {
                    return self
                        .rerender(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            notice(values, "Please check the marked answers and try again.", errors.clone()),
                            site_key,
                        )
                        .await;
                }
                if result.get("invalid") == Some(&Value::Bool(true)) {
                    return self
                        .rerender(StatusCode::BAD_REQUEST, notice(values, UNREADABLE, Map::new()), site_key)
                        .await;
                }
                if result.get("full") == Some(&Value::Bool(true)) {
                    return self
                        .rerender(
                            StatusCode::TOO_MANY_REQUESTS,
                            notice(
                                values,
                                "This form has reached its limit for today. Please try again tomorrow.",
                                Map::new(),
                            ),
                            site_key,
                        )
                        .await;
                }
            }
            Err(AppError::App { code: "not_found", .. }) => return Ok(unavailable()),
            Err(e @ AppError::App { code: "profile_unavailable", .. }) => return Err(e),
            Err(_) => {
                return self
                    .rerender(
                        StatusCode::SERVICE_UNAVAILABLE,
                        notice(
                            values,
                            "We could not save your response. Your answers are still here. Please try again.",
                            Map::new(),
                        ),
                        site_key,
                    )
                    .await
            }
        }
        Ok(success(&form, &self.link.token))
    }
}

async fn handle<V, F>(app: Arc<App>, request: Request, env: &Env, check: V) -> Response
where
    V: Fn(String, String) -> F,
    F: Future<Output = Verdict>,
{
    // TS: hub/server/handler.ts:247 drops every trailing slash before routing, and convex/http.ts:14-15 route
    // only GET and POST under /api/forms/. Anything else is no route (handler.ts:482).
    let path = request.uri().path().trim_end_matches('/');
    if !path.starts_with("/api/forms/") || !matches!(*request.method(), Method::GET | Method::POST) {
        return crate::no_route();
    }
    // TS: databaseFormHttp.ts:101. The raw path's last component, never Axum's decoded wildcard.
    let token = path.rsplit('/').next().unwrap_or_default().to_owned();
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(a)| *a);
    let ip = crate::pair::client_address(peer);
    #[cfg(unix)]
    let ingress = request.extensions().get::<RequestContext>().cloned();
    #[cfg(unix)]
    let ip = ingress.as_ref().map(|context| context.client().to_string()).or(ip);
    let link = Link {
        token,
        #[cfg(unix)]
        ingress,
    };
    let control = Controller { app, link, ip };
    match control.page(request, env, check).await {
        Ok(reply) => reply,
        #[cfg(unix)]
        Err(AppError::App { code: "profile_unavailable", .. }) => crate::public_ingress::unavailable(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response(),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod publication_upgrade_tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::Request as HttpRequest;
    use krnl_core::Table;
    use krnl_store::Store;
    use serde_json::json;
    use tower::ServiceExt;

    use crate::functions::{keys::sha256, world::World};

    fn published(name: &str) -> (World, Value, Value, String) {
        let world = World::new(name);
        world.app.port.set(46831).unwrap();
        let query = |path, args| world.ok(&world.owner, path, args);
        let db = query(
            "databases:create",
            json!({"workspaceId":world.ws,"name":"Survey","properties":[
                {"id":"title","name":"Name","type":"title"}
            ]}),
        );
        let form = query(
            "databaseForms:save",
            json!({"databaseId":db,"name":"Contact us",
            "fields":[{"propertyId":"title","label":"Your name","help":"","required":true}],
            "defaults":{},"thankYou":"Thanks"}),
        );
        query("databaseForms:publish", json!({"databaseId":db,"formId":form,"enabled":true}));
        let token = query("databaseForms:list", json!({"databaseId":db}))[0]["token"].as_str().unwrap().to_owned();
        (world, db, form, token)
    }

    async fn fetch_form(app: Arc<App>, token: &str) -> (u16, String) {
        let request = HttpRequest::builder()
            .uri(format!("/api/forms/{token}"))
            .header("host", "127.0.0.1:46831")
            .extension(ConnectInfo("127.0.0.1:51432".parse::<SocketAddr>().unwrap()))
            .body(Body::empty())
            .unwrap();
        let response = crate::router(app).oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn a_hash_only_legacy_url_serves_after_upgrade_and_restart() {
        let (world, db, form, token) = published("legacy-form-url");
        let path = world.app.store.path().to_owned();
        world
            .app
            .store
            .write(|w| {
                w.conn().execute_batch(
                    "drop trigger databaseFormPublications_delete;
                 drop table databaseFormPublications;
                 alter table databaseForms add column ix_tokenHash_t text;
                 alter table databaseForms add column ix_tokenHash_v text;
                 create index databaseForms_by_tokenHash on databaseForms(ix_tokenHash_t, ix_tokenHash_v, created, id);
                 delete from migrations where name = 'database_forms/003-local-publication';",
                )?;
                w.conn().execute(
                    "update databaseForms set doc = json_set(json_remove(doc, '$.publicationId'), '$.tokenHash', ?1)
                 where id = ?2",
                    (sha256(&token), form.as_str().unwrap()),
                )?;
                Ok(())
            })
            .unwrap();
        let World { app, owner, ws, general, me, _dir } = world;
        drop(app);
        for _ in 0..2 {
            let app = App::new(Store::open(&path, &[6; 32]).unwrap(), owner.clone(), None);
            app.port.set(46831).unwrap();
            let world = World {
                _dir: None,
                app: Arc::new(app),
                owner: owner.clone(),
                ws: ws.clone(),
                general: general.clone(),
                me: me.clone(),
            };
            let (status, body) = fetch_form(world.app.clone(), &token).await;
            assert_eq!(status, 200);
            assert!(body.contains("Contact us"));
            assert!(world.ok(&owner, "databaseForms:list", json!({"databaseId":db}))[0].get("token").is_none());
        }
    }

    #[tokio::test]
    async fn an_explicit_regenerate_creates_a_local_url_while_the_form_stays_disabled() {
        let (world, db, form, previous) = published("regenerate-disabled-legacy-form");
        let id = form.as_str().unwrap();
        world.patch(Table::DatabaseForms, id, json!({"enabled":false}));
        world
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from databaseFormPublications where formId = ?1", [id])?;
                Ok(())
            })
            .unwrap();
        world.ok(
            &world.owner,
            "databaseForms:publish",
            json!({
                "databaseId":db,"formId":form,"enabled":false,"regenerate":true
            }),
        );
        let response = world.ok(&world.owner, "databaseForms:list", json!({"databaseId":db}));
        let token = response[0]["token"].as_str().expect("regenerated local token");
        assert_ne!(token, previous);
        assert_eq!(response[0]["enabled"], false);
        assert_eq!(fetch_form(world.app.clone(), token).await.0, 404);
    }
}
