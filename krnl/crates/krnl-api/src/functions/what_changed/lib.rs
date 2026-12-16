//! What every what changed? call shares (hub/convex/lib/whatChanged.ts): which commands a role may
//! send, the origins the core may call, a product bound into a command's arguments, a token sealed
//! to its project, and the one request to a linked product (`remote`).

use std::time::Duration;

use aes_gcm::aead::{Aead as _, KeyInit, Payload};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::{AppError, AppResult};
use rand::RngCore;
use serde_json::{Map, Value};
use url::Url;

use crate::functions::js::js_trim;
use crate::outbound::{Failure, Request, ResponseFailure};
use crate::App;

fn fail(code: &'static str, message: &str) -> AppError {
    AppError::app(code, message)
}

// TS: lib/whatChanged.ts:5-24
const READ: [&str; 2] = ["workspace.get", "release.revisions"];
const EDIT: [&str; 8] = [
    "entry.create",
    "entry.update",
    "entry.delete",
    "release.create",
    "release.update",
    "import.preview",
    "import.apply",
    "github.import",
];
const PUBLISH: [&str; 7] = [
    "release.approve",
    "release.publish",
    "release.schedule",
    "release.unschedule",
    "release.correct",
    "delivery.retry",
    "delivery.reconcile",
];

// TS: lib/whatChanged.ts:25-31 permitted. `role` is "publisher", "editor" or "viewer".
pub(crate) fn permitted(command: &str, role: &str) -> bool {
    READ.contains(&command)
        || (role != "viewer" && EDIT.contains(&command))
        || (role == "publisher" && PUBLISH.contains(&command))
}

// TS: lib/whatChanged.ts:37-48 carriesKrnlSource. KRNL OS issue sources come only from captureIssue,
// which re-reads the issue; a browser copy could name any issue.
pub(crate) fn carries_krnl_source(command: &str, args: &Map<String, Value>) -> bool {
    fn krnl(entry: Option<&Value>) -> bool {
        let Some(Value::Object(entry)) = entry else { return false };
        let Some(Value::Array(sources)) = entry.get("sources") else { return false };
        sources.iter().any(|s| matches!(s, Value::Object(s) if s.get("type") == Some(&Value::from("krnl"))))
    }
    if command == "entry.create" || command == "entry.update" {
        let whole = Value::Object(args.clone());
        return krnl(Some(&whole)) || krnl(args.get("data")) || krnl(args.get("patch"));
    }
    if command == "import.preview" || command == "import.apply" {
        return matches!(args.get("entries"), Some(Value::Array(entries)) if entries.iter().any(|e| krnl(Some(e))));
    }
    false
}

// TS: lib/whatChanged.ts:50-59 LINK_MESSAGES: what a person reads when linking fails, said to them as
// it is.
pub(crate) const ORIGIN: &str =
    "Use an approved what changed? HTTPS origin. This address is not on the list this KRNL OS allows.";
pub(crate) const TOKEN_REJECTED: &str =
    "what changed? did not accept this token. Check it was copied in full and has not been revoked.";
pub(crate) const TOKEN_OTHER_PRODUCT: &str =
    "This token is for a different product from the product ID you entered. Check the ID, or make a token for this product.";
pub(crate) const TOKEN_MORE_PRODUCTS: &str =
    "This token reaches more than this one product. Make a token that covers only this product.";
pub(crate) const UNREACHABLE: &str =
    "Could not reach what changed? at its service address. Check the service is running, then try again.";
pub(crate) const TIMED_OUT: &str = "what changed? did not answer in time. Try again in a moment.";
pub(crate) const NOT_WHAT_CHANGED: &str =
    "The service address answered, but not like what changed? does. Check the address.";

/// TS: lib/whatChanged.ts:61 DEFAULT_WHAT_CHANGED_ORIGIN, approved with no configuration.
pub(crate) const DEFAULT_WHAT_CHANGED_ORIGIN: &str = "https://changes.krnl.studio";

// TS: lib/whatChanged.ts:64-70 approvedOrigins: the built-in origin, then any WHAT_CHANGED_ORIGINS adds
// (comma separated). Adding never takes the built-in one away.
pub(crate) fn approved_origins(extra: Option<&str>) -> Vec<String> {
    let added = extra.unwrap_or_default().split(',').map(js_trim).filter(|s| !s.is_empty());
    std::iter::once(DEFAULT_WHAT_CHANGED_ORIGIN)
        .chain(added.filter(|o| *o != DEFAULT_WHAT_CHANGED_ORIGIN))
        .map(str::to_owned)
        .collect()
}

// TS: lib/whatChanged.ts:105-124 serviceOrigin. Only deployment-controlled origins are eligible for
// server-side requests. `search` and `hash` are JavaScript's: empty for a bare `?` or `#`.
pub(crate) fn service_origin(app: &App, input: &str) -> AppResult<String> {
    let Ok(url) = Url::parse(input) else { return Err(fail("origin_not_approved", ORIGIN)) };
    let allowed = approved_origins(app.outbound.env("WHAT_CHANGED_ORIGINS").as_deref());
    let origin = url.origin().ascii_serialization();
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || url.path() != "/"
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || !allowed.contains(&origin)
    {
        return Err(fail("origin_not_approved", ORIGIN));
    }
    Ok(origin)
}

// TS: lib/whatChanged.ts:125-132 boundArgs. A plain Error in TS, not a ConvexError: the caller hears a
// server error. Record ids, including nested ids, are resolved against this product by the receiving
// dispatcher.
pub(crate) fn bound_args(args: &Map<String, Value>, product_id: &str) -> AppResult<Map<String, Value>> {
    for key in ["productId", "workspaceId"] {
        if let Some(given) = args.get(key) {
            if key == "workspaceId" || given.as_str() != Some(product_id) {
                return Err(AppError::Internal(anyhow::anyhow!("This project is linked to one product")));
            }
        }
    }
    let mut bound = args.clone();
    bound.insert("productId".into(), Value::from(product_id));
    Ok(bound)
}

/// The key a hosted-format seal uses: `WHAT_CHANGED_ENCRYPTION_KEY`, read as Buffer reads it, on a hosted
/// core (token or WorkOS sign-in) only. That is the legacy app's own key, so a link it sealed opens on the
/// core that replaces it, and a link made there is sealed the same way. A local core (the desktop) has
/// none, whatever its environment holds: its links are sealed with the device's key (`local:`), and R5
/// owns changing the release-link writer there (krnl/DECISIONS.md, 20 Nov 2026 and 16 Dec 2026).
/// Tests give a local core the key too, as `main`'s tests do, unless they hold `LocalAsShipped`.
pub(crate) fn key(app: &App, workspace_id: &str) -> Option<[u8; 32]> {
    let _ = workspace_id;
    if !app.remote_auth.is_remote() && !local_key_in_tests() {
        return None;
    }
    let raw = app.outbound.env("WHAT_CHANGED_ENCRYPTION_KEY")?;
    crate::functions::whats_true::decode_node_base64(&raw).ok()?.try_into().ok()
}

#[cfg(test)]
thread_local! {
    static AS_SHIPPED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
fn local_key_in_tests() -> bool {
    !AS_SHIPPED.with(std::cell::Cell::get)
}

#[cfg(not(test))]
fn local_key_in_tests() -> bool {
    false
}

/// While held, on its own thread, a local core reads no key, as a build that is not a test does.
#[cfg(test)]
pub(crate) struct LocalAsShipped;

#[cfg(test)]
impl LocalAsShipped {
    pub(crate) fn hold() -> LocalAsShipped {
        AS_SHIPPED.with(|s| s.set(true));
        LocalAsShipped
    }
}

#[cfg(test)]
impl Drop for LocalAsShipped {
    fn drop(&mut self) {
        AS_SHIPPED.with(|s| s.set(false));
    }
}

// TS: lib/whatChanged.ts:133-137 encryptionKey
fn encryption_key(app: &App, workspace_id: &str) -> AppResult<aes_gcm::Aes256Gcm> {
    let key = key(app, workspace_id)
        .ok_or_else(|| fail("not_configured", "what changed? encryption is not configured on this KRNL OS"))?;
    Ok(aes_gcm::Aes256Gcm::new((&key).into()))
}

fn device_cipher(app: &App) -> AppResult<aes_gcm::Aes256Gcm> {
    let key: [u8; 32] = app.store.read(|r| {
        Ok(r.conn().query_row("select secret from productSealingKey where singleton = 1", [], |row| row.get(0))?)
    })?;
    Ok(aes_gcm::Aes256Gcm::new((&key).into()))
}

// TS: lib/whatChanged.ts:138-144 seal: AES-256-GCM with the project id as associated data, written
// `iv.tag.body` in base64.
pub(crate) fn seal(app: &App, workspace_id: &str, token: &str, project_id: &str) -> AppResult<String> {
    seal_with(&encryption_key(app, workspace_id)?, token, project_id)
}

fn seal_with(cipher: &aes_gcm::Aes256Gcm, token: &str, project_id: &str) -> AppResult<String> {
    let mut iv = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut iv);
    let sealed = cipher
        .encrypt((&iv).into(), Payload { msg: token.as_bytes(), aad: project_id.as_bytes() })
        .map_err(|_| AppError::Internal(anyhow::anyhow!("sealing a what changed? token failed")))?;
    let (body, tag) = sealed.split_at(sealed.len() - 16);
    Ok([&iv[..], tag, body].map(|b| STANDARD.encode(b)).join("."))
}

// TS: lib/whatChanged.ts:145-151 unseal. Only the first three parts are read. Anything that does not
// open (another project, a changed value, a missing part) throws as Node's decipher throws: a server
// error, not a refusal.
pub(crate) fn unseal(app: &App, workspace_id: &str, value: &str, project_id: &str) -> AppResult<String> {
    let broken = || AppError::Internal(anyhow::anyhow!("a what changed? credential does not open"));
    let (cipher, value) = if let Some(local) = value.strip_prefix("local:") {
        (device_cipher(app)?, local)
    } else {
        (encryption_key(app, workspace_id)?, value)
    };
    let parts: Vec<&str> = value.split('.').collect();
    let part = |i: usize| parts.get(i).and_then(|p| STANDARD.decode(p).ok()).ok_or_else(broken);
    let (iv, tag, body) = (part(0)?, part(1)?, part(2)?);
    let iv: [u8; 12] = iv.try_into().map_err(|_| broken())?;
    if tag.len() != 16 {
        return Err(broken());
    }
    let sealed = [body, tag].concat();
    let opened =
        cipher.decrypt((&iv).into(), Payload { msg: &sealed, aad: project_id.as_bytes() }).map_err(|_| broken())?;
    // Buffer's toString('utf8') reads a bad sequence as U+FFFD.
    Ok(String::from_utf8_lossy(&opened).into_owned())
}

// TS: lib/whatChanged.ts:152-174 remote: one command to a linked product, POSTed to
// `{origin}/api/integration/krnl` with its token, refusing redirects (`redirect: 'error'`), given up
// after 25 seconds. The answer is what changed?'s `{ ok, data?, error? }` as it sent it.
pub(crate) fn remote(app: &App, origin: &str, token: &str, body: &Value) -> AppResult<Value> {
    let url = format!("{}/api/integration/krnl", service_origin(app, origin)?);
    let request = Request::new("POST", &url, Duration::from_secs(25))
        .reject_redirects()
        .header("Content-Type", "application/json")
        .header("Authorization", &format!("Bearer {token}"))
        .body(krnl_mcp::js_text(body));
    let response = match app.outbound.send_with_body_errors(&request) {
        Ok(response) => response,
        Err(ResponseFailure::Request(Failure::Timeout)) => return Err(fail("service_unreachable", TIMED_OUT)),
        Err(ResponseFailure::Request(_)) => return Err(fail("service_unreachable", UNREACHABLE)),
        // TS: lib/whatChanged.ts:167 catches any error from reading or parsing the JSON.
        Err(ResponseFailure::Body(_)) => return Err(fail("service_unreachable", NOT_WHAT_CHANGED)),
    };
    match response.json() {
        Some(result) if result.get("ok").is_some_and(Value::is_boolean) => Ok(result),
        _ => Err(fail("service_unreachable", NOT_WHAT_CHANGED)),
    }
}

#[cfg(test)]
#[test]
fn a_device_sealed_release_credential_is_unreadable_on_a_peer() {
    use crate::functions::world::World;

    let home = World::new("release-credential-device-key");
    let peer = World::new("release-credential-peer");
    let credential =
        format!("local:{}", seal_with(&device_cipher(&home.app).unwrap(), "release-test-fixture", "project").unwrap());
    assert_eq!(unseal(&home.app, &home.ws, &credential, "project").unwrap(), "release-test-fixture");
    assert!(unseal(&peer.app, &home.ws, &credential, "project").is_err());
}

#[cfg(test)]
#[test]
fn upgraded_release_link_can_run_a_command_and_be_unlinked() {
    use crate::functions::world::World;
    use crate::outbound::Routes;
    use krnl_core::Table;
    use krnl_store::Store;
    use serde_json::json;
    use std::sync::Arc;

    let mut world = World::new("release-credential-upgrade");
    let project = world.ok(&world.owner, "projects:create", json!({"workspaceId":world.ws,"name":"Project"}));
    let id = project.as_str().unwrap();
    let legacy_key = STANDARD.encode([53; 32]);
    world.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", &legacy_key)]);
    let seal = seal(&world.app, &world.ws, "release-test-fixture", id).unwrap();
    world.patch(
        Table::Projects,
        id,
        json!({"whatChanged":[
            {"origin":DEFAULT_WHAT_CHANGED_ORIGIN,"productId":"legacy","credential":seal,"name":"Legacy"}
        ]}),
    );
    // Recreate the profile as it existed before the product migration.
    world
        .app
        .store
        .write(|w| {
            w.conn().execute_batch(
                "drop trigger productCredentials_deletedDocsLink;
             drop trigger productCredentials_deletedProject;
             drop table productCredentials;
             drop table productSealingKey;
             delete from migrations where name in (
                'whats_true/002-local-product-credentials', 'whats_true/003-keep-legacy-release-reader'
             );",
            )?;
            Ok(())
        })
        .unwrap();
    let path = world.app.store.path().to_owned();
    let owner = world.owner.clone();
    drop(world.app);
    world.app = Arc::new(App::new(Store::open(&path, &[6; 32]).unwrap(), owner, None));
    world.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", &legacy_key)]);
    let calls = world.app.outbound.route(Routes::new().on(
        &format!("POST {DEFAULT_WHAT_CHANGED_ORIGIN}/api/integration/krnl"),
        |request| {
            assert_eq!(request.header_value("Authorization"), Some("Bearer release-test-fixture"));
            Ok(crate::outbound::Response::of_json(200, &json!({"ok":true})))
        },
    ));
    assert_eq!(
        world.ok(
            &world.owner,
            "whatChanged:command",
            json!({
                "projectId":id,"productId":"legacy","command":"workspace.get","args":{}
            })
        )["ok"],
        true
    );
    assert_eq!(calls.seen().len(), 1);
    assert_eq!(
        world.ok(&world.owner, "whatChanged:unlink", json!({"projectId":id,"productId":"legacy"}))["revoked"],
        false
    );
    assert!(world.app.store.read(|r| Ok(r.get(Table::Projects, id)?.unwrap().get("whatChanged").is_none())).unwrap());
}
