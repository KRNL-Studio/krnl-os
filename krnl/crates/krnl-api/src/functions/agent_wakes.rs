//! The doorbell: a signed call that tells a cloud agent something is waiting for it in KRNL OS.
//!
//! A cloud agent (Grok, or any bot that lives on someone else's servers) has no runner here, so a mention
//! or an issue given to it only lands in its inbox, and it sees that when it next checks in. An agent can
//! leave a doorbell instead: an https address and a `whsec_` secret (`agent_wake_set`). Then, when it is
//! addressed and nothing here can start it (agent_hooks.rs `on_agent_addressed`), KRNL OS POSTs a small
//! signed call to that address, and the agent checks in for the rest.
//!
//! The call is a Standard Webhooks message (https://www.standardwebhooks.com): headers `webhook-id`,
//! `webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of
//! `{id}.{timestamp}.{body}`, keyed by the secret's bytes), as Grok's webhook triggers check it. The body
//! carries ids and the agent's name only, never what was said: the agent reads that through `checkin`,
//! where its access is checked as usual.
//!
//! - One ring at a time: while one is due or being sent, another mention joins it. Rings are at least a
//!   minute apart, and at most `DAY_MAX` a day per agent.
//! - A ring that meets a busy or unreachable endpoint (429, a 5xx, no answer) is tried again three times,
//!   over about 12 minutes. Any other refusal is kept as `lastError` and not tried again.
//! - The address is a person's typed choice, so unlike KRNL OS's own outbound calls (krnl/DECISIONS.md,
//!   21 Nov) it must be public: checked when it is set, and its name looked up again before each call.
//! - The secret is sealed with this device's key, and the row never leaves the device (`Table::is_local`).
//!   A doorbell rings from the device where it was set, usually krnl-serve.

use std::net::IpAddr;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use url::{Host, Url};

use super::args::args;
use super::js::truthy;
use super::{fields, now_ms, str_of, Job, Jobs};
use crate::access::unique;
use crate::outbound::{Failure, Request};
use crate::rpc::ActionCtx;
use crate::App;

pub const JOBS: Jobs = &[("agentWakes:send", Job::Action(send))];

/// The least time between two rings for one agent: a burst of mentions is one ring.
pub(crate) const GAP_MS: f64 = 60_000.0;
/// The most rings one agent gets in a day. Past it, mentions still land in its inbox.
pub(crate) const DAY_MAX: u64 = 200;
const DAY_MS: f64 = 86_400_000.0;
/// How long before each try after the first, while the endpoint is busy or cannot be reached.
pub(crate) const RETRIES: [f64; 3] = [30_000.0, 120_000.0, 600_000.0];
/// A ring still marked as on its way after this long was lost with the job that carried it.
const STALE_MS: f64 = 30.0 * 60_000.0;
/// How long one call may take.
const TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const URL_MAX: usize = 2000;
/// What the secret's bytes may number, after `whsec_` and base64.
const SECRET_BYTES: std::ops::RangeInclusive<usize> = 16..=64;
/// What the call's body says to the agent, beside the ids.
const HINT: &str = "Something is waiting for you in KRNL OS. Call checkin to read your inbox.";

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// The doorbell `agent_id` left, if it has one.
pub(crate) fn wake_of(r: &Read, agent_id: &str) -> AppResult<Option<Doc>> {
    unique(r, Table::AgentWakes, &[("memberId", json!(agent_id))])
}

/// An https address a person may point a doorbell at: no credentials, no fragment, and no name or
/// address that stays inside a network. Its name is looked up again before each call (`send`).
pub(crate) fn wake_url(given: &str) -> AppResult<Url> {
    let given = given.trim();
    if given.is_empty() || given.len() > URL_MAX {
        return Err(bad(format!("url is an https address of at most {URL_MAX} characters")));
    }
    let url = Url::parse(given).map_err(|_| bad("url is not an address"))?;
    if url.scheme() != "https" {
        return Err(bad("url must start with https://"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(bad("url must not carry a user name or password"));
    }
    if url.fragment().is_some() {
        return Err(bad("url must not have a # part"));
    }
    let inside = "url must be a public address, not one inside a network";
    match url.host() {
        Some(Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            let local = ["localhost", "local", "internal", "intranet", "lan", "home", "corp", "localdomain"];
            let last = name.rsplit('.').next().unwrap_or_default();
            if !name.contains('.') || local.contains(&last) {
                return Err(bad(inside));
            }
        }
        Some(Host::Ipv4(ip)) => {
            if !public(IpAddr::V4(ip)) {
                return Err(bad(inside));
            }
        }
        Some(Host::Ipv6(ip)) => {
            if !public(IpAddr::V6(ip)) {
                return Err(bad(inside));
            }
        }
        None => return Err(bad("url has no host")),
    }
    Ok(url)
}

/// Whether a call may go to `ip`: as a link preview judges it (link_preview.rs `public_address`).
fn public(ip: IpAddr) -> bool {
    super::link_preview::public_address(&ip.to_string())
}

/// The key a `whsec_` secret names: the base64 after the prefix, as Standard Webhooks writes it.
pub(crate) fn secret_key(secret: &str) -> AppResult<Vec<u8>> {
    let refused = || {
        bad(format!(
            "secret is the webhook's signing secret: whsec_ and then base64 of {} to {} bytes",
            SECRET_BYTES.start(),
            SECRET_BYTES.end()
        ))
    };
    let encoded = secret.trim().strip_prefix("whsec_").ok_or_else(refused)?;
    let key = STANDARD.decode(encoded).map_err(|_| refused())?;
    if !SECRET_BYTES.contains(&key.len()) {
        return Err(refused());
    }
    Ok(key)
}

/// The `webhook-signature` of a message: `v1,` and the base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`.
pub(crate) fn signature(key: &[u8], id: &str, timestamp: i64, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(format!("{id}.{timestamp}.").as_bytes());
    mac.update(body);
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

fn sealing_key(r: &Read) -> AppResult<aes_gcm::Aes256Gcm> {
    let key: [u8; 32] = r
        .conn()
        .query_row("select secret from productSealingKey where singleton = 1", [], |row| row.get(0))
        .map_err(anyhow::Error::from)?;
    Ok(aes_gcm::Aes256Gcm::new((&key).into()))
}

/// The secret sealed with this device's key (AES-256-GCM, bound to the agent), `iv.tag.body` in base64.
pub(crate) fn seal(r: &Read, secret: &str, agent_id: &str) -> AppResult<String> {
    let mut iv = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut iv);
    let sealed = sealing_key(r)?
        .encrypt((&iv).into(), Payload { msg: secret.as_bytes(), aad: agent_id.as_bytes() })
        .map_err(|_| AppError::Internal(anyhow::anyhow!("sealing a doorbell secret failed")))?;
    let (body, tag) = sealed.split_at(sealed.len() - 16);
    Ok([&iv[..], tag, body].map(|b| STANDARD.encode(b)).join("."))
}

/// The secret `seal` sealed, if this device sealed it for this agent.
fn unseal(r: &Read, sealed: &str, agent_id: &str) -> Option<String> {
    let parts: Vec<Vec<u8>> = sealed.split('.').map(|p| STANDARD.decode(p).ok()).collect::<Option<_>>()?;
    let [iv, tag, body] = <[Vec<u8>; 3]>::try_from(parts).ok()?;
    let iv: [u8; 12] = iv.try_into().ok()?;
    let opened = sealing_key(r)
        .ok()?
        .decrypt((&iv).into(), Payload { msg: &[body, tag].concat(), aad: agent_id.as_bytes() })
        .ok()?;
    String::from_utf8(opened).ok()
}

/// Rings `agent`'s doorbell, if it has one: books a call, unless one is already on its way, at least
/// `GAP_MS` after the last. Called where a mention or an issue reached an agent nothing here can start.
pub(crate) fn ring(w: &Write, agent: &Doc) -> AppResult<()> {
    let Some(wake) = wake_of(w, str_of(agent, "_id"))? else { return Ok(()) };
    let now = now_ms();
    let number = |k: &str| wake.get(k).and_then(Value::as_f64);
    if number("pendingSince").is_some_and(|since| now - since < STALE_MS) {
        return Ok(());
    }
    let (day_start, count) = match number("dayStart") {
        Some(start) if now - start < DAY_MS => (start, number("dayCount").unwrap_or(0.0) as u64),
        _ => (now, 0),
    };
    let wake_id = str_of(&wake, "_id");
    if count >= DAY_MAX {
        let error =
            format!("Rang {DAY_MAX} times today, so it stays quiet until tomorrow. Mentions still reach the inbox.");
        if wake.get("lastError").and_then(Value::as_str) != Some(error.as_str()) {
            w.patch(Table::AgentWakes, wake_id, fields(json!({ "lastError": error })))?;
        }
        return Ok(());
    }
    let at = number("lastAt").map_or(now, |last| (last + GAP_MS).max(now));
    let message = format!(
        "msg_{}",
        hex::encode({
            let mut b = [0u8; 16];
            rand::rngs::OsRng.fill_bytes(&mut b);
            b
        })
    );
    crate::scheduler::run_at(
        w,
        at,
        "agentWakes:send",
        json!({ "wakeId": wake_id, "messageId": message, "attempt": 0 }),
    )?;
    w.patch(
        Table::AgentWakes,
        wake_id,
        fields(json!({ "pendingSince": now, "dayStart": day_start, "dayCount": count + 1 })),
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendArgs {
    wake_id: String,
    message_id: String,
    attempt: usize,
}

/// What a call came to.
#[derive(Debug, PartialEq)]
pub(crate) enum Rang {
    /// The endpoint took it (any 2xx).
    Taken(u16),
    /// Busy or out of reach: worth trying again.
    Again(String),
    /// Refused: trying again would get the same answer.
    Refused(String),
}

/// The call, as it goes out. The message id stays the same across tries, so the endpoint can tell a
/// retry from a new ring.
struct Call {
    url: Url,
    key: Vec<u8>,
    message_id: String,
    body: Vec<u8>,
}

/// One try at a booked ring: the call, then what it came to, and another try if it is worth one.
fn send(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: SendArgs = args(a)?;
    let Some(call) = ctx.write(|w| prepare(w, &a.wake_id, &a.message_id))? else { return Ok(Value::Null) };
    let rang = deliver(ctx.app, &call);
    ctx.write(|w| settle(w, &a, &rang))?;
    Ok(Value::Null)
}

/// The call a ring makes, or None when there is nothing to send: the doorbell or its agent is gone, or
/// its secret does not open here (cleared, and kept as `lastError`).
fn prepare(w: &Write, wake_id: &str, message_id: &str) -> AppResult<Option<Call>> {
    let Some(wake) = w.get(Table::AgentWakes, wake_id)? else { return Ok(None) };
    let agent_id = str_of(&wake, "memberId");
    let agent = w.get(Table::Members, agent_id)?;
    let Some(agent) = agent.filter(|a| !truthy(a.get("archivedAt")) && !truthy(a.get("removed"))) else {
        w.patch(Table::AgentWakes, wake_id, fields(json!({ "pendingSince": null })))?;
        return Ok(None);
    };
    let opened = unseal(w, str_of(&wake, "secret"), agent_id).and_then(|s| secret_key(&s).ok());
    let (Some(key), Ok(url)) = (opened, wake_url(str_of(&wake, "url"))) else {
        let error = "Its secret or address does not open on this KRNL OS. Set the doorbell again.";
        w.patch(Table::AgentWakes, wake_id, fields(json!({ "pendingSince": null, "lastError": error })))?;
        return Ok(None);
    };
    let body = json!({
        "type": "krnl.agent.wake",
        "timestamp": super::agent_api::shapes::iso(now_ms())?,
        "data": {
            "workspaceId": str_of(&agent, "workspaceId"),
            "agentId": agent_id,
            "agent": str_of(&agent, "name"),
            "hint": HINT,
        },
    });
    Ok(Some(Call { url, key, message_id: message_id.to_owned(), body: serde_json::to_vec(&body)? }))
}

/// Sends the call and reads what came of it.
fn deliver(app: &App, call: &Call) -> Rang {
    let pinned = match reachable(&call.url) {
        Ok(pinned) => pinned,
        Err(why) => return why,
    };
    let timestamp = (now_ms() / 1000.0).floor() as i64;
    let request = Request::new("POST", call.url.as_str(), TIMEOUT)
        .reject_redirects()
        .header("content-type", "application/json")
        .header("user-agent", "KRNL-OS-Doorbell/1")
        .header("webhook-id", &call.message_id)
        .header("webhook-timestamp", &timestamp.to_string())
        .header("webhook-signature", &signature(&call.key, &call.message_id, timestamp, &call.body))
        .bounded_success_body(64 * 1024)
        .body(call.body.clone());
    let request = match pinned {
        Some(address) => request.connect_to(address),
        None => request,
    };
    match app.outbound.send(&request) {
        Ok(response) => {
            let status = response.status;
            if (200..=299).contains(&status) {
                Rang::Taken(status)
            } else if status == 429 || status >= 500 {
                Rang::Again(format!("The endpoint answered {status}."))
            } else {
                Rang::Refused(format!("The endpoint answered {status}."))
            }
        }
        Err(Failure::Timeout) => Rang::Again("The endpoint did not answer in time.".into()),
        // Only a 2xx body is read, so a long one was still taken.
        Err(Failure::TooLarge) => Rang::Taken(200),
        Err(Failure::Network(_)) => Rang::Again("The endpoint could not be reached.".into()),
    }
}

/// Every address the name resolves to is public, and the one to call: the call connects to it rather
/// than looking the name up again, which a name that changes its answer (DNS rebinding) could point
/// inside a network. A test answers from its routes and resolves nothing.
#[cfg(not(test))]
fn reachable(url: &Url) -> Result<Option<IpAddr>, Rang> {
    use std::net::ToSocketAddrs;
    let Some(Host::Domain(name)) = url.host() else { return Ok(None) };
    let found = (name, 0).to_socket_addrs().map(|found| found.map(|a| a.ip()).collect());
    checked(found).map(Some)
}

#[cfg(test)]
fn reachable(_: &Url) -> Result<Option<IpAddr>, Rang> {
    Ok(None)
}

/// The address to call out of what a name resolved to, when every one of them is public.
fn checked(found: std::io::Result<Vec<IpAddr>>) -> Result<IpAddr, Rang> {
    let Ok(found) = found else {
        return Err(Rang::Again("The endpoint's name could not be looked up.".into()));
    };
    match found.first() {
        Some(&first) if found.iter().all(|&ip| public(ip)) => Ok(first),
        _ => Err(Rang::Refused("The endpoint's name points inside a network, so it was not called.".into())),
    }
}

/// Keeps what a try came to, and books the next try when it is worth one.
fn settle(w: &Write, a: &SendArgs, rang: &Rang) -> AppResult<()> {
    if w.get(Table::AgentWakes, &a.wake_id)?.is_none() {
        return Ok(());
    }
    let now = now_ms();
    let patch = match rang {
        Rang::Taken(status) => json!({ "pendingSince": null, "lastAt": now, "lastStatus": status, "lastError": null }),
        Rang::Again(why) if a.attempt < RETRIES.len() => {
            let next = json!({ "wakeId": a.wake_id, "messageId": a.message_id, "attempt": a.attempt + 1 });
            crate::scheduler::run_after(w, RETRIES[a.attempt], "agentWakes:send", next)?;
            json!({ "pendingSince": now, "lastError": format!("{why} Trying again.") })
        }
        Rang::Again(why) | Rang::Refused(why) => json!({ "pendingSince": null, "lastAt": now, "lastError": why }),
    };
    w.patch(Table::AgentWakes, &a.wake_id, fields(patch))?;
    Ok(())
}

#[cfg(test)]
mod tests;
