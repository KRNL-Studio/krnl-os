//! hub/convex/lib/devmode.ts: origins, pin bounds, issue text and browser names.
use crate::functions::js::{js_len, js_number, js_trim};
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde_json::{json, Value};
use url::Url;

// TS: hub/convex/lib/devmode.ts:55 (clip)
pub(super) use crate::functions::js::js_slice as clip;
// TS: hub/convex/lib/devmode.ts:9-15
pub(super) const PIN_LABEL: &str = "pin";
pub(super) const ORIGINS_MAX: usize = 20;
pub(super) const CONNECTION_DAYS: f64 = 30.0;
pub(super) const SHOT_TYPES: [&str; 3] = ["image/png", "image/jpeg", "image/webp"];
pub(super) const TITLE_MAX: usize = 120;
pub(super) const SHOT_MAX_BYTES: f64 = 8.0 * 1024.0 * 1024.0;
fn re(p: &str) -> Regex {
    Regex::new(p).expect("constant pattern")
}
pub(super) fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
/// A list the browser sent, none when it is not one.
pub(super) fn items(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
// TS: hub/convex/lib/devmode.ts:23 (cleanOrigin)
pub(super) fn clean_origin(value: &str) -> Option<String> {
    let u = Url::parse(js_trim(value)).ok()?;
    if !u.username().is_empty()
        || u.password().is_some_and(|s| !s.is_empty())
        || !["", "/"].contains(&u.path())
        || u.query().is_some_and(|s| !s.is_empty())
        || u.fragment().is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let h = u.host_str().unwrap_or("");
    let local = ["127.0.0.1", "[::1]"].contains(&h) || re(r"^(?:[^.]+\.)*localhost$").is_match(h);
    (u.scheme() == "https" || (u.scheme() == "http" && local)).then(|| u.origin().ascii_serialization())
}
// TS: hub/convex/lib/devmode.ts:39 (cleanUrl)
pub(super) fn clean_url(value: &str, origin: &str) -> Option<String> {
    let mut u = Url::parse(value).ok()?;
    if u.origin().ascii_serialization() != origin {
        return None;
    }
    let _ = u.set_username("");
    let _ = u.set_password(None);
    // JavaScript's /i without /u folds ASCII only: "ſecret" and a Kelvin sign "Key" are not secret keys.
    let secret = re("(?i-u)token|secret|key|pass|auth|code|session|sig|jwt|otp|nonce|state");
    let keys: Vec<String> = u.query_pairs().map(|(k, _)| k.into_owned()).collect();
    for key in keys {
        if !secret.is_match(&key) {
            continue;
        }
        let mut found = false;
        let pairs: Vec<(String, String)> = u
            .query_pairs()
            .filter_map(|(k, v)| {
                if k == key {
                    if found {
                        return None;
                    }
                    found = true;
                    Some((k.into_owned(), "redacted".into()))
                } else {
                    Some((k.into_owned(), v.into_owned()))
                }
            })
            .collect();
        u.query_pairs_mut().clear().extend_pairs(pairs);
    }
    if u.fragment().is_some_and(|s| s.contains('=')) {
        u.set_fragment(None);
    }
    Some(clip(u.as_str(), 2000).into())
}
// TS: Math.round(n * 1000) / 1000. Math.round gives -0 for a small negative, and 1e308 * 1000 is
// Infinity, which stays Infinity.
fn rounded(v: &Value) -> f64 {
    let n = v.as_f64().unwrap_or(0.0);
    let r = (n * 1000.0 + 0.5).floor();
    (if r == 0.0 && n.is_sign_negative() { -0.0 } else { r }) / 1000.0
}
/// A number as today's engine stores and answers it: as itself, or, when JSON cannot hold it (Infinity,
/// -0), in Convex's `$float` form, the little-endian bytes in base64, which the app's client decodes back
/// to the same number (hub/server/engine/runtime.ts documentJson).
pub(super) fn engine_number(n: f64) -> Value {
    if n.is_finite() && !(n == 0.0 && n.is_sign_negative()) {
        js_number(n)
    } else {
        json!({"$float": STANDARD.encode(n.to_le_bytes())})
    }
}
/// A number `engine_number` wrote, back as itself.
pub(crate) fn number_in(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| {
        let bytes = STANDARD.decode(v.get("$float")?.as_str()?).ok()?;
        Some(f64::from_le_bytes(bytes.try_into().ok()?))
    })
}
// TS: hub/convex/lib/devmode.ts:58 (cleanPin)
pub(super) fn clean_pin(p: &Value) -> Value {
    let t = &p["target"];
    let page = &p["page"];
    let e = &p["evidence"];
    let mut target = json!({"tag":clip(&text(t,"tag").to_lowercase(),40), "css":items(&t["css"]).iter().take(3).map(|s|clip(s.as_str().unwrap_or(""),500)).collect::<Vec<_>>(), "rect":{}, "point":{}});
    for (k, n) in [("testId", 200), ("domId", 200), ("role", 60), ("name", 200), ("text", 200)] {
        if let Some(s) = t[k].as_str().filter(|s| !s.is_empty()) {
            target[k] = json!(clip(s, n));
        }
    }
    for k in ["x", "y", "w", "h"] {
        target["rect"][k] = engine_number(rounded(&t["rect"][k]));
    }
    for k in ["x", "y"] {
        // Math.min(1, Math.max(0, n)): Math.max takes 0 over -0.
        let n = rounded(&t["point"][k]);
        target["point"][k] = js_number(if n > 1.0 {
            1.0
        } else if n > 0.0 {
            n
        } else {
            0.0
        });
    }
    let mut page_out = json!({"title":clip(text(page,"title"),300),"viewport":{},"scrollY":engine_number(rounded(&page["scrollY"])),"userAgent":clip(text(page,"userAgent"),300)});
    for k in ["w", "h", "dpr"] {
        page_out["viewport"][k] = engine_number(rounded(&page["viewport"][k]));
    }
    if let Some(theme) = page.get("theme") {
        page_out["theme"] = theme.clone();
    }
    let mut evidence = json!({});
    for (kind, max, strings, nums) in [
        ("console", 20, vec![("level", 10), ("text", 500)], vec!["at"]),
        ("network", 20, vec![("method", 10), ("url", 500)], vec!["status", "ms", "at"]),
        ("steps", 15, vec![("kind", 20), ("label", 200)], vec!["at"]),
    ] {
        let rows = items(&e[kind]);
        evidence[kind] = json!(rows
            .iter()
            .skip(rows.len().saturating_sub(max))
            .map(|row| {
                let mut o = json!({});
                for (k, n) in &strings {
                    o[k] = json!(clip(text(row, k), *n));
                }
                for k in &nums {
                    o[k] = engine_number(rounded(&row[k]));
                }
                o
            })
            .collect::<Vec<_>>());
    }
    let mut out = json!({"target":target,"page":page_out,"evidence":evidence});
    if let Some(s) = p["build"].as_str().filter(|s| !s.is_empty()) {
        out["build"] = json!(clip(s, 100));
    }
    out
}
fn space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}
fn one_line(s: &str) -> String {
    s.split(space).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}
fn tidy(s: &str) -> &str {
    let t = s.trim_end_matches(|c| space(c) || ".,;:".contains(c));
    if t.is_empty() {
        s
    } else {
        t
    }
}
// TS: hub/convex/lib/devmode.ts:142 (pinTitle)
pub(super) fn pin_title(given: Option<&str>, note: &str) -> String {
    let own = one_line(given.unwrap_or(""));
    let own = tidy(&own);
    let derived;
    let s = if !own.is_empty() {
        own
    } else {
        let line = one_line(js_trim(note).split('\n').next().unwrap_or(""));
        let line = clip(&line, 2 * TITLE_MAX + 2);
        // Walk punctuation once; Rust regex has no lookahead, and long runs must stay linear.
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        let starter = re(r"^(?:\p{Lu}|\p{N})$");
        let mut end = line.len();
        let mut i = 0;
        while i < chars.len() {
            if ".!?".contains(chars[i].1) {
                let mut j = i + 1;
                while j < chars.len() && ".!?".contains(chars[j].1) {
                    j += 1;
                }
                while j < chars.len() && "\"')]".contains(chars[j].1) {
                    j += 1;
                }
                let stop = chars.get(j).map_or(line.len(), |x| x.0);
                let mut k = j;
                while k < chars.len() && space(chars[k].1) {
                    k += 1;
                }
                if k == chars.len()
                    || (k > j && (starter.is_match(&chars[k].1.to_string()) || "\"'([".contains(chars[k].1)))
                {
                    end = stop;
                    break;
                }
                i = j;
            } else {
                i += 1;
            }
        }
        derived = one_line(&line[..end]);
        tidy(&derived)
    };
    if js_len(s) <= TITLE_MAX {
        return s.into();
    }
    let head = clip(s, TITLE_MAX);
    let next = s[head.len()..].chars().next();
    let cut = if next == Some(' ') { head.len() } else { head.rfind(' ').unwrap_or(0) };
    tidy(if cut > 0 { &head[..cut] } else { head }).into()
}
// TS: hub/convex/lib/devmode.ts:103 (elementLabel)
pub(super) fn element_label(t: &Value) -> String {
    let what = t["role"].as_str().unwrap_or(text(t, "tag"));
    let said = t["name"].as_str().or(t["text"].as_str()).unwrap_or("");
    if !said.is_empty() {
        format!("{what} \"{}\"", clip(&one_line(said), 60))
    } else {
        t["css"][0].as_str().unwrap_or(text(t, "tag")).into()
    }
}
// TS: hub/convex/lib/devmode.ts:149 (pinIssue)
pub(super) fn pin_issue(input: &Value, pin: &Value, url: &str, route: &str) -> (String, String) {
    let note = js_trim(text(input, "note"));
    let title = pin_title(input["title"].as_str(), note);
    let title = if title.is_empty() { format!("Something on {route}") } else { title };
    let page = text(&pin["page"], "title");
    let wh = if page.is_empty() { route.into() } else { format!("{page} ({route})") };
    let label = element_label(&pin["target"]).replace('`', "'");
    let build = text(pin, "build");
    let build = if build.is_empty() { String::new() } else { format!(" Build {build}.") };
    let pinned = format!("Pinned in dev mode on [{}]({url}), at `{label}`.{build}", wh.replace(['[', ']'], ""));
    (title, if note.is_empty() { pinned } else { format!("{note}\n\n{pinned}") })
}
// TS: hub/convex/lib/devmode.ts:163 (browserOf)
pub(super) fn browser_of(ua: &str) -> String {
    let mut name = "A browser".to_owned();
    // Each pattern says which browser; its version is the first match of the second, as `v(...)` reads it.
    for (p, version, n) in [
        (r"Edg/([0-9]+)", r"Edg/([0-9]+)", "Edge"),
        (r"Firefox/([0-9]+)", r"Firefox/([0-9]+)", "Firefox"),
        (r"Chrome/([0-9]+)", r"Chrome/([0-9]+)", "Chrome"),
        (r"Version/([0-9]+)[0-9.]* .*Safari", r"Version/([0-9]+)", "Safari"),
    ] {
        if re(p).is_match(ua) {
            name = format!("{n} {}", &re(version).captures(ua).expect("the longer pattern matched")[1]);
            break;
        }
    }
    let os = if ua.contains("iPhone") || ua.contains("iPad") {
        "iOS"
    } else if ua.contains("Android") {
        "Android"
    } else if ua.contains("Mac OS X") {
        "macOS"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("Linux") || ua.contains("X11") {
        "Linux"
    } else {
        ""
    };
    if os.is_empty() {
        name
    } else {
        format!("{name} on {os}")
    }
}
