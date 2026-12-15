//! hub/server/googleSheets.test.ts. Each test answers the requests from a route table, as the TS
//! tests answer them with a stubbed `fetch`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use super::*;
use crate::outbound::Routes;

const LINK: &str = "https://docs.google.com/spreadsheets/d/sample_sheet/edit?gid=0";
const CSV: &str = "Name,Amount\nAcme,25";

fn network(routes: Routes) -> (Outbound, Arc<Routes>) {
    let outbound = Outbound::default();
    let routes = outbound.route(routes);
    (outbound, routes)
}

/// `new Response(body)`, which says it is text/plain.
fn text(status: u16, body: &str) -> Response {
    Response::new(status, body).with_header("content-type", "text/plain;charset=UTF-8")
}

fn redirect(status: u16, location: &str) -> Response {
    Response::new(status, "").with_header("location", location)
}

/// Answers the requests in turn, as `mockResolvedValueOnce` does, then the last answer again.
fn answers(list: Vec<Response>) -> Routes {
    let next = AtomicUsize::new(0);
    Routes::new().on("", move |_| {
        let i = next.fetch_add(1, Ordering::SeqCst).min(list.len() - 1);
        Ok(list[i].clone())
    })
}

fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => panic!("not an app error: {other:?}"),
    }
}

// TS: hub/server/googleSheets.test.ts:19
#[test]
fn only_the_sheet_id_and_gid_are_read_from_a_link() {
    let parsed = parse_sheet_link(&format!("{LINK}?usp=sharing&gid=9#gid=27")).unwrap();
    assert_eq!(parsed, SheetLink { id: "sample_sheet".into(), gid: Some("27".into()) });
    let (outbound, routes) = network(answers(vec![text(200, CSV)]));
    let sheet = sheet_csv(&outbound, &format!("{LINK}?format=html&url=https://example.com/#gid=27"), None).unwrap();
    assert_eq!((sheet.gid.as_str(), sheet.csv.as_str()), ("27", CSV));
    assert_eq!(routes.keys(), ["GET https://docs.google.com/spreadsheets/d/sample_sheet/export?format=csv&gid=27"]);
    // `credentials: 'omit'`: nothing of the caller's goes with it.
    assert!(routes.seen()[0].headers.is_empty());
}

// TS: hub/server/googleSheets.test.ts:31
#[test]
fn invalid_links_are_refused_without_fetching() {
    for value in [
        "https://example.com/spreadsheets/d/id/edit".to_owned(),
        "https://docs.google.com.evil.test/spreadsheets/d/id".into(),
        "http://docs.google.com/spreadsheets/d/id".into(),
        "https://docs.google.com:8443/spreadsheets/d/id".into(),
        "https://user:pass@docs.google.com/spreadsheets/d/id".into(),
        "https://docs.google.com/document/d/id".into(),
        "https://docs.google.com/spreadsheets/d/".into(),
        "https://docs.google.com/spreadsheets/d/id%2Fother/edit".into(),
        "https://docs.google.com/spreadsheets/d/e/published/pubhtml".into(),
        format!("{LINK}#gid=wrong"),
        format!("{LINK}?gid=-1"),
        format!("{LINK}#gid=1234567890123"),
        "not a link".into(),
    ] {
        let (outbound, routes) = network(answers(vec![text(200, CSV)]));
        assert!(sheet_csv(&outbound, &value, None).is_err(), "{value}");
        assert!(routes.seen().is_empty(), "{value}");
    }
}

// TS: hub/server/googleSheets.test.ts:50
#[test]
fn an_allowed_redirect_is_followed() {
    for url in ["https://docs.google.com/export/final", "https://doc-01.googleusercontent.com/export/signed"] {
        let (outbound, routes) = network(answers(vec![redirect(302, url), text(200, CSV)]));
        assert_eq!(sheet_csv(&outbound, LINK, None).unwrap().csv, CSV);
        assert_eq!(routes.seen()[1].url, url);
    }
}

// TS: hub/server/googleSheets.test.ts:61
#[test]
fn a_disallowed_redirect_is_not_fetched() {
    for url in [
        "https://example.com/data",
        "http://doc.googleusercontent.com/data",
        "https://googleusercontent.com/data",
        "https://evilgoogleusercontent.com/data",
        "https://docs.google.com.evil.test/data",
        "https://doc.googleusercontent.com:8443/data",
        "https://user@docs.google.com/data",
    ] {
        let (outbound, routes) = network(answers(vec![redirect(302, url)]));
        let refused = message(sheet_csv(&outbound, LINK, None).unwrap_err());
        assert!(refused.contains("unsupported redirect"), "{url}: {refused}");
        assert_eq!(routes.seen().len(), 1, "{url}");
    }
}

// TS: hub/server/googleSheets.test.ts:74
#[test]
fn relative_redirects_stay_on_google_and_loops_are_bounded() {
    let (outbound, routes) = network(answers(vec![redirect(307, "/export/final"), text(200, CSV)]));
    sheet_csv(&outbound, LINK, None).unwrap();
    assert_eq!(routes.seen()[1].url, "https://docs.google.com/export/final");
    let (outbound, routes) = network(answers(vec![redirect(302, "/loop")]));
    assert!(message(sheet_csv(&outbound, LINK, None).unwrap_err()).contains("too many redirects"));
    assert_eq!(routes.seen().len(), 6);
}

// TS: hub/server/googleSheets.test.ts:85
#[test]
fn a_private_sheet_is_recognised_and_explained() {
    for response in [
        Response::new(401, ""),
        Response::new(403, ""),
        redirect(302, "https://accounts.google.com/ServiceLogin"),
        Response::new(200, "<html><title>Sign in</title></html>").with_header("content-type", "text/html"),
        text(200, "<!DOCTYPE html><html><body>Google sign-in</body></html>"),
    ] {
        let (outbound, routes) = network(answers(vec![response]));
        let e = sheet_csv(&outbound, LINK, None).unwrap_err();
        assert!(matches!(&e, AppError::App { code: "forbidden", .. }), "{e:?}");
        assert_eq!(message(e), PRIVATE_SHEET);
        assert_eq!(routes.seen().len(), 1);
    }
}

// TS: hub/server/googleSheets.test.ts:96
#[test]
fn a_missing_or_deleted_sheet_is_reported() {
    for status in [404, 410] {
        let (outbound, _) = network(answers(vec![Response::new(status, "")]));
        let e = sheet_csv(&outbound, LINK, None).unwrap_err();
        assert!(matches!(&e, AppError::App { code: "not_found", .. }), "{e:?}");
        assert!(message(e).contains("deleted"));
    }
}

// TS: hub/server/googleSheets.test.ts:101
#[test]
fn a_login_url_in_a_cell_is_ordinary_data() {
    let data = "Name,URL\nHelp,https://accounts.google.com/ServiceLogin";
    let (outbound, _) = network(answers(vec![Response::new(200, data).with_header("content-type", "text/csv")]));
    assert_eq!(sheet_csv(&outbound, LINK, None).unwrap().csv, data);
}

// TS: hub/server/googleSheets.test.ts:106. Routes provide the already-decoded fetch body.
#[test]
fn declared_and_streamed_sizes_are_capped() {
    let declared = text(200, "short").with_header("content-length", &(SHEET_LIMIT + 1).to_string());
    let (outbound, _) = network(answers(vec![declared]));
    assert!(message(sheet_csv(&outbound, LINK, None).unwrap_err()).contains("20 MB"));
    let streamed = SHEET_LIMIT + 1;
    let (outbound, routes) = network(Routes::new().on("", move |_| Ok(Response::new(200, vec![b'a'; streamed]))));
    assert!(message(sheet_csv(&outbound, LINK, None).unwrap_err()).contains("20 MB"));
    assert_eq!(routes.seen()[0].limit, SHEET_LIMIT);
}

// TS: hub/server/googleSheets.test.ts:120. Waiting for the headers and for the body are one timeout
// here: the request's.
#[test]
fn twenty_seconds_is_the_most_a_call_waits() {
    let (outbound, routes) = network(Routes::new().on("", |_| Err(Failure::Timeout)));
    let e = sheet_csv(&outbound, LINK, None).unwrap_err();
    assert!(matches!(&e, AppError::App { code: "timeout", .. }), "{e:?}");
    assert!(message(e).contains("took too long"));
    let waited = routes.seen()[0].timeout;
    assert!(waited <= SHEET_TIMEOUT && waited > SHEET_TIMEOUT - Duration::from_secs(1), "{waited:?}");
}

// TS: hub/server/googleSheets.test.ts:132
#[test]
fn tab_names_and_gids_are_read_without_running_the_page() {
    let html = r#"<script>items.push({name: "Leads \x26 Sales", pageUrl: "https:\/\/example.com\/ignored", gid: "42",initialSheet: false});items.push({name: "Quoted \"tab\"", pageUrl: "ignored", gid: "0"});</script>"#;
    let tab = |gid: &str, name: &str| SheetTab { gid: gid.into(), name: name.into() };
    assert_eq!(parse_sheet_tabs(html).unwrap(), [tab("42", "Leads & Sales"), tab("0", "Quoted \"tab\"")]);
    assert_eq!(
        parse_sheet_tabs(r#"<a href="?gid=5&amp;single=true">Two &amp; &#x1f31f;</a>"#).unwrap(),
        [tab("5", "Two & 🌟")]
    );
    let (outbound, routes) = network(answers(vec![text(200, html), text(200, CSV)]));
    assert_eq!(sheet_csv(&outbound, LINK, Some("Leads & Sales")).unwrap().gid, "42");
    assert!(routes.seen()[1].url.contains("gid=42"));
}

// TS: hub/server/googleSheets.test.ts:145
#[test]
fn the_linked_gid_is_kept_and_a_missing_tab_list_explained() {
    let (outbound, _) = network(answers(vec![text(200, "<html>Public view</html>")]));
    let tabs = sheet_tabs(&outbound, &format!("{LINK}#gid=27")).unwrap();
    assert_eq!((&tabs["gid"], &tabs["tabs"]), (&json!("27"), &json!([{ "gid": "27", "name": "Linked tab" }])));
    assert!(tabs["note"].as_str().unwrap().contains("linked tab"));
    let first = sheet_tabs(&outbound, LINK.split('?').next().unwrap()).unwrap();
    assert_eq!(first["gid"], "0");
    assert!(first["note"].as_str().unwrap().contains("first tab"));
    assert!(message(sheet_csv(&outbound, LINK, Some("Missing")).unwrap_err()).contains("tab was not found"));
}

// TS: hub/server/googleSheets.test.ts:158
#[test]
fn an_unlinked_import_finds_the_first_tab_whatever_its_gid() {
    let (outbound, routes) = network(answers(vec![
        text(200, r#"items.push({name: "First", pageUrl: "ignored", gid: "91"});"#),
        text(200, CSV),
    ]));
    let sheet = sheet_csv(&outbound, LINK.split('?').next().unwrap(), None).unwrap();
    assert_eq!((sheet.gid.as_str(), sheet.csv.as_str()), ("91", CSV));
    assert!(routes.seen()[1].url.contains("gid=91"));
}

/// The patterns' edges, read as JavaScript reads them.
#[test]
fn the_patterns_read_as_javascript_reads_them() {
    // A sign-in phrase counts only within 2000 UTF-16 units of the tag.
    let near = format!("<title x>{}Sign in", "é".repeat(2000));
    let far = format!("<title x>{}Sign in", "😀".repeat(1001));
    assert!(sign_in_page(&near));
    assert!(!sign_in_page(&far));
    assert!(sign_in_page("<FORM action=x>\nSIGN-IN"));
    assert!(!sign_in_page("<form action=x Sign in"));
    // `\b` after the tag, and a doctype needs a space.
    assert!(starts_like_html(" \u{feff}<html>", false));
    assert!(!starts_like_html("<htmlx>", false));
    assert!(starts_like_html("<!DOCTYPE\n html", false));
    assert!(!starts_like_html("<!doctypehtml", false));
    assert!(!starts_like_html("<title>", false) && starts_like_html("<title>", true));
    // A gid's leading zeros go; Map keys are the gid as written.
    assert_eq!(
        parse_sheet_tabs(
            r#"items.push({name: "A", pageUrl: "", gid: "007"});items.push({name: "B", pageUrl: "", gid: "7"});"#
        )
        .unwrap(),
        [SheetTab { gid: "7".into(), name: "A".into() }, SheetTab { gid: "7".into(), name: "B".into() }]
    );
    assert_eq!(entities("&#1114112; &LT; &#0;"), "&#1114112; < \0");
    // Half a surrogate pair, which JavaScript keeps (krnl/DECISIONS.md, 20 Nov 2026).
    assert_eq!(entities("&#xD800;"), "\u{fffd}");
    assert!(parse_sheet_tabs(r#"items.push({name: "\ud800", pageUrl: "", gid: "3"});"#).unwrap().is_empty());
    // A query in the hash is read as the constructor reads it.
    assert_eq!(parse_sheet_link("https://docs.google.com/spreadsheets/d/x#?gid=5").unwrap().gid.as_deref(), Some("5"));
}

/// Many tags from a sheet's author are read in one pass, and the edges still hold.
#[test]
fn a_body_of_many_tags_is_read_quickly() {
    let started = std::time::Instant::now();
    assert!(!sign_in_page(&"<form".repeat(400_000)));
    assert!(!sign_in_page(&"<form>x".repeat(300_000)));
    assert!(!sign_in_page(&format!("{}{}", "<title>a".repeat(300_000), "b".repeat(3000))));
    assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
    // The nearest phrase counts from each tag's own `>`, not from the first tag's.
    let late = format!("<form>{}<title>{}Sign in", "x".repeat(5000), "y".repeat(100));
    assert!(sign_in_page(&late));
    let two = format!("<form>{}<form{}>{}sign-in", "x".repeat(5000), "z".repeat(3000), "é".repeat(2000));
    assert!(sign_in_page(&two));
    let short = format!("<form>{}<form{}>{}sign-in", "x".repeat(5000), "z".repeat(3000), "é".repeat(2001));
    assert!(!sign_in_page(&short));
}
