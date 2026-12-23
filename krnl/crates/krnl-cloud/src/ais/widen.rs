//! "Use it in all my spaces", asked on the account's own page. A workspace's page cannot say yes to this for its
//! person: whatever ran there could let an AI in to that one space, and would then have them all.
use super::consent::{host_of, list, who, Asked};
use super::places::{places, Place};
use super::*;
use crate::ui::attr;

/// The space the connection was made in, if it is one of theirs, and its page of their AIs.
fn from<'a>(spaces: &'a [Place], asked: &Asked) -> Option<(&'a Place, Url)> {
    let place = spaces.iter().find(|p| p.space.id == asked.text("space"))?;
    Some((place, Url::parse(&place.space.address).ok()?.join("/connections").ok()?))
}

fn not_now(shut: Shut, back: &Url) -> Response {
    let text = match shut {
        Shut::Gone | Shut::Ended => "This connection has ended, or it is not yours.",
        Shut::Suspended => "The space it works in is paused. Nothing has changed.",
        Shut::Update => "The space it works in needs an update first. Nothing has changed.",
        _ => "The space it works in is not answering. Try again in a moment.",
    };
    let content = format!(
        r#"<p role="alert">{text}</p><p class="primary"><a href="{}">Go back to your AIs</a></p>"#,
        attr(back.as_str())
    );
    (StatusCode::CONFLICT, page("Not changed", &content)).into_response()
}

fn no_such() -> Response {
    let text = r#"<p role="alert">Open Your AIs in the space where it works, and press the button again.</p>
<p class="primary"><a href="/">Go to KRNL Cloud</a></p>"#;
    (StatusCode::NOT_FOUND, page("You are not in that space", text)).into_response()
}

pub(super) async fn review(
    state: &Arc<Dashboard>,
    session: &[u8; 32],
    account: &str,
    spaces: &[Place],
    asked: &Asked,
) -> Response {
    let Some((place, back)) = from(spaces, asked) else { return no_such() };
    let seen = match moving::look(state, account, &place.space.id, asked.text("connection")).await {
        Ok(seen) if seen.moved => return provider_page(&back, "Go back to your AIs"),
        Ok(seen) => seen,
        Err(shut) => return not_now(shut, &back),
    };
    let to = seen.redirect_uris.first().map(String::as_str).unwrap_or_default();
    let content = format!(
        r#"{}<p>It works in {} now, and keeps what you let it do there.</p>{}
<form action="/connect/mcp" method="post"><input type="hidden" name="csrf_token" value="{}"><input type="hidden" name="space" value="{}"><input type="hidden" name="connection" value="{}">
<div class="actions"><button name="decision" value="all">Use it in all my spaces</button><a href="{}">Leave it as it is</a></div></form>
<p class="help">It never gets more access than you have. It does not have to sign in again.</p>"#,
        who(&seen.name, to),
        escape_html(&place.space.name),
        list(spaces),
        state.csrf_token(session),
        attr(&place.space.id),
        attr(asked.text("connection")),
        attr(back.as_str()),
    );
    page(&format!("Use {} in all your spaces?", host_of(to)), &content).into_response()
}

/// The form has been checked: it is this page's own, from this session.
pub(super) async fn reviewed(state: &Arc<Dashboard>, account: &str, asked: &Asked) -> HttpResult<Response> {
    if asked.text("decision") != "all" {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (base, whose) = (state.gateway.base_domain().to_owned(), account.to_owned());
    let spaces = db_result(state.db.run(move |conn| places(conn, &base, &whose, None, now())).await)?;
    let Some((place, back)) = from(&spaces, asked) else { return Ok(no_such()) };
    let grant = asked.text("connection").to_owned();
    Ok(match moving::everywhere(state, account, &place.space.id, grant).await {
        Ok(()) => provider_page(&back, "Go back to your AIs"),
        Err(shut) => not_now(shut, &back),
    })
}
