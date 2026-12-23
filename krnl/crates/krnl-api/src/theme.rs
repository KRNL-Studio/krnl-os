//! A script-free first paint, even on sign-in pages and one-shot loopback listeners.
use std::sync::LazyLock;

use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const CSS: &str = include_str!("../../krnl-cloud/src/ui/cloud.css");
pub const MARK: &str = include_str!("../../krnl-cloud/src/ui/mark.svg");
/// The mark as a still print. hub/scripts/server-print.ts draws it, and the stylesheet gives it the theme's colours.
pub const PRINT: &str = include_str!("../../krnl-cloud/src/ui/print.svg");
pub static CONTROLS: LazyLock<&str> = LazyLock::new(|| CSS.split_once("/* Cloud layout */").unwrap().0);

#[derive(Deserialize)]
pub struct Builtin {
    pub id: String,
    pub frame: [u8; 3],
}

#[derive(Deserialize)]
struct Registry {
    system: System,
    themes: Vec<Builtin>,
    colours: Vec<String>,
}

#[derive(Deserialize)]
struct System {
    light: String,
    dark: String,
}

static REGISTRY: LazyLock<Registry> =
    LazyLock::new(|| serde_json::from_str(include_str!("themes.json")).expect("generated theme registry"));

pub fn builtin(id: &str) -> Option<&'static Builtin> {
    REGISTRY.themes.iter().find(|t| t.id == id)
}

pub fn system(dark: bool) -> &'static Builtin {
    builtin(if dark { &REGISTRY.system.dark } else { &REGISTRY.system.light }).expect("registered system pair")
}

// Only registered names and checked numeric channels can enter a stylesheet.
// Custom channels are RGB bytes and an opacity in ten-thousandths.
pub struct Palette {
    pub frame: [u8; 3],
    pub css: String,
}

pub fn palette(value: &str, follow: Option<&str>) -> Option<Palette> {
    if value.len() != REGISTRY.colours.len() * 10 || !value.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut frame = None;
    let mut css = String::from(":root:root:root{");
    for (name, channels) in REGISTRY.colours.iter().zip(value.as_bytes().chunks_exact(10)) {
        let raw = std::str::from_utf8(channels).ok()?;
        let colour = u32::from_str_radix(&raw[..6], 16).ok()?.to_be_bytes();
        let [_, r, g, b] = colour;
        let alpha = u16::from_str_radix(&raw[6..], 16).ok()?;
        if alpha > 10000 || (matches!(name.as_str(), "canvas" | "card" | "soft") && alpha != 10000) {
            return None;
        }
        if name == "canvas" {
            frame = Some([r, g, b]);
        }
        css.push_str(&format!("--{name}:rgb({r} {g} {b} / {});", f64::from(alpha) / 10000.0));
    }
    css.push('}');
    if let Some(mode) = follow {
        if !matches!(mode, "dark" | "light") {
            return None;
        }
        css = format!("@media (prefers-color-scheme: {mode}){{{css}}}");
    }
    Some(Palette { frame: frame?, css })
}

struct Selection {
    base: Option<&'static Builtin>,
    extra: String,
}

fn selection(value: &str) -> Option<Selection> {
    if let Some(theme) = builtin(value) {
        return Some(Selection { base: Some(theme), extra: String::new() });
    }
    let (id, channels) = value.split_once('.')?;
    let follow = id.strip_prefix("auto-");
    let base = builtin(follow.unwrap_or(id))?;
    let extra = palette(channels, follow)?.css;
    Some(Selection { base: follow.is_none().then_some(base), extra })
}

// Cookies normally span ports. Mirror the choice for this origin only.
fn choice(headers: &HeaderMap) -> Option<Selection> {
    let host = headers.get(header::HOST)?.to_str().ok()?.parse::<axum::http::uri::Authority>().ok()?;
    let key = format!("krnl-theme-{}", host.port_u16().unwrap_or_default());
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .find_map(|(k, v)| (k == key).then(|| selection(v)).flatten())
}

tokio::task_local! { static CHOICE: Selection; }

pub async fn layer(req: Request, next: Next) -> Response {
    match choice(req.headers()) {
        Some(theme) => CHOICE.scope(theme, next.run(req)).await,
        None => next.run(req).await,
    }
}

pub fn attribute() -> String {
    CHOICE.try_with(|s| s.base).ok().flatten().map(|theme| format!(r#" data-theme="{}""#, theme.id)).unwrap_or_default()
}

pub fn extra() -> String {
    CHOICE.try_with(|s| s.extra.clone()).unwrap_or_default()
}

pub fn style(css: &str) -> String {
    if css.is_empty() {
        String::new()
    } else {
        format!("<style>{css}</style>")
    }
}

pub fn hash(css: &str) -> String {
    if css.is_empty() {
        String::new()
    } else {
        format!(" 'sha256-{}'", STANDARD.encode(Sha256::digest(css)))
    }
}

pub fn policy(restrictions: &str) -> HeaderValue {
    policy_with(restrictions, &extra())
}

pub fn policy_with(restrictions: &str, css: &str) -> HeaderValue {
    static HASH: LazyLock<String> = LazyLock::new(|| STANDARD.encode(Sha256::digest(CONTROLS.as_bytes())));
    HeaderValue::from_str(&format!(
        "default-src 'none'; style-src-elem 'sha256-{}'{}; {restrictions}",
        *HASH,
        hash(css)
    ))
    .expect("fixed policy and base64 digest")
}

/// What a page says first, with the lit full stop. A few words are as large as they go; more of them are smaller.
/// Trusted markup, as in `page`.
pub fn title(words: &str) -> String {
    let long = if words.chars().count() > 14 { r#" class="long""# } else { "" };
    format!("<h1{long}>{words}<i aria-hidden=\"true\">.</i></h1>")
}

/// All arguments are trusted markup. Escape dynamic text at the call site.
pub fn page(title: &str, head: &str, content: &str) -> String {
    format!(
        r#"<!doctype html>
<html lang="en"{}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title><style>{}</style>{}{head}</head>
<body class="task"><main><div class="brand">{MARK}KRNL OS</div>{content}</main>{PRINT}</body></html>"#,
        attribute(),
        *CONTROLS,
        style(&extra())
    )
}

#[cfg(test)]
pub(crate) fn assert_sheet(html: &str, headers: &HeaderMap) {
    let css = html.split_once("<style>").unwrap().1.split_once("</style>").unwrap().0;
    assert_eq!(css, *CONTROLS);
    let policy = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    let hash = STANDARD.encode(Sha256::digest(css));
    assert!(policy.contains("default-src 'none'"));
    assert!(
        policy.contains(&format!("style-src-elem 'sha256-{hash}'")) || policy.contains("style-src 'unsafe-inline'")
    );
    assert!(!policy.contains("script-src 'unsafe-inline'"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_this_ports_registered_choice_reaches_the_document() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("localhost:4567"));
        for value in ["krnl-theme-0=dark", "krnl-theme-4567=other", "krnl-theme-4567=<style>"] {
            headers.insert(header::COOKIE, value.parse().unwrap());
            assert!(choice(&headers).is_none());
        }
        headers.insert(header::COOKIE, HeaderValue::from_static("x=y; krnl-theme-4567=mixed"));
        CHOICE
            .scope(choice(&headers).unwrap(), async {
                assert!(page("", "", "").contains(r#"data-theme="mixed""#));
            })
            .await;
        assert_eq!(attribute(), "");
    }

    #[tokio::test]
    async fn custom_colours_use_only_numeric_channels_and_a_matching_hash() {
        let channels = "1234562710".repeat(REGISTRY.colours.len());
        let theme = selection(&format!("auto-light.{channels}")).unwrap();
        assert_eq!(palette(&channels, None).unwrap().frame, [18, 52, 86]);
        CHOICE
            .scope(theme, async {
                assert!(attribute().is_empty());
                let css = extra();
                assert!(css.starts_with("@media (prefers-color-scheme: light)"));
                assert!(css.contains("--canvas:rgb(18 52 86 / 1)"));
                assert!(page("", "", "").contains(&style(&css)));
                assert!(policy("").to_str().unwrap().contains(&hash(&css)));
            })
            .await;
        for bad in ["", "</style>", &"123456ffff".repeat(REGISTRY.colours.len())] {
            assert!(selection(&format!("dark.{bad}")).is_none());
        }
    }

    #[test]
    fn the_style_hash_approves_only_the_shared_sheet() {
        let html = page("KRNL OS", "", "");
        let sheet = html.split_once("<style>").unwrap().1.split_once("</style>").unwrap().0;
        let digest = STANDARD.encode(Sha256::digest(sheet));
        assert!(policy("base-uri 'none'").to_str().unwrap().contains(&format!("'sha256-{digest}'")));
        assert!(!html.contains("<script"));
    }
}
