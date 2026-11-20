//! What a project's what's true? link needs, on its own: the event signature, the seal, the origins KRNL OS
//! may call, the commands it sends and how it reads their answers, and what each docs tool passes on.

use serde_json::json;

use super::*;
use crate::functions::fields;
use crate::functions::whats_true::standin::TRUE;
use crate::functions::world::World;
use crate::outbound::{Response, Routes};

fn data(e: AppError) -> Value {
    e.to_result()["errorData"].clone()
}

fn said(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

const NINE: [&str; 9] = [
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

// TS: hub/convex/whatsTrue.test.ts:248-256.
#[test]
fn whats_true_is_never_sent_a_command_that_approves_answers_or_dismisses() {
    for command in [
        "review.decide",
        "stale.answer",
        "stale.dismiss",
        "legal.counsel",
        "legal.notice",
        "token.create",
        "product.update",
        "manifest.push",
        "stale.note",
    ] {
        assert!(!permitted(command), "{command}");
    }
    for command in NINE {
        assert!(permitted(command), "{command}");
    }
    let w = World::new("wt-permitted");
    let routes = w.app.outbound.route(Routes::new().on("", |_| Ok(Response::new(200, "{}"))));
    let token = format!("wt_{}", "a".repeat(64));
    let Err(e) = remote(&w.app, TRUE, &token, "review.decide", fields(json!({ "decision": "approve" }))) else {
        panic!("sent review.decide")
    };
    assert_eq!(data(e), said("forbidden", "KRNL OS does not send that command to what's true?"));
    assert!(routes.seen().is_empty());
}

/// What `remote` answered: what's true?'s data, or its refusal's code and message.
type Answered = (Option<Value>, Option<(String, String)>);

/// What `remote` makes of each answer, `Err` with the refusal's errorData.
fn answered(w: &World, answer: Result<Response, Failure>) -> Result<Answered, Value> {
    w.app.outbound.route(Routes::new().on("", move |_| answer.clone()));
    match remote(&w.app, TRUE, &format!("wt_{}", "b".repeat(64)), "docs.list", Map::new()) {
        Ok(Answer::Ok(data)) => Ok((data, None)),
        Ok(Answer::Refused { code, message }) => Ok((None, Some((code, message)))),
        Err(e) => Err(data(e)),
    }
}

// TS: lib/whatsTrue.ts:179-210. One POST to the product's command endpoint with its token; what's true?'s own
// refusals come back as they are, cut short, and anything else is the service's fault in KRNL OS's words.
#[test]
fn remote_sends_one_command_and_reads_only_what_whats_true_answers() {
    let w = World::new("wt-remote");
    let routes = w.app.outbound.route(Routes::new().on(&format!("POST {TRUE}/api/command"), |_| {
        Ok(Response::of_json(200, &json!({ "ok": true, "data": { "docs": [] } })))
    }));
    let token = format!("wt_{}", "c".repeat(64));
    let Ok(Answer::Ok(data)) = remote(&w.app, TRUE, &token, "docs.list", fields(json!({ "tier": "legal" }))) else {
        panic!("no answer")
    };
    assert_eq!(data, Some(json!({ "docs": [] })));
    let sent = &routes.seen()[0];
    assert_eq!(sent.timeout, Duration::from_secs(25));
    assert_eq!(sent.header_value("content-type"), Some("application/json"));
    assert_eq!(sent.header_value("authorization"), Some(format!("Bearer {token}").as_str()));
    assert_eq!(sent.header_value("accept-encoding"), Some("br, gzip, deflate"));
    assert_eq!(sent.text(), r#"{"command":"docs.list","args":{"tier":"legal"}}"#);

    let json_answer = |v: Value| Ok(Response::of_json(200, &v));
    assert_eq!(answered(&w, json_answer(json!({ "ok": true }))), Ok((None, None)));
    assert_eq!(answered(&w, json_answer(json!({ "ok": true, "data": null }))), Ok((Some(Value::Null), None)));
    let long = "c".repeat(70);
    assert_eq!(
        answered(
            &w,
            Ok(Response::of_json(404, &json!({ "ok": false, "error": { "code": long, "message": "m".repeat(600) } })))
        ),
        Ok((None, Some(("c".repeat(60), "m".repeat(500)))))
    );
    let refused = Some(("error".to_owned(), "what's true? refused the request".to_owned()));
    for error in [json!(null), json!("no"), json!({ "code": 5, "message": [] })] {
        assert_eq!(answered(&w, json_answer(json!({ "ok": false, "error": error }))), Ok((None, refused.clone())));
    }
    let not_whats_true = Err(said("service_unreachable", messages::NOT_WHATS_TRUE));
    for body in ["[]", "\"text\"", r#"{"ok":"yes"}"#, "{}", "not json", ""] {
        assert_eq!(answered(&w, Ok(Response::new(200, body))), not_whats_true, "{body}");
    }
    // At most 4,000,000 characters: one more is not read.
    let at = |n: usize| format!(r#"{{"ok":true,"data":"{}"}}"#, "d".repeat(n - 21));
    assert_eq!(at(4_000_000).len(), 4_000_000);
    assert!(answered(&w, Ok(Response::new(200, at(4_000_000)))).is_ok());
    assert_eq!(answered(&w, Ok(Response::new(200, at(4_000_001)))), not_whats_true);
    let unreachable = Err(said("service_unreachable", messages::UNREACHABLE));
    let redirect = Response::new(302, "").with_header("location", "https://elsewhere.example/");
    assert_eq!(answered(&w, Ok(redirect)), unreachable);
    assert_eq!(answered(&w, Err(Failure::Network("refused".into()))), unreachable);
    assert_eq!(answered(&w, Err(Failure::Timeout)), Err(said("service_unreachable", messages::TIMED_OUT)));
}

// Not in TS (krnl/DECISIONS.md, "a what's true? link's origin is checked at every send"). An origin that is
// not on this device's list is refused before anything is sent, token included.
#[test]
fn remote_refuses_an_origin_that_is_not_approved_before_sending_anything() {
    let w = World::new("wt-remote-origin");
    let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = sent.clone();
    w.app.outbound.route(Routes::new().on("", move |_| {
        seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(Response::of_json(200, &json!({ "ok": true, "data": {} })))
    }));
    for origin in
        ["https://elsewhere.example", "http://true.krnl.studio", "https://true.krnl.studio/path", "https://127.0.0.1"]
    {
        let got = remote(&w.app, origin, "test-token", "docs.list", Map::new());
        assert_eq!(data(got.err().unwrap()), said("origin_not_approved", messages::ORIGIN), "{origin}");
    }
    assert_eq!(sent.load(std::sync::atomic::Ordering::SeqCst), 0);
}

// TS: hub/convex/lib/whatsTrue.ts:197-205. A response whose body fails to arrive is invalid.
#[test]
fn remote_treats_body_read_failures_as_an_invalid_response() {
    let w = World::new("wt-remote-body-errors");
    for failure in [Failure::Timeout, Failure::Network("connection closed".into()), Failure::TooLarge] {
        w.app.outbound.route(Routes::new().on_body_failure("", Response::new(200, ""), failure));
        let got = remote(&w.app, TRUE, "test-token", "docs.list", Map::new());
        assert_eq!(data(got.err().unwrap()), said("service_unreachable", messages::NOT_WHATS_TRUE));
    }
}

// TS: hub/convex/lib/whatsTrue.ts:197-205. Fetch reads decoded text and applies the UTF-16 limit to it.
#[test]
fn remote_decodes_the_response_before_checking_the_character_limit() {
    use std::io::Write;

    let w = World::new("wt-remote-compressed");
    for (encoding, body) in [
        ("gzip", "1f8b0800000000000003ab56cacf56b22a292a4dd5514a492c4954b2522a4a4d4c494cca4955aa05007d96104f1d000000"),
        ("deflate", "789cab56cacf56b22a292a4dd5514a492c4954b2522a4a4d4c494cca4955aa050090c109c9"),
        ("deflate", "ab56cacf56b22a292a4dd5514a492c4954b2522a4a4d4c494cca4955aa0500"),
        ("br", "0b0e807b226f6b223a747275652c2264617461223a227265616461626c65227d03"),
    ] {
        let response = Response::new(200, hex::decode(body).unwrap()).with_header("content-encoding", encoding);
        assert_eq!(answered(&w, Ok(response)), Ok((Some(json!("readable")), None)), "{encoding}");
    }
    let oversized = format!(r#"{{"ok":true,"data":"{}"}}"#, "é".repeat(MAX_ANSWER_CHARS));
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(oversized.as_bytes()).unwrap();
    let response = Response::new(200, gzip.finish().unwrap()).with_header("content-encoding", "gzip");
    let refused = Err(said("service_unreachable", messages::NOT_WHATS_TRUE));
    assert_eq!(answered(&w, Ok(response)), refused);
    let broken = Response::new(200, r#"{"ok":true}"#).with_header("content-encoding", "gzip");
    assert_eq!(answered(&w, Ok(broken)), refused);
}

// TS: hub/convex/whatsTrue.test.ts:363-381 (the signature checks), lib/whatsTrue.ts:21-31.
#[test]
fn an_event_must_be_signed_with_a_shared_secret_and_recent() {
    let (s1, s2) = (hex::encode(rand::random::<[u8; 32]>()), hex::encode(rand::random::<[u8; 32]>()));
    let (one, other) = (std::slice::from_ref(&s1), std::slice::from_ref(&s2));
    let now = 1_793_927_225_000.0;
    let sign = |secret: &str, ts: &str, body: &str| {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{ts}.{body}").as_bytes());
        format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
    };
    let body = r#"{"id":"stale.opened:stl_1","record":{"docTitle":"Refunds"}}"#;
    let ts = "1793927225";
    let signature = sign(&s1, ts, body);
    let verify =
        |secrets: &[String], ts: Option<&str>, sig: Option<&str>, body: &str| verify_event(secrets, ts, sig, body, now);
    assert!(verify(one, Some(ts), Some(&signature), body));
    assert!(!verify(one, Some(ts), Some(&signature), &body.replace("Refunds", "Refundz")));
    assert!(!verify(one, Some(ts), Some(&signature.to_uppercase()), body));
    assert!(!verify(other, Some(ts), Some(&signature), body));
    // During a rotation either secret is accepted.
    assert!(verify(&[s2.clone(), s1.clone()], Some(ts), Some(&signature), body));
    // Five minutes either way, and no more.
    for (at, good) in
        [(now - 300_000.0, true), (now + 300_000.0, true), (now - 360_000.0, false), (now + 301_000.0, false)]
    {
        let ts = format!("{}", (at / 1000.0) as u64);
        assert_eq!(verify_event(one, Some(&ts), Some(&sign(&s1, &ts, body)), body, now), good, "{ts}");
    }
    for ts in [None, Some(""), Some("17939272250000"), Some("1793927225.0"), Some("-1")] {
        let sig = sign(&s1, ts.unwrap_or_default(), body);
        assert!(!verify(one, ts, Some(&sig), body), "{ts:?}");
    }
    for sig in [None, Some(""), Some(&signature[7..]), Some("sha256=abc")] {
        assert!(!verify(one, Some(ts), sig, body), "{sig:?}");
    }
    assert!(!verify(&[], Some(ts), Some(&signature), body));
}

// TS: hub/convex/whatsTrue.test.ts:118-122. Sealed to one project: a copy moved to another does not open.
#[test]
fn a_token_is_sealed_to_its_project_and_only_with_a_key() {
    let token = format!("wt_{}", hex::encode(rand::random::<[u8; 32]>()));
    let no_key = said("not_configured", "what's true? encryption is not configured on this KRNL OS");
    assert!(!can_seal("ws"));
    assert_eq!(data(seal("ws", &token, "project").unwrap_err()), no_key);
    assert_eq!(data(unseal("ws", "a.b.c", "project").unwrap_err()), no_key);
    let key = TestKey::set();
    assert!(can_seal("ws"));
    let sealed = seal("ws", &token, "project").unwrap();
    assert!(!sealed.contains(&token[3..20]));
    let parts: Vec<_> = sealed.split('.').map(|p| STANDARD.decode(p).unwrap()).collect();
    assert_eq!((parts.len(), parts[0].len(), parts[1].len(), parts[2].len()), (3, 12, 16, token.len()));
    assert_ne!(seal("ws", &token, "project").unwrap(), sealed);
    assert_eq!(unseal("ws", &sealed, "project").unwrap(), token);
    assert_eq!(open("ws", Some(&sealed), "project").unwrap(), token);
    for (value, project) in [(sealed.as_str(), "another"), ("a.b", "project"), ("!!.b.c", "project"), ("", "project")] {
        assert!(matches!(unseal("ws", value, project), Err(AppError::Internal(_))), "{value}");
    }
    // A link an import brought has no credential (D6).
    assert_eq!(data(open("ws", None, "project").unwrap_err()), no_key);
    drop(key);
    assert_eq!(data(unseal("ws", &sealed, "project").unwrap_err()), no_key);
}

// TS: hub/convex/lib/whatsTrue.ts:168-173. Only the first three segments are used, each read as Node Base64.
#[test]
fn unseal_accepts_node_base64_and_ignores_extra_segments() {
    let _key = TestKey;
    TEST_KEY.with(|key| key.set(Some([0; 32])));
    // Node's createCipheriv with the zero test key, this IV, and "project" as the AAD.
    let (iv, tag, body) = ("+///+///+///+///", "OuIMgJQWa08X1qXGeQTOaA==", "POqny2H32A+/2w==");
    for credential in [
        format!("{iv}.{tag}.{body}.%%%"),
        format!(" {iv}!\n.{tag}.{body}"),
        format!("{iv}X.{tag}ignored.{body}"),
        "-___-___-___-___.OuIMgJQWa08X1qXGeQTOaA.POqny2H32A-_2w".to_owned(),
        format!("{iv}.OuIMgJQWa08X1qXGeQTOaB==.{body}"),
        format!("ī///+///+///+///.{tag}.{body}"),
    ] {
        assert_eq!(unseal("ws", &credential, "project").unwrap(), "test token");
    }
}

// TS: lib/whatsTrue.ts:51-57 approvedOrigins, :139-150 serviceOrigin.
#[test]
fn only_an_approved_https_origin_is_called() {
    assert_eq!(approved_origins(None), [DEFAULT_WHATS_TRUE_ORIGIN]);
    assert_eq!(
        approved_origins(Some(" https://a.example , ,https://true.krnl.studio,https://b.example:8443")),
        [DEFAULT_WHATS_TRUE_ORIGIN, "https://a.example", "https://b.example:8443"]
    );
    let approved = approved_origins(Some("https://a.example,https://b.example:8443"));
    for input in [
        TRUE,
        "https://true.krnl.studio/",
        "https://TRUE.krnl.studio:443/",
        "https://true.krnl.studio/?",
        "https://true.krnl.studio/#",
    ] {
        assert_eq!(service_origin(input, &approved).unwrap(), TRUE, "{input}");
    }
    assert_eq!(service_origin("https://b.example:8443", &approved).unwrap(), "https://b.example:8443");
    for input in [
        "https://evil.example",
        "http://true.krnl.studio",
        "https://true.krnl.studio/docs",
        "https://true.krnl.studio/?x=1",
        "https://true.krnl.studio/#top",
        "https://user@true.krnl.studio",
        "https://user:pass@true.krnl.studio",
        "https://b.example",
        "true.krnl.studio",
        "not an address",
    ] {
        assert_eq!(
            data(service_origin(input, &approved).unwrap_err()),
            said("origin_not_approved", messages::ORIGIN),
            "{input}"
        );
    }
}

// TS: lib/whatsTrue.ts:122-137 describe, in its order.
#[test]
fn a_failed_provisioning_call_is_described_in_krnl_os_words() {
    let refused = |status: u16, code: &str, detail: &str| ProvisionError::Refused {
        status,
        code: code.into(),
        detail: detail.into(),
    };
    let cases = [
        (ProvisionError::Down, Command::ProductsList, "service_unreachable", messages::UNAVAILABLE),
        (ProvisionError::Timeout, Command::ProductsList, "service_unreachable", messages::TIMED_OUT),
        (ProvisionError::Garbled, Command::TokenRevoke, "service_unreachable", messages::GARBLED),
        (
            refused(401, "conflict", "KRNL OS project"),
            Command::ProductEnable,
            "provision_rejected",
            messages::NOT_ACCEPTED,
        ),
        (refused(403, "limit", ""), Command::ProductEnable, "not_owner", messages::NOT_OWNER),
        (refused(404, "not_found", "No such PRODUCT"), Command::ProductEnable, "product_gone", messages::PRODUCT_GONE),
        (refused(404, "not_found", "No such product"), Command::ProductsList, "not_set_up", messages::NOT_SET_UP),
        (refused(404, "not_found", "No such workspace"), Command::ProductEnable, "not_set_up", messages::NOT_SET_UP),
        (refused(503, "conflict", ""), Command::ProductEnable, "not_set_up", messages::NOT_SET_UP),
        (
            refused(409, "conflict", "Linked to another KRNL OS project"),
            Command::ProductEnable,
            "product_taken",
            messages::PRODUCT_TAKEN,
        ),
        (refused(409, "conflict", "Slug in use"), Command::ProductEnable, "address_taken", messages::ADDRESS_TAKEN),
        (refused(400, "invalid_arguments", ""), Command::ProductEnable, "bad_request", messages::INVALID),
        (refused(429, "limit", ""), Command::ProductEnable, "limit", messages::LIMIT),
        (refused(500, "internal", "secret detail"), Command::TokenRevoke, "service_error", messages::UNAVAILABLE),
    ];
    for (e, command, code, message) in cases {
        assert_eq!(data(describe(&e, command)), said(code, message));
    }
}

// TS: lib/whatsTrue.ts:215-235. Each docs tool passes on only the arguments it takes; facts_get finds one
// fact in the list.
#[test]
fn a_docs_tool_passes_on_only_its_own_arguments() {
    let a =
        fields(json!({ "project": "Cube", "tier": "legal", "status": null, "command": "review.decide", "text": "x" }));
    let pass = |tool: &str| {
        let (_, command, keys) = DOCS_TOOLS.iter().find(|(t, ..)| *t == tool).unwrap();
        (*command, Value::Object(only(&a, keys)))
    };
    assert_eq!(pass("docs_list"), ("docs.list", json!({ "tier": "legal", "status": null })));
    assert_eq!(pass("docs_check"), ("docs.check", json!({ "text": "x", "tier": "legal" })));
    assert_eq!(pass("stale_list"), ("stale.list", json!({ "status": null })));
    assert_eq!(pass("facts_get"), ("facts.list", json!({})));
    assert!(DOCS_TOOLS.iter().all(|(_, command, _)| permitted(command)));

    let facts = json!({ "facts": [{ "key": "plan", "value": "Pro" }, 5, { "key": "refund_days", "value": "14" }] });
    let key = |k: Value| fields(json!({ "key": k }));
    assert_eq!(facts_answer(facts.clone(), &Map::new()).unwrap(), facts);
    assert_eq!(facts_answer(facts.clone(), &key(json!(7))).unwrap(), facts);
    assert_eq!(
        facts_answer(facts.clone(), &key(json!("refund_days"))).unwrap(),
        json!({ "fact": { "key": "refund_days", "value": "14" } })
    );
    let none = said("not_found", "No fact \"nope\" on the default branch.");
    assert_eq!(data(facts_answer(facts, &key(json!("nope"))).unwrap_err()), none);
    for empty in [json!(null), json!(5), json!({}), json!({ "facts": null })] {
        assert_eq!(data(facts_answer(empty, &key(json!("nope"))).unwrap_err()), none);
    }
    for broken in [json!({ "facts": "abc" }), json!({ "facts": [null] }), json!({ "facts": {} })] {
        assert!(matches!(facts_answer(broken, &key(json!("nope"))), Err(AppError::Internal(_))));
    }
}

// TS: lib/whatsTrue.ts:17 WHATS_TRUE_TOKEN, lib/provision.ts:31 SLUG.
#[test]
fn tokens_and_addresses_are_read_as_the_patterns_say() {
    assert!(is_product_token(&format!("wt_{}", "0a".repeat(32))));
    for token in [format!("wt_{}", "A".repeat(64)), format!("wt_{}", "a".repeat(63)), format!("wc_{}", "a".repeat(64))]
    {
        assert!(!is_product_token(&token), "{token}");
    }
    for slug in ["ab", "0-", "cube-arena", &"a".repeat(71)] {
        assert!(is_slug(slug), "{slug}");
    }
    for slug in ["a", "-ab", "Ab", "a_b", "a b", "ab\n", &"a".repeat(72), "é1"] {
        assert!(!is_slug(slug), "{slug}");
    }
    assert_eq!(encode_uri_component("stl 1/é?&=#a-_.!~*'()"), "stl%201%2F%C3%A9%3F%26%3D%23a-_.!~*'()");
}
