//! A web page's title, description and image, for a link on a board (hub/convex/linkPreview.ts),
//! fetched from this device. Only a page at a public address is fetched: the link must be a plain
//! http or https one with a public name, every address that name resolves to must be public, and
//! the connection goes to the address that was checked (`fetch`), so a second lookup cannot send it
//! somewhere else. A page is read for five seconds and 512 000 bytes at most, and a redirect is not
//! followed.
//!
//! Its errors are plain ones, as today's are (`Error`, not `ConvexError`): the caller is told
//! "Server Error", and each is reported as a server error.
//!
//! The text is handled as JavaScript handles it, in UTF-16 units, where an entity or a cut can leave
//! half of a surrogate pair. The answer is then made well-formed, half a pair becoming U+FFFD, which
//! is how a page shows one.

mod fetch;

use std::collections::HashMap;
use std::sync::LazyLock;

use anyhow::anyhow;
use krnl_core::{unported, AppError, AppResult};
use krnl_store::Read;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::args::args;
use super::js::js_len;
use super::{Functions, Run};
use crate::rpc::{ActionCtx, Ctx};

pub const FUNCTIONS: Functions = &[("linkPreview:fetchPreview", Run::Action(fetch_preview))];

/// The most of a page that is read. TS: linkPreview.ts:10
const MAX_HTML: usize = 512_000;
/// The longest link looked at. TS: linkPreview.ts:30
const MAX_LINK: usize = 2_000;
/// The boards table's number, until boards are ported (T7) and `Table::Boards` names it.
/// TS: server/engine/registry.ts:27
const BOARDS: u32 = 10003;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FetchArgs {
    board_id: String,
    url: String,
}

/// An error today's action throws as a plain `Error`.
fn plain(message: &str) -> AppError {
    AppError::Internal(anyhow!("{message}"))
}

/// The preview of the page at `url`, for someone who may edit the board. TS: linkPreview.ts:61
fn fetch_preview(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let FetchArgs { board_id, url: raw } = args(a)?;
    if krnl_core::id::table_number_of(&board_id) != Some(BOARDS) {
        return Err(AppError::BadArgs("boardId is not an id of boards".into()));
    }
    if !ctx.query(|ctx, r| can_preview(ctx, r, &board_id))? {
        return Err(plain("Board not available"));
    }
    let url = page_url(&raw).map_err(plain)?;
    let html = fetch::page(&url)?;
    Ok(read(&html, &url))
}

/// boards.ts canPreview: whether the caller may edit the board. Boards come with T7's port.
fn can_preview(_ctx: &Ctx, _r: &Read, _board_id: &str) -> AppResult<bool> {
    unported!("boards:canPreview");
}

/// A link the preview may fetch: http or https, no user or password, the usual port, and a name
/// with a dot that is not a local one. TS: linkPreview.ts:29 pageUrl
fn page_url(raw: &str) -> Result<Url, &'static str> {
    if js_len(raw) > MAX_LINK {
        return Err("Link is too long");
    }
    // `new URL` throws a TypeError here, which the caller sees as any other plain error.
    let url = Url::parse(raw).map_err(|_| "Invalid URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || url.port().is_some_and(|p| p != 80 && p != 443)
    {
        return Err("Use a public web URL");
    }
    let host = url.host_str().unwrap_or_default().to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    let local = [".localhost", ".local", ".internal", ".test", ".invalid"].iter().any(|s| host.ends_with(s));
    if !host.contains('.') || local {
        return Err("Use a public web URL");
    }
    Ok(url)
}

/// Node's `net.isIP`: 4 or 6 for an address written as each, else 0. Node's own patterns
/// (lib/internal/net.js), which take an IPv6 zone (`%eth0`) and refuse an IPv4 part with a
/// leading zero.
fn is_ip(s: &str) -> u8 {
    static V4: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{V4_STR}$")).unwrap());
    static V6: LazyLock<Regex> = LazyLock::new(|| {
        let (seg, v4) = ("(?:[0-9a-fA-F]{1,4})", V4_STR);
        Regex::new(&format!(
            "^(?:(?:{seg}:){{7}}(?:{seg}|:)|(?:{seg}:){{6}}(?:{v4}|:{seg}|:)|(?:{seg}:){{5}}(?::{v4}|(?::{seg}){{1,2}}|:)|\
             (?:{seg}:){{4}}(?:(?::{seg}){{0,1}}:{v4}|(?::{seg}){{1,3}}|:)|(?:{seg}:){{3}}(?:(?::{seg}){{0,2}}:{v4}|(?::{seg}){{1,4}}|:)|\
             (?:{seg}:){{2}}(?:(?::{seg}){{0,3}}:{v4}|(?::{seg}){{1,5}}|:)|(?:{seg}:){{1}}(?:(?::{seg}){{0,4}}:{v4}|(?::{seg}){{1,6}}|:)|\
             (?::(?:(?::{seg}){{0,5}}:{v4}|(?::{seg}){{1,7}}|:)))(?:%[0-9a-zA-Z.:\\-]{{1,}})?$"
        ))
        .unwrap()
    });
    if V4.is_match(s) {
        4
    } else if V6.is_match(s) {
        6
    } else {
        0
    }
}

/// An IPv4 address as Node's pattern writes it: four parts of 0 to 255, none with a leading zero.
const V4_STR: &str =
    "(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])";

/// Whether an address a lookup gave is one the preview may connect to: not private, local,
/// shared, reserved or for documentation; for IPv6, only global unicast. TS: linkPreview.ts:12
fn public_address(address: &str) -> bool {
    match is_ip(address) {
        4 => {
            let parts: Vec<u32> = address.split('.').map(|p| p.parse().unwrap_or(0)).collect();
            let (a, b, c) = (parts[0], parts[1], parts[2]);
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && (b == 168 || (b == 0 && c == 0) || (b == 0 && c == 2)))
                || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
                || (a == 203 && b == 0 && c == 113))
        }
        6 => {
            let lower = address.to_lowercase();
            if let Some(v4) = lower.strip_prefix("::ffff:") {
                return public_address(v4);
            }
            static GLOBAL: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[23][0-9a-f]{3}:").unwrap());
            GLOBAL.is_match(&lower) && !lower.starts_with("2001:db8:")
        }
        _ => false,
    }
}

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// A code point as `String.fromCodePoint` makes it, half a surrogate pair included.
fn push_code_point(out: &mut Vec<u16>, point: u32) {
    match char::from_u32(point) {
        Some(c) => out.extend(c.encode_utf16(&mut [0; 2]).iter()),
        None => out.push(point as u16),
    }
}

/// `parseInt(digits, radix)` for digits all valid in the radix, as far as it matters here: past
/// U+10FFFF, any value is as good as another.
fn parse_digits(digits: &str, radix: u32) -> u32 {
    digits
        .chars()
        .fold(0u32, |n, d| n.saturating_mul(radix).saturating_add(d.to_digit(radix).unwrap_or(0)).min(0x11_0000))
}

/// Numeric entities, then the five named ones and `&nbsp;`, as today's two replaces make them:
/// `/&#(x[\da-f]+|\d+);?/gi`, then `/&(amp|quot|apos|lt|gt|nbsp);/gi`. TS: linkPreview.ts:42
fn decode(value: &str) -> Vec<u16> {
    let mut numeric = Vec::new();
    let mut rest = value;
    while let Some(at) = rest.find("&#") {
        numeric.extend(rest[..at].encode_utf16());
        let after = &rest[at + 2..];
        let hex = after
            .strip_prefix(['x', 'X'])
            .map(|h| h.len() - h.trim_start_matches(|c: char| c.is_ascii_hexdigit()).len());
        let (code, len) = match hex {
            Some(n) if n > 0 => (&after[..1 + n], 1 + n),
            _ => {
                let n = after.len() - after.trim_start_matches(|c: char| c.is_ascii_digit()).len();
                (&after[..n], n)
            }
        };
        if len == 0 {
            numeric.extend(units("&#"));
            rest = after;
            continue;
        }
        // `code.startsWith('x')` is case-sensitive: `&#X41;` is parsed in base ten, which gives NaN.
        let point = match code.strip_prefix('x') {
            Some(h) => Some(parse_digits(h, 16)),
            None if code.starts_with('X') => None,
            None => Some(parse_digits(code, 10)),
        };
        if let Some(p) = point.filter(|p| *p > 0 && *p <= 0x10_FFFF) {
            push_code_point(&mut numeric, p);
        }
        let used = 2 + len + usize::from(after[len..].starts_with(';'));
        rest = &rest[at + used..];
    }
    numeric.extend(rest.encode_utf16());

    const NAMED: [(&str, u16); 6] = [
        ("amp", b'&' as u16),
        ("quot", b'"' as u16),
        ("apos", b'\'' as u16),
        ("lt", b'<' as u16),
        ("gt", b'>' as u16),
        ("nbsp", b' ' as u16),
    ];
    let mut out = Vec::with_capacity(numeric.len());
    let mut i = 0;
    'units: while i < numeric.len() {
        if numeric[i] == u16::from(b'&') {
            for (name, unit) in NAMED {
                let end = i + 1 + name.len();
                let named = numeric.get(i + 1..end).is_some_and(|u| {
                    u.iter().zip(name.bytes()).all(|(a, b)| u8::try_from(*a).is_ok_and(|a| a.to_ascii_lowercase() == b))
                });
                if named && numeric.get(end) == Some(&u16::from(b';')) {
                    out.push(unit);
                    i = end + 1;
                    continue 'units;
                }
            }
        }
        out.push(numeric[i]);
        i += 1;
    }
    out
}

/// JavaScript's `\s`: its whitespace and line ends.
const JS_SPACE: &str =
    "\\t\\n\\x0B\\x0C\\r \\u{A0}\\u{1680}\\u{2000}-\\u{200A}\\u{2028}\\u{2029}\\u{202F}\\u{205F}\\u{3000}\\u{FEFF}";

/// The content of the first `<meta>` whose `property`, or else `name`, is `key`, decoded. Its
/// attributes are read as today's pattern reads them, a later one of a name winning.
/// TS: linkPreview.ts:50
fn meta(html: &str, key: &str) -> Vec<u16> {
    // `/<meta\b[^>]*>/gi`: `\b` after "meta" is a character that is not an ASCII word one.
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[Mm][Ee][Tt][Aa](?:[^0-9A-Za-z_>][^>]*)?>").unwrap());
    static ATTR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            "([0-9A-Za-z_:\\-]+)[{JS_SPACE}]*=[{JS_SPACE}]*(?:\"([^\"]*)\"|'([^']*)'|([^{JS_SPACE}>]+))"
        ))
        .unwrap()
    });
    for tag in TAG.find_iter(html) {
        let mut attrs: HashMap<String, &str> = HashMap::new();
        for a in ATTR.captures_iter(tag.as_str()) {
            let value = a.get(2).or(a.get(3)).or(a.get(4)).map_or("", |m| m.as_str());
            attrs.insert(a[1].to_ascii_lowercase(), value);
        }
        let named = attrs.get("property").or(attrs.get("name")).copied().unwrap_or_default();
        if named.to_lowercase() == key {
            return decode(attrs.get("content").copied().unwrap_or_default());
        }
    }
    Vec::new()
}

/// `trim()` on UTF-16 units: JavaScript's whitespace is all in the BMP.
fn trim_units(u: &[u16]) -> &[u16] {
    let space = |x: &u16| {
        char::from_u32(u32::from(*x)).is_some_and(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
    };
    let start = u.iter().position(|x| !space(x)).unwrap_or(u.len());
    let end = u.iter().rposition(|x| !space(x)).map_or(start, |e| e + 1);
    &u[start..end]
}

/// `.trim().slice(0, n)`, made well-formed.
fn trimmed(u: &[u16], n: usize) -> String {
    let t = trim_units(u);
    String::from_utf16_lossy(&t[..t.len().min(n)])
}

/// What a fetched page says about itself. TS: linkPreview.ts:101-112
fn read(html: &str, url: &Url) -> Value {
    static TITLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("<[Tt][Ii][Tt][Ll][Ee][^>]*>((?s:.)*?)</[Tt][Ii][Tt][Ll][Ee]>").unwrap());
    static ANY_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[^>]+>").unwrap());
    let host = url.host_str().unwrap_or_default();
    let title_tag = TITLE.captures(html).and_then(|c| c.get(1)).map_or("", |m| m.as_str());
    let first = |options: Vec<Vec<u16>>| options.into_iter().find(|o| !o.is_empty()).unwrap_or_default();
    let title = first(vec![meta(html, "og:title"), decode(&ANY_TAG.replace_all(title_tag, "")), units(host)]);
    let description = first(vec![meta(html, "og:description"), meta(html, "description")]);
    let mut image = String::new();
    let raw_image = first(vec![meta(html, "og:image"), meta(html, "twitter:image")]);
    if !raw_image.is_empty() {
        // Unsafe image links are left out.
        let resolved = url.join(&String::from_utf16_lossy(&raw_image)).ok().and_then(|u| page_url(u.as_str()).ok());
        if let Some(resolved) = resolved {
            let resolved_host = resolved.host_str().unwrap_or_default();
            if resolved.scheme() == "https" && resolved_host == host && is_ip(resolved_host) == 0 {
                image = resolved.as_str().to_owned();
            }
        }
    }
    json!({
        "title": trimmed(&title, 180),
        "description": trimmed(&description, 300),
        "host": host,
        "url": url.as_str(),
        "image": image,
    })
}

#[cfg(test)]
mod tests;
