//! The page where a person lets an AI in to their spaces: `/connect/mcp`, where the protocol sends the browser
//! (krnl-mcp protocol.rs).
use super::places::{places, Place};
use super::*;
use crate::ui::attr;

/// A longer request is refused before it gets here (krnl-mcp protocol.rs).
const MAX_QUERY: usize = 8192;
const FIELDS: [&str; 8] = [
    "client_id",
    "redirect_uri",
    "resource",
    "code_challenge",
    "code_challenge_method",
    "response_type",
    "scope",
    "state",
];

/// What the AI's app asked for. The page sends it back as it came, and it is checked again then.
pub(super) struct Asked(HashMap<String, String>);

impl Asked {
    /// None when a parameter is there twice: two readers could then see two different requests.
    fn read(form: &[u8]) -> Option<Self> {
        let mut fields = HashMap::new();
        for (key, value) in url::form_urlencoded::parse(form) {
            if fields.insert(key.into_owned(), value.into_owned()).is_some() {
                return None;
            }
        }
        Some(Self(fields))
    }

    pub(super) fn text(&self, key: &str) -> &str {
        self.0.get(key).map(String::as_str).unwrap_or_default()
    }

    fn request(&self) -> rules::AuthorizationRequest<'_> {
        rules::AuthorizationRequest {
            redirect_uri: self.text("redirect_uri"),
            resource: self.text("resource"),
            challenge: self.text("code_challenge"),
            response_type: self.text("response_type"),
            challenge_method: self.text("code_challenge_method"),
            requested_scope: self.0.get("scope").map(String::as_str),
        }
    }

    /// The client that asks, if it may ask this here.
    async fn client(&self, state: &Dashboard) -> HttpResult<Option<oauth::Client>> {
        let id = self.text("client_id").to_owned();
        if !rules::is_secret(&id, rules::CLIENT) || self.text("state").len() > 1024 {
            return Ok(None);
        }
        let client = db_result(state.db.run(move |conn| oauth::client(conn, &id, now())).await)?;
        let resource = format!("{}/api/mcp", state.origin);
        Ok(client.filter(|c| self.request().valid(c.redirects.iter().map(String::as_str), &resource)))
    }

    /// The registered callback with the answer.
    fn back(&self, state: &Dashboard, key: &str, value: &str) -> Option<Url> {
        const OURS: [&str; 4] = ["code", "error", "state", "iss"];
        let mut url = Url::parse(self.text("redirect_uri")).ok()?;
        let kept: Vec<(String, String)> =
            url.query_pairs().filter(|(k, _)| !OURS.contains(&&**k)).map(|(k, v)| (k.into(), v.into())).collect();
        url.query_pairs_mut().clear().extend_pairs(kept).append_pair(key, value);
        if let Some(given) = self.0.get("state") {
            url.query_pairs_mut().append_pair("state", given);
        }
        url.query_pairs_mut().append_pair("iss", &state.origin);
        Some(url)
    }
}

fn invalid() -> Response {
    let text = r#"<p role="alert">Start the connection again from your AI.</p>"#;
    (StatusCode::BAD_REQUEST, page("This connection request is not valid", text)).into_response()
}

/// Who an AI says it is, next to who it is known to be by the address it goes back to.
pub(super) fn who(name: &str, to: &str) -> String {
    let calls_itself = format!("It calls itself “{}”.", escape_html(name));
    match rules::verified_app(to) {
        Some(app) => format!("<p>Verified as {}. {calls_itself}</p>", escape_html(app)),
        None => format!(
            r#"<p role="note"><strong>Not verified.</strong> {calls_itself} Only continue if you just asked it to connect.</p>"#
        ),
    }
}

pub(super) fn host_of(to: &str) -> String {
    let host = Url::parse(to).ok().map(|url| url[Position::BeforeHost..Position::AfterPort].to_owned());
    host.unwrap_or_default()
}

pub(super) fn list(spaces: &[Place]) -> String {
    let row = |p: &Place| {
        let kind = match p.space.kind {
            SpaceKind::Personal => "Personal",
            SpaceKind::Team => "Team",
            SpaceKind::Shared => "Shared with you",
        };
        format!("<li><strong>{}</strong> <span>{kind}</span></li>", escape_html(&p.space.name))
    };
    format!(
        r#"<p>It can work in all your spaces, and in those you join later. You can turn it off in any of them.</p>
<ul class="spaces">{}</ul>"#,
        spaces.iter().map(row).collect::<String>()
    )
}

/// `GET /connect/mcp`: who asks, for what, and which spaces they would reach.
pub(crate) async fn review(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    request: Request,
) -> HttpResult<Response> {
    let query = request.uri().query().unwrap_or_default();
    let Some(asked) = (query.len() <= MAX_QUERY).then(|| Asked::read(query.as_bytes())).flatten() else {
        return Ok(invalid());
    };
    let widens = asked.0.contains_key("connection");
    let client = if widens { None } else { asked.client(&state).await? };
    if client.is_none() && !widens {
        return Ok(invalid());
    }
    let signed_in = match session_digest(&state, &headers) {
        Ok(digest) => state.account(digest).await.map(|account| (digest, account)),
        Err(status) => Err(status),
    };
    let (session, account) = match signed_in {
        Ok(found) => found,
        Err(StatusCode::UNAUTHORIZED) => {
            let flow = AuthFlow { connect: Some(query.to_owned()), ..Default::default() };
            let (url, cookie) = crate::start_flow(&state, false, false, flow).await?;
            return Ok(([(header::SET_COOKIE, cookie)], Redirect::to(url.as_str())).into_response());
        }
        Err(status) => return Err(status),
    };
    let base = state.gateway.base_domain().to_owned();
    let whose = account.clone();
    let found = state.db.run(move |conn| {
        let sql = "SELECT verified_email FROM accounts WHERE id = ?1";
        let email: Option<String> = conn.query_row(sql, [&whose], |r| r.get(0))?;
        Ok((email, places(conn, &base, &whose, None, now())?))
    });
    let (email, spaces) = db_result(found.await)?;
    let Some(client) = client else { return Ok(widen::review(&state, &session, &account, &spaces, &asked).await) };
    let to = asked.text("redirect_uri");
    let host = host_of(to);
    if spaces.is_empty() {
        let text = r#"<p>You have no spaces yet. Make one, then connect your AI again.</p>
<p class="primary"><a href="/">Go to KRNL Cloud</a></p>"#;
        return Ok(page("Nothing to connect to yet", text).into_response());
    }
    let hidden: String = FIELDS
        .iter()
        .filter_map(|key| Some((key, asked.0.get(*key)?)))
        .map(|(key, value)| format!(r#"<input type="hidden" name="{key}" value="{}">"#, attr(value)))
        .collect();
    let edit = if asked.request().asks_to_write() {
        r#"<button name="decision" value="write">Allow read and edit</button>"#
    } else {
        ""
    };
    let as_whom = email.map(|e| format!("You are signed in as {}. ", escape_html(&e))).unwrap_or_default();
    let content = format!(
        r#"{}{}
<form action="/connect/mcp" method="post"><input type="hidden" name="csrf_token" value="{}">{hidden}
<div class="actions"><button name="decision" value="read">Allow read only</button>{edit}<button name="decision" value="deny">Deny</button></div></form>
<p class="help">It never gets more access than you have. {as_whom}It returns to <code>{}</code>. Disconnect it any time in Your AIs.</p>"#,
        who(&client.name, to),
        list(&spaces),
        state.csrf_token(&session),
        escape_html(to),
    );
    Ok(page(&format!("Give {host} access to your spaces?"), &content).into_response())
}

/// `POST /connect/mcp`: what the person chose.
pub(crate) async fn reviewed(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> HttpResult<Response> {
    let session = session_digest(&state, &headers)?;
    let asked = Asked::read(&body).ok_or(StatusCode::BAD_REQUEST)?;
    if !headers.contains_key(header::ORIGIN) {
        return Err(StatusCode::FORBIDDEN);
    }
    state.check_csrf(&session, &headers, asked.0.get("csrf_token").map(String::as_str))?;
    let account = state.account(session).await?;
    if asked.0.contains_key("connection") {
        return widen::reviewed(&state, &account, &asked).await;
    }
    if asked.client(&state).await?.is_none() {
        return Ok(invalid());
    }
    let write = match asked.text("decision") {
        "read" => false,
        "write" if asked.request().asks_to_write() => true,
        "deny" => {
            let back = asked.back(&state, "error", "access_denied").ok_or(StatusCode::BAD_REQUEST)?;
            return Ok(provider_page(&back, "Go back to your AI"));
        }
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let agreed = oauth::Agreed {
        account,
        client: asked.text("client_id").to_owned(),
        write,
        resource: format!("{}/api/mcp", state.origin),
        challenge: asked.text("code_challenge").to_owned(),
        redirect: asked.text("redirect_uri").to_owned(),
    };
    let code = db_result(state.db.run(move |conn| oauth::agree(conn, &agreed, now())).await)?;
    let back = asked.back(&state, "code", &code).ok_or(StatusCode::BAD_REQUEST)?;
    Ok(provider_page(&back, "Go back to your AI"))
}
