use super::*;
use crate::functions::{keys::new_secret, str_of};
use crate::storage::{self, Limits, NewFile, UploadGrant};
use axum::http::HeaderName;
use krnl_store::Doc;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

pub(crate) const SHOT: &str = "/api/devmode/screenshot";
pub(crate) const SHOT_PROOF: HeaderName = HeaderName::from_static("x-krnl-devmode-shot");
pub(super) const LIMIT: usize = devmode::lib::SHOT_MAX_BYTES as usize;
const LIFE: Duration = Duration::from_secs(60);
const MAX_TICKETS: usize = 64;

#[derive(Default)]
pub(crate) struct Tickets(Mutex<HashMap<String, Ticket>>);

struct Ticket {
    hash: String,
    origin: String,
    connection: String,
    grant: UploadGrant,
    issued: Instant,
    wall: SystemTime,
}

impl Ticket {
    fn live(&self) -> bool {
        self.issued.elapsed() < LIFE && self.wall.elapsed().is_ok_and(|elapsed| elapsed < LIFE)
    }
}

impl Tickets {
    pub(super) fn mint(&self, hash: &str, origin: &str, connection: &Doc, site: &Doc, me: &Doc) -> Response {
        let mut tickets = self.0.lock().unwrap();
        tickets.retain(|_, ticket| ticket.live());
        if tickets.len() >= MAX_TICKETS {
            let mut response = error(429, "rate_limited", "Too many screenshots. Wait a moment.");
            response.headers_mut().insert(header::RETRY_AFTER, header::HeaderValue::from_static("60"));
            return response;
        }
        let secret = new_secret("");
        tickets.insert(
            sha256(&secret),
            Ticket {
                hash: hash.into(),
                origin: origin.into(),
                connection: str_of(connection, "_id").into(),
                grant: UploadGrant {
                    target: str_of(site, "_id").into(),
                    owner: str_of(me, "_id").into(),
                    workspace: str_of(site, "workspaceId").into(),
                },
                issued: Instant::now(),
                wall: SystemTime::now(),
            },
        );
        reply(200, json!({"result":{"url":SHOT,"ticket":secret}}))
    }

    fn take(&self, proof: &str, hash: &str) -> Option<Ticket> {
        let mut tickets = self.0.lock().unwrap();
        tickets.retain(|_, ticket| ticket.live());
        let id = sha256(proof);
        if !storage::constant_equal(&tickets.get(&id)?.hash, hash) {
            return None;
        }
        tickets.remove(&id)
    }
}

fn forbidden() -> Response {
    error(403, "forbidden", "This screenshot ticket is unavailable")
}

pub(super) async fn upload(app: Arc<App>, context: RequestContext, request: Request) -> Response {
    if !devmode_handoff::origin_matches(request.headers(), &context) {
        return forbidden();
    }
    let Some(token) = connection(request.headers()) else { return signed_out() };
    let Some(proof) =
        devmode_handoff::one_header(request.headers(), SHOT_PROOF).filter(|v| devmode_handoff::is_secret(v))
    else {
        return forbidden();
    };
    let hash = devmode::connection_hash(token, Some(&context.profile().origin()));
    let Some(ticket) = context.profile().devmode_shots.take(proof, &hash) else {
        return forbidden();
    };
    let content_type = devmode_handoff::one_header(request.headers(), header::CONTENT_TYPE)
        .and_then(|value| storage::valid_content_type(value).ok())
        .filter(|ct| devmode::lib::SHOT_TYPES.contains(&ct.as_str()));
    let Some(content_type) = content_type else {
        return error(415, "bad_request", "Screenshots are PNG, JPEG or WebP");
    };
    let Ok(bytes) = axum::body::to_bytes(request.into_body(), LIMIT).await else {
        return error(413, "bad_request", "Screenshots are limited to 8 MiB");
    };
    if bytes.is_empty() {
        return error(400, "bad_request", "Send the screenshot bytes");
    }
    let digest = storage::digest(&bytes);
    let outcome = tokio::task::spawn_blocking(move || {
        let mut active = None;
        let ctx = Ctx::new(&app, &app.identity);
        let result = app.store.write_tracked(|w| {
            active = context.enter();
            if active.is_none() {
                return Ok(public_ingress::unavailable());
            }
            if !ticket.live() || ticket.grant.workspace != context.workspace() {
                return Ok(forbidden());
            }
            let who = devmode::member_connection(&ctx, w, context.workspace(), &hash, &ticket.origin, Level::Edit)?;
            if !who.is_some_and(|(connection, site, me)| {
                str_of(&connection, "_id") == ticket.connection
                    && str_of(&site, "_id") == ticket.grant.target
                    && str_of(&me, "_id") == ticket.grant.owner
            }) {
                return Ok(forbidden());
            }
            let storage_id = storage::store_new(
                w,
                &app,
                NewFile {
                    workspace_id: &ticket.grant.workspace,
                    owner: &ticket.grant.owner,
                    sha256: &digest,
                    content_type: &content_type,
                    upload_id: "",
                    grant: Some(&ticket.grant),
                },
                &bytes,
                Limits::default(),
            )?;
            Ok(reply(200, json!({"storageId":storage_id})))
        });
        drop(active);
        result.map(|(reply, writes)| {
            crate::scheduler::announce(&app, &writes);
            reply
        })
    })
    .await;
    match outcome {
        Ok(Ok(reply)) => reply,
        Ok(Err(error)) => storage::file_error(error),
        Err(_) => public_ingress::unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_and_wrong_connection_cannot_spend_a_screenshot_ticket() {
        let tickets = Tickets::default();
        let doc = crate::functions::fields(json!({"_id":"fixture","workspaceId":"fixture"}));
        let response = tickets.mint("first", "https://preview.example.test", &doc, &doc, &doc);
        assert_eq!(response.status(), StatusCode::OK);
        let proof = new_secret("");
        let mut held = tickets.0.lock().unwrap();
        let (_, ticket) = held.drain().next().unwrap();
        held.insert(sha256(&proof), ticket);
        drop(held);
        assert!(tickets.take(&proof, "second").is_none());
        tickets.0.lock().unwrap().get_mut(&sha256(&proof)).unwrap().wall = SystemTime::now() - LIFE;
        assert!(tickets.take(&proof, "first").is_none());
        assert!(tickets.0.lock().unwrap().is_empty());
    }
}
