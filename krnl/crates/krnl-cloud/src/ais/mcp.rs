//! The one address a person gives their AI. The protocol is the core's (krnl-mcp), and so are the rules for
//! which space a call is about. Each call then goes to the core of that space.
use super::core::{ask, enter, keep_name, Refusal, Reply};
use super::places::{places, By, Place};
use super::*;
use krnl_api::hosted::provisioning::{CALL_PATH, HOLDS_PATH};
use krnl_mcp::{OAuthOperation, Permissions, Principal, Scope};

/// The longest a tool may take: `wait` listens for 50 seconds.
const CALL: Duration = Duration::from_secs(75);
/// Asking who holds an id is a quick read, and one slow space must not hold up the call.
const LOOK: Duration = Duration::from_secs(4);
/// The body of a token request (krnl-mcp protocol.rs).
const FORM_BYTES: usize = 16 * 1024;

/// `https://app.<base>/api/mcp` and what belongs to it.
pub(crate) async fn serve(State(state): State<Arc<Dashboard>>, req: Request) -> Response {
    let origin = state.origin.clone();
    answer(state, &origin, req).await
}

async fn answer(state: Arc<Dashboard>, origin: &str, req: Request) -> Response {
    let backend = Door { state, resource: format!("{origin}/api/mcp") };
    let deps = krnl_mcp::Deps { origin, tools: krnl_mcp::remote_tools(), agent_tools: None, backend: &backend };
    krnl_mcp::handle(req, &deps).await.unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
}

/// A connection that was made at a workspace's own address and then moved here still calls that address.
/// Anything else there is the core's, as before: the request comes back.
pub(crate) async fn at_workspace(
    state: &Arc<Dashboard>,
    host: &str,
    req: Request,
) -> std::result::Result<Response, Request> {
    let (token, req) = match req.uri().path() {
        "/api/mcp" => {
            let bearer = krnl_api::cloud_device::bearer(req.headers()).filter(|t| t.starts_with(rules::ACCESS));
            (bearer.map(|t| t.to_string()), req)
        }
        "/api/mcp/token" if req.method() == Method::POST => {
            let (parts, body) = req.into_parts();
            let Ok(body) = axum::body::to_bytes(body, FORM_BYTES).await else {
                return Ok(StatusCode::PAYLOAD_TOO_LARGE.into_response());
            };
            let mut form = url::form_urlencoded::parse(&body);
            let token = form.find(|(key, _)| key == "refresh_token").map(|(_, token)| token.into_owned());
            (token, Request::from_parts(parts, axum::body::Body::from(body)))
        }
        _ => return Err(req),
    };
    let Some(token) = token else { return Err(req) };
    match state.db.run(move |conn| oauth::ours(conn, &token)).await {
        Ok(None) => Err(req),
        Ok(Some(true)) => Ok(answer(state.clone(), &format!("https://{host}"), req).await),
        // It is between the two for a moment. Its client keeps what it has and tries again.
        Ok(Some(false)) | Err(_) => Ok((StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "2")]).into_response()),
    }
}

struct Door {
    state: Arc<Dashboard>,
    /// The address its tokens must be for.
    resource: String,
}

impl krnl_mcp::Backend for Door {
    async fn authenticate(&self, token: &str, _: &HeaderMap) -> Option<Principal> {
        let (token, resource) = (token.to_owned(), self.resource.clone());
        let caller = self.state.db.run(move |conn| oauth::caller(conn, &token, &resource, now())).await.ok()??;
        Some(Principal::Everywhere {
            connection_id: caller.connection,
            scope: if caller.write { Scope::Write } else { Scope::Read },
            client_id: caller.client,
            permissions: Permissions::stored(caller.settings.as_ref()),
        })
    }

    async fn call(&self, who: &Principal, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        let Principal::Everywhere { connection_id, .. } = who else {
            return Err(CallError { code: None, message: "This address serves people's own AIs.".into() });
        };
        let (connection, base) = (connection_id.clone(), self.state.gateway.base_domain().to_owned());
        let found = self.state.db.run(move |conn| {
            let account = "SELECT account FROM ai_connections WHERE id = ?1 AND ended_at IS NULL";
            let account: Option<String> = conn.query_row(account, [&connection], |r| r.get(0)).optional()?;
            let Some(account) = account else { return Ok(None) };
            let places = places(conn, &base, &account, Some(&connection), now())?;
            Ok(Some((account, places)))
        });
        let (account, places) = found
            .await
            .map_err(|_| krnl_mcp::says("KRNL Cloud is not answering. Nothing has run. Try again in a moment."))?
            .ok_or_else(|| Shut::Ended.told(""))?;
        let spaces: Vec<Space> = places.iter().map(|p| p.space.clone()).collect();
        let reach = Across { state: &self.state, connection: connection_id, account, places: &places };
        krnl_mcp::call_across(&spaces, &reach, action, args).await
    }

    async fn oauth(&self, operation: OAuthOperation, args: Map<String, Value>) -> Result<Value, ()> {
        let resource = self.resource.clone();
        let done = self.state.db.run(move |conn| match operation {
            OAuthOperation::Register => Ok((oauth::register(conn, &Value::Object(args), now())?, None)),
            OAuthOperation::Exchange => oauth::exchange(conn, &args, &resource, now()),
        });
        let (answer, ended) = done.await.map_err(|_| tracing::error!("an AI's sign-in could not be answered"))?;
        if let Some(connection) = ended {
            settle::ended(&self.state, connection);
        }
        Ok(answer)
    }
}

/// One person's spaces, each on its own core, for one call of one of their AIs.
struct Across<'a> {
    state: &'a Arc<Dashboard>,
    connection: &'a str,
    account: String,
    places: &'a [Place],
}

impl Across<'_> {
    async fn ask(
        &self,
        space: &Space,
        path: &str,
        body: &Value,
        wait: Duration,
        wake: bool,
    ) -> std::result::Result<Reply, Shut> {
        let by = By::Ai(self.connection.to_owned());
        let way = enter(self.state, &self.account, &space.id, by, wake).await?;
        let reply = ask(self.state, &way, path, body, wait).await?;
        keep_name(self.state, &space.id, &space.name, &reply).await;
        Ok(reply)
    }
}

impl krnl_mcp::Reach for Across<'_> {
    const APART: bool = true;

    async fn at(&self, space: &Space, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        let body = json!({ "action": action, "args": args });
        let reply = self.ask(space, CALL_PATH, &body, CALL, true).await.map_err(|shut| shut.told(&space.name))?;
        match reply.error {
            None => Ok(reply.value),
            Some(Refusal::Said { code: Some(code), .. }) if code == "gone" => Err(Shut::Gone.told(&space.name)),
            Some(Refusal::Said { code: Some(code), .. }) if code == "off" => Err(Shut::Off.told(&space.name)),
            Some(Refusal::Said { code, message }) => Err(CallError { code, message }),
            Some(Refusal::Plain(_)) => Err(Shut::Slow(false).told(&space.name)),
        }
    }

    async fn holding(&self, ids: &[String]) -> Result<Vec<String>, CallError> {
        let body = json!({ "ids": ids });
        let awake = self.places.iter().filter(|p| p.state == "ready" && p.on);
        let asked = awake.map(|p| {
            let body = &body;
            async move {
                let reply = self.ask(&p.space, HOLDS_PATH, body, LOOK, false).await;
                reply.is_ok_and(|r| r.error.is_none() && r.value == json!(true)).then(|| p.space.id.clone())
            }
        });
        Ok(futures_util::future::join_all(asked).await.into_iter().flatten().collect())
    }
}
