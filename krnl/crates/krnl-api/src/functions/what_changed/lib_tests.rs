use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::AppError;
use serde_json::{json, Map, Value};

use super::lib::*;
use crate::functions::world::World;
use crate::outbound::{tests::route_tls, Failure, Response, Routes, MAX_BODY};

fn object(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap()
}

fn code(e: AppError) -> (String, String) {
    match e {
        AppError::App { code, message } => (code.into(), message),
        other => panic!("not a refusal: {other:?}"),
    }
}

// TS: hub/convex/lib/whatChanged.ts:155-172 separates a redirect from a failed JSON read.
#[test]
fn remote_rejects_redirects_before_reading_and_classifies_failed_json_reads() {
    let w = World::new("changed-remote-body-errors");
    let origin = "https://preview.example";
    w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", origin)]);
    let refused = |status: &str, hold| {
        let answer = format!("HTTP/1.1 {status}\r\ncontent-length: 12\r\n\r\n{{\"ok\":true}}");
        let server = route_tls(&w.app.outbound, answer.into_bytes(), hold, Duration::from_secs(1));
        let got = remote(&w.app, origin, "test-token", &json!({}));
        server.join().unwrap();
        code(got.unwrap_err())
    };
    let stalled = Duration::from_millis(1_250);
    assert_eq!(refused("302 Found", stalled), ("service_unreachable".into(), UNREACHABLE.into()));
    assert_eq!(refused("200 OK", stalled), ("service_unreachable".into(), NOT_WHAT_CHANGED.into()));
    assert_eq!(refused("200 OK", Duration::ZERO), ("service_unreachable".into(), NOT_WHAT_CHANGED.into()));
}

// TS: hub/convex/lib/whatChanged.ts:167. Native applies the outbound cap before parsing the JSON.
#[test]
fn remote_rejects_valid_json_larger_than_the_default_body_limit() {
    let w = World::new("changed-remote-large-body");
    let origin = "https://preview.example";
    w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", origin)]);
    let body_len = MAX_BODY + 1;
    let mut answer = format!("HTTP/1.1 200 OK\r\ncontent-length: {body_len}\r\n\r\n").into_bytes();
    let header_len = answer.len();
    answer.extend_from_slice(br#"{"ok":true}"#);
    answer.resize(header_len + body_len, b' ');
    let server = route_tls(&w.app.outbound, answer, Duration::ZERO, Duration::from_secs(10));
    let got = remote(&w.app, origin, "test-token", &json!({}));
    server.join().unwrap();
    assert_eq!(code(got.unwrap_err()), ("service_unreachable".into(), NOT_WHAT_CHANGED.into()));
}

// TS: hub/tests/what-changed-policy.test.ts:19-31 (permitted; delegatedRole :13-18 is ported in
// what_changed.rs `rights`, with its tests in what_changed/tests.rs).
#[test]
fn a_role_may_send_only_its_commands_and_nobody_administers_through_a_link() {
    assert!(!permitted("release.publish", "editor"));
    assert!(!permitted("release.update", "viewer"));
    assert!(permitted("release.publish", "publisher"));
    for command in [
        "token.create",
        "member.invite",
        "workspace.update",
        "product.create",
        "product.archive",
        "workspace.export",
        "arbitrary.fetch",
    ] {
        assert!(!permitted(command, "publisher"), "{command}");
    }
    // lib/whatChanged.ts:5-24: reads for anyone, edits from an editor up, publishing for a publisher.
    for command in ["workspace.get", "release.revisions"] {
        assert!(permitted(command, "viewer"));
    }
    assert!(permitted("github.import", "editor") && !permitted("github.import", "viewer"));
    assert!(permitted("delivery.reconcile", "publisher") && !permitted("delivery.reconcile", "editor"));
}

// TS: hub/tests/what-changed-policy.test.ts:33-37
#[test]
fn the_linked_product_is_forced_and_a_foreign_workspace_or_product_is_refused() {
    assert_eq!(
        Value::Object(bound_args(&object(json!({ "title": "Saved" })), "linked").unwrap()),
        json!({ "title": "Saved", "productId": "linked" })
    );
    for foreign in [json!({ "productId": "foreign" }), json!({ "workspaceId": "foreign" })] {
        // A plain Error in TS: a server error, never a refusal the caller reads.
        assert!(matches!(bound_args(&object(foreign), "linked"), Err(AppError::Internal(_))));
    }
    // lib/whatChanged.ts:127: the same product may be named again; any workspace is refused, even null.
    assert!(bound_args(&object(json!({ "productId": "linked" })), "linked").is_ok());
    assert!(bound_args(&object(json!({ "workspaceId": null })), "linked").is_err());
    assert!(bound_args(&object(json!({ "productId": 1 })), "linked").is_err());
}

// TS: hub/tests/what-changed-policy.test.ts:38-50
#[test]
fn unapproved_origins_credentials_paths_and_insecure_transports_are_refused() {
    let w = World::new("changed-origins");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", "https://changes.example.com")]);
    assert_eq!(service_origin(&w.app, "https://changes.example.com").unwrap(), "https://changes.example.com");
    for url in [
        "http://changes.example.com",
        "https://127.0.0.1",
        "https://changes.example.com.evil.test",
        "https://u:p@changes.example.com",
        "https://changes.example.com/api",
        "https://changes.example.com?token=secret",
    ] {
        let (code, message) = code(service_origin(&w.app, url).unwrap_err());
        assert_eq!(code, "origin_not_approved");
        assert!(message.starts_with("Use an approved what changed? HTTPS origin"), "{url}");
    }
    // A URL as JavaScript reads it: a bare `?` or `#` is no search or hash, and the default port is no port.
    for same in ["https://changes.example.com/", "https://CHANGES.example.com:443", "https://changes.example.com?#"] {
        assert_eq!(service_origin(&w.app, same).unwrap(), "https://changes.example.com", "{same}");
    }
    assert!(service_origin(&w.app, "changes.example.com").is_err());
}

// TS: hub/tests/what-changed-policy.test.ts:51-60
#[test]
fn a_sealed_credential_is_bound_to_its_project_and_tampering_is_found() {
    let w = World::new("changed-seal");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", &STANDARD.encode([7u8; 32]))]);
    let value = seal(&w.app, &w.ws, "scoped-secret", "project-a").unwrap();
    assert!(!value.contains("scoped-secret"));
    assert_eq!(unseal(&w.app, &w.ws, &value, "project-a").unwrap(), "scoped-secret");
    assert!(unseal(&w.app, &w.ws, &value, "project-b").is_err());
    let mut pieces: Vec<String> = value.split('.').map(str::to_owned).collect();
    pieces[2] = STANDARD.encode("tampered");
    assert!(unseal(&w.app, &w.ws, &pieces.join("."), "project-a").is_err());
    // lib/whatChanged.ts:138-151: `iv.tag.body`, a 12-byte iv and a 16-byte tag; a fresh iv each time;
    // only the first three parts are read.
    let parts: Vec<Vec<u8>> = value.split('.').map(|p| STANDARD.decode(p).unwrap()).collect();
    assert_eq!((parts.len(), parts[0].len(), parts[1].len(), parts[2].len()), (3, 12, 16, 13));
    assert_ne!(seal(&w.app, &w.ws, "scoped-secret", "project-a").unwrap(), value);
    assert_eq!(unseal(&w.app, &w.ws, &format!("{value}.extra"), "project-a").unwrap(), "scoped-secret");
    assert!(unseal(&w.app, &w.ws, "only-one-part", "project-a").is_err());
}

// TS: lib/whatChanged.ts:133-137 (encryptionKey), and D5: with no key, sealing and opening are
// `not_configured`, before anything is read from the value.
#[test]
fn without_a_key_nothing_is_sealed_or_opened() {
    let w = World::new("changed-no-key");
    for env in [vec![], vec![("WHAT_CHANGED_ENCRYPTION_KEY", "c2hvcnQ=")]] {
        w.app.outbound.set_env(&env);
        let refused =
            ("not_configured".to_owned(), "what changed? encryption is not configured on this KRNL OS".into());
        assert_eq!(code(seal(&w.app, &w.ws, "token", "project-a").unwrap_err()), refused);
        assert_eq!(code(unseal(&w.app, &w.ws, "not.even.base64!", "project-a").unwrap_err()), refused);
    }
}

// TS: hub/tests/what-changed-origin.test.ts:13-19
#[test]
fn the_built_in_origin_is_approved_with_no_configuration_at_all() {
    let w = World::new("changed-built-in");
    assert_eq!(DEFAULT_WHAT_CHANGED_ORIGIN, "https://changes.krnl.studio");
    assert_eq!(service_origin(&w.app, "https://changes.krnl.studio").unwrap(), "https://changes.krnl.studio");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", "")]);
    assert_eq!(service_origin(&w.app, "https://changes.krnl.studio").unwrap(), "https://changes.krnl.studio");
}

// TS: hub/tests/what-changed-origin.test.ts:21-31
#[test]
fn what_changed_origins_adds_origins_and_never_removes_the_built_in_one() {
    let w = World::new("changed-added");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", "https://changes.example.com")]);
    assert_eq!(service_origin(&w.app, "https://changes.example.com").unwrap(), "https://changes.example.com");
    assert_eq!(service_origin(&w.app, "https://changes.krnl.studio").unwrap(), "https://changes.krnl.studio");
    assert_eq!(
        approved_origins(Some("https://changes.example.com")),
        ["https://changes.krnl.studio", "https://changes.example.com"]
    );
    assert_eq!(
        approved_origins(Some(" https://a.example.com ,, https://changes.krnl.studio,https://b.example.com ")),
        ["https://changes.krnl.studio", "https://a.example.com", "https://b.example.com"]
    );
    assert_eq!(approved_origins(None), ["https://changes.krnl.studio"]);
}

// TS: hub/tests/what-changed-origin.test.ts:33-45
#[test]
fn the_built_in_origin_is_held_to_the_same_rules_as_any_other() {
    let w = World::new("changed-built-in-rules");
    for url in [
        "http://changes.krnl.studio",
        "https://changes.krnl.studio.evil.test",
        "https://evil.test/changes.krnl.studio",
        "https://u:p@changes.krnl.studio",
        "https://changes.krnl.studio/api",
        "https://changes.krnl.studio?next=1",
        "https://krnl.studio",
    ] {
        assert!(service_origin(&w.app, url).is_err(), "{url}");
    }
}

// TS: lib/whatChanged.ts:152-174 (remote), as whatChanged.test.ts:54-60 and :265-278 see it: a POST of
// JSON with the token, given up after 25 seconds; no answer, a slow one, a redirect and one that is
// not what changed?'s each say so, and what changed?'s own answer comes back as it sent it.
#[test]
fn remote_sends_one_command_and_reads_what_changeds_answer() {
    let w = World::new("changed-remote");
    let url = "POST https://changes.krnl.studio/api/integration/krnl";
    let routes = w.app.outbound.route(
        Routes::new()
            .on(url, |request| {
                let body: Value = serde_json::from_str(&request.text()).unwrap();
                match body["command"].as_str().unwrap() {
                    "down" => Err(Failure::Network("fetch failed".into())),
                    "slow" => Err(Failure::Timeout),
                    moved if moved.starts_with("moved ") => {
                        let status = moved["moved ".len()..].parse().unwrap();
                        Ok(Response::new(status, r#"{"ok":true}"#).with_header("location", "https://elsewhere.example"))
                    }
                    "html" => Ok(Response::new(502, "<html>Bad gateway</html>")),
                    "no-ok" => Ok(Response::of_json(200, &json!({ "ok": "yes" }))),
                    "list" => Ok(Response::of_json(200, &json!([true]))),
                    _ => Ok(Response::of_json(
                        401,
                        &json!({ "ok": false, "error": { "code": "unauthorized", "message": "No" } }),
                    )),
                }
            })
            .on("", |_| panic!("only the approved origin is called")),
    );
    let refused = |command: &str| {
        code(remote(&w.app, "https://changes.krnl.studio", "wc_t", &json!({ "command": command })).unwrap_err())
    };
    assert_eq!(refused("down"), ("service_unreachable".into(), UNREACHABLE.into()));
    assert_eq!(refused("slow"), ("service_unreachable".into(), TIMED_OUT.into()));
    // Every redirect fetch would follow is refused as fetch rejects it, whatever the answer holds.
    for status in [301, 302, 303, 307, 308] {
        assert_eq!(refused(&format!("moved {status}")), ("service_unreachable".into(), UNREACHABLE.into()));
    }
    for command in ["html", "no-ok", "list"] {
        assert_eq!(refused(command), ("service_unreachable".into(), NOT_WHAT_CHANGED.into()));
    }
    let said = remote(&w.app, "https://changes.krnl.studio", "wc_t", &json!({ "command": "workspace.get", "n": 1.0 }))
        .unwrap();
    assert_eq!(said, json!({ "ok": false, "error": { "code": "unauthorized", "message": "No" } }));
    let sent = routes.seen().pop().unwrap();
    assert_eq!(sent.timeout, Duration::from_secs(25));
    assert_eq!(sent.header_value("content-type"), Some("application/json"));
    assert_eq!(sent.header_value("authorization"), Some("Bearer wc_t"));
    // JSON.stringify writes a whole number without a fraction.
    assert_eq!(sent.text(), r#"{"command":"workspace.get","n":1}"#);
    // An origin that is not approved is refused before anything is sent.
    let before = routes.seen().len();
    assert_eq!(
        code(remote(&w.app, "https://elsewhere.example", "wc_t", &json!({})).unwrap_err()).0,
        "origin_not_approved"
    );
    assert_eq!(routes.seen().len(), before);
}

/// A credential the legacy app sealed (lib/whatChanged.ts:138-144 `seal`, run under Node with this key and
/// project id), as a project on os.krnl.studio holds it. Test values only: the key is the base64 of
/// "krnl-w3-cutover2-test-key-32byte".
const LEGACY_KEY: &str = "a3JubC13My1jdXRvdmVyMi10ZXN0LWtleS0zMmJ5dGU=";
const LEGACY_PROJECT: &str = "kh7legacyproject0000000000000000";
const LEGACY_TOKEN: &str = "wc_test_fixture_sealed_by_node";
const LEGACY_SEALED: &str = "ioGyAeLF/4iamh7f.HS8nIDRLOKfevCI1YSqr7w==.7B62zDieLbup2Crg/cgiNDdzkp+3QPbJva6t8r/D";

/// The world's core as a hosted one: its callers are verified by `remote_auth`, here with a token file.
fn hosted(name: &str) -> World {
    let mut w = World::new(name);
    let auth = crate::remote_auth::RemoteAuth::tokens(
        &json!([{ "sha256": "00".repeat(32), "email": "host@example.com" }]).to_string(),
        None,
    )
    .unwrap();
    std::sync::Arc::get_mut(&mut w.app).expect("nothing else holds the app").install_remote_auth(auth);
    assert_eq!(w.app.mode(), "hosted");
    w
}

// Work package 5 (docs/cutover.md): a link sealed on os.krnl.studio opens on a hosted core with the same key, and
// the core seals a new link with that key, not the device's. That the legacy app opens the core's seal is not run
// here: the format is the same (`iv.tag.body`, the project id as associated data) by reading lib/whatChanged.ts.
#[test]
fn a_hosted_core_opens_what_the_legacy_app_sealed_with_its_key() {
    let _shipped = LocalAsShipped::hold();
    let w = hosted("changed-hosted-key");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", LEGACY_KEY)]);
    assert_eq!(unseal(&w.app, &w.ws, LEGACY_SEALED, LEGACY_PROJECT).unwrap(), LEGACY_TOKEN);
    assert!(unseal(&w.app, &w.ws, LEGACY_SEALED, "another-project").is_err());
    let sealed = seal(&w.app, &w.ws, LEGACY_TOKEN, LEGACY_PROJECT).unwrap();
    assert!(!sealed.starts_with("local:"));
    assert_eq!(unseal(&w.app, &w.ws, &sealed, LEGACY_PROJECT).unwrap(), LEGACY_TOKEN);
    // Buffer reads the key as the legacy app did: with a newline after it, as a secret pasted in often has.
    let pasted = format!("{LEGACY_KEY}\n");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", pasted.as_str())]);
    assert_eq!(unseal(&w.app, &w.ws, LEGACY_SEALED, LEGACY_PROJECT).unwrap(), LEGACY_TOKEN);
    // Another key, or one that is not 32 bytes, opens nothing.
    let refused = ("not_configured".to_owned(), "what changed? encryption is not configured on this KRNL OS".into());
    for wrong in ["c2hvcnQ=", ""] {
        w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", wrong)]);
        assert_eq!(code(unseal(&w.app, &w.ws, LEGACY_SEALED, LEGACY_PROJECT).unwrap_err()), refused, "{wrong:?}");
    }
    let other = STANDARD.encode([9u8; 32]);
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", other.as_str())]);
    assert!(matches!(unseal(&w.app, &w.ws, LEGACY_SEALED, LEGACY_PROJECT), Err(AppError::Internal(_))));
}

// A local core (the desktop) is unchanged: it reads no such key, even when its environment has one.
#[test]
fn a_local_core_reads_no_what_changed_key_from_its_environment() {
    let _shipped = LocalAsShipped::hold();
    let w = World::new("changed-local-no-key");
    assert_eq!(w.app.mode(), "local");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", LEGACY_KEY)]);
    let refused = ("not_configured".to_owned(), "what changed? encryption is not configured on this KRNL OS".into());
    assert_eq!(code(unseal(&w.app, &w.ws, LEGACY_SEALED, LEGACY_PROJECT).unwrap_err()), refused);
    assert_eq!(code(seal(&w.app, &w.ws, LEGACY_TOKEN, LEGACY_PROJECT).unwrap_err()), refused);
}

// The whole path on a hosted core: a link holding a hosted-format credential sends its command with the
// token it opens to.
#[test]
fn a_hosted_core_sends_a_linked_products_command_with_its_opened_token() {
    use crate::outbound::Routes;
    use krnl_core::Table;

    let _shipped = LocalAsShipped::hold();
    let w = hosted("changed-hosted-command");
    w.app.outbound.set_env(&[("WHAT_CHANGED_ENCRYPTION_KEY", LEGACY_KEY)]);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Project" }));
    let id = project.as_str().unwrap();
    let credential = seal(&w.app, &w.ws, LEGACY_TOKEN, id).unwrap();
    w.patch(
        Table::Projects,
        id,
        json!({ "whatChanged": [
            { "origin": DEFAULT_WHAT_CHANGED_ORIGIN, "productId": "legacy", "credential": credential, "name": "Legacy" }
        ] }),
    );
    let calls = w.app.outbound.route(Routes::new().on(
        &format!("POST {DEFAULT_WHAT_CHANGED_ORIGIN}/api/integration/krnl"),
        |request| {
            assert_eq!(request.header_value("Authorization"), Some(format!("Bearer {LEGACY_TOKEN}").as_str()));
            Ok(Response::of_json(200, &json!({ "ok": true })))
        },
    ));
    let args = json!({ "projectId": id, "productId": "legacy", "command": "workspace.get", "args": {} });
    assert_eq!(w.ok(&w.owner, "whatChanged:command", args)["ok"], true);
    assert_eq!(calls.seen().len(), 1);
}
