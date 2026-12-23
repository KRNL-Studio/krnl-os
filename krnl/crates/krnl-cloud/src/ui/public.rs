//! The public site and the footer shared by all Cloud pages.

use axum::extract::Request;
use axum::http::{header, Method, StatusCode};
use axum::middleware;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use super::{attr, dashboard::price, heading, legal, shell, PRINT};
use crate::{db::Admission, escape_html, policy, secure_response, Dashboard};

pub(super) fn footer(origin: &str) -> String {
    format!(
        r#"<footer><nav aria-label="Cloud information">
<a href="{origin}/pricing">Pricing</a>
<a href="{origin}/terms">Terms</a>
<a href="{origin}/privacy">Privacy</a>
<a href="{origin}/refunds">Refunds and cancelling</a>
<a href="{origin}/contact">Contact</a>
<a href="{origin}/security">Security</a>
<a href="{origin}/dpa">DPA</a>
</nav><address><a href="mailto:support@krnl.studio">support@krnl.studio</a></address></footer>"#,
        origin = attr(origin)
    )
}

// Build the apex separately. It has no session extractor, account routes or dashboard state.
pub(crate) fn apex(state: &Dashboard, limit: &crate::limits::Limit) -> Router {
    let home = landing(state, &state.origin);
    let headers = middleware::map_response(async |res: Response| {
        let csp = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
        secure_response(res, "same-origin", csp)
    });
    limit
        .apply(pages(&state.origin, state.admission).route("/", get(move || async move { home })))
        .fallback(missing)
        .layer(headers)
}

pub(crate) fn pages<S: Clone + Send + Sync + 'static>(dashboard: &str, admission: Admission) -> Router<S> {
    let mut pages = Router::new().route("/cloud.css", get(super::stylesheet)).route("/geist.woff2", get(super::font));
    for doc in legal::DOCUMENTS.iter() {
        let plans = if doc.path == "/pricing" { plans(admission, dashboard) } else { String::new() };
        let body = format!(
            r#"<div class="top">{}</div>{plans}<article class="sheet legal">{}</article>"#,
            heading(&doc.title),
            doc.html
        );
        let html = shell(&doc.title, &navigation(dashboard), &body);
        pages = pages.route(doc.path, get(move || async move { html }));
    }
    pages
}

pub(crate) async fn missing(req: Request) -> Response {
    let uri = req.uri();
    if matches!(*req.method(), Method::GET | Method::HEAD)
        && (req.headers().get(header::ACCEPT).is_none_or(|v| v == "*/*") || super::wants_html(&req))
        && !uri.path().starts_with("/api/")
        && !uri.path().starts_with("/webhooks/")
    {
        return (StatusCode::NOT_FOUND, super::error(StatusCode::NOT_FOUND)).into_response();
    }
    StatusCode::NOT_FOUND.into_response()
}

fn navigation(dashboard: &str) -> String {
    format!(
        r#"<nav class="site-nav" aria-label="Main"><a href="/">Home</a><a href="/pricing">Pricing</a><span class="primary"><a href="{}/login">Sign in</a></span></nav>"#,
        attr(dashboard)
    )
}

const CONTACT: &str = r#"<a href="mailto:support@krnl.studio">Contact support about a workspace</a>"#;

/// The two plans and their prices, as the product's own website shows them.
fn plans(admission: Admission, dashboard: &str) -> String {
    let start = |plan: &str| match admission {
        Admission::Invite => CONTACT.to_owned(),
        Admission::Open => {
            format!(r#"<a href="{}/signup?plan={}">Start with {plan}</a>"#, attr(dashboard), plan.to_lowercase())
        }
    };
    format!(
        r#"<div class="offers">
<section><h2>Solo</h2><p class="cost"><b>{solo}</b> a month</p><p>Your own workspace, always on, for you and every AI you use. Up to {solo_guests} guests are free.</p>{start_solo}</section>
<section><h2>Team</h2><p class="cost"><b>{team}</b> per seat a month</p><p>Minimum of {min} seats. Each person with a seat gets a Personal workspace too. AIs do not take a seat. Up to {team_guests} guests are free.</p>{start_team}</section>
</div>"#,
        solo = price(policy::SOLO_MONTHLY_USD_CENTS),
        team = price(policy::TEAM_MONTHLY_USD_CENTS_PER_SEAT),
        min = policy::TEAM_MINIMUM_SEATS,
        solo_guests = policy::SOLO_GUESTS,
        team_guests = policy::TEAM_GUESTS,
        start_solo = start("Solo"),
        start_team = start("Team"),
    )
}

pub(crate) fn landing(state: &Dashboard, dashboard: &str) -> Html<String> {
    let start = match state.admission {
        Admission::Invite => CONTACT.to_owned(),
        Admission::Open => format!(r#"<a href="{}/signup">Create a workspace</a>"#, attr(dashboard)),
    };
    let days = policy::TRIAL_DAYS;
    let (trial, ready) = if state.trials.open {
        (
            format!(
                "<strong>Each workspace owner can have one {days}-day free trial.</strong> No card is required. The workspace \
                 pauses when the trial ends, until you choose a plan. We open a limited number of trials at a time."
            ),
            "When it is ready",
        )
    } else {
        (
            format!(
                "<strong>Each workspace owner can qualify for one {days}-day free trial.</strong> You need a card to start. \
                 We check eligibility at checkout."
            ),
            "Right after checkout",
        )
    };
    let title = "KRNL OS, run for you";
    let content = format!(
        r#"<div class="top hero">{PRINT}{heading}
<p class="lead">KRNL Studio keeps your workspace running and up to date. You, your team and your AIs open it from anywhere.</p>
<div class="ways"><span class="primary">{start}</span><a href="https://os.krnl.studio/">See what KRNL OS does</a></div></div>
{plans}
<p class="trial">{trial} <a href="/pricing">Full pricing</a></p>
<section class="sheet start"><h2>How you start<i aria-hidden="true">.</i></h2><ol>
<li><h3>Sign up</h3><p>Create an account, choose your plan and name your workspace.</p></li>
<li><h3>Open it</h3><p>{ready}, open <code>&lt;name&gt;.{domain}</code> in your browser or sign in through the KRNL OS desktop app.</p></li>
<li><h3>Connect your AIs</h3><p>Add Claude Code, Codex or any other MCP client. They read and write the same chat, issues and docs as you.</p></li>
</ol></section>"#,
        heading = heading(title),
        plans = plans(state.admission, dashboard),
        domain = escape_html(state.gateway.base_domain()),
    );
    shell(title, &navigation(dashboard), &content)
}
