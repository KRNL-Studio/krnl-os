//! What a project's what's true? link needs (TS: hub/convex/lib/whatsTrue.ts): the deployment's settings, the
//! seal, the commands KRNL OS may send with a product's token, and what each docs tool passes on.
//!
//! Native seals credentials with a profile-local key and stores them outside the replicated link.

use std::borrow::Cow;
use std::io::Read;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::{GeneralPurpose, NO_PAD, STANDARD};
use base64::Engine;
use hmac::{Hmac, Mac};
use krnl_core::{AppError, AppResult};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Read as StoreRead, Write};
use serde_json::{Map, Value};
use sha2::Sha256;

use crate::functions::js::{js_len, js_slice, js_trim};
use crate::functions::str_of;
use crate::outbound::{Failure, Request, Response, ResponseFailure, MAX_BODY};
use crate::App;

/// TS: lib/whatsTrue.ts:13. The what's true? KRNL OS is built to work with. It needs no configuration to be
/// approved.
pub(crate) const DEFAULT_WHATS_TRUE_ORIGIN: &str = "https://true.krnl.studio";
/// TS: lib/whatsTrue.ts:19. How long a signed event stays good.
const EVENT_WINDOW_SECONDS: f64 = 300.0;

/// TS: lib/whatsTrue.ts:17 WHATS_TRUE_TOKEN, `/^wt_[0-9a-f]{64}$/`.
pub(crate) fn is_product_token(token: &str) -> bool {
    token.strip_prefix("wt_").is_some_and(|hex| hex.len() == 64 && hex.bytes().all(is_lower_hex))
}

fn is_lower_hex(b: u8) -> bool {
    matches!(b, b'0'..=b'9' | b'a'..=b'f')
}

/// TS: lib/provision.ts:31 SLUG, `/^[a-z0-9][a-z0-9-]{1,70}$/`: what a product's address may be.
pub(crate) fn is_slug(slug: &str) -> bool {
    let b = slug.as_bytes();
    (2..=71).contains(&b.len())
        && matches!(b[0], b'a'..=b'z' | b'0'..=b'9')
        && b[1..].iter().all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// `encodeURIComponent`: every UTF-8 byte but the unreserved ones, as %XX.
pub(crate) fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// TS: lib/whatsTrue.ts:21-31 verifyEvent. Whether an event is what's true?'s and recent:
/// `sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">` with any of the shared secrets (a rotation has two), and
/// a timestamp within the window either way.
pub(crate) fn verify_event(
    secrets: &[String],
    timestamp: Option<&str>,
    signature: Option<&str>,
    body: &str,
    now_ms: f64,
) -> bool {
    let hex =
        signature.unwrap_or_default().strip_prefix("sha256=").filter(|h| h.len() == 64 && h.bytes().all(is_lower_hex));
    let timestamp = timestamp.filter(|t| (1..=12).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit()));
    let (Some(hex), Some(timestamp)) = (hex, timestamp) else { return false };
    let seconds: f64 = timestamp.parse().expect("twelve digits at most");
    if (now_ms / 1000.0 - seconds).abs() > EVENT_WINDOW_SECONDS {
        return false;
    }
    let got = hex::decode(hex).expect("checked as hex");
    secrets.iter().any(|secret| {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
        mac.update(format!("{timestamp}.{body}").as_bytes());
        mac.verify_slice(&got).is_ok()
    })
}

/// TS: lib/whatsTrue.ts:36-47. The commands KRNL OS sends with a product's token: reads, and the guard run on
/// text before it is written. Approving, answering and dismissing are a person's, in what's true? only, and no
/// token can reach them there either.
const PERMITTED: [&str; 9] = [
    "workspace.get",
    "docs.list",
    "docs.get",
    "docs.check",
    "docs.report",
    "facts.list",
    "facts.usage",
    "stale.list",
    "stale.get",
];
pub(crate) fn permitted(command: &str) -> bool {
    PERMITTED.contains(&command)
}

/// TS: lib/whatsTrue.ts:51-57 approvedOrigins. Every what's true? origin the server may call: the built-in one,
/// then any `WHATS_TRUE_ORIGINS` adds (comma separated) for self-hosted ones. Adding never takes the built-in
/// one away.
pub(crate) fn approved_origins(extra: Option<&str>) -> Vec<String> {
    let added = extra.unwrap_or_default().split(',').map(js_trim).filter(|s| !s.is_empty());
    std::iter::once(DEFAULT_WHATS_TRUE_ORIGIN)
        .chain(added.filter(|o| *o != DEFAULT_WHATS_TRUE_ORIGIN))
        .map(str::to_owned)
        .collect()
}

/// TS: lib/whatsTrue.ts:98-120 DOCS_MESSAGES, the ones the desktop can say. Each says what to do next.
pub(crate) mod messages {
    pub(crate) const ORIGIN: &str =
        "Use an approved what's true? HTTPS origin. This address is not on the list this KRNL OS allows.";
    pub(crate) const TOKEN_REJECTED: &str =
        "what's true? did not accept this token. Check it was copied in full and has not been revoked.";
    pub(crate) const TOKEN_OTHER_PRODUCT: &str =
        "This token is for a different product. Make a token for the product you want to link.";
    pub(crate) const UNREACHABLE: &str = "Could not reach what's true?. Check the service is running, then try again.";
    pub(crate) const TIMED_OUT: &str = "what's true? did not answer in time. Try again in a moment.";
    pub(crate) const NOT_WHATS_TRUE: &str = "The address answered, but not like what's true? does. Check the address.";
    pub(crate) const NOT_CONFIGURED: &str =
        "Enable docs is not set up on this KRNL OS. Link a self-hosted what's true? with a token instead.";
    pub(crate) const NOT_OWNER: &str =
        "You do not own that what's true? workspace, so you cannot enable docs in it. Choose a workspace you own.";
    pub(crate) const NOT_ACCEPTED: &str =
        "what's true? did not accept this request from KRNL OS. Nothing was saved. This is a setup problem, so tell an admin.";
    pub(crate) const NOT_SET_UP: &str =
        "This what's true? is not set up to enable docs from KRNL OS. Link it with a token instead, or tell an admin.";
    pub(crate) const PRODUCT_GONE: &str = "That product could not be found. Reload the list and choose another.";
    pub(crate) const PRODUCT_TAKEN: &str =
        "That product is already linked to another KRNL OS project. Choose another, or make a new one.";
    pub(crate) const ADDRESS_TAKEN: &str = "That address is taken. Choose another.";
    pub(crate) const INVALID: &str =
        "what's true? did not accept those details. Check the name and address, then try again.";
    pub(crate) const LIMIT: &str =
        "That what's true? workspace is at a limit for products or tokens. Remove one there, then try again.";
    pub(crate) const UNAVAILABLE: &str =
        "what's true? is not available right now. Nothing was saved. Try again in a moment.";
    pub(crate) const GARBLED: &str =
        "what's true? answered in a way KRNL OS does not understand. Nothing was saved. Tell an admin if it keeps happening.";
    pub(crate) const NOT_REVOKED: &str =
        "Docs are unlinked, but the token could not be revoked. Open what's true?, go to the product's tokens and revoke it there.";
}

/// TS: lib/provision.ts:149 ProvisionError: why a provisioning call gave no answer to use. `detail` is what the
/// service said in its own words, read by `describe` and never shown. Only provisioning makes one, and it is
/// off on the desktop (D4).
#[cfg_attr(not(test), allow(dead_code, reason = "provisioning is off on the desktop (D4)"))]
pub(crate) enum ProvisionError {
    Down,
    Timeout,
    Garbled,
    Refused { status: u16, code: String, detail: String },
}

/// TS: lib/provision.ts:145 Command.
#[cfg_attr(not(test), allow(dead_code, reason = "provisioning is off on the desktop (D4)"))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Command {
    ProductsList,
    ProductEnable,
    TokenRevoke,
}

/// TS: lib/whatsTrue.ts:122-137 describe. What to tell a person about a failed provisioning call, in KRNL OS's
/// words. Never what what's true? said.
#[cfg_attr(not(test), allow(dead_code, reason = "provisioning is off on the desktop (D4)"))]
pub(crate) fn describe(e: &ProvisionError, command: Command) -> AppError {
    let say = AppError::app;
    let (status, code, detail) = match e {
        ProvisionError::Down => return say("service_unreachable", messages::UNAVAILABLE),
        ProvisionError::Timeout => return say("service_unreachable", messages::TIMED_OUT),
        ProvisionError::Garbled => return say("service_unreachable", messages::GARBLED),
        ProvisionError::Refused { status, code, detail } => (*status, code.as_str(), detail.as_str()),
    };
    if status == 401 {
        return say("provision_rejected", messages::NOT_ACCEPTED);
    }
    if status == 403 {
        return say("not_owner", messages::NOT_OWNER);
    }
    // `/product/i`: ASCII letters only, as a regular expression without the u flag folds them.
    if status == 404 && command == Command::ProductEnable && detail.to_ascii_lowercase().contains("product") {
        return say("product_gone", messages::PRODUCT_GONE);
    }
    if status == 404 || status == 503 {
        return say("not_set_up", messages::NOT_SET_UP);
    }
    if code == "conflict" {
        return if detail.contains("KRNL OS project") {
            say("product_taken", messages::PRODUCT_TAKEN)
        } else {
            say("address_taken", messages::ADDRESS_TAKEN)
        };
    }
    if code == "invalid_arguments" {
        return say("bad_request", messages::INVALID);
    }
    if code == "limit" {
        return say("limit", messages::LIMIT);
    }
    say("service_error", messages::UNAVAILABLE)
}

/// TS: lib/whatChanged.ts:72-79 isHttpsOrigin, for an origin a URL gave: only an `https:` URL has one that is.
/// TS: lib/whatsTrue.ts:139-150 serviceOrigin. A self-hosted what's true? address someone typed, if this KRNL OS
/// may call it (`approved`, from `approved_origins`). No redirects are followed.
pub(crate) fn service_origin(input: &str, approved: &[String]) -> AppResult<String> {
    let refused = || AppError::app("origin_not_approved", messages::ORIGIN);
    let url = url::Url::parse(input).map_err(|_| refused())?;
    // `url.search` and `url.hash` are empty for a bare `?` or `#`, as WHATWG URL reads them.
    let origin = url.origin().ascii_serialization();
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || url.path() != "/"
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || !approved.contains(&origin)
    {
        return Err(refused());
    }
    Ok(origin)
}

/* ---- the seal ---- */

#[cfg(test)]
thread_local! {
    /// The key a test seals with, as whatsTrue.test.ts sets WHATS_TRUE_ENCRYPTION_KEY.
    static TEST_KEY: std::cell::Cell<Option<[u8; 32]>> = const { std::cell::Cell::new(None) };
}

/// A sealing key for the test that holds it, on its own thread, taken away when it is dropped.
#[cfg(test)]
pub(crate) struct TestKey;

#[cfg(test)]
impl TestKey {
    pub(crate) fn set() -> TestKey {
        TEST_KEY.with(|k| k.set(Some(rand::random())));
        TestKey
    }
}

#[cfg(test)]
impl Drop for TestKey {
    fn drop(&mut self) {
        TEST_KEY.with(|k| k.set(None));
    }
}

/// TS: lib/whatsTrue.ts:154 canSeal. Enrolled profiles can configure a device credential.
pub(super) fn can_seal(app: &App, r: &StoreRead, workspace: &str, link: Option<&Doc>) -> AppResult<bool> {
    if legacy_key(app).is_some() || crate::functions::doc_content::shared_workspace(r, workspace)? {
        return Ok(true);
    }
    link.map_or(Ok(false), |link| is_configured(app, r, link))
}

pub(super) fn no_sealing_key() -> AppError {
    AppError::app("not_configured", "what's true? encryption is not configured on this KRNL OS")
}

/// TS: lib/whatsTrue.ts:160-167 seal. The token, sealed to one project: a copy moved to another project does
/// not open. `iv.tag.body`, each in base64.
fn seal_with(key: [u8; 32], token: &str, binding: &str) -> AppResult<String> {
    let iv: [u8; 12] = rand::random();
    let sealed = Aes256Gcm::new(&key.into())
        .encrypt(&iv.into(), Payload { msg: token.as_bytes(), aad: binding.as_bytes() })
        .map_err(|_| AppError::Internal(anyhow::anyhow!("sealing a what's true? token failed")))?;
    let (body, tag) = sealed.split_at(sealed.len() - 16);
    Ok([&iv[..], tag, body].map(|b| STANDARD.encode(b)).join("."))
}

#[cfg(test)]
pub(super) fn seal_legacy_fixture(key: [u8; 32], token: &str, project: &str) -> AppResult<String> {
    seal_with(key, token, project)
}

/// TS: lib/whatsTrue.ts:168-174 unseal. The decoder reads the seal, then the decipher authenticates
/// it to this project and key.
fn unseal_with(key: [u8; 32], value: &str, binding: &str) -> AppResult<String> {
    let broken = || AppError::Internal(anyhow::anyhow!("a sealed what's true? token does not open"));
    let mut parts = value.split('.').map(decode_node_base64);
    let mut next = || parts.next().ok_or_else(broken)?.map_err(|_| broken());
    let (iv, tag, body) = (next()?, next()?, next()?);
    let iv: [u8; 12] = iv.as_slice().try_into().map_err(|_| broken())?;
    if tag.len() != 16 {
        return Err(broken());
    }
    let opened = Aes256Gcm::new(&key.into())
        .decrypt(&iv.into(), Payload { msg: &[body.as_slice(), tag.as_slice()].concat(), aad: binding.as_bytes() })
        .map_err(|_| broken())?;
    Ok(String::from_utf8_lossy(&opened).into_owned())
}

// TS: lib/whatsTrue.ts:169. Buffer reads the low byte of each UTF-16 unit, accepts either alphabet,
// skips other characters until the first '=', and drops any sextet left over on its own.
pub(crate) fn decode_node_base64(part: &str) -> Result<Vec<u8>, base64::DecodeError> {
    const DECODER: GeneralPurpose =
        GeneralPurpose::new(&base64::alphabet::STANDARD, NO_PAD.with_decode_allow_trailing_bits(true));
    let mut clean: Vec<u8> = part
        .encode_utf16()
        .map(|unit| unit as u8)
        .take_while(|&b| b != b'=')
        .filter_map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' => Some(b),
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    DECODER.decode(clean)
}

/// The agent authorization path identifies a project link before it dispatches a command.
pub(crate) struct ProjectCredential<'a> {
    workspace: &'a str,
    project: &'a str,
}

pub(crate) fn open<'a>(
    workspace: &'a str,
    _inline_credential: Option<&str>,
    project: &'a str,
) -> AppResult<ProjectCredential<'a>> {
    Ok(ProjectCredential { workspace, project })
}

pub(crate) trait CommandCredential {
    fn resolve(&self, app: &App, origin: &str) -> AppResult<Cow<'_, str>>;
}

impl<T: AsRef<str> + ?Sized> CommandCredential for T {
    fn resolve(&self, _app: &App, _origin: &str) -> AppResult<Cow<'_, str>> {
        Ok(Cow::Borrowed(self.as_ref()))
    }
}

impl CommandCredential for ProjectCredential<'_> {
    fn resolve(&self, app: &App, origin: &str) -> AppResult<Cow<'_, str>> {
        app.store
            .write(|w| {
                let link = super::link_of(w, self.workspace, self.project)?
                    .filter(|link| str_of(link, "workspaceId") == self.workspace && str_of(link, "origin") == origin)
                    .ok_or_else(configure_here)?;
                Ok(Cow::Owned(open_and_upgrade(app, w, &link)?))
            })
            .map_err(crate::rpc::app_error)
    }
}

fn local_key(r: &StoreRead) -> anyhow::Result<[u8; 32]> {
    Ok(r.conn().query_row("select secret from productSealingKey where singleton = 1", [], |row| row.get(0))?)
}

fn binding(link: &Doc) -> String {
    serde_json::json!(["docs", link["_id"], link["projectId"], link["productId"], link["origin"]]).to_string()
}

pub(super) fn save_local(w: &Write, link: &Doc, token: &str, token_id: Option<&str>) -> AppResult<()> {
    let credential = seal_with(local_key(w)?, token, &binding(link))?;
    w.conn()
        .execute(
            "insert into productCredentials values ('docs', ?1, ?2, ?3, ?4, ?5, 0)
         on conflict do update set credential = excluded.credential, tokenId = excluded.tokenId, legacy = 0",
            params![str_of(link, "_id"), str_of(link, "productId"), str_of(link, "origin"), credential, token_id],
        )
        .map_err(anyhow::Error::from)?;
    Ok(())
}

pub(super) fn open_local(app: &App, r: &StoreRead, link: &Doc) -> AppResult<String> {
    Ok(read_credential(app, r, link)?.0)
}

pub(super) fn open_and_upgrade(app: &App, w: &Write, link: &Doc) -> AppResult<String> {
    let (token, legacy, token_id) = read_credential(app, w, link)?;
    if legacy {
        save_local(w, link, &token, token_id.as_deref())?;
    }
    Ok(token)
}

fn read_credential(app: &App, r: &StoreRead, link: &Doc) -> AppResult<(String, bool, Option<String>)> {
    let row: Option<(String, bool, Option<String>)> = r
        .conn()
        .query_row(
            "select credential, legacy, tokenId from productCredentials
         where integration = 'docs' and ownerId = ?1 and productId = ?2 and origin = ?3",
            params![str_of(link, "_id"), str_of(link, "productId"), str_of(link, "origin")],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    let Some((credential, legacy, token_id)) = row else {
        let device = str_of(link, "credentialMode") == "device"
            || crate::functions::doc_content::shared_workspace(r, str_of(link, "workspaceId"))?;
        return Err(if device { configure_here() } else { no_sealing_key() });
    };
    let token = if !legacy {
        unseal_with(local_key(r)?, &credential, &binding(link)).map_err(|_| configure_here())?
    } else if is_product_token(&credential) {
        credential
    } else {
        let key = legacy_key(app).ok_or_else(configure_here)?;
        unseal_with(key, &credential, str_of(link, "projectId")).map_err(|_| configure_here())?
    };
    Ok((token, legacy, token_id))
}

fn legacy_key(app: &App) -> Option<[u8; 32]> {
    #[cfg(test)]
    if let Some(key) = TEST_KEY.with(std::cell::Cell::get) {
        return Some(key);
    }
    let raw = app.outbound.env("WHATS_TRUE_ENCRYPTION_KEY")?;
    decode_node_base64(&raw).ok()?.try_into().ok()
}

pub(super) fn is_configured(app: &App, r: &StoreRead, link: &Doc) -> AppResult<bool> {
    match open_local(app, r, link) {
        Ok(_) => Ok(true),
        Err(AppError::App { code: "not_configured", .. }) => Ok(false),
        Err(error) => Err(error),
    }
}

fn configure_here() -> AppError {
    AppError::app("not_configured", "Configure this what's true? link on this device")
}

/// TS: lib/whatsTrue.ts:176 Answer: what's true?'s own answer to a command. `Ok(None)` is an answer whose
/// `data` was left out (undefined), which `Ok(Some(Value::Null))` is not.
pub(crate) enum Answer {
    Ok(Option<Value>),
    Refused { code: String, message: String },
}
/// TS: lib/whatsTrue.ts:177, in UTF-16 units.
const MAX_ANSWER_CHARS: usize = 4_000_000;

// TS: lib/whatsTrue.ts:197-200. Fetch decodes the content codings before reading the body as text.
fn decode_answer(response: &mut Response) -> Option<()> {
    let Some(encoding) = response.header("content-encoding") else { return Some(()) };
    let codings: Vec<_> = encoding.split(',').map(|coding| js_trim(coding).to_ascii_lowercase()).collect();
    // As undici does, reject more than five codings and read the original bytes if a coding is unknown.
    if codings.len() > 5 {
        return None;
    }
    if codings.iter().any(|coding| !matches!(coding.as_str(), "br" | "gzip" | "x-gzip" | "deflate")) {
        return Some(());
    }
    for (index, coding) in codings.iter().enumerate().rev() {
        let compressed = response.body.as_slice();
        let decoder: Box<dyn Read + '_> = match coding.as_str() {
            "br" => Box::new(brotli_decompressor::Decompressor::new(compressed, 16 * 1024)),
            "gzip" | "x-gzip" => Box::new(flate2::read::MultiGzDecoder::new(compressed)),
            "deflate" if compressed.first().is_some_and(|b| b & 0x0f == 0x08) => {
                Box::new(flate2::read::ZlibDecoder::new(compressed))
            }
            "deflate" => Box::new(flate2::read::DeflateDecoder::new(compressed)),
            _ => unreachable!(),
        };
        // An intermediate result is still compressed. A final UTF-16 unit takes at most three UTF-8
        // bytes, with three extra for the leading BOM that Response::text drops.
        let limit = if index == 0 { MAX_ANSWER_CHARS * 3 + 3 } else { MAX_BODY };
        let mut decoded = Vec::new();
        decoder.take(limit as u64 + 1).read_to_end(&mut decoded).ok()?;
        if decoded.len() > limit {
            return None;
        }
        response.body = decoded;
    }
    Some(())
}

/// TS: lib/whatsTrue.ts:179-210 remote. One command to a linked product, with its token, through what's
/// true?'s own dispatcher (`POST {origin}/api/command`). The answer is what's true?'s, checked for shape: its
/// errors are about the product's docs and are passed on as they are.
pub(crate) fn remote<T: CommandCredential + ?Sized>(
    app: &App,
    origin: &str,
    token: &T,
    command: &str,
    args: Map<String, Value>,
) -> AppResult<Answer> {
    if !permitted(command) {
        return Err(AppError::app("forbidden", "KRNL OS does not send that command to what's true?"));
    }
    // Not in TS, which sends to whatever origin the link row holds. A link row can arrive from another
    // device, so the origin is checked against this device's list at every send, as what changed?'s
    // `remote` does (krnl/DECISIONS.md, "a what's true? link's origin is checked at every send").
    let origin = service_origin(origin, &approved_origins(app.outbound.env("WHATS_TRUE_ORIGINS").as_deref()))?;
    let token = token.resolve(app, &origin)?;
    let unreachable = || AppError::app("service_unreachable", messages::UNREACHABLE);
    let not_whats_true = || AppError::app("service_unreachable", messages::NOT_WHATS_TRUE);
    // `JSON.stringify({ command, args })`, `command` first.
    let body = format!("{{\"command\":{},\"args\":{}}}", Value::from(command), Value::Object(args));
    let request = Request::new("POST", &format!("{origin}/api/command"), Duration::from_secs(25))
        .reject_redirects()
        .header("Content-Type", "application/json")
        .header("Authorization", &format!("Bearer {token}"))
        .header("Accept-Encoding", "br, gzip, deflate")
        .body(body);
    let mut response = match app.outbound.send_with_body_errors(&request) {
        Ok(response) => response,
        Err(ResponseFailure::Request(Failure::Timeout)) => {
            return Err(AppError::app("service_unreachable", messages::TIMED_OUT))
        }
        Err(ResponseFailure::Request(_)) => return Err(unreachable()),
        // TS: hub/convex/lib/whatsTrue.ts:197-205 treats a failed body read as empty text.
        Err(ResponseFailure::Body(_)) => return Err(not_whats_true()),
    };
    decode_answer(&mut response).ok_or_else(not_whats_true)?;
    let raw = response.text();
    let body = if js_len(&raw) <= MAX_ANSWER_CHARS { serde_json::from_str::<Value>(&raw).ok() } else { None };
    let Some(Value::Object(answer)) = body else { return Err(not_whats_true()) };
    let Some(ok) = answer.get("ok").and_then(Value::as_bool) else { return Err(not_whats_true()) };
    if ok {
        return Ok(Answer::Ok(answer.get("data").cloned()));
    }
    let error = answer.get("error");
    let said = |field: &str| error.and_then(|e| e.get(field)).and_then(Value::as_str);
    let code = said("code").map_or("error", |c| js_slice(c, 60)).to_owned();
    let message = said("message").map_or("what's true? refused the request", |m| js_slice(m, 500)).to_owned();
    Ok(Answer::Refused { code, message })
}

/* ---- the secret events are signed with (lib/whatChanged.ts handOffFrom, as whatsTrueHandOff reads it) ---- */

/// TS: lib/whatChanged.ts:81 MIN_SECRET_BYTES.
const MIN_SECRET_BYTES: usize = 32;

// TS: lib/whatChanged.ts:72-79 isHttpsOrigin.
pub(crate) fn is_https_origin(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| url.scheme() == "https" && url.origin().ascii_serialization() == value)
}

/// TS: lib/whatsTrue.ts:61-63 whatsTrueHandOff, through lib/whatChanged.ts:90-103 handOffFrom: the secrets KRNL OS
/// shares with what's true? (comma separated during a rotation), when WHATS_TRUE_ORIGIN and WHATS_TRUE_SECRET
/// can be used, and none when either is unset, the origin is not https or a secret is shorter than 32 bytes.
/// Which of those it was is read only for provisioning's warning, and provisioning is off (D4).
pub(crate) fn whats_true_hand_off(app: &App) -> Option<Vec<String>> {
    let origin = app.outbound.env("WHATS_TRUE_ORIGIN");
    let origin = origin.as_deref().map(js_trim).unwrap_or_default();
    let raw = app.outbound.env("WHATS_TRUE_SECRET").unwrap_or_default();
    let secrets: Vec<String> = raw.split(',').map(js_trim).filter(|s| !s.is_empty()).map(str::to_owned).collect();
    if origin.is_empty() || secrets.is_empty() || !is_https_origin(origin) {
        return None;
    }
    if secrets.iter().any(|s| s.len() < MIN_SECRET_BYTES) {
        return None;
    }
    Some(secrets)
}

/* ---- the tools agents use (public/agent/atlas-tools.mjs) ---- */

/// TS: lib/whatsTrue.ts:217-235 DOCS_TOOLS. Each docs tool, the command it sends with the project's token, and
/// the arguments it passes on. Nothing else in what an agent sends reaches what's true?.
pub(crate) const DOCS_TOOLS: [(&str, &str, &[&str]); 6] = [
    ("docs_list", "docs.list", &["tier", "status"]),
    ("docs_get", "docs.get", &["docId"]),
    ("docs_check", "docs.check", &["text", "tier", "url", "uses"]),
    ("stale_list", "stale.list", &["status", "docId", "pr", "limit"]),
    ("facts_get", "facts.list", &[]),
    ("facts_usage", "facts.usage", &["key"]),
];

/// TS: lib/whatsTrue.ts:215 only. The arguments of `a` a tool takes, those it was given (a null too).
pub(crate) fn only(a: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| a.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
}

/// TS: lib/whatsTrue.ts:228-232, facts_get's answer. One fact by its key, or all of them.
pub(crate) fn facts_answer(data: Value, a: &Map<String, Value>) -> AppResult<Value> {
    let Some(key) = a.get("key").and_then(Value::as_str) else { return Ok(data) };
    let thrown = || AppError::Internal(anyhow::anyhow!("what's true? listed facts that do not read"));
    // `(data?.facts ?? []).find((f) => f.key === key)`: a list that is not one, or a fact that is null, throws.
    let facts = match data.get("facts") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(facts)) => facts.as_slice(),
        Some(_) => return Err(thrown()),
    };
    for fact in facts {
        if fact.is_null() {
            return Err(thrown());
        }
        if fact.get("key").and_then(Value::as_str) == Some(key) {
            return Ok(serde_json::json!({ "fact": fact }));
        }
    }
    Err(AppError::app("not_found", format!("No fact \"{key}\" on the default branch.")))
}

#[cfg(test)]
mod tests;
