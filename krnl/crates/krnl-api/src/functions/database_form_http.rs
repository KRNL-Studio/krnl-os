//! Public form HTTP controller. TS: hub/convex/databaseFormHttp.ts.
//! The existing loopback listener and Host/person/HEAD boundaries still apply. Every form helper
//! runs as nobody; token lookup and the current publisher's access decide what is available.
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures_util::StreamExt;
use krnl_core::{AppError, AppResult};
use krnl_store::Write;
use serde_json::{Map, Value};

use super::database_form_html::{form_html, Feedback, FORM_BODY_LIMIT, TURNSTILE_ORIGIN};
use super::database_form_limits::form_page;
use super::form_turnstile::{Setup, Verdict, TURNSTILE_FIELD};
use super::keys::caller_key;
use super::{database_forms, now_ms};
use crate::rpc::{Ctx, Identity};
use crate::App;

pub(crate) fn router() -> Router<Arc<App>> {
    let route = || {
        get(handle).post(handle).fallback(|| async {
            (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")],
                "{\"error\":\"not_found\"}",
            )
        })
    };
    Router::new().route("/api/forms/", route()).route("/api/forms/{*path}", route())
}

// TS: hub/convex/databaseFormHttp.ts:15 policy, response; shared/securityHeaders.ts:80 BASELINE_HEADERS.
fn response(body: String, status: StatusCode, check: bool) -> Response {
    let allowed = if check {
        format!("script-src {TURNSTILE_ORIGIN}; frame-src {TURNSTILE_ORIGIN}; connect-src {TURNSTILE_ORIGIN}; ")
    } else {
        String::new()
    };
    let policy=format!("default-src 'none'; {allowed}style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    (status,[
        (header::CONTENT_TYPE,"text/html; charset=utf-8".to_owned()),
        (header::CACHE_CONTROL,"no-store".to_owned()),
        (header::CONTENT_SECURITY_POLICY,policy),
        (header::REFERRER_POLICY,"no-referrer".to_owned()),
        (header::X_CONTENT_TYPE_OPTIONS,"nosniff".to_owned()),
        (header::HeaderName::from_static("permissions-policy"),"accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()".to_owned()),
        (header::STRICT_TRANSPORT_SECURITY,"max-age=31536000; includeSubDomains".to_owned()),
    ],body).into_response()
}

fn unavailable() -> Response {
    response(form_html(None, "", false, None, None), StatusCode::NOT_FOUND, false)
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

// TS: hub/convex/databaseFormHttp.ts:38 readValues. Ignore Content-Length: count actual streamed bytes,
// dropping the reader at the first excess chunk, before asking for another.
async fn read_values(request: Request) -> Result<Map<String, Value>, ReadError> {
    let kind = krnl_mcp::header_text(request.headers(), "content-type").unwrap_or_default();
    let mut stream = request.into_body().into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ReadError::Malformed)?;
        if chunk.len() > FORM_BODY_LIMIT - bytes.len() {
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

struct Controller {
    app: Arc<App>,
    token: String,
    ip: Option<String>,
}
impl Controller {
    async fn form(&self) -> AppResult<Option<Value>> {
        let (app, token) = (self.app.clone(), self.token.clone());
        tokio::task::spawn_blocking(move || {
            let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
            let ctx = Ctx::new(&app, &nobody);
            app.store
                .read(|r| Ok(database_forms::public_form(&ctx, r, &token)?))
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
        run: impl FnOnce(&Ctx, &Write) -> AppResult<T> + Send + 'static,
    ) -> AppResult<T> {
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || {
            let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
            let ctx = Ctx::new(&app, &nobody);
            let (value, writes) = app
                .store
                .write_tracked(|w| run(&ctx, w).map_err(anyhow::Error::from))
                .map_err(crate::rpc::app_error)?;
            crate::scheduler::announce(&app, &writes);
            Ok(value)
        })
        .await
        .map_err(|e| AppError::Internal(e.into()))?
    }

    // TS: hub/convex/databaseFormHttp.ts:83 rerender. Read current questions and publisher access again.
    async fn rerender(&self, status: StatusCode, feedback: Feedback, site_key: Option<&str>) -> AppResult<Response> {
        let Some(form) = self.form().await? else {
            return Ok(unavailable());
        };
        Ok(response(form_html(Some(&form), &self.token, false, Some(&feedback), site_key), status, site_key.is_some()))
    }

    async fn page(&self, request: Request) -> AppResult<Response> {
        if request.method() == Method::GET {
            let key = caller_key(self.ip.as_deref());
            let (ok, retry) = self.mutate(move |_, w| form_page(w, &key, now_ms())).await?;
            if !ok {
                let mut busy=response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Too many requests</title></head><body><p>Too many requests. Wait a minute, then try again.</p></body></html>".into(),StatusCode::TOO_MANY_REQUESTS,false);
                if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() {
                    busy.headers_mut().insert(header::RETRY_AFTER, value);
                }
                return Ok(busy);
            }
        }
        let Some(form) = self.form().await? else {
            return Ok(unavailable());
        };
        let setup = match self.app.form_turnstile.challenge() {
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
            Setup::On(check) => Some(check),
        };
        let site_key = setup.as_ref().map(|c| c.site_key);
        if request.method() == Method::GET {
            return Ok(response(
                form_html(Some(&form), &self.token, false, None, site_key),
                StatusCode::OK,
                setup.is_some(),
            ));
        }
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
            let token = self.token.clone();
            self.mutate(move |ctx, w| database_forms::trap(ctx, w, &token, now_ms())).await?;
            return Ok(success(&form, &self.token));
        }
        values.remove("_atlas_contact");
        let proof = values.remove(TURNSTILE_FIELD);
        if setup.is_some() && proof.as_ref().and_then(Value::as_str).is_none_or(|s| s.is_empty()) {
            return self
                .rerender(
                    StatusCode::BAD_REQUEST,
                    notice(values, "Complete the check, then submit again.", Map::new()),
                    site_key,
                )
                .await;
        }
        let (token, ip) = (self.token.clone(), self.ip.clone());
        let allowed =
            self.mutate(move |ctx, w| database_forms::attempt(ctx, w, ip.as_deref(), &token, now_ms())).await?;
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
        if let Some(check) = &setup {
            match self
                .app
                .form_turnstile
                .verdict(check.secret, proof.as_ref().and_then(Value::as_str).unwrap_or_default())
                .await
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
        let (token, answers) = (self.token.clone(), Value::Object(values.clone()));
        match self.mutate(move |ctx, w| database_forms::submit(ctx, w, &token, &answers, now_ms())).await {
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
        Ok(success(&form, &self.token))
    }
}

async fn handle(State(app): State<Arc<App>>, request: Request) -> Response {
    // Raw URI path, never Axum's decoded wildcard. The source takes the last path component.
    let token = request.uri().path().rsplit('/').next().unwrap_or_default().to_owned();
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(a)| *a);
    let control = Controller { app, token, ip: crate::pair::client_address(peer) };
    match control.page(request).await {
        Ok(reply) => reply,
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response(),
    }
}

#[cfg(test)]
mod tests;
