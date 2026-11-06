//! The checks and the reading against today's code: `cases.json` holds links, addresses, entities and
//! pages, each with what today's helpers make of it (tools/link-preview-cases.mjs takes them from
//! linkPreview.ts as they are). The fetch has its own tests (`fetch/tests.rs`).

use serde::Deserialize;
use serde_json::{json, Value};

use super::*;
use crate::functions::world::World;

#[derive(Deserialize)]
struct Cases {
    links: Vec<Link>,
    addresses: Vec<Address>,
    decodes: Vec<Decode>,
    metas: Vec<Meta>,
    pages: Vec<PageCase>,
}

#[derive(Deserialize)]
struct Link {
    raw: String,
    ok: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct Address {
    address: String,
    public: bool,
}

#[derive(Deserialize)]
struct Decode {
    value: String,
    decoded: String,
}

#[derive(Deserialize)]
struct Meta {
    html: String,
    key: String,
    found: String,
}

#[derive(Deserialize)]
struct PageCase {
    html: String,
    href: String,
    read: Value,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!("cases.json")).unwrap()
}

#[test]
fn links_are_taken_or_refused_as_today() {
    let links = cases().links;
    assert_eq!(links.len(), 350);
    let wrong: Vec<String> = links
        .iter()
        .filter_map(|l| {
            let got = page_url(&l.raw).map(|u| u.as_str().to_owned()).map_err(str::to_owned);
            let today = match (&l.ok, &l.error) {
                (Some(href), None) => Ok(href.clone()),
                (None, Some(e)) => Err(e.clone()),
                _ => panic!("a case with no outcome: {:?}", l.raw),
            };
            (got != today).then(|| format!("{:?}: {got:?}, today {today:?}", l.raw))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn addresses_are_public_or_not_as_today() {
    let addresses = cases().addresses;
    assert_eq!(addresses.len(), 358);
    let wrong: Vec<&str> =
        addresses.iter().filter(|a| public_address(&a.address) != a.public).map(|a| a.address.as_str()).collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn entities_are_decoded_as_today() {
    let decodes = cases().decodes;
    assert_eq!(decodes.len(), 300);
    let wrong: Vec<String> = decodes
        .iter()
        .filter_map(|d| {
            let got = String::from_utf16_lossy(&decode(&d.value));
            (got != d.decoded).then(|| format!("{:?}: {got:?}, today {:?}", d.value, d.decoded))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn meta_tags_are_found_as_today() {
    let metas = cases().metas;
    assert_eq!(metas.len(), 50);
    let wrong: Vec<String> = metas
        .iter()
        .filter_map(|m| {
            let got = String::from_utf16_lossy(&meta(&m.html, &m.key));
            (got != m.found).then(|| format!("{:?}: {got:?}, today {:?}", m.html, m.found))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn pages_are_read_as_today() {
    let pages = cases().pages;
    assert_eq!(pages.len(), 300);
    let wrong: Vec<String> = pages
        .iter()
        .filter_map(|p| {
            let got = read(&p.html, &Url::parse(&p.href).unwrap());
            (got != p.read).then(|| format!("{:?} at {}: {got}, today {}", p.html, p.href, p.read))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// An id of the boards table, as the side-by-side harness makes one (`missing(10003)`).
const A_BOARD: &str = "jd75mpjtb9d5mpjtb9d5mpjtb9d5n1wk";

#[test]
fn a_preview_is_for_a_board_and_asks_whether_the_caller_may_edit_it() {
    let w = World::new("link-preview");
    let me = w.owner.clone();
    let call = |a: Value| w.call(&me, "linkPreview:fetchPreview", a);
    // `v.id('boards')` and `v.string()`, and nothing else.
    for a in [
        json!({ "boardId": w.ws, "url": "https://example.com" }),
        json!({ "boardId": "nope", "url": "https://example.com" }),
        json!({ "boardId": A_BOARD }),
        json!({ "boardId": A_BOARD, "url": 7 }),
        json!({ "boardId": A_BOARD, "url": "https://example.com", "more": true }),
    ] {
        assert!(matches!(call(a.clone()), Err(AppError::BadArgs(_))), "{a}");
    }
    let refused = call(json!({ "boardId": w.ws, "url": "https://example.com" })).unwrap_err();
    assert_eq!(refused.to_string(), "ArgumentValidationError: boardId is not an id of boards");
    // Whether the caller may edit the board is for boards to say (T7), before any link is looked at.
    for url in ["https://example.com", "http://127.0.0.1", "not a link"] {
        let got = call(json!({ "boardId": A_BOARD, "url": url }));
        assert!(matches!(got, Err(AppError::Unported("boards:canPreview"))), "{url}: {got:?}");
    }
}
