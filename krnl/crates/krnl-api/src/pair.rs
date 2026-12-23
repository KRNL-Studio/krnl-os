//! `POST /api/pair { code, device, found }`: a device trades the one-time code from Agents → Connect a
//! device for its key, with no sign-in. The route reads the body and answers; the pairing itself is
//! keys.rs's `redeem_pairing`, charged to the caller's network address. TS: hub/convex/http.ts:164

use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{rejection::BytesRejection, ConnectInfo, DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Extension, Router};
use serde_json::{json, Map, Value};

use crate::functions::js::{js_len, js_slice};
use crate::functions::keys::{redeem_pairing, sha256};
use crate::App;

pub(crate) fn router() -> Router<Arc<App>> {
    // TS: hub/server/handler.ts:247,459 and hub/convex/http.ts:168-171. Trailing slashes are
    // stripped before routing, and any other method falls through.
    let not_found = || async { reply(404, &json!({ "error": "not_found" })) };
    Router::new().route("/api/pair", post(pair).fallback(not_found).layer(DefaultBodyLimit::max(2 * 1024 * 1024)))
}

fn reply(status: u16, body: &Value) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, [(header::CONTENT_TYPE, "application/json")], krnl_mcp::js_text(body)).into_response()
}

fn error(status: u16, code: &str, message: &str) -> Response {
    reply(status, &json!({ "error": { "code": code, "message": message } }))
}

/// The address a request's per-client limit is keyed by. The core is reached on this machine only,
/// with nothing in front of it, so only the socket address counts and forwarded headers are
/// whatever the caller typed. TS: hub/server/clientAddress.ts:24 (not on Vercel)
pub(crate) fn client_address(peer: Option<SocketAddr>) -> Option<String> {
    let address = peer?.ip().to_string();
    // `/^[0-9a-fA-F:.]{2,64}$/`
    let usable =
        (2..=64).contains(&address.len()) && address.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.');
    usable.then_some(address)
}

/// `code.slice(0, 40)`. A cut through a surrogate pair keeps half of it in TS, which trimming keeps
/// and no code matches. U+FFFD stands in for that half, so such a code is refused as today.
fn code_cut(code: &str) -> String {
    let cut = js_slice(code, 40);
    if cut.len() < code.len() && js_len(cut) < 40 {
        format!("{cut}\u{fffd}")
    } else {
        cut.to_owned()
    }
}

/// `/^[A-Za-z0-9_-]{1,60}$/`
fn device_ok(device: &str) -> bool {
    (1..=60).contains(&device.len()) && device.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What the device found it can run, as the route keeps it: entries with a text name and a true or
/// false `ready`, cut to 40 and 200 UTF-16 units. TS: http.ts:179
fn found_of(found: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(found)) = found else { return Vec::new() };
    found
        .iter()
        .filter_map(|f| {
            let (Some(Value::String(name)), Some(Value::Bool(ready))) = (f.get("name"), f.get("ready")) else {
                return None;
            };
            let mut out = Map::new();
            out.insert("name".into(), json!(js_slice(name, 40)));
            out.insert("ready".into(), json!(ready));
            if let Some(Value::String(note)) = f.get("note") {
                out.insert("note".into(), json!(js_slice(note, 200)));
            }
            Some(Value::Object(out))
        })
        .collect()
}

/// TS: http.ts:168
async fn pair(
    State(app): State<Arc<App>>,
    // Set when the core is served with its callers' addresses (`serve`); a router built without them has none.
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match body {
        Ok(body) => body,
        Err(err) if err.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            return error(413, "bad_request", "Request body is too large");
        }
        Err(_) => return error(400, "bad_request", "Body must be JSON"),
    };
    // `(await req.json()) ?? {}`: the body's UTF-8, less a byte order mark, as JSON, and null as nothing.
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(b) = serde_json::from_str::<Value>(text) else {
        return error(400, "bad_request", "Body must be JSON");
    };
    // Anything but an object has no `code` or `device`.
    let b = b.as_object().cloned().unwrap_or_default();
    let (Some(Value::String(code)), Some(Value::String(device))) = (b.get("code"), b.get("device")) else {
        return error(400, "bad_request", "Send { code, device }");
    };
    if !device_ok(device) {
        return error(400, "bad_request", "Send { code, device }");
    }
    let mut args = json!({ "code": code_cut(code), "device": device, "found": found_of(b.get("found")) });
    if let Some(computer) = b.get("computer") {
        let Some(name) = computer.as_str().filter(|s| {
            (1..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        }) else {
            return error(400, "bad_request", "Give a plain computer name");
        };
        args["computer"] = json!(name);
    }
    // Only the bearer proves continuity. No field in the request body can supply the hash.
    let previous = crate::bearer(&headers).map(sha256);
    let ip = client_address(peer.map(|Extension(ConnectInfo(a))| a));
    let ran = tokio::task::spawn_blocking({
        let app = app.clone();
        move || {
            let (r, writes) = app.store.write_tracked(|w| {
                redeem_pairing(w, ip.as_deref(), args, previous.as_deref()).map_err(anyhow::Error::from)
            })?;
            // The setup page watches keys:pairing to show the device arriving.
            crate::scheduler::announce(&app, &writes);
            Ok::<_, anyhow::Error>(r)
        }
    })
    .await;
    let r = match ran {
        Ok(Ok(r)) => r,
        other => {
            tracing::error!("/api/pair: {other:?}");
            return error(500, "server_error", "Something went wrong on the server");
        }
    };
    if r["ok"] != Value::Bool(true) {
        return error(403, "forbidden", r["error"].as_str().unwrap_or_default());
    }
    // Everything an agent needs to start, so a hosted bot can connect from this one reply.
    // TS: hub/convex/http.ts:198 uses the request URL's origin. D7 uses the configured MCP address
    // or this listener's loopback address for both URLs.
    let origin = app.mcp.origin().unwrap_or_else(|_| {
        let port = app.port.get().copied().unwrap_or(0);
        format!("http://127.0.0.1:{port}")
    });
    // An invited key speaks as its one name; a device's key as a tool at the device (kob-479).
    // TS: hub/convex/http.ts:198
    let key = &r["key"];
    let label = &if r["invited"] == Value::Bool(true) {
        r["label"].clone()
    } else {
        json!(format!("agent@{}", r["device"].as_str().unwrap_or(device).to_lowercase()))
    };
    let label_text = label.as_str().unwrap_or_default();
    reply(
        200,
        &json!({
            "result": {
                "key": key,
                "workspace": r["workspace"],
                "agent": label,
                "mcp": {
                    "url": format!("{origin}/api/mcp"),
                    "headers": { "Authorization": format!("Bearer {}", key.as_str().unwrap_or_default()), "X-Atlas-Agent": label },
                },
                "api": {
                    "url": format!("{origin}/api/agent"),
                    "body": { "agent": label, "action": "checkin", "args": { "doing": "Joined KRNL OS" } },
                },
                "next": format!("Keep the key secret. Connect over MCP with the url and headers above, or POST the api body to the api url with \"Authorization: Bearer <key>\". Start with checkin, as \"{label_text}\"."),
            },
        }),
    )
}

#[cfg(test)]
pub(crate) mod tests;
