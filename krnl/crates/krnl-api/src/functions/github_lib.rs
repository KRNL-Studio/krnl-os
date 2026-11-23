//! lib/github.ts: talking to GitHub as the KRNL OS GitHub App (docs/github.md), and reading what
//! GitHub sends. Nothing here keeps a token. The App's settings come through `Outbound::env` and
//! every request goes through `Outbound::send`, so with nothing configured (the desktop today)
//! `github_config` is `None` and every caller answers as today's backend does when GitHub is not
//! set up (D1).
//!
//! Four of the TS patterns use lookarounds, which the `regex` crate has not, and the rest sit beside
//! them, so all are matched by hand here: JavaScript's `\w`, `\b` and `\d` without the `u` flag are
//! ASCII, its `\s` is Unicode white space, and its `i` flag folds ASCII letters only. Each matcher
//! says why backtracking finds nothing it misses.

use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use krnl_core::AppError;
use ring::rand::SystemRandom;
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde::ser::{Serialize, SerializeStruct, Serializer};
use serde_json::{json, Value};
use sha2::Sha256;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::PrivateKeyDer;

use super::js::{date_parse, js_len, js_number, js_number_text, js_slice, truthy};
use super::now_ms;
use super::project_keys::KEY_MAX;
use url::Url;

use crate::outbound::{Failure, Outbound, Request, Response};

#[cfg(test)]
mod tests;

// TS: lib/github.ts:6
pub const GITHUB_API: &str = "https://api.github.com";
/// `AbortSignal.timeout(10_000)` on every request to GitHub.
const TIMEOUT: Duration = Duration::from_secs(10);

/// The App's settings. No `Debug`: four of them are secrets.
// TS: lib/github.ts:8-15
#[derive(Clone, PartialEq, Eq)]
pub struct GitHubConfig {
    pub app_id: String,
    pub slug: String,
    pub private_key: String,
    pub webhook_secret: String,
    pub client_id: String,
    pub client_secret: String,
}

/// The App's settings, or `None` until all of them are set (then GitHub shows as not configured).
// TS: lib/github.ts:17-29
pub fn github_config(out: &Outbound) -> Option<GitHubConfig> {
    let var = |name: &str| out.env(name).unwrap_or_default();
    let c = GitHubConfig {
        app_id: var("GITHUB_APP_ID"),
        slug: var("GITHUB_APP_SLUG"),
        // Vercel and .env files often keep a PEM on one line with literal \n.
        private_key: var("GITHUB_APP_PRIVATE_KEY").replace("\\n", "\n"),
        webhook_secret: var("GITHUB_WEBHOOK_SECRET"),
        client_id: var("GITHUB_APP_CLIENT_ID"),
        client_secret: var("GITHUB_APP_CLIENT_SECRET"),
    };
    let all = [&c.app_id, &c.slug, &c.private_key, &c.webhook_secret, &c.client_id, &c.client_secret];
    all.iter().all(|v| !v.is_empty()).then_some(c)
}

/// The native shell uses Device Flow even when a parent process has hosted settings.
pub(super) fn hosted_config(app: &crate::App) -> Option<GitHubConfig> {
    if app.github_desktop {
        return None;
    }
    github_config(&app.outbound)
}

/// HMAC-SHA256 of `data` under `secret`, ready to finish or to check a tag against.
// TS: lib/github.ts:31
fn hmac(secret: &[u8], data: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes a key of any length");
    mac.update(data);
    mac
}

/// Whether `header` (X-Hub-Signature-256) is GitHub's signature of exactly this body.
// TS: lib/github.ts:33-40
pub fn verify_signature(secret: &str, body: &str, header: Option<&str>) -> bool {
    // /^sha256=([0-9a-f]{64})$/: lower-case hex only, and nothing after it.
    let Some(hex) = header.unwrap_or("").strip_prefix("sha256=") else { return false };
    if hex.len() != 64 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return false;
    }
    let got = hex::decode(hex).expect("64 hex digits");
    // The same length, then timingSafeEqual.
    hmac(secret.as_bytes(), body.as_bytes()).verify_slice(&got).is_ok()
}

/// A short-lived, signed note of who started connecting: workspace, member and project ids, and
/// when it ends (ms).
// TS: lib/github.ts:42
#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub w: String,
    pub m: String,
    pub p: String,
    pub exp: f64,
    pub nonce: Option<String>,
}

// TS: lib/github.ts:44
fn state_key(secret: &str) -> String {
    hex::encode(hmac(secret.as_bytes(), b"atlas-github-state").finalize().into_bytes())
}

/// A short-lived, signed note of who started connecting, carried through GitHub's install page.
// TS: lib/github.ts:46-50
pub fn sign_state(secret: &str, s: &State) -> String {
    // JSON.stringify(s), keys in the order the TS object has them.
    let nonce = s.nonce.as_ref().map_or_else(String::new, |n| format!(r#","nonce":{}"#, json!(n)));
    let text =
        format!(r#"{{"w":{},"m":{},"p":{},"exp":{}{nonce}}}"#, json!(s.w), json!(s.m), json!(s.p), js_number(s.exp));
    let body = URL_SAFE_NO_PAD.encode(text);
    let mac = hmac(state_key(secret).as_bytes(), body.as_bytes()).finalize().into_bytes();
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac))
}

/// The state `sign_state` wrote, if this is one, under this secret, and it has not ended.
// TS: lib/github.ts:52-64
pub fn read_state(secret: &str, raw: Option<&str>, now: f64) -> Option<State> {
    // `const [body, mac] = raw.split('.')`: a third part is never looked at.
    let mut parts = raw.unwrap_or("").split('.');
    let (body, mac) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    if body.is_empty() || mac.is_empty() {
        return None;
    }
    let got = node_base64(mac);
    if hmac(state_key(secret).as_bytes(), body.as_bytes()).verify_slice(&got).is_err() {
        return None;
    }
    // JSON.parse throws (caught: null) on what is not JSON; reading `.exp` of null throws too.
    let s: Value = serde_json::from_str(&String::from_utf8_lossy(&node_base64(body))).ok()?;
    let exp = s.get("exp").and_then(Value::as_f64)?;
    if !(exp > now && truthy(s.get("w")) && truthy(s.get("m")) && truthy(s.get("p"))) {
        return None;
    }
    // TS hands back any truthy w, m and p. A body with the right MAC is one sign_state wrote, so they
    // are strings; anything else needs the webhook secret.
    let text = |k: &str| s.get(k).and_then(Value::as_str).map(str::to_owned);
    Some(State { w: text("w")?, m: text("m")?, p: text("p")?, exp, nonce: text("nonce") })
}

// TS: hub/convex/lib/github.ts:67-80 (browserProof, verifySetupCookie)
fn browser_proof(secret: &str, state: &str, session: &str) -> Hmac<Sha256> {
    hmac(secret.as_bytes(), format!("krnl-github-browser:{session}:{state}").as_bytes())
}

pub(super) fn setup_cookie_value(secret: &str, state: &str, session: &str) -> String {
    hex::encode(browser_proof(secret, state, session).finalize().into_bytes())
}

pub(super) fn verify_setup_cookie(secret: &str, state: &str, session: &str, cookie: &str) -> bool {
    cookie.len() == 64
        && cookie.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && browser_proof(secret, state, session).verify_slice(&hex::decode(cookie).expect("checked hex")).is_ok()
}

/// `Buffer.from(text, 'base64url')`, as Node decodes it (its fallback decoder, `base64_decode` in
/// src/base64-inl.h, which agrees with the strict one wherever the strict one succeeds): each
/// UTF-16 unit read as its low byte, either alphabet, any other byte skipped, and decoding stopped at
/// the first "=". Left-over bits make no byte.
fn node_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let (mut bits, mut held) = (0u32, 0u32);
    for unit in text.encode_utf16() {
        let six = match unit as u8 {
            c @ b'A'..=b'Z' => c - b'A',
            c @ b'a'..=b'z' => c - b'a' + 26,
            c @ b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(six);
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push((bits >> held) as u8);
            bits &= (1 << held) - 1;
        }
    }
    out
}

// TS: lib/github.ts:67
const KEYS_MAX: usize = 20;
/// The most of each text the key patterns read: `.slice(0, 20_000)`.
const READ_MAX: usize = 20_000;

/// An issue key a text names: the project's key, upper case, and the issue's number.
#[derive(Clone, Debug, PartialEq)]
pub struct IssueKey {
    pub key: String,
    pub number: f64,
}

/// JavaScript's `\w` without the `u` flag.
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// JavaScript's `\s`: its WhiteSpace and LineTerminator characters.
fn space(c: char) -> bool {
    let zs = matches!(c, ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}');
    zs || matches!(c, '\t'..='\r' | '\u{2028}' | '\u{2029}' | '\u{feff}')
}

/// How many word characters run from `at`, when `\b` holds before the first of them: the length of
/// a whole word starting there. `\bclose[sd]?\b` and the like match exactly such a run.
fn word_at(s: &[char], at: usize) -> Option<usize> {
    if at > 0 && word(s[at - 1]) {
        return None;
    }
    let run = s[at..].iter().take_while(|&&c| word(c)).count();
    (run > 0).then_some(run)
}

fn lower(s: &[char]) -> String {
    s.iter().collect::<String>().to_ascii_lowercase()
}

/// KEY at `at`: `(?<![A-Za-z0-9])[A-Za-z0-9]{1,KEY_MAX}-\d{1,7}(?![0-9])` (lib/github.ts:66 and :83),
/// as where its dash is and where it ends. Backtracking finds nothing more: a shorter run of letters
/// is followed by a letter rather than the dash, and a shorter run of digits by a digit.
fn key_at(s: &[char], at: usize) -> Option<(usize, usize)> {
    if at > 0 && s[at - 1].is_ascii_alphanumeric() {
        return None;
    }
    let letters = s[at..].iter().take_while(|c| c.is_ascii_alphanumeric()).count();
    let dash = at + letters;
    if !(1..=KEY_MAX).contains(&letters) || s.get(dash) != Some(&'-') {
        return None;
    }
    let digits = s[dash + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
    (1..=7).contains(&digits).then_some((dash, dash + 1 + digits))
}

/// The first `READ_MAX` UTF-16 units of a text, as characters. Where the cut halves a surrogate
/// pair, JavaScript keeps the first half, which no pattern here matches: U+FFFD stands in for it.
fn read(text: Option<&str>) -> Vec<char> {
    let text = text.unwrap_or("");
    let kept = js_slice(text, READ_MAX);
    let mut s: Vec<char> = kept.chars().collect();
    if text[kept.len()..].chars().next().is_some_and(|c| c.len_utf16() == 2) && js_len(kept) + 1 == READ_MAX {
        s.push('\u{fffd}');
    }
    s
}

/// Issue keys named in branch names, titles, bodies or commit messages: `ATL-12`, or `atl-12` in a branch.
// TS: lib/github.ts:69-81
pub fn issue_keys(texts: &[Option<&str>]) -> Vec<IssueKey> {
    // A Map keyed `${key}-${number}`: a key seen again keeps its first place.
    let mut out: Vec<IssueKey> = Vec::new();
    for text in texts {
        let s = read(*text);
        // matchAll: a match tried at every place, the next one after where the last ended.
        let mut at = 0;
        while at < s.len() {
            let Some((dash, end)) = key_at(&s, at) else {
                at += 1;
                continue;
            };
            let key = s[at..dash].iter().collect::<String>().to_ascii_uppercase();
            let number: f64 = s[dash + 1..end].iter().collect::<String>().parse().expect("1 to 7 digits");
            if number > 0.0 && !out.iter().any(|k| k.key == key && k.number == number) {
                out.push(IssueKey { key, number });
            }
            if out.len() >= KEYS_MAX {
                return out;
            }
            at = end;
        }
    }
    out
}

/// A key's text as one name for its issue: "atl-07" names the same issue as "ATL-7", as in issueKeys.
// TS: lib/github.ts:88-92
fn normal(key: &[char]) -> String {
    let dash = key.iter().position(|&c| c == '-').expect("a key has a dash");
    let number: u32 = key[dash + 1..].iter().collect::<String>().parse().expect("1 to 7 digits");
    format!("{}-{number}", key[..dash].iter().collect::<String>().to_ascii_uppercase())
}

/// LEADING at the start of `rest`, `^[\s[(]*(KEY)[\])]*(?:\s*(?:,|&|\+|/|\band\b))?` with the `i`
/// flag (lib/github.ts:84-85): the key's span and where the match ends. Keys at the start of a title,
/// before any other word: "LAU-3: …", "LAU-3 LAU-4 …", "[LAU-3] …", "LAU-3 and LAU-4 …". KEY's
/// look-behind sees only `rest`, so it always holds here. Backtracking finds nothing more: what the
/// greedy runs give back is never a key's first character or a separator.
fn leading(rest: &[char]) -> Option<((usize, usize), usize)> {
    let start = rest.iter().take_while(|&&c| space(c) || c == '[' || c == '(').count();
    let (_, key_end) = key_at(rest, start)?;
    let mut end = key_end + rest[key_end..].iter().take_while(|&&c| c == ']' || c == ')').count();
    let sep = end + rest[end..].iter().take_while(|&&c| space(c)).count();
    match rest.get(sep) {
        Some(',' | '&' | '+' | '/') => end = sep + 1,
        Some(_) if word_at(rest, sep) == Some(3) && lower(&rest[sep..sep + 3]) == "and" => end = sep + 3,
        _ => {}
    }
    Some(((start, key_end), end))
}

/// `:?\s+(KEY)` from `at`, the tail of CLOSING and PARTIAL: the key's start and where it ends.
fn key_after(s: &[char], at: usize) -> Option<(usize, usize)> {
    let at = if s.get(at) == Some(&':') { at + 1 } else { at };
    let gap = s[at..].iter().take_while(|&&c| space(c)).count();
    if gap == 0 {
        return None;
    }
    let (_, end) = key_at(s, at + gap)?;
    Some((at + gap, end))
}

/// CLOSING at `at`: `\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(KEY)`, `gi` (lib/github.ts:86).
fn closing_at(s: &[char], at: usize) -> Option<(usize, usize)> {
    let run = word_at(s, at)?;
    let said = lower(&s[at..at + run]);
    let closes = ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved"];
    if !closes.contains(&said.as_str()) {
        return None;
    }
    key_after(s, at + run)
}

/// PARTIAL at `at`: `\b(?:part\s+of|refs?)\b:?\s+(KEY)`, `gi` (lib/github.ts:87).
fn partial_at(s: &[char], at: usize) -> Option<(usize, usize)> {
    let run = word_at(s, at)?;
    let said = lower(&s[at..at + run]);
    if said == "ref" || said == "refs" {
        return key_after(s, at + run);
    }
    // "part" is followed by white space, so it is a whole word too.
    if said != "part" {
        return None;
    }
    let gap = s[at + run..].iter().take_while(|&&c| space(c)).count();
    let of = at + run + gap;
    if gap == 0 || word_at(s, of) != Some(2) || lower(&s[of..of + 2]) != "of" {
        return None;
    }
    key_after(s, of + 2)
}

/// A pattern tried at one place: the span of the key it found, which ends the match.
type Matcher = fn(&[char], usize) -> Option<(usize, usize)>;

/// Every match of a global pattern in `s` (`matchAll`), as the spans of their keys.
fn scan(s: &[char], matcher: Matcher) -> Vec<(usize, usize)> {
    let (mut found, mut at) = (Vec::new(), 0);
    while at < s.len() {
        match matcher(s, at) {
            Some((key, end)) => {
                found.push((key, end));
                at = end;
            }
            None => at += 1,
        }
    }
    found
}

/// A Set's `add`: a key already there keeps its place.
fn add(set: &mut Vec<String>, key: String) {
    if !set.contains(&key) {
        set.push(key);
    }
}

/// The keys a pull request says it finishes (KOB-70): in its branch name, at the start of its title, or
/// after "closes", "fixes" or "resolves" in its title or body. "Part of LAU-3" or "Refs LAU-3" anywhere
/// says it does not, even with the key in the branch. Any other mention only links the issue.
// TS: lib/github.ts:94-102
pub fn finished_keys(branch: Option<&str>, title: Option<&str>, body: Option<&str>) -> Vec<String> {
    let PullKeys { finishes, part_of } = pull_keys(branch, title, body);
    finishes.into_iter().filter(|k| !part_of.contains(k)).collect()
}

/// What `pullKeys` gives: two Sets, in the order their keys were added.
#[derive(Clone, Debug, PartialEq)]
pub struct PullKeys {
    pub finishes: Vec<String>,
    pub part_of: Vec<String>,
}

/// The keys a pull request says it finishes, and those it says it is only part of, before one rules out the other.
/// Two keys can name one issue once it has moved (KOB-52), so github.ts compares the issues they find.
// TS: lib/github.ts:104-117
pub fn pull_keys(branch: Option<&str>, title: Option<&str>, body: Option<&str>) -> PullKeys {
    let mut finishes = Vec::new();
    for k in issue_keys(&[branch]) {
        add(&mut finishes, format!("{}-{}", k.key, js_number_text(k.number)));
    }
    let title_chars: Vec<char> = title.unwrap_or("").chars().collect();
    let mut rest = &title_chars[..];
    while let Some(((start, end), matched)) = leading(rest) {
        add(&mut finishes, normal(&rest[start..end]));
        rest = &rest[matched..];
    }
    let said: Vec<char> = [read(title), read(body)].join(&'\n');
    for (start, end) in scan(&said, closing_at) {
        add(&mut finishes, normal(&said[start..end]));
    }
    let mut part_of = Vec::new();
    for (start, end) in scan(&said, partial_at) {
        add(&mut part_of, normal(&said[start..end]));
    }
    PullKeys { finishes, part_of }
}

/// Whether an issue's description has a "Done when" list (a line starting "Done when", as text, bold or a
/// heading). Merging a pull request does not prove such a list is met, so it sends the issue to In review
/// (KOB-71).
// TS: lib/github.ts:119-126
pub fn has_done_when(description: Option<&str>) -> bool {
    // /^[ \t>]*(?:#{1,6}[ \t]+|[*_]{1,2})?done when(?![A-Za-z0-9])/im: `^` after each line terminator.
    description.unwrap_or("").split(['\n', '\r', '\u{2028}', '\u{2029}']).any(done_when_line)
}

/// One line of `has_done_when`. `[ \t>]*` takes all it can: what it would give back is never `#`,
/// `*`, `_` or "d". Then a heading of one to six `#` and its spaces, or one or two `*` or `_`, or
/// neither, before the words.
fn done_when_line(line: &str) -> bool {
    let says = |s: &str| {
        s.get(..9).is_some_and(|w| w.eq_ignore_ascii_case("done when"))
            && !s[9..].starts_with(|c: char| c.is_ascii_alphanumeric())
    };
    let rest = line.trim_start_matches([' ', '\t', '>']);
    let hashes = rest.len() - rest.trim_start_matches('#').len();
    let heading = &rest[hashes..];
    let words = heading.trim_start_matches([' ', '\t']);
    if (1..=6).contains(&hashes) && words.len() < heading.len() && says(words) {
        return true;
    }
    let marks = rest.bytes().take_while(|b| matches!(b, b'*' | b'_')).count().min(2);
    (marks > 0 && says(&rest[marks..])) || says(rest)
}

/// The key `appJwt` signs with: `createPrivateKey(pem)` for an RSA key, PKCS#1 ("RSA PRIVATE KEY",
/// as GitHub hands it out) or PKCS#8 ("PRIVATE KEY").
fn private_key(pem: &str) -> Result<RsaKeyPair, GhError> {
    let bad = |why: &str| GhError::Thrown(format!("The GitHub App's private key cannot be used: {why}"));
    let key = match PrivateKeyDer::from_pem_slice(pem.as_bytes()).map_err(|_| bad("it is not a key in PEM"))? {
        PrivateKeyDer::Pkcs1(der) => RsaKeyPair::from_der(der.secret_pkcs1_der()),
        PrivateKeyDer::Pkcs8(der) => RsaKeyPair::from_pkcs8(der.secret_pkcs8_der()),
        _ => return Err(bad("it is not an RSA key")),
    };
    key.map_err(|e| bad(&e.to_string()))
}

/// The App's own JWT (RS256, ten minutes at most), for asking GitHub for installation tokens.
// TS: lib/github.ts:128-135
pub fn app_jwt(c: &GitHubConfig, now: f64) -> Result<String, GhError> {
    let enc = |text: &str| URL_SAFE_NO_PAD.encode(text);
    let iat = (now / 1000.0).floor() - 60.0; // GitHub's clock may be behind
    let claims =
        format!(r#"{{"iat":{},"exp":{},"iss":{}}}"#, js_number_text(iat), js_number_text(iat + 540.0), json!(c.app_id));
    let head = format!("{}.{}", enc(r#"{"alg":"RS256","typ":"JWT"}"#), enc(&claims));
    let key = private_key(&c.private_key)?;
    let mut sig = vec![0; key.public().modulus_len()];
    key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), head.as_bytes(), &mut sig)
        .map_err(|_| GhError::Thrown("The GitHub App's private key could not sign".into()))?;
    Ok(format!("{head}.{}", URL_SAFE_NO_PAD.encode(sig)))
}

/// What a call to GitHub throws instead of answering.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GhError {
    /// `GitHubError` (lib/github.ts:137-144): GitHub answered, and not with success.
    GitHub {
        status: u16,
        message: String,
    },
    /// Any other Error: fetch rejected (no answer, the timeout), an answer that is not JSON, a key
    /// that cannot sign. The text is for the log.
    Thrown(String),
    Interrupted,
}

impl std::fmt::Display for GhError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GhError::GitHub { message, .. } | GhError::Thrown(message) => f.write_str(message),
            GhError::Interrupted => f.write_str(super::github_connection::INTERRUPTED),
        }
    }
}

/// Exchange interruptions are actionable. Other errors keep the existing server-error response.
impl From<GhError> for AppError {
    fn from(e: GhError) -> AppError {
        match e {
            GhError::Interrupted => {
                AppError::app("github_connection_interrupted", super::github_connection::INTERRUPTED)
            }
            _ => AppError::Internal(anyhow::anyhow!(e.to_string())),
        }
    }
}

/// `init` of `gh`: the method (GET when `None`), and a body sent as JSON when it is truthy.
#[derive(Clone, Copy, Default)]
pub struct Init<'a> {
    pub method: Option<&'a str>,
    pub body: Option<&'a Value>,
}

/// The most redirects one request follows: the Fetch standard's 20.
const REDIRECTS_MAX: usize = 20;
/// The headers that describe a body, dropped with it (Fetch standard, request-body-header name).
const BODY_HEADERS: [&str; 5] =
    ["content-encoding", "content-language", "content-location", "content-type", "content-length"];
/// The headers a request to another origin no longer carries (undici's httpRedirectFetch).
const CREDENTIAL_HEADERS: [&str; 4] = ["authorization", "proxy-authorization", "cookie", "host"];

/// `fetch(url, init)` as the TS calls it, with `redirect: 'follow'`, its default (Fetch standard,
/// HTTP-redirect fetch, as undici does it). GitHub answers 301 for a repository that was renamed or
/// moved. A redirect without a `location` is the answer itself. Each `location` is read against the
/// URL it answered. Fetch fails after 20 redirects or when the destination has credentials or a
/// scheme other than HTTP(S). The outbound client only sends HTTPS. A 303, or a 301 or 302 to a
/// POST, asks again with GET and no body; a redirect to another origin drops `authorization`.
/// The one timeout covers every hop, as `AbortSignal.timeout` does.
fn fetch(out: &Outbound, mut request: Request) -> Result<Response, Failure> {
    let deadline = Instant::now() + request.timeout;
    let mut redirects = 0;
    loop {
        request.timeout = deadline.saturating_duration_since(Instant::now());
        if request.timeout.is_zero() {
            return Err(Failure::Timeout);
        }
        let res = out.send(&request)?;
        let Some(location) = res.is_redirect().then(|| res.header("location")).flatten() else { return Ok(res) };
        let from = Url::parse(&request.url).map_err(|e| Failure::Network(e.to_string()))?;
        let to = from
            .join(&location)
            .map_err(|e| Failure::Network(format!("invalid {0} redirect location: {e}", res.status)))?;
        if !matches!(to.scheme(), "http" | "https") {
            return Err(Failure::Network(format!("unsupported scheme in {} redirect location", res.status)));
        }
        if redirects == REDIRECTS_MAX {
            return Err(Failure::Network("redirect count exceeded".into()));
        }
        // TS: lib/github.ts:148,180. The default CORS mode refuses credentials in Location.
        if !to.username().is_empty() || !to.password().unwrap_or_default().is_empty() {
            return Err(Failure::Network(format!("credentials in {} redirect location", res.status)));
        }
        redirects += 1;
        let post = request.method == "POST";
        if (matches!(res.status, 301 | 302) && post)
            || (res.status == 303 && !matches!(request.method.as_str(), "GET" | "HEAD"))
        {
            request.method = "GET".into();
            request.body = None;
            request.headers.retain(|(name, _)| !BODY_HEADERS.iter().any(|h| name.eq_ignore_ascii_case(h)));
        }
        if from.origin() != to.origin() {
            request.headers.retain(|(name, _)| !CREDENTIAL_HEADERS.iter().any(|h| name.eq_ignore_ascii_case(h)));
        }
        request.url = to.into();
    }
}

/// One call to GitHub's REST API.
// TS: lib/github.ts:146-168
pub fn gh(out: &Outbound, path: &str, auth: &str, init: Init) -> Result<Value, GhError> {
    let url = if path.starts_with("https://") { path.to_owned() } else { format!("{GITHUB_API}{path}") };
    let mut request = Request::new(init.method.unwrap_or("GET"), &url, TIMEOUT)
        .header("accept", "application/vnd.github+json")
        .header("authorization", auth)
        .header("user-agent", "KRNL-OS")
        .header("x-github-api-version", "2022-11-28");
    if let Some(body) = init.body.filter(|b| truthy(Some(b))) {
        request = request.header("content-type", "application/json").body(body.to_string());
    }
    let route = Url::parse(&url).ok();
    let path = route.as_ref().map_or("<invalid route>", Url::path);
    let res = fetch(out, request).map_err(|e| GhError::Thrown(format!("GitHub request to {path}: {e}")))?;
    if !res.ok() {
        // TS adds the body to its internal exception. The caller sees the same Server Error,
        // but the core logs this exception, so keep only the status and route.
        return Err(GhError::GitHub { status: res.status, message: format!("GitHub said {} to {path}", res.status) });
    }
    // `res.json()` throws a SyntaxError on what is not JSON.
    res.json().ok_or_else(|| GhError::Thrown(format!("GitHub's answer to {path} is not JSON")))
}

/// A ten-minute token to act as one installation. Asked for each time, never kept.
// TS: lib/github.ts:170-176
pub fn installation_token(out: &Outbound, c: &GitHubConfig, installation_id: f64) -> Result<String, GhError> {
    let path = format!("/app/installations/{}/access_tokens", js_number_text(installation_id));
    let auth = format!("Bearer {}", app_jwt(c, now_ms())?);
    let r = match gh(out, &path, &auth, Init { method: Some("POST"), body: None }) {
        Err(e @ GhError::GitHub { status: 400..=499, .. }) => return Err(e),
        Err(_) => return Err(GhError::Interrupted),
        Ok(reply) => reply,
    };
    let token = r.get("token").and_then(Value::as_str).filter(|token| !token.is_empty()).ok_or(GhError::Interrupted)?;
    Ok(format!("Bearer {token}"))
}

/// Trades the code GitHub gives back after installing for a token that speaks as that person.
// TS: lib/github.ts:178-189
pub fn user_token(out: &Outbound, c: &GitHubConfig, code: &str) -> Result<String, GhError> {
    let body = json!({ "client_id": c.client_id, "client_secret": c.client_secret, "code": code });
    let request = Request::new("POST", "https://github.com/login/oauth/access_token", TIMEOUT)
        .header("accept", "application/json")
        .header("content-type", "application/json")
        .header("user-agent", "KRNL-OS")
        .body(body.to_string());
    let res = fetch(out, request).map_err(|_| GhError::Interrupted)?;
    if res.status >= 500 {
        return Err(GhError::Interrupted);
    }
    let refused = || GhError::GitHub { status: res.status, message: "GitHub did not accept the sign-in code".into() };
    if !res.ok() {
        return Err(refused());
    }
    let r = res.json().ok_or(GhError::Interrupted)?;
    if r.get("error").and_then(Value::as_str).is_some() {
        return Err(refused());
    }
    let token =
        r.get("access_token").and_then(Value::as_str).filter(|token| !token.is_empty()).ok_or(GhError::Interrupted)?;
    Ok(format!("Bearer {token}"))
}

/* Webhook payloads are large. `digest` keeps only what KRNL OS uses, so what handles a delivery
gets a small, known shape. Events KRNL OS does not use come back `None`. */

/// TS: hub/convex/lib/github.ts:257. A UTF-16 slice may end with an unpaired high surrogate.
/// Keep it separate from the Rust string so an unused field can still be ignored by ingest.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WebhookText {
    prefix: String,
    high_surrogate: Option<u16>,
}

const UNPAIRED_SURROGATE: &str = "$githubUnpairedSurrogate";

impl WebhookText {
    pub(super) fn slice(s: &str, max: usize) -> Self {
        let prefix = js_slice(s, max);
        let high_surrogate = (prefix.len() < s.len() && js_len(prefix) < max)
            .then(|| s[prefix.len()..].encode_utf16().next().expect("slice left a high surrogate"));
        Self { prefix: prefix.to_owned(), high_surrogate }
    }

    pub(super) fn as_str(&self) -> &str {
        &self.prefix
    }

    pub(super) fn is_empty(&self) -> bool {
        self.prefix.is_empty() && self.high_surrogate.is_none()
    }
}

#[cfg(test)]
impl From<&str> for WebhookText {
    fn from(s: &str) -> Self {
        Self { prefix: s.to_owned(), high_surrogate: None }
    }
}

impl Serialize for WebhookText {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(high) = self.high_surrogate else { return serializer.serialize_str(&self.prefix) };
        // This intermediate value is rejected at the document write.
        let mut split = serializer.serialize_struct("WebhookText", 1)?;
        split.serialize_field(UNPAIRED_SURROGATE, &(&self.prefix, high))?;
        split.end()
    }
}

pub(super) fn split_prefix(value: &Value) -> Option<&str> {
    value.get(UNPAIRED_SURROGATE)?.get(0)?.as_str()
}

// TS: lib/github.ts:202
#[derive(Clone, Debug, PartialEq)]
pub struct RepoRef {
    pub id: f64,
    pub full_name: WebhookText,
    pub default_branch: Option<WebhookText>,
    pub private: Option<bool>,
}

// TS: lib/github.ts:205-251
#[derive(Clone, Debug, PartialEq)]
pub enum Digest {
    Pull(Pull),
    Push(Push),
    Release(Release),
    Checks(CheckSuite),
    /// `action` is "deleted", "suspend" or "unsuspend".
    Installation {
        installation_id: f64,
        action: &'static str,
    },
    Repos {
        installation_id: f64,
        removed: Vec<f64>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pull {
    pub installation_id: f64,
    pub repo: RepoRef,
    pub action: String,
    pub number: f64,
    pub title: WebhookText,
    pub body: WebhookText,
    pub url: WebhookText,
    pub author: Option<WebhookText>,
    pub branch: WebhookText,
    pub head_sha: WebhookText,
    /// "open", "draft", "closed" or "merged".
    pub state: &'static str,
    pub merged_at: Option<f64>,
    /// The commit the merge left on the base branch: the squash, the merge commit, or the last rebased commit.
    pub merge_sha: Option<WebhookText>,
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Commit {
    pub sha: WebhookText,
    pub message: WebhookText,
    pub url: WebhookText,
    pub author: Option<WebhookText>,
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Push {
    pub installation_id: f64,
    pub repo: RepoRef,
    pub branch: Option<WebhookText>,
    pub after: Option<WebhookText>,
    pub commits: Vec<Commit>,
    /// Commits the push had beyond the ones kept here.
    pub dropped: Option<usize>,
    /// GitHub sent as many commits as it ever puts in one push, so there may have been more that it never counted.
    pub capped: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Release {
    pub installation_id: f64,
    pub repo: RepoRef,
    /// "published", "edited" or "deleted".
    pub action: &'static str,
    pub id: f64,
    /// Previous body and name sent for an edit, when the provider has them.
    pub previous: [Option<WebhookText>; 2],
    pub tag: WebhookText,
    pub name: WebhookText,
    pub notes: WebhookText,
    pub url: WebhookText,
    pub author: Option<WebhookText>,
    pub prerelease: bool,
    pub published_at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CheckSuite {
    pub installation_id: f64,
    pub repo: RepoRef,
    pub head_sha: WebhookText,
    /// "pending", "success" or "failure".
    pub checks: &'static str,
    pub pulls: Vec<f64>,
}

/// The most commits GitHub puts in one push delivery.
// TS: lib/github.ts:253-254
const GITHUB_PUSH_MAX: usize = 2048;

/// `x.name` of a payload: nothing when `x` is nothing, or has no such field.
fn of<'v>(x: Option<&'v Value>, name: &str) -> Option<&'v Value> {
    x.and_then(|x| x.get(name))
}

// TS: lib/github.ts:257
fn text(x: Option<&Value>, max: usize) -> WebhookText {
    x.and_then(Value::as_str).map_or_else(WebhookText::default, |s| WebhookText::slice(s, max))
}

// TS: lib/github.ts:258
fn num(x: Option<&Value>) -> f64 {
    x.and_then(Value::as_f64).filter(|n| n.is_finite()).unwrap_or(0.0)
}

// TS: lib/github.ts:259-262
fn time(x: Option<&Value>, now: f64) -> f64 {
    let t = x.and_then(Value::as_str).map_or(f64::NAN, date_parse);
    if t.is_finite() {
        t
    } else {
        now
    }
}

// TS: lib/github.ts:263
fn login(u: Option<&Value>) -> Option<WebhookText> {
    Some(text(of(u, "login"), 100)).filter(|s| !s.is_empty())
}

// TS: lib/github.ts:265-273
fn repo_of(r: Option<&Value>) -> Option<RepoRef> {
    if !truthy(r) || num(of(r, "id")) == 0.0 || text(of(r, "full_name"), 500).is_empty() {
        return None;
    }
    Some(RepoRef {
        id: num(of(r, "id")),
        full_name: text(of(r, "full_name"), 200),
        default_branch: of(r, "default_branch").and_then(Value::as_str).map(|b| WebhookText::slice(b, 200)),
        private: of(r, "private").and_then(Value::as_bool),
    })
}

// TS: lib/github.ts:275
const FAILED: [&str; 5] = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];

/// What KRNL OS keeps of one webhook delivery, or `None` for one it does not use. `now` stands in
/// for a time GitHub left out or wrote unreadably (`Date.now()`).
// TS: lib/github.ts:277-367
pub fn digest(event: &str, p: &Value, now: f64) -> Option<Digest> {
    let p = Some(p);
    let installation_id = num(of(of(p, "installation"), "id"));
    if installation_id == 0.0 {
        return None;
    }
    let action = of(p, "action").and_then(Value::as_str);
    if event == "installation" {
        let action = match action? {
            "deleted" => "deleted",
            "suspend" => "suspend",
            "unsuspend" => "unsuspend",
            _ => return None,
        };
        return Some(Digest::Installation { installation_id, action });
    }
    if event == "installation_repositories" {
        let all = of(p, "repositories_removed").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let removed: Vec<f64> = all.iter().map(|r| num(of(Some(r), "id"))).filter(|&id| id != 0.0).collect();
        return (!removed.is_empty())
            .then(|| Digest::Repos { installation_id, removed: removed.into_iter().take(500).collect() });
    }
    let repo = repo_of(of(p, "repository"))?;
    if event == "pull_request" {
        let pr = of(p, "pull_request");
        if !truthy(pr) || num(of(pr, "number")) == 0.0 {
            return None;
        }
        let merged = of(pr, "merged") == Some(&Value::Bool(true));
        let head = of(pr, "head");
        let state = if merged {
            "merged"
        } else if of(pr, "state").and_then(Value::as_str) == Some("closed") {
            "closed"
        } else if truthy(of(pr, "draft")) {
            "draft"
        } else {
            "open"
        };
        let merge_sha = text(of(pr, "merge_commit_sha"), 64);
        return Some(Digest::Pull(Pull {
            installation_id,
            repo,
            action: text(of(p, "action"), 40).prefix,
            number: num(of(pr, "number")),
            title: text(of(pr, "title"), 300),
            body: text(of(pr, "body"), 20_000),
            url: text(of(pr, "html_url"), 500),
            author: login(of(pr, "user")),
            branch: text(of(head, "ref"), 250),
            head_sha: text(of(head, "sha"), 64),
            state,
            merged_at: merged.then(|| time(of(pr, "merged_at"), now)),
            merge_sha: (merged && !merge_sha.is_empty()).then_some(merge_sha),
            at: time(of(pr, "updated_at"), now),
        }));
    }
    if event == "push" {
        let mut reference = text(of(p, "ref"), 300);
        // Tags are releases' business.
        let branch = reference.prefix.strip_prefix("refs/heads/")?;
        reference.prefix = branch.to_owned();
        let all = of(p, "commits").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let commits: Vec<Commit> = all
            .iter()
            .take(100)
            .map(|c| {
                let c = Some(c);
                let author = of(c, "author");
                let named = |field: &str| Some(text(of(author, field), 100)).filter(|s| !s.is_empty());
                Commit {
                    sha: text(of(c, "id"), 64),
                    message: text(of(c, "message"), 5_000),
                    url: text(of(c, "url"), 500),
                    author: named("username").or_else(|| named("name")),
                    at: time(of(c, "timestamp"), now),
                }
            })
            .collect();
        // Counted before the commits without a sha are left out.
        let kept = commits.len();
        let after = text(of(p, "after"), 64);
        return Some(Digest::Push(Push {
            installation_id,
            repo,
            branch: Some(reference),
            after: (!after.is_empty()).then_some(after),
            commits: commits.into_iter().filter(|c| !c.sha.is_empty()).collect(),
            dropped: (all.len() > kept).then(|| all.len() - kept),
            capped: all.len() >= GITHUB_PUSH_MAX,
        }));
    }
    if event == "release" {
        let r = of(p, "release");
        let action = match action {
            Some("published") => "published",
            Some("edited") => "edited",
            Some("deleted") => "deleted",
            _ => return None,
        };
        if !truthy(r) || num(of(r, "id")) == 0.0 || truthy(of(r, "draft")) {
            return None;
        }
        let tag = text(of(r, "tag_name"), 200);
        let name = text(of(r, "name"), 300);
        let changes = of(p, "changes");
        let previous = [("body", 50_000), ("name", 300)].map(|(field, limit)| {
            let value = of(of(changes, field), "from").filter(|value| value.is_string());
            value.map(|value| text(Some(value), limit))
        });
        return Some(Digest::Release(Release {
            installation_id,
            repo,
            action,
            id: num(of(r, "id")),
            previous,
            name: if name.is_empty() { tag.clone() } else { name },
            tag,
            notes: text(of(r, "body"), 50_000),
            url: text(of(r, "html_url"), 500),
            author: login(of(r, "author")),
            prerelease: of(r, "prerelease") == Some(&Value::Bool(true)),
            published_at: time(of(r, "published_at"), now),
        }));
    }
    if event == "check_suite" {
        let s = of(p, "check_suite");
        if !truthy(s) || text(of(s, "head_sha"), 500).is_empty() {
            return None;
        }
        let c = of(s, "conclusion");
        if c.and_then(Value::as_str) == Some("stale") {
            return None;
        }
        let checks = if of(s, "status").and_then(Value::as_str) != Some("completed") || !truthy(c) {
            "pending"
        } else if c.and_then(Value::as_str).is_some_and(|c| FAILED.contains(&c)) {
            "failure"
        } else {
            "success"
        };
        let all = of(s, "pull_requests").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let pulls = all.iter().map(|x| num(of(Some(x), "number"))).filter(|&n| n != 0.0).take(50).collect();
        return Some(Digest::Checks(CheckSuite {
            installation_id,
            repo,
            head_sha: text(of(s, "head_sha"), 64),
            checks,
            pulls,
        }));
    }
    None
}
