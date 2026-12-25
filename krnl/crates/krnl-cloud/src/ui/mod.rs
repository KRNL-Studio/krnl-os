//! The shared document and controls. Pass escaped text to the HTML fragments below.

use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};

use crate::{escape_html, policy};

mod dashboard;
mod legal;
pub(crate) use legal::checkout_versions;
pub(crate) mod public;
pub(super) use dashboard::{
    can_checkout, cards, personal_space, reservation, status_page, status_path, status_script, FieldError,
};

use krnl_api::theme::{CSS, MARK, PRINT};
const LINK: &str = r#"<link rel="preload" href="/geist.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/cloud.css">"#;
/// The home page's own small copy of Geist, under the SIL Open Font License next to it.
const FONT: &[u8] = include_bytes!("../../../../../hub/src/pages/landing/fonts/geist.woff2");
/// A page on a workspace's address has no font to ask for, so only this address names one.
const SHEET: &str = concat!(
    include_str!("cloud.css"),
    "@font-face { font-family: 'Geist Variable'; src: url(/geist.woff2) format('woff2'); font-weight: 400 700; font-display: swap; }\n"
);

pub(super) async fn stylesheet() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], SHEET)
}

pub(super) async fn font() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "font/woff2")], FONT)
}

pub(crate) struct PlanTerms {
    pub cadence: &'static str,
    pub owner_counts_as_seat: bool,
}

pub(crate) const TERMS: PlanTerms =
    PlanTerms { cadence: policy::BILLING_CADENCE, owner_counts_as_seat: policy::OWNER_COUNTS_AS_SEAT };

impl PlanTerms {
    pub fn period(&self) -> &'static str {
        match self.cadence {
            "monthly" => "per month",
            other => other,
        }
    }

    pub fn owner_inclusion(&self) -> &'static str {
        if self.owner_counts_as_seat {
            ", including the owner"
        } else {
            ""
        }
    }
}

/// A date and time as the pages say it.
pub(crate) fn when(at: i64) -> String {
    let at = jiff::Timestamp::from_second(at).expect("a stored time is in range");
    at.strftime("%-d %B %Y, %H:%M UTC").to_string()
}

pub(super) fn attr(text: &str) -> String {
    escape_html(text).replace('"', "&quot;").replace('\'', "&#39;")
}

const BRAND: &str = r#"<div class="brand"><span aria-hidden="true">"#;
const BACK: &str = r#"<nav class="site-nav" aria-label="Main"><a href="/">Back to your workspaces</a></nav>"#;

/// What a page says first, with the lit full stop. Trusted markup, except for the title.
fn heading(title: &str) -> String {
    let stop = if title.ends_with(['.', '?', '!', '…']) { "" } else { r#"<i aria-hidden="true">.</i>"# };
    format!("<h1>{}{stop}</h1>", escape_html(title))
}

/// Large words on the ground, and what there is to read or do on a sheet under them.
fn shell(title: &str, account: &str, content: &str) -> Html<String> {
    let bar = format!(r#"<body class="cloud"><header>{BRAND}{MARK}</span>KRNL Cloud</div>{account}</header>"#);
    document(title, LINK, &format!("{bar}<main>{content}</main>"), "")
}

/// A page about one workspace.
pub(super) fn sheet(title: &str, content: &str) -> Html<String> {
    titled_sheet(title, title, content)
}

/// A sheet whose tab says more than its heading.
fn titled_sheet(tab: &str, title: &str, content: &str) -> Html<String> {
    let content = format!(r#"<div class="top">{}</div><div class="sheet">{content}</div>"#, heading(title));
    shell(tab, BACK, &content)
}

/// One thing to read or decide, in the look of the app's front door.
fn front(title: &str, content: &str, head: &str, footer_origin: &str) -> Html<String> {
    let body = format!(
        r#"<body class="task note"><main>{BRAND}{MARK}</span>KRNL Cloud</div>{}{content}</main>{PRINT}"#,
        heading(title)
    );
    document(title, head, &body, footer_origin)
}

/// What happened, and what to do next.
fn notice(title: &str, detail: &str, link: &str, head: &str, footer_origin: &str) -> Html<String> {
    let content = format!(r#"<p role="alert">{detail}</p><p class="primary">{link}</p>"#);
    front(title, &content, head, footer_origin)
}

/// Someone who has not chosen a theme sees the one the app and the website start with.
fn theme() -> String {
    let chosen = krnl_api::theme::attribute();
    if chosen.is_empty() && krnl_api::theme::extra().is_empty() {
        return r#" data-theme="mixed""#.to_owned();
    }
    chosen
}

fn document(title: &str, head: &str, body: &str, footer_origin: &str) -> Html<String> {
    Html(format!(
        r#"<!doctype html>
<html lang="en"{}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{} · KRNL Cloud</title>{head}{}</head>
{body}{}</body></html>"#,
        theme(),
        escape_html(title),
        krnl_api::theme::style(&krnl_api::theme::extra()),
        public::footer(footer_origin)
    ))
}

pub(crate) fn retention_notice(workspace: &crate::db::Workspace) -> String {
    if workspace.trial_ended && workspace.status == "suspended" {
        let rest = match workspace.retention_deadline {
            Some(at) => format!(
                "Nothing is deleted yet. Choose a plan by {} to open it again as it was. After that we delete the workspace and its data.",
                when(at)
            ),
            None => format!(
                "Nothing is deleted. Choose a plan to open it again as it was. We are closing it now and then keep your data for {} days.",
                policy::SUSPENDED_DATA_RETENTION_DAYS
            ),
        };
        let ended = if workspace.seat { "The Team seat this space came with" } else { "Your free trial" };
        return format!(
            r#"<p class="retention"><strong>{ended} has ended and this workspace is paused.</strong> {rest}</p>"#
        );
    }
    let Some(date) = workspace.retention_deadline.and_then(|deadline| crate::email::date(deadline).ok()) else {
        return String::new();
    };
    format!(r#"<p class="retention">Data deletion scheduled for {date}.</p>"#)
}

pub(super) fn page(title: &str, content: &str) -> Html<String> {
    front(title, content, LINK, "")
}

pub(super) fn continuation(url: &url::Url, label: &str) -> Html<String> {
    let url = attr(url.as_str());
    let label = escape_html(label);
    front(
        "Taking you there",
        &format!(
            r#"<p>If the next page does not open, use the button below.</p>
<p class="primary"><a href="{url}">{label}</a></p>"#
        ),
        &format!(r#"{LINK}<meta http-equiv="refresh" content="0;url={url}">"#),
        "",
    )
}

pub(super) fn dashboard(title: &str, email: Option<&str>, csrf: &str, content: &str) -> Html<String> {
    let email = email.unwrap_or_default();
    let account = format!(
        r#"<form class="account" action="/logout" method="post"><span title="{}">{}</span>
<input type="hidden" name="csrf_token" value="{csrf}"><button type="submit">Sign out</button></form>"#,
        attr(email),
        escape_html(email)
    );
    shell(title, &account, &format!(r#"<div class="top">{}</div><div class="sheet">{content}</div>"#, heading(title)))
}

pub(super) fn wants_html(req: &Request) -> bool {
    req.headers().get_all(header::ACCEPT).iter().filter_map(|v| v.to_str().ok()).any(|v| {
        v.split(',').any(|item| {
            let mut parts = item.split(';');
            parts.next().is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
                && parts.filter_map(|param| param.split_once('=')).all(|(key, value)| {
                    !key.trim().eq_ignore_ascii_case("q")
                        || value.trim().parse::<f32>().is_ok_and(|quality| quality > 0.0 && quality <= 1.0)
                })
        })
    })
}

pub(super) fn error(status: StatusCode) -> Html<String> {
    let (title, detail) = match status {
        StatusCode::UNAUTHORIZED => ("Sign in to continue", "Your session may have ended."),
        StatusCode::FORBIDDEN => ("Request refused", "Return to your workspaces and try again."),
        StatusCode::NOT_FOUND => ("Page not found", "Check the address and try again."),
        StatusCode::CONFLICT => {
            ("This request could not be completed", "Check the current workspace status and try again.")
        }
        StatusCode::TOO_MANY_REQUESTS => ("Too many requests", "Wait a moment before trying again."),
        s if s.is_server_error() => ("KRNL Cloud is temporarily unavailable", "Try again in a moment."),
        _ => ("Check your request", "Return to your workspaces and try again."),
    };
    // The public site can also return a 404 or 429. Its home page has no dashboard.
    let back = match status {
        StatusCode::NOT_FOUND | StatusCode::TOO_MANY_REQUESTS => "Back to KRNL Cloud",
        _ => "Back to your workspaces",
    };
    notice(title, detail, &format!(r#"<a href="/">{back}</a>"#), LINK, "")
}

// A tenant may not exist or its core may be down. Do not claim a stylesheet route on tenant hosts.
pub(super) fn gateway_error(status: StatusCode, origin: &str) -> Response {
    let (title, detail) = if status == StatusCode::NOT_FOUND {
        ("Workspace not found", "Check the workspace address and try again.")
    } else {
        ("Workspace unavailable", "The workspace is starting or unavailable. Try again in a moment.")
    };
    gateway_page(status, title, detail, &back(origin), "", origin)
}

/// A light goes out over the print from its middle while the workspace wakes. The page has no script.
const WAKING: &str = include_str!("waking.css");

/// For a page asked for while the workspace wakes. It asks again by itself, and stays on the screen until the answer.
/// It comes at once, and once more, with a way out, if the wake is `slow`.
pub(super) fn waking(origin: &str, slow: bool) -> Response {
    let (title, detail, again) = if slow {
        ("Still waking", "This is taking longer than usual. Your work is safe, and this page opens by itself.", "3")
    } else {
        ("Waking your workspace", "It takes a few seconds. Everything is where you left it.", "1")
    };
    let link = if slow { back(origin) } else { String::new() };
    let mut page = gateway_page(StatusCode::SERVICE_UNAVAILABLE, title, detail, &link, WAKING, origin);
    page.headers_mut().insert(header::REFRESH, HeaderValue::from_static(again));
    page.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
    page.headers_mut().insert(crate::gateway::idle::ASLEEP, HeaderValue::from_static("1"));
    page
}

fn back(origin: &str) -> String {
    format!(r#"<a href="{}/">Back to your workspaces</a>"#, attr(origin))
}

fn gateway_page(status: StatusCode, title: &str, detail: &str, link: &str, more: &str, origin: &str) -> Response {
    let css = format!("{CSS}{more}");
    let hash = STANDARD.encode(Sha256::digest(&css));
    let style = format!("<style>{css}</style>");
    let csp = HeaderValue::from_str(&format!(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src-elem 'sha256-{hash}'{}", krnl_api::theme::hash(&krnl_api::theme::extra())
    )).expect("a base64 stylesheet digest");
    (
        status,
        [
            (header::CONTENT_SECURITY_POLICY, csp),
            (header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
        ],
        notice(title, detail, link, &style, origin),
    )
        .into_response()
}
