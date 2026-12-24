//! The same versioned documents as the KRNL OS site. Parse only repository text, once.

use std::sync::LazyLock;

use super::dashboard::price;
use crate::policy;

const SOURCES: &[(&str, &str)] = &[
    ("/contact", include_str!("../../../../../hub/src/pages/legal/contact.md")),
    ("/pricing", include_str!("../../../../../hub/src/pages/legal/pricing.md")),
    ("/terms", include_str!("../../../../../hub/src/pages/legal/terms.md")),
    ("/privacy", include_str!("../../../../../hub/src/pages/legal/privacy.md")),
    ("/refunds", include_str!("../../../../../hub/src/pages/legal/refunds.md")),
    ("/security", include_str!("../../../../../hub/src/pages/legal/security.md")),
    ("/dpa", include_str!("../../../../../hub/src/pages/legal/dpa.md")),
];

pub(super) struct Document {
    pub path: &'static str,
    pub title: String,
    pub html: String,
    version: Option<u32>,
}

pub(super) static DOCUMENTS: LazyLock<Vec<Document>> = LazyLock::new(|| {
    SOURCES
        .iter()
        .map(|&(path, source)| {
            let source = source.replace("\r\n", "\n");
            let (meta, body) =
                source.strip_prefix("---\n").and_then(|s| s.split_once("\n---\n")).expect("legal front matter");
            let title = meta.lines().find_map(|line| line.strip_prefix("title: ")).expect("legal title").to_owned();
            let html = markdown::to_html_with_options(&billing_terms(body), &markdown::Options::gfm())
                .expect("legal Markdown");
            let version = body.trim_start().strip_prefix("*Version ").and_then(|line| {
                let (number, _) = line.split_once(".*")?;
                number.parse().ok()
            });
            Document { path, title, html, version }
        })
        .collect()
});

// Use the versions the buyer can actually read on this build.
pub(crate) fn checkout_versions() -> (u32, u32) {
    let version = |path| {
        DOCUMENTS
            .iter()
            .find(|doc| doc.path == path)
            .and_then(|doc| doc.version)
            .expect("checkout policies must carry a version")
    };
    (version("/terms"), version("/privacy"))
}

// The shared files are also published as plain Markdown. Supply the figures from the
// checkout policy here and test that the published text still agrees, word for word.
fn billing_terms(body: &str) -> String {
    let mut text = body.to_owned();
    for (prefix, unit, value) in [
        ("$", " a month", price(policy::SOLO_MONTHLY_USD_CENTS)),
        ("$", " per seat a month", price(policy::TEAM_MONTHLY_USD_CENTS_PER_SEAT)),
        ("minimum of ", " seats", policy::TEAM_MINIMUM_SEATS.to_string()),
        ("", "-day free trial", policy::TRIAL_DAYS.to_string()),
    ] {
        let Some(end) = text.find(unit) else { continue };
        let before = text[..end].trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
        if before.len() < end && before.ends_with(prefix) {
            text.replace_range(before.len()..end, value.trim_start_matches('$'));
        }
    }
    text
}

#[test]
fn published_billing_terms_agree_with_checkout() {
    for &(path, source) in SOURCES {
        assert!(source.lines().any(|line| line == "status: published"), "{path} is not published");
        assert_eq!(billing_terms(source), source, "check the published policy at {path}");
    }
}

#[test]
fn published_guest_places_agree_with_the_limits() {
    let places = format!("Solo includes {} guests and Team includes {}.", policy::SOLO_GUESTS, policy::TEAM_GUESTS);
    for path in ["/pricing", "/terms"] {
        let (_, source) = SOURCES.iter().find(|(at, _)| *at == path).unwrap();
        assert!(source.contains(&places), "check the guest places at {path}");
    }
}

#[test]
fn the_switch_and_the_published_text_change_together() {
    let asks_for_card = |path| SOURCES.iter().any(|(p, text)| *p == path && text.contains("You need a card to start"));
    let deployed = include_str!("../../../../../fly.cloud.toml").lines().map(str::trim);
    let open = deployed.filter_map(|line| line.strip_prefix("KRNL_CLOUD_TRIAL = ")).any(|value| value == r#""open""#);
    for path in ["/pricing", "/terms", "/refunds"] {
        assert_eq!(asks_for_card(path), !open, "{path} and KRNL_CLOUD_TRIAL in fly.cloud.toml disagree about the card");
    }
}

#[test]
fn a_seat_brings_a_personal_workspace_when_the_published_text_says_so() {
    let mut deployed = include_str!("../../../../../fly.cloud.toml").lines().map(str::trim);
    let on = deployed.any(|line| line == r#"KRNL_CLOUD_SEAT_SPACE = "on""#);
    let stays = format!("stays open for {} days", policy::SEAT_SPACE_STAYS_DAYS);
    for path in ["/pricing", "/terms"] {
        let (_, source) = SOURCES.iter().find(|(at, _)| *at == path).unwrap();
        for text in ["Personal workspace of their own, at no extra cost", "A Team trial does not include one", &stays] {
            assert_eq!(source.contains(text), on, "{path} and KRNL_CLOUD_SEAT_SPACE disagree: {text}");
        }
    }
}

#[test]
fn a_solo_workspace_that_sleeps_is_not_sold_as_always_on() {
    let mut deployed = include_str!("../../../../../fly.cloud.toml").lines().map(str::trim);
    let sleeps = deployed.any(|line| line == r#"KRNL_CLOUD_SOLO_SLEEP = "on""#);
    let home = include_str!("../../../../../hub/src/pages/landing/Pricing.tsx");
    for (place, text) in [("Pricing", include_str!("public.rs")), ("the home page", home)] {
        let says = text.contains("Your own workspace, always on");
        assert_eq!(says, !sleeps, "{place} and KRNL_CLOUD_SOLO_SLEEP in fly.cloud.toml disagree");
    }
}

#[test]
fn figures_come_from_the_policy_even_if_the_source_is_stale() {
    let old = "A 99-day free trial. Solo $999 a month. Team $999 per seat a month, with a minimum of 99 seats.";
    assert_eq!(
        billing_terms(old),
        format!(
            "A {}-day free trial. Solo {} a month. Team {} per seat a month, with a minimum of {} seats.",
            policy::TRIAL_DAYS,
            price(policy::SOLO_MONTHLY_USD_CENTS),
            price(policy::TEAM_MONTHLY_USD_CENTS_PER_SEAT),
            policy::TEAM_MINIMUM_SEATS,
        )
    );
}
