//! Public Google Sheets, read as CSV (hub/server/googleSheets.ts). Every request URL is made here from
//! a sheet's id and a tab's id; a URL a caller gives is never fetched. A request follows at most five
//! redirects, each to docs.google.com or a googleusercontent.com host, reads at most 20 MB, and one
//! call (the tab list and the export together) has 20 seconds.
//!
//! The patterns are JavaScript's: `\s` is its whitespace, `\d` ASCII digits, `.` anything but a line
//! terminator, and the `i` flag folds ASCII letters only, so each is written out rather than left to
//! the regex crate's Unicode classes. A `SheetError` is the app error `fetchSource` turns it into
//! (databaseSheets.ts:58), so it is made as one here.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use krnl_core::{AppError, AppResult};
use regex::{Captures, Regex};
use serde_json::{json, Value};
use url::Url;

use super::js::{js_len, js_slice, js_space, js_trim};
use crate::outbound::{Failure, Outbound, Request, Response};

/// TS: googleSheets.ts:2
pub(crate) const SHEET_LIMIT: usize = 20 * 1024 * 1024;
/// TS: googleSheets.ts:3
pub(crate) const SHEET_TIMEOUT: Duration = Duration::from_millis(20_000);
/// TS: googleSheets.ts:4
pub(crate) const PRIVATE_SHEET: &str = "This sheet isn't shared. In Google Sheets choose Share → Anyone with the link → Viewer, or download it as CSV and import that.";

/// TS: googleSheets.ts:6 SheetTab
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SheetTab {
    pub gid: String,
    pub name: String,
}

/// What `parseSheetLink` reads from a link.
#[derive(Debug, PartialEq)]
pub(crate) struct SheetLink {
    pub id: String,
    pub gid: Option<String>,
}

/// What `sheetCsv` answers: the tab it read, as CSV.
#[derive(Debug)]
pub(crate) struct SheetCsv {
    pub id: String,
    pub gid: String,
    pub csv: String,
}

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

// TS: googleSheets.ts:15 badLink
fn bad_link() -> AppError {
    bad("Paste a Google Sheets link from docs.google.com/spreadsheets/d/…")
}

// TS: googleSheets.ts:54 unshared
fn unshared() -> AppError {
    AppError::app("forbidden", PRIVATE_SHEET)
}

// TS: googleSheets.ts:132
fn timeout() -> AppError {
    AppError::app("timeout", "Google took too long. Try again or download a CSV.")
}

// TS: googleSheets.ts:140, what `timed` answers for anything that is not a SheetError.
fn out_of_reach() -> AppError {
    bad("Could not reach Google Sheets. Try again or download a CSV.")
}

// TS: googleSheets.ts:59
fn too_big() -> AppError {
    bad("This sheet is too big. Export at most 20 MB at a time.")
}

/// `s` without `prefix`, matched as the `i` flag matches ASCII letters.
fn strip_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len()).filter(|head| head.eq_ignore_ascii_case(prefix)).map(|_| &s[prefix.len()..])
}

/// Whether `hay` holds `needle`, matched as the `i` flag matches ASCII letters.
fn find_ci(hay: &str, needle: &str) -> bool {
    hay.as_bytes().windows(needle.len()).any(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

// TS: googleSheets.ts:16 gidFor
fn gid_for(value: &str) -> AppResult<String> {
    if !(1..=10).contains(&value.len()) || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(bad("Use a valid sheet tab ID."));
    }
    // String(Number(value)): the digits without leading zeros.
    Ok(value.parse::<u64>().map_err(|e| AppError::Internal(e.into()))?.to_string())
}

/// `/^\/spreadsheets\/d\/([A-Za-z0-9_-]{1,200})(?:\/|$)/` on a path: the sheet's id, if it has one.
fn sheet_id(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/spreadsheets/d/")?;
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or(rest.len());
    ((1..=200).contains(&end) && (end == rest.len() || rest[end..].starts_with('/'))).then(|| &rest[..end])
}

/// `new URLSearchParams(query).get('gid')`. A leading `?` is dropped, as the constructor drops it.
fn gid_param(query: &str) -> Option<String> {
    let query = query.strip_prefix('?').unwrap_or(query);
    url::form_urlencoded::parse(query.as_bytes()).find(|(name, _)| name == "gid").map(|(_, value)| value.into_owned())
}

/// The sheet and tab a link names. TS: googleSheets.ts:20 parseSheetLink
pub(crate) fn parse_sheet_link(link: &str) -> AppResult<SheetLink> {
    if js_len(link) > 2000 {
        return Err(bad_link());
    }
    let url = Url::parse(js_trim(link)).map_err(|_| bad_link())?;
    let id = sheet_id(url.path());
    if url.scheme() != "https"
        || url.host_str() != Some("docs.google.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || id.is_none_or(|id| id == "e")
    {
        return Err(bad_link());
    }
    // `url.searchParams` reads the query as it stands: only the hash goes through the constructor.
    let gid = gid_param(url.fragment().unwrap_or_default()).or_else(|| {
        url::form_urlencoded::parse(url.query().unwrap_or_default().as_bytes())
            .find(|(name, _)| name == "gid")
            .map(|(_, value)| value.into_owned())
    });
    Ok(SheetLink { id: id.unwrap_or_default().to_owned(), gid: gid.map(|g| gid_for(&g)).transpose()? })
}

/// TS: googleSheets.ts:42 sheetExportUrl
pub(crate) fn sheet_export_url(id: &str, gid: &str) -> String {
    format!("https://docs.google.com/spreadsheets/d/{id}/export?format=csv&gid={gid}")
}

fn htmlview(id: &str) -> String {
    format!("https://docs.google.com/spreadsheets/d/{id}/htmlview")
}

// TS: googleSheets.ts:45 allowed
fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none_or(str::is_empty)
        && url.host_str().is_some_and(|h| h == "docs.google.com" || h.ends_with(".googleusercontent.com"))
}

/// `/^\s*(?:<!doctype\s+html|<html\b|<form\b|<title\b)/i`, or, without `forms`, only its first two.
fn starts_like_html(text: &str, forms: bool) -> bool {
    let t = text.trim_start_matches(js_space);
    if let Some(rest) = strip_ci(t, "<!doctype") {
        let after = rest.trim_start_matches(js_space);
        if after.len() < rest.len() && strip_ci(after, "html").is_some() {
            return true;
        }
    }
    let tags: &[&str] = if forms { &["<html", "<form", "<title"] } else { &["<html"] };
    // `\b` after a word character: the next one is not [A-Za-z0-9_].
    tags.iter().any(|tag| {
        strip_ci(t, tag).is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    })
}

/// `/<(?:form|title)[^>]*>[\s\S]{0,2000}(?:ServiceLogin|Sign in|sign-in)|accounts\.google\.com\/ServiceLogin/i`:
/// Google's sign-in page. `[^>]*>` ends at the first `>`, and the phrase may start up to 2000 UTF-16
/// units after it.
///
/// Read in one pass: the tags come in order, so the next `>`, the next phrase and the UTF-16 count
/// up to each only move forward. A body of `<form<form…` or `<form>x<form>x…` from the sheet's
/// author used to cost a scan per tag.
fn sign_in_page(text: &str) -> bool {
    if find_ci(text, "accounts.google.com/ServiceLogin") {
        return true;
    }
    const PHRASES: [&str; 3] = ["ServiceLogin", "Sign in", "sign-in"];
    let bytes = text.as_bytes();
    // The UTF-16 units before `pos`, counted forward only.
    struct Units {
        pos: usize,
        units: usize,
    }
    impl Units {
        fn at(&mut self, text: &str, to: usize) -> usize {
            self.units += text[self.pos..to].chars().map(char::len_utf16).sum::<usize>();
            self.pos = to;
            self.units
        }
    }
    let (mut from_body, mut from_phrase) = (Units { pos: 0, units: 0 }, Units { pos: 0, units: 0 });
    // The next `>` and the next phrase found so far, and where their searches began.
    let mut close: Option<usize> = None;
    let mut phrase: Option<usize> = None;
    let mut phrase_from = 0;
    for (at, _) in text.match_indices('<') {
        let rest = &text[at + 1..];
        let Some(after) = strip_ci(rest, "form").or_else(|| strip_ci(rest, "title")) else { continue };
        let start = text.len() - after.len();
        if close.is_none_or(|c| c < start) {
            match text[start..].find('>') {
                Some(c) => close = Some(start + c),
                // No `>` after this tag means none after any later one either.
                None => return false,
            }
        }
        let body = close.unwrap_or_default() + 1;
        if phrase.is_none_or(|p| p < body) {
            phrase = None;
            for i in body.max(phrase_from)..bytes.len() {
                if text.is_char_boundary(i) && PHRASES.iter().any(|w| strip_ci(&text[i..], w).is_some()) {
                    phrase = Some(i);
                    break;
                }
            }
            phrase_from = bytes.len();
            if let Some(p) = phrase {
                phrase_from = p;
            }
        }
        // No phrase after this body means none after any later one either.
        let Some(p) = phrase else { return false };
        // `p` is past `body`, so both counters move forward.
        if from_phrase.at(text, p) - from_body.at(text, body) <= 2000 {
            return true;
        }
    }
    false
}

/// What one request read: its text and its content type.
struct Got {
    text: String,
    kind: String,
}

/// One call's requests, which share its 20 seconds. TS: googleSheets.ts:123 timed
struct Google<'a> {
    outbound: &'a Outbound,
    deadline: Instant,
}

// TS: googleSheets.ts:123 timed. The time left is each request's timeout; once it is up, the answer is
// the timeout whatever the work said (`controller.signal.aborted`).
fn timed<T>(outbound: &Outbound, work: impl FnOnce(&Google) -> AppResult<T>) -> AppResult<T> {
    let google = Google { outbound, deadline: Instant::now() + SHEET_TIMEOUT };
    let done = work(&google);
    if Instant::now() >= google.deadline {
        return Err(timeout());
    }
    done
}

impl Google<'_> {
    /// One exchange, with no redirect followed and no credentials sent.
    fn fetch(&self, url: &Url) -> AppResult<Response> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(timeout());
        }
        // TS: hub/server/googleSheets.ts:55 boundedText, after the status checks in request.
        let request = Request::new("GET", url.as_str(), left).bounded_success_body(SHEET_LIMIT);
        self.outbound.send(&request).map_err(|failure| match failure {
            Failure::Timeout => timeout(),
            // TS: googleSheets.ts:71, the streamed size passing the limit.
            Failure::TooLarge => too_big(),
            Failure::Network(why) => {
                tracing::warn!("Google Sheets: {why}");
                out_of_reach()
            }
        })
    }

    // TS: googleSheets.ts:83 request
    fn request(&self, url: &str) -> AppResult<Got> {
        let mut current = Url::parse(url).map_err(|_| out_of_reach())?;
        for _ in 0..=5 {
            if !allowed(&current) {
                return Err(bad("Google returned an unsupported redirect."));
            }
            let response = self.fetch(&current)?;
            if response.is_redirect() {
                let location = response
                    .header("location")
                    .filter(|l| !l.is_empty())
                    .ok_or_else(|| bad("Google returned an invalid redirect."))?;
                // `new URL` throws a TypeError here, which `timed` answers as Google being out of reach.
                let next = current.join(&location).map_err(|_| out_of_reach())?;
                if next.host_str() == Some("accounts.google.com") {
                    return Err(unshared());
                }
                if !allowed(&next) {
                    return Err(bad("Google returned an unsupported redirect."));
                }
                current = next;
                continue;
            }
            if matches!(response.status, 401 | 403) {
                return Err(unshared());
            }
            if matches!(response.status, 404 | 410) {
                return Err(AppError::app("not_found", "This sheet or tab was deleted or could not be found."));
            }
            if !response.ok() {
                return Err(bad("Google could not export this sheet. Try again or download a CSV."));
            }
            let text = response.text();
            let kind = response.header("content-type").unwrap_or_default();
            if (find_ci(&kind, "text/html") || starts_like_html(&text, true)) && sign_in_page(&text) {
                return Err(unshared());
            }
            return Ok(Got { text, kind });
        }
        Err(bad("Google returned too many redirects."))
    }
}

static ENTITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"&(#[xX][0-9a-fA-F]+|#[0-9]+|[aA][mM][pP]|[lL][tT]|[gG][tT]|[qQ][uU][oO][tT]|[aA][pP][oO][sS]);")
        .expect("entity pattern")
});

// TS: googleSheets.ts:145 entities. A number naming half a surrogate pair, which JavaScript keeps as a
// lone half, becomes U+FFFD.
fn entities(text: &str) -> String {
    ENTITY
        .replace_all(text, |c: &Captures| {
            let (all, entity) = (&c[0], &c[1]);
            if let Some(number) = entity.strip_prefix('#') {
                let n = match number.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => number.parse::<u32>().ok(),
                };
                return match n.filter(|n| *n <= 0x10ffff) {
                    Some(n) => char::from_u32(n).unwrap_or('\u{fffd}').to_string(),
                    None => all.to_owned(),
                };
            }
            match entity.to_ascii_lowercase().as_str() {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                "apos" => "'",
                _ => all,
            }
            .to_owned()
        })
        .into_owned()
}

/// JavaScript's `\s` as a class.
const S: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";
/// JavaScript's `.`: anything but a line terminator.
const DOT: &str = r"[^\n\r\x{2028}\x{2029}]";

/// TS: googleSheets.ts:161
static ITEMS: LazyLock<Regex> = LazyLock::new(|| {
    let literal = format!(r#""(?:\\{DOT}|[^"\\])*""#);
    Regex::new(&format!(
        r#"items\.push\(\{{{S}*name:{S}*({literal}),{S}*pageUrl:{S}*{literal},{S}*gid:{S}*"([0-9]{{1,10}})""#
    ))
    .expect("items pattern")
});
/// TS: googleSheets.ts:171
static ANCHOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"<[aA](?-u:\b)[^>]*[hH][rR][eE][fF]=["'][^"']*[?&](?:[aA][mM][pP];)?[gG][iI][dD]=([0-9]{1,10})[^"']*["'][^>]*>((?s:.)*?)</[aA]>"#,
    )
    .expect("anchor pattern")
});
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[^>]+>").expect("tag pattern"));
static HEX_ESCAPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\[xX]([0-9a-fA-F]{2})").expect("escape pattern"));

/// A Map of tabs by the gid as written, in the order first set.
#[derive(Default)]
struct Tabs {
    order: Vec<SheetTab>,
    at: HashMap<String, usize>,
}

impl Tabs {
    fn set(&mut self, key: &str, tab: SheetTab) {
        match self.at.get(key) {
            Some(&i) => self.order[i] = tab,
            None => {
                self.at.insert(key.to_owned(), self.order.len());
                self.order.push(tab);
            }
        }
    }
}

/// The tabs a sheet's HTML view lists. TS: googleSheets.ts:156 parseSheetTabs
pub(crate) fn parse_sheet_tabs(html: &str) -> AppResult<Vec<SheetTab>> {
    let mut tabs = Tabs::default();
    // Google's HTML view emits items.push({name:"…", pageUrl:"…", gid:"…"}).
    // Decode string literals as JSON; never execute the page's JavaScript or use its URLs.
    for m in ITEMS.captures_iter(html) {
        let literal = HEX_ESCAPE.replace_all(&m[1], |c: &Captures| format!("\\u00{}", &c[1]));
        // Changed public markup: use the fallback below.
        if let Ok(name) = serde_json::from_str::<String>(&literal) {
            tabs.set(&m[2], SheetTab { gid: gid_for(&m[2])?, name: js_slice(&name, 200).to_owned() });
        }
    }
    for m in ANCHOR.captures_iter(html) {
        let name = entities(js_trim(&TAG.replace_all(&m[2], "")));
        let name = js_slice(&name, 200);
        if !name.is_empty() && !tabs.at.contains_key(&m[1]) {
            tabs.set(&m[1], SheetTab { gid: gid_for(&m[1])?, name: name.to_owned() });
        }
    }
    tabs.order.truncate(200);
    Ok(tabs.order)
}

/// A sheet's tabs, and the one its link names or else the first. TS: googleSheets.ts:178 sheetTabs
pub(crate) fn sheet_tabs(outbound: &Outbound, link: &str) -> AppResult<Value> {
    let sheet = parse_sheet_link(link)?;
    timed(outbound, |google| {
        let Got { text, .. } = google.request(&htmlview(&sheet.id))?;
        let tabs = parse_sheet_tabs(&text)?;
        let gid = sheet.gid.clone().or_else(|| tabs.first().map(|t| t.gid.clone())).unwrap_or_else(|| "0".into());
        let linked = sheet.gid.is_some();
        let listed: Vec<Value> = if tabs.is_empty() {
            vec![json!({ "gid": gid, "name": if linked { "Linked tab" } else { "First tab" } })]
        } else {
            tabs.iter().map(|t| json!({ "gid": t.gid, "name": t.name })).collect()
        };
        let note = if tabs.is_empty() {
            format!(
                "Google did not list the tabs. Using the {} tab; paste a link to another tab to select it.",
                if linked { "linked" } else { "first" }
            )
        } else {
            String::new()
        };
        Ok(json!({ "id": sheet.id, "gid": gid, "tabs": listed, "note": note }))
    })
}

/// One tab of a sheet as CSV: the one `tab` names (its name or id), else the linked one, else the
/// first. TS: googleSheets.ts:194 sheetCsv
pub(crate) fn sheet_csv(outbound: &Outbound, link: &str, tab: Option<&str>) -> AppResult<SheetCsv> {
    let sheet = parse_sheet_link(link)?;
    if tab.is_some_and(|t| t.is_empty() || js_len(t) > 200) {
        return Err(bad("Use a tab name or ID."));
    }
    timed(outbound, |google| {
        let mut gid = sheet.gid.clone().unwrap_or_else(|| "0".into());
        match tab {
            Some(t) if t.bytes().all(|b| b.is_ascii_digit()) => gid = gid_for(t)?,
            _ if tab.is_some() || sheet.gid.is_none() => {
                let Got { text, .. } = google.request(&htmlview(&sheet.id))?;
                let tabs = parse_sheet_tabs(&text)?;
                match tab {
                    None => gid = tabs.first().map_or_else(|| "0".into(), |t| t.gid.clone()),
                    Some(t) => {
                        let wanted = t.to_lowercase();
                        let matches: Vec<&SheetTab> = tabs.iter().filter(|x| x.name.to_lowercase() == wanted).collect();
                        let [only] = matches.as_slice() else {
                            return Err(bad("That tab was not found. Use its tab ID or paste its link."));
                        };
                        gid = only.gid.clone();
                    }
                }
            }
            _ => {}
        }
        let result = google.request(&sheet_export_url(&sheet.id, &gid))?;
        if find_ci(&result.kind, "text/html") || starts_like_html(&result.text, false) {
            return Err(unshared());
        }
        Ok(SheetCsv { id: sheet.id.clone(), gid, csv: result.text })
    })
}

#[cfg(test)]
mod tests;
