//! Hosted sign-in: static tokens, and WorkOS JWTs (RS256 and ES256) checked against a JWKS that a mock
//! server on this machine serves, with test keys made here. Then both through the routes: the right
//! caller for each token, the launch token refused from outside, a forged caller header ignored, the admin
//! routes, CORS and the host check. Nothing leaves this machine.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use axum::body::Body;
use axum::http::{Method, StatusCode};
use krnl_store::Store;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, RsaKeyPair, ECDSA_P256_SHA256_FIXED_SIGNING, RSA_PKCS1_SHA256};
use serde_json::{json, Value};
use tower::ServiceExt;

use super::*;
use crate::storage_s3::tests::spawn_on_own_thread;

/// A 2048-bit RSA key made for these tests only (PKCS#8, base64).
const RSA_PKCS8: &str = concat!(
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCiBtBt92crEjZxJl8CYwq88+bnSj8amdudijX4p8DNVB7Q3lbs",
    "1jKoE34sjjzfehpJUCJs5NeKTy80lmiXRGwC9hmq79wtz/mTkE/DHMrJXSX9HOS46iCIRyXjrNgpB3Qh8N7PFfDeHbYbfvSiHmAD",
    "OP3JclZq+ztPLBUzX7mTlaX6QqzID2hSIagEMClwS9yo6+9OK+OTpm/a0pZlfs0Zw01trBey3OaLbFWsa2Gavlx/f7KE+4QGEDWz",
    "YdW5K37pIf5LGHEXs87vZ4HamAEISAyGiKhMrwcDgApcJndmCdrNHean/H3SKOAL1aPmHP8ue+KRm/SoQLKuzv6Y2h7xAgMBAAEC",
    "ggEACtmC9oIlHey7yYrkvM+uBeYdNaqynBDmdF+vaoWtMvKpl5nz3ysevEOF5OznZZ2TCgq8K2eNiVzxD8fsnAiAZRhesqQaLdUp",
    "5Lg6pxmT+LTsmMzpAfrnj8iX4G2QEftGSwmKmfphpTX/Hks7jWmUS1LzJ5yo7cQB/jS4/LYxwpCc2bAXpsaj3lRhpGrEI2PUXWpK",
    "6K03JmDPdRj+JMeVteP71Ih7otr9vnz1+rH9XHQsNF8SSv3YxthqKbV6iUJoALT+9oPASFgSVdgo+6wPY7n5UqXoQ/RyzJj+PSIg",
    "ohWEOoa2EH8xIJJOTMNhX9ptW1ofPqyvsbNpbUCDPlWMeQKBgQDjgqcw//xhsd6Ew0IGden8YOj282GK+BKEG+jM0t1gBv948zjF",
    "n+LlFOTPkST25n+b56i9u8GqyTYgLXdQjAetWLWHtzLdl1JFxnnsWC9dSR1yjZC2PmFG6DA+T6uzTzalmFGiJY4xiQc8EGW94pIj",
    "zMi9LpOemPKaewFBQX8/dQKBgQC2UO9gqe16togIOjokmjDjvOeBRFqHiD4IgopHtGwFiAjiiTDWvFe+O+Q4C9F7gfWBH3NmLygv",
    "0uBiObkntf7ZOn9TDTDAcUfqpDBMoWkwsd/I7Kz9s5xP1vS/LbzmySTqej+W1hE36WEskV/3F5eA1J6bUkttoifKZ27b8k2ODQKB",
    "gEfzK9jNPA3RaKPn9FuCsusD4ukmczS123U4NlmAXk5eKDEiClRFikYUY4BZUK1cnAK8Mps+Y7MVSy7F8jPg9RSXN2GiSE3X60bx",
    "y+E4ylHgK5Xsu1VHSRBZodgy7gQZCxk3oKl84wk7YrRWIzb4DmuP+fQKZNkFWcQNHop6ojl5AoGAEKWTNeBOLsY75YRriqwJisHU",
    "4Zi8K2PlRiGlPqbatiaVqRmdu/22hUgyrmtl1UEoiYG1p77mjHdUxaM/pMCZZHxS4+JwcSHmzyXuwxB56lhTdqUlpoSf4SpfbpVe",
    "ijQTitVeuQcSy2gj103u1UDyNHE1ijkZaglEWNbY6HxXWIECgYEAy7tPbDMqNoEyql3wAr76ilfh4pDZ50rowqU0ZRGcn9VR+TF8",
    "qphLvj4fWr6Sz8msoWeWOfjQ6RiSfB94aSrfQRtnjQeLnF0oZm22+VSFpiFYjcCUc8jJiZLXJf4CKVBCTPAhamRCwzyLkpRh9Vox",
    "4ZjQg8wamrKagXUDkb2sauU=",
);

const ALICE: &str = "alice-token-0123456789abcdef0123456789";
const BOB: &str = "bob-token-0123456789abcdef0123456789abcd";
const ADMIN: &str = "admin-only-token-0123456789abcdef012345";

fn tokens_json() -> String {
    json!([
        { "token": ALICE, "id": "alice", "name": "Alice", "email": "alice@example.com", "admin": true },
        { "sha256": hex::encode(Sha256::digest(BOB.as_bytes())), "id": "bob", "name": "Bob" },
    ])
    .to_string()
}

#[tokio::test]
async fn static_tokens_sign_in_who_they_name_and_no_one_else() {
    let auth = RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap();
    assert_eq!(auth.mode(), AuthMode::Token);
    let alice = auth.verify(ALICE).await.unwrap();
    assert_eq!(alice.identity.token_identifier, "token|alice");
    assert_eq!((alice.identity.name.as_str(), alice.identity.email.as_str()), ("Alice", "alice@example.com"));
    assert!(alice.is_admin);
    // A token kept only as its hash signs in as well.
    let bob = auth.verify(BOB).await.unwrap();
    assert_eq!((bob.identity.token_identifier.as_str(), bob.is_admin), ("token|bob", false));
    for wrong in ["", "alice", &ALICE[1..], &format!("{ALICE}x"), ADMIN] {
        assert!(auth.verify(wrong).await.is_none(), "{wrong}");
    }
    assert!(auth.is_admin_token(ADMIN));
    assert!(!auth.is_admin_token(ALICE));

    for (bad, why) in [
        (json!([]), "at least one"),
        (json!([{ "token": "short", "id": "a" }]), "shorter than 32"),
        (json!([{ "token": ALICE }]), "needs an id"),
        (json!([{ "token": ALICE, "sha256": "00", "id": "a" }]), "exactly one"),
        (json!([{ "token": ALICE, "id": "a" }, { "token": ALICE, "id": "b" }]), "listed twice"),
        (json!([{ "token": ALICE, "id": "a" }, { "token": BOB, "id": "a" }]), "id is listed twice"),
        (json!([{ "token": ALICE, "id": "a b" }]), "needs an id"),
        (json!([{ "token": ALICE, "id": "a", "role": "x" }]), "not a JSON array"),
    ] {
        let err = RemoteAuth::tokens(&bad.to_string(), None).err().unwrap_or_else(|| panic!("{bad} was taken"));
        assert!(format!("{err:#}").contains(why), "{bad}: {err:#}");
    }
    assert!(RemoteAuth::tokens(&tokens_json(), Some("too-short")).is_err());
}

// ----- WorkOS -----

struct Keys {
    rsa: RsaKeyPair,
    ec: EcdsaKeyPair,
    rotated: EcdsaKeyPair,
}

fn keys() -> Keys {
    let rng = SystemRandom::new();
    let rsa = RsaKeyPair::from_pkcs8(&base64::engine::general_purpose::STANDARD.decode(RSA_PKCS8).unwrap()).unwrap();
    let ec = |rng: &SystemRandom| {
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, rng).unwrap();
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), rng).unwrap()
    };
    Keys { rsa, ec: ec(&rng), rotated: ec(&rng) }
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn rsa_jwk(kid: &str, key: &RsaKeyPair) -> Value {
    let c = signature::RsaPublicKeyComponents::<Vec<u8>>::from(key.public());
    json!({ "kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256", "n": b64(&c.n), "e": b64(&c.e) })
}

fn ec_jwk(kid: &str, key: &EcdsaKeyPair) -> Value {
    let p = key.public_key().as_ref();
    json!({ "kty": "EC", "crv": "P-256", "kid": kid, "x": b64(&p[1..33]), "y": b64(&p[33..65]) })
}

fn signing_input(alg: &str, kid: &str, claims: &Value) -> String {
    let header = json!({ "alg": alg, "kid": kid, "typ": "JWT" });
    format!("{}.{}", b64(header.to_string().as_bytes()), b64(claims.to_string().as_bytes()))
}

fn rs256(key: &RsaKeyPair, kid: &str, claims: &Value) -> String {
    let input = signing_input("RS256", kid, claims);
    let mut sig = vec![0; key.public().modulus_len()];
    key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), input.as_bytes(), &mut sig).unwrap();
    format!("{input}.{}", b64(&sig))
}

fn es256(key: &EcdsaKeyPair, kid: &str, claims: &Value) -> String {
    let input = signing_input("ES256", kid, claims);
    let sig = key.sign(&SystemRandom::new(), input.as_bytes()).unwrap();
    format!("{input}.{}", b64(sig.as_ref()))
}

const ISSUER: &str = "https://api.workos.com/user_management/client_test";

fn now() -> i64 {
    jiff::Timestamp::now().as_second()
}

/// The organization the test cores serve, and another one WorkOS also signs tokens for.
const ORG_A: &str = "org_01AAAA";
const ORG_B: &str = "org_01BBBB";

fn claims(sub: &str) -> Value {
    json!({ "iss": ISSUER, "sub": sub, "aud": ["krnl", "other"], "exp": now() + 300, "iat": now(), "org_id": ORG_A,
            "email": format!("{sub}@example.com"), "first_name": "Ada", "last_name": "Lovelace", "role": "member" })
}

/// A JWKS endpoint whose key set a test can change, counting how often it is fetched.
struct Jwks {
    url: Url,
    keys: Arc<std::sync::Mutex<Value>>,
    fetches: Arc<AtomicUsize>,
}

fn jwks(initial: Value) -> Jwks {
    let keys = Arc::new(std::sync::Mutex::new(initial));
    let fetches = Arc::new(AtomicUsize::new(0));
    let (k, f) = (keys.clone(), fetches.clone());
    let router = axum::Router::new().route(
        "/sso/jwks/client_test",
        axum::routing::get(move || {
            let (k, f) = (k.clone(), f.clone());
            async move {
                f.fetch_add(1, Ordering::SeqCst);
                axum::Json(k.lock().unwrap().clone())
            }
        }),
    );
    let addr = spawn_on_own_thread(router);
    Jwks { url: Url::parse(&format!("http://{addr}/sso/jwks/client_test")).unwrap(), keys, fetches }
}

fn workos_config(jwks: &Jwks, refresh: Duration) -> WorkosConfig {
    let mut config = WorkosConfig::new(jwks.url.clone(), ISSUER);
    config.audience = Some("krnl".into());
    config.admin_roles = vec!["admin".into()];
    config.refresh_at_most_every = refresh;
    config.org_id = Some(ORG_A.into());
    config
}

fn workos(jwks: &Jwks, refresh: Duration) -> RemoteAuth {
    RemoteAuth::workos(workos_config(jwks, refresh), None).unwrap()
}

#[tokio::test]
async fn workos_tokens_are_checked_against_the_published_keys() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa), ec_jwk("ec-1", &k.ec)] }));
    let auth = workos(&set, REFRESH_AT_MOST_EVERY);

    let rs = auth.verify(&rs256(&k.rsa, "rsa-1", &claims("user_01"))).await.unwrap();
    assert_eq!(rs.identity.token_identifier, "workos|user_01");
    assert_eq!((rs.identity.name.as_str(), rs.identity.email.as_str()), ("Ada Lovelace", "user_01@example.com"));
    assert!(!rs.is_admin);
    let mut admin = claims("user_02");
    admin["role"] = json!("admin");
    admin["aud"] = json!("krnl");
    let es = auth.verify(&es256(&k.ec, "ec-1", &admin)).await.unwrap();
    assert_eq!(es.identity.token_identifier, "workos|user_02");
    assert!(es.is_admin);
    // The key set was fetched once and kept.
    assert_eq!(set.fetches.load(Ordering::SeqCst), 1);

    let with = |change: &dyn Fn(&mut Value)| {
        let mut c = claims("user_03");
        change(&mut c);
        c
    };
    let refused = [
        ("wrong issuer", rs256(&k.rsa, "rsa-1", &with(&|c| c["iss"] = json!("https://evil.example")))),
        ("expired", rs256(&k.rsa, "rsa-1", &with(&|c| c["exp"] = json!(now() - 120)))),
        ("not yet", rs256(&k.rsa, "rsa-1", &with(&|c| c["nbf"] = json!(now() + 600)))),
        ("wrong audience", rs256(&k.rsa, "rsa-1", &with(&|c| c["aud"] = json!("someone-else")))),
        (
            "no audience",
            rs256(
                &k.rsa,
                "rsa-1",
                &with(&|c| {
                    c.as_object_mut().unwrap().remove("aud");
                }),
            ),
        ),
        ("no subject", rs256(&k.rsa, "rsa-1", &with(&|c| c["sub"] = json!("")))),
        (
            "no expiry",
            rs256(
                &k.rsa,
                "rsa-1",
                &with(&|c| {
                    c.as_object_mut().unwrap().remove("exp");
                }),
            ),
        ),
        ("another key's signature", es256(&k.rotated, "ec-1", &claims("user_03"))),
        ("alg that does not fit the key", es256(&k.ec, "rsa-1", &claims("user_03"))),
        ("RS256 named for an EC key", rs256(&k.rsa, "ec-1", &claims("user_03"))),
        ("alg none", format!("{}.", signing_input("none", "rsa-1", &claims("user_03")))),
        ("HS256", {
            let input = signing_input("HS256", "rsa-1", &claims("user_03"));
            format!("{input}.{}", b64(b"mac"))
        }),
        ("not a JWT", "abc.def".into()),
        ("tampered claims", {
            let good = rs256(&k.rsa, "rsa-1", &claims("user_03"));
            let parts: Vec<&str> = good.split('.').collect();
            let mut forged = claims("user_admin");
            forged["role"] = json!("admin");
            format!("{}.{}.{}", parts[0], b64(forged.to_string().as_bytes()), parts[2])
        }),
    ];
    for (why, token) in refused {
        assert!(auth.verify(&token).await.is_none(), "{why} was taken");
    }
}

#[tokio::test]
async fn an_unknown_key_id_fetches_the_keys_again_but_not_more_often_than_allowed() {
    let k = keys();
    let set = jwks(json!({ "keys": [ec_jwk("ec-1", &k.ec)] }));
    let auth = workos(&set, Duration::ZERO);
    assert!(auth.verify(&es256(&k.ec, "ec-1", &claims("user_01"))).await.is_some());
    let rotated = es256(&k.rotated, "ec-2", &claims("user_01"));
    assert!(auth.verify(&rotated).await.is_none());
    assert_eq!(set.fetches.load(Ordering::SeqCst), 2);
    // WorkOS rotates its keys: the new one is found by fetching again on its unknown id.
    *set.keys.lock().unwrap() = json!({ "keys": [ec_jwk("ec-1", &k.ec), ec_jwk("ec-2", &k.rotated)] });
    assert!(auth.verify(&rotated).await.is_some());
    assert_eq!(set.fetches.load(Ordering::SeqCst), 3);
    // Known keys are not fetched again.
    assert!(auth.verify(&es256(&k.ec, "ec-1", &claims("user_04"))).await.is_some());
    assert_eq!(set.fetches.load(Ordering::SeqCst), 3);

    // With the usual limit, made-up key ids cannot make the core fetch over and over.
    let limited = jwks(json!({ "keys": [ec_jwk("ec-1", &k.ec)] }));
    let auth = workos(&limited, REFRESH_AT_MOST_EVERY);
    for n in 0..5 {
        assert!(auth.verify(&es256(&k.ec, &format!("made-up-{n}"), &claims("x"))).await.is_none());
    }
    assert!(auth.verify(&es256(&k.ec, "ec-1", &claims("x"))).await.is_some());
    // The first load, and one fetch for an unknown id: no more however many are made up.
    assert_eq!(limited.fetches.load(Ordering::SeqCst), 2);
    for n in 5..10 {
        assert!(auth.verify(&es256(&k.ec, &format!("made-up-{n}"), &claims("x"))).await.is_none());
    }
    assert_eq!(limited.fetches.load(Ordering::SeqCst), 2);
}

#[test]
fn a_jwks_url_must_be_https_unless_it_is_this_machine() {
    let config = |url: &str| {
        let mut c = WorkosConfig::new(Url::parse(url).unwrap(), ISSUER);
        c.org_id = Some(ORG_A.into());
        c
    };
    assert!(RemoteAuth::workos(config("http://jwks.example/keys"), None).is_err());
    assert!(RemoteAuth::workos(config("https://api.workos.com/sso/jwks/client_1"), None).is_ok());
    assert!(RemoteAuth::workos(config("http://127.0.0.1:9/keys"), None).is_ok());
}

// ----- Through the routes -----

fn hosted_app(name: &str, auth: RemoteAuth, configure: impl FnOnce(&mut App)) -> (TempDir, Arc<App>) {
    let dir = test_dir(&format!("krnl-hosted-{name}-"));
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[4u8; 32]).unwrap();
    let owner = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
    let mut app = App::new(store, owner, None);
    app.install_remote_auth(auth);
    configure(&mut app);
    (dir, Arc::new(app))
}

struct Answer {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Value,
}

async fn ask(app: &Arc<App>, method: Method, path: &str, headers: &[(&str, &str)], body: Value) -> Answer {
    let mut req = axum::http::Request::builder().method(method).uri(path);
    if !headers.iter().any(|(name, _)| *name == "host") {
        req = req.header("host", "krnl.example.com");
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
    let res = crate::router(app.clone())
        .oneshot(req.header("content-type", "application/json").body(body).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    Answer { status, headers, body: serde_json::from_slice(&bytes).unwrap_or(Value::Null) }
}

async fn rpc(app: &Arc<App>, auth: &[(&str, &str)], kind: &str, path: &str) -> Answer {
    ask(app, Method::POST, "/api/rpc", auth, json!({ "calls": [{ "kind": kind, "path": path, "args": {} }] })).await
}

fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

#[tokio::test]
async fn each_hosted_caller_is_answered_as_themselves() {
    let (_app_dir, app) = hosted_app("tokens", RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), |_| {});
    let alice = bearer(ALICE);
    let bob = bearer(BOB);
    let a = [("authorization", alice.as_str())];
    let b = [("authorization", bob.as_str())];
    assert_eq!(rpc(&app, &a, "mutation", "users:ensure").await.status, StatusCode::OK);
    assert_eq!(rpc(&app, &b, "mutation", "users:ensure").await.status, StatusCode::OK);
    let me = rpc(&app, &a, "query", "users:me").await;
    assert_eq!(me.body["results"][0]["value"]["name"], "Alice", "{}", me.body);
    assert_eq!(rpc(&app, &b, "query", "users:me").await.body["results"][0]["value"]["name"], "Bob");
    assert_eq!(ask(&app, Method::POST, "/api/realtime-token", &a, Value::Null).await.status, StatusCode::OK);

    // The launch token, a wrong token, and no token are all refused.
    let launch = bearer(&app.token);
    for headers in [vec![("authorization", launch.as_str())], vec![("authorization", "Bearer nope")], vec![]] {
        let got = rpc(&app, &headers, "query", "users:me").await;
        assert_eq!(got.status, StatusCode::UNAUTHORIZED, "{headers:?}");
        assert_eq!(
            ask(&app, Method::POST, "/api/realtime-token", &headers, Value::Null).await.status,
            StatusCode::UNAUTHORIZED
        );
    }
    // Two Authorization headers sign no one in, whichever comes first: the launch token never gets through
    // behind another, and a good token is not read past a second one.
    for pair in [[launch.as_str(), alice.as_str()], [launch.as_str(), "Bearer nope"], [alice.as_str(), bob.as_str()]] {
        let headers = [("authorization", pair[0]), ("authorization", pair[1])];
        assert_eq!(rpc(&app, &headers, "query", "users:me").await.status, StatusCode::UNAUTHORIZED, "{pair:?}");
        assert_eq!(
            ask(&app, Method::POST, "/api/realtime-token", &headers, Value::Null).await.status,
            StatusCode::UNAUTHORIZED,
            "{pair:?}"
        );
    }
    // A caller header from outside is thrown away: with no token it signs no one in, and with Bob's
    // token the caller is Bob.
    let forged = encode_caller(&Verified {
        identity: Identity { token_identifier: "token|alice".into(), name: "Alice".into(), email: String::new() },
        is_admin: true,
        expires_at: None,
        workspace_id: None,
    })
    .unwrap();
    let forged = forged.to_str().unwrap();
    assert_eq!(rpc(&app, &[(VERIFIED, forged)], "query", "users:me").await.status, StatusCode::UNAUTHORIZED);
    let got = rpc(&app, &[(VERIFIED, forged), ("authorization", &bob)], "query", "users:me").await;
    assert_eq!(got.body["results"][0]["value"]["name"], "Bob");
    assert_eq!(
        ask(&app, Method::GET, "/api/admin/fence", &[(VERIFIED, forged)], Value::Null).await.status,
        StatusCode::UNAUTHORIZED
    );
    // Naming a person is refused in a hosted core, as in the desktop's.
    assert_eq!(
        rpc(&app, &[("authorization", &alice), ("x-krnl-person", "bob")], "query", "users:me").await.status.as_u16(),
        400
    );

    // Only an admin caller or the admin token reach the admin routes.
    assert_eq!(ask(&app, Method::GET, "/api/admin/fence", &b, Value::Null).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        ask(&app, Method::GET, "/api/admin/fence", &a, Value::Null).await.body,
        json!({ "ok": true, "readOnly": false })
    );
    let admin = bearer(ADMIN);
    assert_eq!(
        ask(&app, Method::GET, "/api/admin/fence", &[("authorization", &admin)], Value::Null).await.status,
        StatusCode::OK
    );
    // The admin token alone signs no one in.
    assert_eq!(rpc(&app, &[("authorization", &admin)], "query", "users:me").await.status, StatusCode::UNAUTHORIZED);
    // Nothing that is the app's own window is a hosted caller.
    let mut h = axum::http::HeaderMap::new();
    h.insert("authorization", HeaderValue::from_str(&launch).unwrap());
    assert!(!crate::authorized(&app, &h));

    let health = ask(&app, Method::GET, "/api/health", &[], Value::Null).await;
    assert_eq!(health.status, StatusCode::OK);
    assert_eq!((health.body["mode"].clone(), health.body["readOnly"].clone()), (json!("hosted"), json!(false)));
    assert_eq!(health.body["version"], env!("CARGO_PKG_VERSION"));
}

#[tokio::test]
async fn a_workos_caller_signs_in_with_their_access_token() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let (_app_dir, app) = hosted_app("workos", workos(&set, REFRESH_AT_MOST_EVERY), |_| {});
    let token = bearer(&rs256(&k.rsa, "rsa-1", &claims("user_42")));
    let auth = [("authorization", token.as_str())];
    let ensured = rpc(&app, &auth, "mutation", "users:ensure").await;
    assert_eq!(ensured.body["results"][0]["status"], "success", "{}", ensured.body);
    let me = rpc(&app, &auth, "query", "users:me").await.body;
    assert_eq!(me["results"][0]["value"]["name"], "Ada Lovelace", "{me}");
    let expired = bearer(&rs256(&k.rsa, "rsa-1", &{
        let mut c = claims("user_42");
        c["exp"] = json!(now() - 3600);
        c
    }));
    assert_eq!(rpc(&app, &[("authorization", &expired)], "query", "users:me").await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn cloud_profiles_require_the_workspace_key_and_the_same_verified_token() {
    const DASHBOARD: &str = "https://dashboard.example.com";
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let auth = RemoteAuth::workos(workos_config(&set, REFRESH_AT_MOST_EVERY), Some(ADMIN)).unwrap();
    let (_dir, app) = hosted_app("cloud", auth, |app| app.set_session_origin(DASHBOARD.into()));
    let mut claims = claims("user_42");
    for field in ["email", "first_name", "last_name"] {
        claims.as_object_mut().unwrap().remove(field);
    }
    let token = rs256(&k.rsa, "rsa-1", &claims);
    let body = json!({"token":token, "email":"forged@example.test","name":"Forged"});
    let post = async |headers: &[(&str, &str)]| ask(&app, Method::POST, "/auth/session", headers, body.clone()).await;
    let origin = ("origin", DASHBOARD);
    let legacy = post(&[origin]).await;
    assert_eq!(legacy.status, StatusCode::OK);
    assert!(legacy.body["user"]["email"] == "");
    let email = "verified@example.test";
    for signed in [
        cloud_profile::sign(BOB, &token, "Other key", Some(email), true),
        cloud_profile::sign(ADMIN, "another token", "Other token", Some(email), true),
    ] {
        let response = post(&[origin, (cloud_profile::HEADER, &signed)]).await;
        assert_eq!(response.status, StatusCode::OK);
        assert!(response.body["user"]["email"] == "");
        assert_eq!(response.body["user"]["firstName"], "");
    }
    for (name, expected) in [("  Ada  ", "Ada".to_owned()), (&"🙂".repeat(35), "🙂".repeat(30))] {
        let signed = cloud_profile::sign(ADMIN, &token, name, Some(email), false);
        let response = post(&[origin, (cloud_profile::HEADER, &signed)]).await;
        assert_eq!(response.status, StatusCode::OK);
        assert!(response.body["user"]["email"] == email);
        assert_eq!(response.body["user"]["firstName"], expected);
    }
}

#[tokio::test]
async fn hosted_first_handoff_opens_the_purchased_workspace_for_solo_and_team() {
    use crate::hosted::provisioning::{bind_workspace, BACKUP_PATH, BOOTSTRAP_PATH, HOST};
    use crate::storage_s3::{tests::mock_s3, S3Client};

    const OWNER: &str = "user_owner";
    const DASHBOARD: &str = "https://dashboard.example.com";
    const PUBLIC: &str = "https://krnl.example.com";
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    for org in [None, Some(ORG_A)] {
        let id = uuid::Uuid::new_v4();
        let s3 = mock_s3();
        let storage = s3.config(&format!("workspaces/{id}"));
        let mut config = workos_config(&set, REFRESH_AT_MOST_EVERY);
        config.org_id = org.map(str::to_owned);
        config.subject = org.is_none().then(|| OWNER.to_owned());
        let dir = test_dir("krnl-hosted-purchase-");
        let store = Store::open(&dir.path().join("krnl.db"), &[4; 32]).unwrap();
        bind_workspace(&store, Some(id), true).unwrap();
        let identity = Identity { token_identifier: "local|owner".into(), name: String::new(), email: String::new() };
        let mut app = App::new(store, identity, None);
        app.install_remote_auth(RemoteAuth::workos(config, Some(ADMIN)).unwrap());
        app.set_provisioned_workspace(Some(id));
        app.set_public_origin(PUBLIC.parse().unwrap());
        app.set_session_origin(DASHBOARD.into());
        app.install_maintenance([4; 32]).unwrap();
        app.install_blob_store(storage.clone());
        app.install_backups(crate::backup::BackupConfig::new(Duration::from_secs(3600), 24).unwrap()).unwrap();
        let app = Arc::new(app);
        let admin = bearer(ADMIN);
        let headers = [("host", HOST), ("authorization", admin.as_str())];
        let input =
            json!({"workspaceId": id, "name": "Purchased workspace", "ownerSubject": OWNER, "organisation": org});
        let prior = ask(&app, Method::POST, BACKUP_PATH, &headers, Value::Null).await;
        assert_eq!(prior.status, StatusCode::OK, "{}", prior.body);
        let mut bad = input.clone();
        bad["organisation"] = json!("org_wrong");
        assert_eq!(ask(&app, Method::POST, BOOTSTRAP_PATH, &headers, bad).await.status, StatusCode::CONFLICT);
        let bootstrapped = ask(&app, Method::POST, BOOTSTRAP_PATH, &headers, input.clone()).await;
        assert_eq!(bootstrapped.status, StatusCode::OK, "{}", bootstrapped.body);
        assert_ne!(bootstrapped.body["reference"], prior.body["reference"]);
        let mut other_owner = input.clone();
        other_owner["ownerSubject"] = json!("user_different");
        assert_eq!(ask(&app, Method::POST, BOOTSTRAP_PATH, &headers, other_owner).await.status, StatusCode::CONFLICT);
        let replay = ask(&app, Method::POST, BOOTSTRAP_PATH, &headers, input).await;
        assert_eq!(replay.status, StatusCode::OK);
        assert_eq!(replay.body, bootstrapped.body);

        let mut claims = claims(OWNER);
        claims["role"] = json!("admin");
        for field in ["email", "first_name", "last_name"] {
            claims.as_object_mut().unwrap().remove(field);
        }
        let token = rs256(&k.rsa, "rsa-1", &claims);
        let profile = cloud_profile::sign(ADMIN, &token, "Ada Lovelace", Some("ada@example.test"), false);
        let headers = [("origin", DASHBOARD), (cloud_profile::HEADER, profile.as_str())];
        let handoff = ask(&app, Method::POST, "/auth/session", &headers, json!({"token": token})).await;
        assert_eq!(handoff.status, StatusCode::OK);
        let cookie = cookie_pair(&handoff.headers, "__Host-krnl_session").unwrap();
        let session =
            ask(&app, Method::POST, "/api/auth/token", &[("cookie", &cookie), ("origin", PUBLIC)], json!({})).await;
        assert_eq!(session.status, StatusCode::OK, "{}", session.body);
        let access = bearer(session.body["accessToken"].as_str().unwrap());
        let auth = [("authorization", access.as_str())];
        assert_eq!(rpc(&app, &auth, "mutation", "users:ensure").await.status, StatusCode::OK);
        let me = rpc(&app, &auth, "query", "users:me").await.body;
        assert_eq!(me["results"][0]["value"]["name"], "Ada Lovelace");
        assert!(me["results"][0]["value"]["email"] == "ada@example.test");
        let mine = rpc(&app, &auth, "query", "workspaces:mine").await.body;
        let workspaces = mine["results"][0]["value"].as_array().expect("owner's workspace list");
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0]["name"], "Purchased workspace");
        assert_eq!(workspaces[0]["role"], "owner");
        let selected = &me["results"][0]["value"]["lastWorkspaceId"];
        assert_eq!(*selected, workspaces[0]["_id"]);

        let restored_path = dir.path().join("first-backup.db");
        let restore = crate::backup::RestoreOptions {
            backup: Some(bootstrapped.body["reference"].as_str().unwrap().to_owned()),
            ..Default::default()
        };
        crate::backup::restore(&S3Client::new(storage), &restored_path, &[4; 32], &restore).unwrap();
        let restored = Store::open(&restored_path, &[4; 32]).unwrap();
        restored
            .read(|r| {
                let workspace = r.get(krnl_core::Table::Workspaces, selected.as_str().unwrap())?.unwrap();
                assert_eq!(workspace["name"], "Purchased workspace");
                let owner = &me["results"][0]["value"]["_id"];
                assert_eq!(workspace["createdBy"], *owner);
                assert!(r.get(krnl_core::Table::Users, owner.as_str().unwrap())?.is_some());
                let membership = r
                    .first(krnl_core::Table::Members, &[("workspaceId", selected.clone()), ("userId", owner.clone())])?
                    .unwrap();
                assert_eq!(membership["role"], "owner");
                Ok(())
            })
            .unwrap();
    }
}

#[tokio::test]
async fn a_name_the_server_was_not_set_up_with_is_told_what_to_check() {
    let (_app_dir, app) = hosted_app("wrong-host", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_allowed_hosts(vec!["krnl.example.com".into()]);
    });
    let get = async |host: &str| {
        let req = axum::http::Request::builder().uri("/auth/sign-in").header("host", host).body(Body::empty()).unwrap();
        let res = crate::router(app.clone()).oneshot(req).await.unwrap();
        let (status, headers) = (res.status(), res.headers().clone());
        let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        (status, headers, String::from_utf8_lossy(&body).into_owned())
    };
    for (host, asked) in [
        ("localhost:8080", "asked for localhost,"),
        ("other.example.com", "asked for other.example.com,"),
        ("<b>x</b>", "asked for that address,"),
    ] {
        let (status, headers, body) = get(host).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(headers[header::CONTENT_TYPE], "text/plain; charset=utf-8");
        assert!(body.starts_with("Wrong host.") && body.contains(asked), "{body}");
        assert!(body.contains("KRNL_ALLOWED_HOSTS") && body.contains("Host header"), "{body}");
        assert!(!body.contains("krnl.example.com") && !body.contains('<'), "{body}");
    }
    assert_eq!(get("KRNL.example.com:8443").await.0, StatusCode::OK);
}

#[tokio::test]
async fn browsers_at_allowed_origins_are_answered_and_others_are_not() {
    let cors =
        crate::hosted::Cors::new(["https://app.krnl.studio".to_owned(), "http://localhost:5173/".into()]).unwrap();
    let (_app_dir, app) = hosted_app("cors", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_cors(cors);
        app.set_allowed_hosts(vec!["krnl.example.com".into()]);
    });
    let pre = [
        ("origin", "https://app.krnl.studio"),
        ("access-control-request-method", "POST"),
        ("access-control-request-headers", "authorization, content-type"),
    ];
    let got = ask(&app, Method::OPTIONS, "/api/rpc", &pre, Value::Null).await;
    assert_eq!(got.status, StatusCode::NO_CONTENT);
    assert_eq!(got.headers["access-control-allow-origin"], "https://app.krnl.studio");
    assert_eq!(got.headers["access-control-allow-headers"], "authorization, content-type");
    assert_eq!(got.headers["access-control-allow-credentials"], "true");
    assert!(got.headers["access-control-allow-methods"].to_str().unwrap().contains("POST"));
    let alice = bearer(ALICE);
    let got = ask(
        &app,
        Method::POST,
        "/api/rpc",
        &[("origin", "http://localhost:5173"), ("authorization", &alice)],
        json!({ "calls": [] }),
    )
    .await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(got.headers["access-control-allow-origin"], "http://localhost:5173");
    assert!(got.headers["access-control-expose-headers"].to_str().unwrap().contains("x-request-id"));
    // Another origin gets no CORS headers, so its page cannot read the answer.
    let got = ask(
        &app,
        Method::OPTIONS,
        "/api/rpc",
        &[("origin", "https://evil.example"), ("access-control-request-method", "POST")],
        Value::Null,
    )
    .await;
    assert!(!got.headers.contains_key("access-control-allow-origin"));
    let got = ask(
        &app,
        Method::POST,
        "/api/rpc",
        &[("origin", "https://evil.example"), ("authorization", &alice)],
        json!({ "calls": [] }),
    )
    .await;
    assert!(!got.headers.contains_key("access-control-allow-origin"));

    // The host check: the names it was told, any port.
    let other = axum::http::Request::builder()
        .uri("/api/health")
        .header("host", "rebound.example:8080")
        .body(Body::empty())
        .unwrap();
    assert_eq!(crate::router(app.clone()).oneshot(other).await.unwrap().status(), StatusCode::FORBIDDEN);
    let ours = axum::http::Request::builder()
        .uri("/api/health")
        .header("host", "KRNL.example.com:443")
        .body(Body::empty())
        .unwrap();
    assert_eq!(crate::router(app.clone()).oneshot(ours).await.unwrap().status(), StatusCode::OK);
    // A platform's health check (Fly's) asks by the machine's own address: /healthz alone answers it,
    // and only to GET or HEAD.
    let probe = |method: Method, uri: &str| {
        let req = axum::http::Request::builder().method(method).uri(uri).header("host", "172.19.4.2:8080");
        let app = app.clone();
        let req = req.body(Body::empty()).unwrap();
        async move { crate::router(app).oneshot(req).await.unwrap().status() }
    };
    assert_eq!(probe(Method::GET, "/healthz").await, StatusCode::OK);
    assert_eq!(probe(Method::HEAD, "/healthz").await, StatusCode::OK);
    for (method, uri) in [(Method::POST, "/healthz"), (Method::GET, "/healthz/x"), (Method::GET, "/api/health")] {
        assert_eq!(probe(method, uri).await, StatusCode::FORBIDDEN, "{uri}");
    }

    assert!(crate::hosted::Cors::new(["https://app.krnl.studio/path".to_owned()]).is_err());
    assert!(crate::hosted::Cors::new(["not a url".to_owned()]).is_err());
}

#[tokio::test]
async fn a_core_for_one_person_is_unchanged() {
    let (_app_dir, app) = hosted_app("local", RemoteAuth::default(), |_| {});
    assert!(!app.remote_auth.is_remote());
    let launch = bearer(&app.token);
    let req = |host: &str| {
        axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/rpc")
            .header("host", host)
            .header("authorization", &launch)
            .body(Body::from(r#"{"calls":[]}"#))
            .unwrap()
    };
    assert_eq!(crate::router(app.clone()).oneshot(req("127.0.0.1:0")).await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        crate::router(app.clone()).oneshot(req("krnl.example.com")).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let health =
        axum::http::Request::builder().uri("/api/health").header("host", "127.0.0.1:0").body(Body::empty()).unwrap();
    let res = crate::router(app.clone()).oneshot(health).await.unwrap();
    let body: Value = serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        (body["mode"].clone(), body["readOnly"].clone(), body["blobs"].clone()),
        (json!("local"), json!(false), json!("sqlite"))
    );
    // The launch token is the admin on a core for one person.
    let fence = axum::http::Request::builder()
        .uri("/api/admin/fence")
        .header("host", "127.0.0.1:0")
        .header("authorization", &launch)
        .body(Body::empty())
        .unwrap();
    assert_eq!(crate::router(app.clone()).oneshot(fence).await.unwrap().status(), StatusCode::OK);
}

// ----- Tenancy, algorithms, key staleness, token syntax and scope (the review's findings) -----

#[tokio::test]
async fn an_admin_token_from_another_organization_signs_no_one_in() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let auth = workos(&set, REFRESH_AT_MOST_EVERY);
    // Org A's admin is an admin here.
    let mut a_admin = claims("user_a");
    a_admin["role"] = json!("admin");
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &a_admin)).await.unwrap().is_admin);
    // Org B's admin, with a token WorkOS signed with the very same key, is nobody here.
    let mut b_admin = claims("user_b");
    b_admin["org_id"] = json!(ORG_B);
    b_admin["role"] = json!("admin");
    b_admin["roles"] = json!(["admin"]);
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &b_admin)).await.is_none());
    // Nor is a token with no organization at all.
    let mut none = claims("user_c");
    none.as_object_mut().unwrap().remove("org_id");
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &none)).await.is_none());

    // Through the routes: Org B's admin cannot fence Org A's workspace, nor call it.
    let (_app_dir, app) = hosted_app("org-b-admin", workos(&set, REFRESH_AT_MOST_EVERY), |_| {});
    let b = bearer(&rs256(&k.rsa, "rsa-1", &b_admin));
    for method in [Method::GET, Method::POST] {
        let got = ask(&app, method, "/api/admin/fence", &[("authorization", &b)], json!({ "readOnly": true })).await;
        assert_eq!(got.status, StatusCode::UNAUTHORIZED);
    }
    assert!(!app.read_only());
    assert_eq!(rpc(&app, &[("authorization", &b)], "query", "users:me").await.status, StatusCode::UNAUTHORIZED);
    let a = bearer(&rs256(&k.rsa, "rsa-1", &a_admin));
    assert_eq!(
        ask(&app, Method::GET, "/api/admin/fence", &[("authorization", &a)], Value::Null).await.status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn a_solo_core_serves_its_one_person_and_roles_mean_nothing_without_an_organization() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let mut config = workos_config(&set, REFRESH_AT_MOST_EVERY);
    config.org_id = None;
    config.subject = Some("user_solo".into());
    let auth = RemoteAuth::workos(config, None).unwrap();
    let mut solo = claims("user_solo");
    solo.as_object_mut().unwrap().remove("org_id");
    let me = auth.verify(&rs256(&k.rsa, "rsa-1", &solo)).await.unwrap();
    assert!(me.is_admin, "the one person a solo core serves is its admin");
    let mut other = claims("user_other");
    other["role"] = json!("admin");
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &other)).await.is_none());
    // A guest its owner let in signs in too, as nobody's admin, until they are no longer one.
    auth.guests.replace(["workos|user_other".to_owned()].into());
    let guest = auth.verify(&rs256(&k.rsa, "rsa-1", &other)).await.unwrap();
    assert!(!guest.is_admin && auth.cloud_person("workos|user_other") && !auth.cloud_person("workos|user_solo"));
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &claims("user_third"))).await.is_none());
    auth.guests.forget("workos|user_other");
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &other)).await.is_none());

    // With an organization and no subject, a role in it still needs that organization; a subject named
    // with an organization must match too.
    let mut both = workos_config(&set, REFRESH_AT_MOST_EVERY);
    both.subject = Some("user_solo".into());
    let auth = RemoteAuth::workos(both, None).unwrap();
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &claims("user_solo"))).await.is_some());
    assert!(auth.verify(&rs256(&k.rsa, "rsa-1", &claims("user_other"))).await.is_none());

    // No tenant at all: the core refuses to start.
    let mut unbound = workos_config(&set, REFRESH_AT_MOST_EVERY);
    unbound.org_id = None;
    let err = RemoteAuth::workos(unbound.clone(), None).err().unwrap();
    assert!(format!("{err:#}").contains("--workos-org-id"), "{err:#}");
    unbound.subject = Some("  ".into());
    assert!(RemoteAuth::workos(unbound, None).is_err());
}

#[tokio::test]
async fn an_algorithm_not_taken_never_reaches_the_key_set() {
    let k = keys();
    let set = jwks(json!({ "keys": [ec_jwk("ec-1", &k.ec)] }));
    let auth = workos(&set, Duration::ZERO);
    for alg in ["HS256", "none", "RS512", "PS256", "EdDSA"] {
        let input = signing_input(alg, &format!("unknown-{alg}"), &claims("user_01"));
        assert!(auth.verify(&format!("{input}.{}", b64(b"sig"))).await.is_none(), "{alg}");
    }
    assert_eq!(set.fetches.load(Ordering::SeqCst), 0, "a refused algorithm made the core fetch keys");
}

#[tokio::test]
async fn keys_held_too_long_without_a_fetch_are_not_trusted() {
    let k = keys();
    let set = jwks(json!({ "keys": [ec_jwk("ec-1", &k.ec)] }));
    let mut auth = workos(&set, Duration::ZERO);
    let token = es256(&k.ec, "ec-1", &claims("user_01"));
    assert!(auth.verify(&token).await.is_some());
    // WorkOS's key set stops answering, and the keys held pass the most they may be used stale.
    *set.keys.lock().unwrap() = json!({ "not": "a key set" });
    auth.workos.as_mut().unwrap().config.max_stale = Duration::from_millis(50);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(auth.verify(&token).await.is_none(), "a retired key stayed good past max-stale");
    // Once the key set answers again, the key is fetched and good.
    *set.keys.lock().unwrap() = json!({ "keys": [ec_jwk("ec-1", &k.ec)] });
    auth.workos.as_mut().unwrap().config.max_stale = MAX_STALE;
    assert!(auth.verify(&token).await.is_some());
}

#[tokio::test]
async fn made_up_key_ids_do_not_hold_off_the_refresh_of_old_keys() {
    let k = keys();
    let set = jwks(json!({ "keys": [ec_jwk("ec-1", &k.ec)] }));
    let auth = workos(&set, REFRESH_AT_MOST_EVERY);
    assert!(auth.verify(&es256(&k.ec, "ec-1", &claims("x"))).await.is_some());
    // A made-up key id spends the unknown-key fetch.
    assert!(auth.verify(&es256(&k.ec, "made-up", &claims("x"))).await.is_none());
    assert_eq!(set.fetches.load(Ordering::SeqCst), 2);
    // The keys held grow old: their refresh is on its own timer, so it still happens.
    let Some(old) = Instant::now().checked_sub(KEYS_LIVE_FOR + Duration::from_secs(1)) else { return };
    auth.workos.as_ref().unwrap().keys.write().unwrap().fetched = Some(old);
    assert!(auth.verify(&es256(&k.ec, "ec-1", &claims("x"))).await.is_some());
    assert_eq!(set.fetches.load(Ordering::SeqCst), 3);
}

#[test]
fn static_tokens_must_be_bearer_tokens() {
    for bad in [
        "                                        ".to_owned(),
        format!(" {ALICE}"),
        format!("{ALICE}\n"),
        format!("{ALICE}\u{7}"),
        "alice token with spaces 0123456789abcdef".into(),
        "alice,token;0123456789abcdef0123456789abc".into(),
        "=".repeat(40),
    ] {
        let spec = json!([{ "token": bad, "id": "a" }]).to_string();
        assert!(RemoteAuth::tokens(&spec, None).is_err(), "{bad:?} was taken");
    }
    let good = json!([{ "token": "Abc-._~+/0123456789abcdef0123456789==", "id": "a" }]).to_string();
    assert!(RemoteAuth::tokens(&good, None).is_ok());
    assert!(admin_token_hash(Some("admin token with a space in it 0123456789")).is_err());
    let bad_scope = json!([{ "token": ALICE, "id": "a", "workspace_id": "../other" }]).to_string();
    assert!(RemoteAuth::tokens(&bad_scope, None).is_err());
}

#[tokio::test]
async fn a_token_limited_to_one_workspace_reaches_no_other() {
    let scoped = "scoped-token-0123456789abcdef0123456789ab";

    let dir = test_dir("krnl-hosted-scope-");
    let db = dir.path().join("krnl.db");
    let ada = Identity { token_identifier: "token|ada".into(), name: "Ada".into(), email: String::new() };
    // Ada makes two workspaces, signed in with her unlimited token.
    let (first, second, user) = {
        let app = Arc::new(App::new(Store::open_for_test(&db, &[4u8; 32]).unwrap(), ada.clone(), None));
        let call = |path: &str, args: Value| {
            let body = json!({ "calls": [{ "kind": "mutation", "path": path, "args": args }] });
            let app = app.clone();
            let ada = ada.clone();
            async move { crate::rpc::handle_as(app, ada, body).await["results"][0]["value"].clone() }
        };
        call("users:ensure", json!({})).await;
        let first = call("workspaces:create", json!({ "name": "One" })).await.as_str().unwrap().to_owned();
        let second = call("workspaces:create", json!({ "name": "Two" })).await.as_str().unwrap().to_owned();
        let user = app.store.read(|r| Ok(crate::rpc::Ctx::new(&app, &ada).user(r)?.unwrap())).unwrap();
        // Her limited token signs in the same person.
        let user = user["_id"].as_str().unwrap().to_owned();
        app.store
            .write(|w| krnl_store::sign_in::bind(w, "token|ada-one", &user, krnl_store::sign_in::Via::Import))
            .unwrap();
        (first, second, user)
    };
    let tokens = json!([
        { "token": ALICE, "id": "ada" },
        { "token": scoped, "id": "ada-one", "workspace_id": first },
    ])
    .to_string();
    let auth = RemoteAuth::tokens(&tokens, None).unwrap();
    assert_eq!(auth.workspace_scope("token|ada-one"), Some(first.as_str()));
    assert_eq!(auth.workspace_scope("token|ada"), None);
    let mut app = App::new(Store::open_for_test(&db, &[4u8; 32]).unwrap(), ada.clone(), None);
    app.install_remote_auth(auth);
    let app = Arc::new(app);
    let all = bearer(ALICE);
    let one = bearer(scoped);
    let mine = |token: String| {
        let app = app.clone();
        async move {
            let got = rpc(&app, &[("authorization", &token)], "query", "workspaces:mine").await;
            let ids: Vec<String> = got.body["results"][0]["value"]
                .as_array()
                .unwrap_or_else(|| panic!("{}", got.body))
                .iter()
                .map(|w| w["_id"].as_str().unwrap().to_owned())
                .collect();
            ids
        }
    };
    let mut both = mine(all.clone()).await;
    both.sort();
    let mut want = vec![first.clone(), second.clone()];
    want.sort();
    assert_eq!(both, want);
    assert_eq!(mine(one.clone()).await, vec![first.clone()]);
    let get = |token: &str, ws: &str| {
        let body = json!({ "calls": [{ "kind": "query", "path": "workspaces:get", "args": { "workspaceId": ws } }] });
        let (app, token) = (app.clone(), token.to_owned());
        async move { ask(&app, Method::POST, "/api/rpc", &[("authorization", &token)], body).await.body }
    };
    let ok = get(&one, &first).await;
    assert_eq!(ok["results"][0]["status"], "success", "{ok}");
    let refused = get(&one, &second).await;
    assert!(
        refused["results"][0]["status"] == "error" || refused["results"][0]["value"].is_null(),
        "a limited token reached another workspace: {refused}"
    );
    assert_eq!(get(&all, &second).await["results"][0]["status"], "success");
    // Its realtime pass names only its workspace.
    let pass = ask(&app, Method::POST, "/api/realtime-token", &[("authorization", &one)], Value::Null).await;
    let token = pass.body["pass"]["token"].as_str().unwrap();
    let claims = crate::realtime::verify(&app.secrets.realtime, token).unwrap();
    assert!(claims.workspaces.contains_key(&first) && !claims.workspaces.contains_key(&second), "{user}");
    // An account-wide export would carry the other workspace: refused for the limited token, its every
    // page included, while the unlimited one still exports.
    let call = |token: &str, kind: &str, path: &str, args: Value| {
        let body = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        let (app, token) = (app.clone(), token.to_owned());
        async move { ask(&app, Method::POST, "/api/rpc", &[("authorization", &token)], body).await.body }
    };
    for (path, args) in [
        ("exports:personalPlan", json!({})),
        ("exports:personalPage", json!({ "table": "workspaces", "cursor": null })),
        ("exports:personalPage", json!({ "table": "members", "cursor": null })),
    ] {
        let got = call(&one, "query", path, args.clone()).await;
        assert_eq!(got["results"][0]["status"], "error", "{path} {args}: {got}");
        let text = got.to_string();
        assert!(!text.contains(&second), "a limited token's export named the other workspace: {text}");
        let full = call(&all, "query", path, args.clone()).await;
        assert_eq!(full["results"][0]["status"], "success", "{path} {args}: {full}");
    }
    // Renaming the account would change the name the other workspace's members see: refused.
    let renamed = call(&one, "mutation", "users:rename", json!({ "name": "Mallory" })).await;
    assert_eq!(renamed["results"][0]["status"], "error", "{renamed}");
    let names: Vec<String> = app
        .store
        .read(|r| {
            Ok(r.conn()
                .prepare("select json_extract(doc, '$.name') from members where json_extract(doc, '$.userId') = ?1")?
                .query_map([&user], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?)
        })
        .unwrap();
    assert!(!names.is_empty() && names.iter().all(|n| n == "Ada"), "{names:?}");
    assert_eq!(
        call(&all, "mutation", "users:rename", json!({ "name": "Ada L" })).await["results"][0]["status"],
        "success"
    );
    // History is the account's own, not one workspace's: a limited token neither reads it (so it never
    // searches what was recorded while working in the other workspace) nor clears it, nor deletes the
    // account; the unlimited one still does.
    for (kind, path, args) in [
        ("query", "history:search", json!({ "q": "launch" })),
        ("query", "history:list", json!({ "paginationOpts": { "numItems": 5, "cursor": null } })),
        ("query", "history:map", json!({})),
        ("query", "history:facets", json!({})),
        ("query", "history:projects", json!({})),
        ("query", "historyWeb:importedCounts", json!({ "source": "claude" })),
        ("query", "accountDeletion:preview", json!({})),
        ("mutation", "history:clear", json!({})),
        ("mutation", "accountDeletion:cancel", json!({})),
    ] {
        let got = call(&one, kind, path, args.clone()).await;
        assert_eq!(got["results"][0]["status"], "error", "{path}: {got}");
        assert!(got.to_string().contains("limited to one workspace"), "{path}: {got}");
    }
    let jobs = |app: &App| {
        app.store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select count(*) from _scheduled_functions where doc ->> '$.name' = 'history:clearBatch'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .unwrap()
    };
    assert_eq!(jobs(&app), 0, "a limited token scheduled clearing the account's History");
    for (kind, path, args) in [
        ("query", "history:search", json!({ "q": "launch" })),
        ("query", "history:map", json!({})),
        ("mutation", "history:clear", json!({})),
    ] {
        let got = call(&all, kind, path, args.clone()).await;
        assert_eq!(got["results"][0]["status"], "success", "{path}: {got}");
    }
    assert_eq!(jobs(&app), 1);
    // MCP connections are made per workspace: a limited token sees and revokes only its workspace's, so it
    // neither learns the other workspace's name nor cuts the connections made there.
    let grant = |ws: &str| {
        let grant = crate::functions::fields(json!({ "clientId": "client", "userId": user, "workspaceId": ws,
                                                     "scope": "read", "createdAt": 1 }));
        app.store.write(|w| w.insert(krnl_core::Table::McpGrants, grant)).unwrap()
    };
    let (here, there) = (grant(&first), grant(&second));
    let list = json!({ "paginationOpts": { "numItems": 10, "cursor": null } });
    let listed = |got: Value| -> Vec<String> {
        let page = got["results"][0]["value"]["page"].as_array().unwrap_or_else(|| panic!("{got}")).clone();
        page.iter().map(|g| g["id"].as_str().unwrap().to_owned()).collect()
    };
    let limited = call(&one, "query", "mcpOAuth:list", list.clone()).await;
    assert!(!limited.to_string().contains("Two"), "a limited token learned the other workspace: {limited}");
    assert_eq!(listed(limited), vec![here.clone()]);
    assert_eq!(listed(call(&all, "query", "mcpOAuth:list", list).await).len(), 2);
    let revoked = call(&one, "mutation", "mcpOAuth:revoke", json!({ "grantId": there })).await;
    assert_eq!(revoked["results"][0]["status"], "error", "{revoked}");
    call(&one, "mutation", "mcpOAuth:revokeMany", json!({ "grantIds": [here, there] })).await;
    let revoked_at = |id: &str| {
        app.store.read(|r| r.get(krnl_core::Table::McpGrants, id)).unwrap().unwrap().contains_key("revokedAt")
    };
    assert!(revoked_at(&here), "a limited token could not revoke its own workspace's connection");
    assert!(!revoked_at(&there), "a limited token revoked another workspace's connection");
}

#[tokio::test]
async fn a_realtime_pass_ends_when_the_sign_in_does() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let (_app_dir, app) = hosted_app("pass-cap", workos(&set, REFRESH_AT_MOST_EVERY), |_| {});
    let mut short = claims("user_short");
    let exp = now() + 90;
    short["exp"] = json!(exp);
    let token = bearer(&rs256(&k.rsa, "rsa-1", &short));
    let auth = [("authorization", token.as_str())];
    assert_eq!(rpc(&app, &auth, "mutation", "users:ensure").await.status, StatusCode::OK);
    let got = ask(&app, Method::POST, "/api/realtime-token", &auth, Value::Null).await;
    assert_eq!(got.status, StatusCode::OK, "{}", got.body);
    assert_eq!(got.body["pass"]["expiresAt"], json!(exp as u64 * 1000), "{}", got.body);
    // Unbounded, a pass lasts its usual ten minutes.
    let p = crate::realtime::pass(b"k", Some("u"), &[], None);
    assert!(p["pass"]["expiresAt"].as_u64().unwrap() >= (now() as u64 + 590) * 1000);
}

// ----- Browser sessions (session.rs) -----

/// A request with exactly these headers (no content type unless given), and its body as text.
async fn raw(
    app: &Arc<App>,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (StatusCode, axum::http::HeaderMap, String) {
    let mut req = axum::http::Request::builder().method(method).uri(path).header("host", "krnl.example.com");
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let res = crate::router(app.clone()).oneshot(req.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (status, headers, String::from_utf8_lossy(&bytes).into_owned())
}

fn set_cookies(headers: &axum::http::HeaderMap) -> Vec<String> {
    headers.get_all(header::SET_COOKIE).iter().map(|v| v.to_str().unwrap().to_owned()).collect()
}

/// `name=value` of the cookie `name` a response set.
fn cookie_pair(headers: &axum::http::HeaderMap, name: &str) -> Option<String> {
    set_cookies(headers)
        .into_iter()
        .find_map(|c| c.split(';').next().filter(|p| p.starts_with(&format!("{name}="))).map(str::to_owned))
}

const FORM: (&str, &str) = ("content-type", "application/x-www-form-urlencoded");
const JSON: (&str, &str) = ("content-type", "application/json");

async fn deletion_call(app: &Arc<App>, jar: &str, token: &str, path: &str, args: Value) -> Value {
    let headers = [("cookie", jar), ("authorization", token)];
    let body = json!({ "calls": [{ "kind": "mutation", "path": path, "args": args }] });
    let answer = ask(app, Method::POST, "/api/rpc", &headers, body).await;
    assert_eq!(answer.status, StatusCode::OK);
    answer.body["results"][0].clone()
}

#[tokio::test]
async fn hosted_deletion_after_a_token_sign_in() {
    let (_dir, app) = hosted_app("delete", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let at = now() as u64;
    app.remote_auth.sessions.clock.store(at, std::sync::atomic::Ordering::Relaxed);
    let (_, headers, _) = raw(&app, Method::POST, session::SIGN_IN, &[FORM], &format!("token={ALICE}")).await;
    let jar = cookie_pair(&headers, session::HOST_COOKIE).unwrap();
    let token = bearer(trade(&app, &jar).await.2["accessToken"].as_str().unwrap());
    let call = |path: &'static str, args| deletion_call(&app, &jar, &token, path, args);
    call("users:ensure", json!({})).await;
    let created = call("workspaces:create", json!({"name": "Throwaway"})).await;
    assert_eq!(created["status"], "success", "{created}");
    let ws = &created["value"];
    let args = json!({"workspaceId": ws, "confirm": "Throwaway"});
    let path = "workspaceDeletion:schedule";
    // Even for the same person, only the session that signed in has proof. A handoff cannot
    // set a sign-in time and its access token cannot borrow the sign-in form's cookie.
    let handoff = ask(&app, Method::POST, session::SESSION, &[], json!({"token": ALICE, "signedInAt": at})).await;
    let other = cookie_pair(&handoff.headers, session::HOST_COOKIE).unwrap();
    let access = bearer(trade(&app, &other).await.2["accessToken"].as_str().unwrap());
    for (cookie, auth) in [("", &token), (&jar, &bearer(ALICE)), (&other, &access), (&jar, &access), (&other, &token)] {
        let refused = deletion_call(&app, cookie, auth, path, args.clone()).await;
        assert_eq!(refused["errorData"]["code"], "reauth", "{refused}");
    }
    let scheduled = call(path, args).await;
    assert!(scheduled["value"]["at"].is_number(), "{scheduled}");
    assert_eq!(call("workspaceDeletion:cancel", json!({"workspaceId": ws})).await["status"], "success");
    let scheduled = call("accountDeletion:schedule", json!({"confirm": "alice@example.com"})).await;
    assert!(scheduled["value"]["at"].is_number(), "{scheduled}");
    assert_eq!(call("accountDeletion:cancel", json!({})).await["status"], "success");
    // Signing in again replaces this browser's session. Replaying both old credentials fails.
    let (status, _, _) =
        raw(&app, Method::POST, session::SIGN_IN, &[FORM, ("cookie", &jar)], &format!("token={ALICE}")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(trade(&app, &jar).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        rpc(&app, &[("cookie", &jar), ("authorization", &token)], "mutation", path).await.status,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn hosted_deletion_without_an_email_uses_the_hosted_confirmation() {
    let (_dir, app) = hosted_app("delete-no-email", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.remote_auth.sessions.clock.store(now() as u64, std::sync::atomic::Ordering::Relaxed);
    let (_, headers, _) = raw(&app, Method::POST, session::SIGN_IN, &[FORM], &format!("token={BOB}")).await;
    let jar = cookie_pair(&headers, session::HOST_COOKIE).unwrap();
    let granted = trade(&app, &jar).await.2;
    assert_eq!(granted["canDeleteWorkspace"], true);
    assert_eq!(granted["canDeleteAccount"], true);
    assert_eq!(granted["deletesLogin"], false);
    assert_eq!(granted["backups"], Value::Null);
    let token = bearer(granted["accessToken"].as_str().unwrap());
    let call = |path: &'static str, args| deletion_call(&app, &jar, &token, path, args);
    call("users:ensure", json!({})).await;
    let path = "accountDeletion:schedule";
    assert_eq!(call(path, json!({"confirm": "DELETE LOCAL PROFILE"})).await["errorData"]["code"], "bad_request");
    assert_eq!(call(path, json!({"confirm": "DELETE MY ACCOUNT"})).await["status"], "success");
    assert_eq!(call("accountDeletion:cancel", json!({})).await["status"], "success");
    let replaced = ask(&app, Method::POST, session::SESSION, &[("cookie", &jar)], json!({"token": BOB})).await;
    assert_eq!(replaced.status, StatusCode::OK);
    let (status, headers, _) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(set_cookies(&headers).is_empty(), "replaced session must not clear cookies: {:?}", set_cookies(&headers));
}

#[tokio::test]
async fn hosted_token_reports_workspace_scoped_deletion_and_backup_policy() {
    let dir = test_dir("krnl-scoped-deletion-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[4u8; 32]).unwrap();
    let ws = store
        .write(|w| {
            w.insert(
                krnl_core::Table::Workspaces,
                crate::functions::fields(json!({ "name": "Scoped", "color": "#6366f1" })),
            )
        })
        .unwrap();
    let scoped = "scoped-token-0123456789abcdef0123456789abcdef";
    let tokens = json!([
        { "token": ALICE, "id": "alice", "name": "Alice", "email": "alice@example.com" },
        { "token": scoped, "id": "scoped", "name": "Scoped Owner", "email": "scoped@example.com", "workspaceId": ws },
    ])
    .to_string();
    let s3 = crate::storage_s3::tests::mock_s3();
    let owner = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
    let mut app = App::new(store, owner, None);
    app.install_remote_auth(RemoteAuth::tokens(&tokens, None).unwrap());
    app.set_public_origin(Url::parse("https://krnl.example.com").unwrap());
    app.install_maintenance([4u8; 32]).unwrap();
    app.install_blob_store(s3.config("scoped"));
    app.install_backups(crate::backup::BackupConfig::new(Duration::from_secs(3600), 24).unwrap()).unwrap();
    let app = Arc::new(app);
    let at = now() as u64;
    app.remote_auth.sessions.clock.store(at, std::sync::atomic::Ordering::Relaxed);

    // Unscoped sign-in can delete both workspace and account, and sees the core's backup policy.
    let (_, headers, _) = raw(&app, Method::POST, session::SIGN_IN, &[FORM], &format!("token={ALICE}")).await;
    let alice_jar = cookie_pair(&headers, session::HOST_COOKIE).unwrap();
    let granted = trade(&app, &alice_jar).await.2;
    assert_eq!(granted["canDeleteWorkspace"], true);
    assert_eq!(granted["canDeleteAccount"], true);
    assert_eq!(granted["backups"], json!({ "intervalSeconds": 3600, "retain": 24 }));

    // Workspace-scoped sign-in can delete its workspace, not the account.
    let (_, headers, _) = raw(&app, Method::POST, session::SIGN_IN, &[FORM], &format!("token={scoped}")).await;
    let scoped_jar = cookie_pair(&headers, session::HOST_COOKIE).unwrap();
    let granted = trade(&app, &scoped_jar).await.2;
    assert_eq!(granted["canDeleteWorkspace"], true);
    assert_eq!(granted["canDeleteAccount"], false);
    assert_eq!(granted["backups"], json!({ "intervalSeconds": 3600, "retain": 24 }));

    let token = bearer(granted["accessToken"].as_str().unwrap());
    let ensured = deletion_call(&app, &scoped_jar, &token, "users:ensure", json!({})).await;
    let user_id = ensured["value"].as_str().unwrap();
    app.store
        .write(|w| {
            w.insert(
                krnl_core::Table::Members,
                crate::functions::fields(json!({
                    "workspaceId": ws, "userId": user_id, "kind": "human", "name": "Scoped Owner", "role": "owner"
                })),
            )
        })
        .unwrap();
    // Account deletion preview is refused for this limited sign-in; workspace deletion works.
    let preview = ask(
        &app,
        Method::POST,
        "/api/rpc",
        &[("cookie", &scoped_jar), ("authorization", &token)],
        json!({ "calls": [{ "kind": "query", "path": "accountDeletion:preview", "args": {} }] }),
    )
    .await;
    assert_eq!(preview.body["results"][0]["errorData"]["code"], "forbidden", "{}", preview.body);
    let scheduled = deletion_call(
        &app,
        &scoped_jar,
        &token,
        "workspaceDeletion:schedule",
        json!({ "workspaceId": ws, "confirm": "Scoped" }),
    )
    .await;
    assert!(scheduled["value"]["at"].is_number(), "{scheduled}");
}

#[tokio::test]
async fn a_browser_signs_in_with_its_token_and_holds_only_a_short_lived_one() {
    let (_app_dir, app) = hosted_app("session", RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), |_| {});
    // The page: no script, nothing framed, nothing cached.
    let (status, headers, page) = raw(&app, Method::GET, "/auth/sign-in", &[], "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains(r#"<form method="post" action="/auth/sign-in">"#) && !page.contains("<script"), "{page}");
    let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(csp.contains("default-src 'none'") && csp.contains("frame-ancestors 'none'"), "{csp}");
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");

    // A wrong token, or a form sent from another site, makes no session.
    for (headers, body, want) in [
        (vec![FORM], "token=not-a-token-anyone-has-0123456789abc".to_owned(), StatusCode::UNAUTHORIZED),
        (vec![FORM], format!("token={ADMIN}"), StatusCode::UNAUTHORIZED),
        (vec![FORM, ("origin", "https://evil.example")], format!("token={ALICE}"), StatusCode::FORBIDDEN),
        (vec![FORM, ("sec-fetch-site", "cross-site")], format!("token={ALICE}"), StatusCode::FORBIDDEN),
    ] {
        let (status, got, _) = raw(&app, Method::POST, "/auth/sign-in", &headers, &body).await;
        assert_eq!(status, want, "{headers:?} {body}");
        assert!(set_cookies(&got).is_empty(), "{headers:?}");
    }

    // The right one: a session cookie the page's scripts cannot read, and the hint they can.
    let (status, got, _) = raw(
        &app,
        Method::POST,
        "/auth/sign-in",
        &[FORM, ("origin", "https://krnl.example.com"), ("sec-fetch-site", "same-origin")],
        &format!("token={ALICE}"),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(got[header::LOCATION], "/");
    let cookies = set_cookies(&got);
    let session = cookies.iter().find(|c| c.starts_with("__Host-krnl_session=")).unwrap();
    for flag in ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age="] {
        assert!(session.contains(flag), "{session}");
    }
    let hint = cookies.iter().find(|c| c.starts_with("krnl_signed_in=1")).unwrap();
    assert!(!hint.contains("HttpOnly") && hint.contains("Secure"), "{hint}");
    let jar = cookie_pair(&got, "__Host-krnl_session").unwrap();

    // The cookie alone signs no one in to anything but the token route.
    assert_eq!(rpc(&app, &[("cookie", &jar)], "query", "users:me").await.status, StatusCode::UNAUTHORIZED);
    // Only as JSON from this core's own pages.
    for headers in [
        vec![("cookie", jar.as_str())],
        vec![("cookie", jar.as_str()), FORM],
        vec![("cookie", jar.as_str()), JSON, ("origin", "https://evil.example")],
        vec![("cookie", jar.as_str()), JSON, ("sec-fetch-site", "same-site")],
    ] {
        let (status, _, _) = raw(&app, Method::POST, "/api/auth/token", &headers, "{}").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{headers:?}");
    }
    let (status, _, body) =
        raw(&app, Method::POST, "/api/auth/token", &[("cookie", &jar), JSON, ("sec-fetch-site", "same-origin")], "{}")
            .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["user"]["id"], "token|alice");
    assert_eq!(body["user"]["firstName"], "Alice");
    let access = body["accessToken"].as_str().unwrap().to_owned();
    assert!(access.starts_with("krnls1."));
    let expires = body["expiresAt"].as_u64().unwrap() / 1000;
    let now = now() as u64;
    assert!(expires > now && expires <= now + 600, "an access token for {}s", expires - now);

    // The access token signs Alice in, as her own token does; altered, it signs in no one.
    let as_alice = bearer(&access);
    assert_eq!(rpc(&app, &[("authorization", &as_alice)], "mutation", "users:ensure").await.status, StatusCode::OK);
    let me = rpc(&app, &[("authorization", &as_alice)], "query", "users:me").await;
    assert_eq!(me.body["results"][0]["value"]["name"], "Alice", "{}", me.body);
    let (body, sig) = access.rsplit_once('.').unwrap();
    let (rest, _) = body.rsplit_once('.').unwrap();
    for forged in [
        format!("{body}.{}", sig.chars().rev().collect::<String>()),
        format!("{rest}.{}.{sig}", now + 99_999),
        format!("{access}.x"),
    ] {
        assert!(app.remote_auth.verify(&forged).await.is_none(), "{forged}");
    }
    // An access token is not a sign-in: it cannot make a session of its own.
    let (status, _, _) =
        raw(&app, Method::POST, "/auth/session", &[JSON], &json!({ "token": access }).to_string()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Signing out ends the session and what it handed out, and clears the cookies.
    let (status, got, _) = raw(&app, Method::POST, "/api/auth/signout", &[("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert!(set_cookies(&got).iter().all(|c| c.contains("Max-Age=0")), "{:?}", set_cookies(&got));
    assert!(app.remote_auth.verify(&access).await.is_none());
    let (status, got, _) = raw(&app, Method::POST, "/api/auth/token", &[("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(set_cookies(&got).iter().any(|c| c.starts_with("__Host-krnl_session=;")));

    // A token handed over as JSON (how KRNL Cloud's sign-in passes a browser on) makes a session too.
    let (status, got, body) =
        raw(&app, Method::POST, "/auth/session", &[JSON], &json!({ "token": BOB }).to_string()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["user"]["id"], "token|bob");
    assert!(cookie_pair(&got, "__Host-krnl_session").is_some());
    let (status, _, _) = raw(
        &app,
        Method::POST,
        "/auth/session",
        &[JSON, ("origin", "https://evil.example")],
        &json!({ "token": BOB }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// The sign-in page's form must name its origin when it posts. Under `no-referrer` a browser sends
/// `Origin: null` with a form's POST, which `same_origin` refuses, so no one could sign in from it.
/// `same-origin` sends the real origin back to this core and no referrer to any other site.
#[tokio::test]
async fn the_sign_in_page_lets_its_own_form_name_its_origin_and_forms_from_elsewhere_are_refused() {
    let (_app_dir, app) =
        hosted_app("session-origin", RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), |_| {});
    // Every answer the page is drawn from: the page itself, and each refusal a person may retry from.
    let (_, page, _) = raw(&app, Method::GET, "/auth/sign-in", &[], "").await;
    let (status, wrong, _) =
        raw(&app, Method::POST, "/auth/sign-in", &[FORM], "token=not-a-token-anyone-has-0123456789abc").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    for headers in [&page, &wrong] {
        assert_eq!(headers.get_all(header::REFERRER_POLICY).iter().collect::<Vec<_>>(), ["same-origin"]);
    }

    let mine = "https://krnl.example.com";
    let refused: &[&[(&str, &str)]] = &[
        // A sandboxed frame, or a page that hides its origin, from anywhere.
        &[("origin", "null")],
        &[("origin", "null"), ("sec-fetch-site", "cross-site")],
        &[("origin", "null"), ("sec-fetch-site", "same-site")],
        // `Origin: null` is never taken, even when the browser says the request is same-origin.
        &[("origin", "null"), ("sec-fetch-site", "same-origin")],
        // Another site, or another host on this one.
        &[("origin", "https://evil.example"), ("sec-fetch-site", "cross-site")],
        &[("origin", "https://evil.example"), ("sec-fetch-site", "same-origin")],
        &[("origin", "https://other.krnl.example.com"), ("sec-fetch-site", "same-site")],
        &[("origin", "https://krnl.example.com.evil.example"), ("sec-fetch-site", "cross-site")],
        &[("origin", "https://krnl.example.com:8443"), ("sec-fetch-site", "same-site")],
        // This origin named, but the browser says the form was on another site.
        &[("origin", mine), ("sec-fetch-site", "cross-site")],
        &[("origin", mine), ("sec-fetch-site", "same-site")],
        &[("sec-fetch-site", "cross-site")],
        // Two of either, one of them from elsewhere.
        &[("origin", mine), ("origin", "https://evil.example"), ("sec-fetch-site", "same-origin")],
        &[("origin", mine), ("sec-fetch-site", "same-origin"), ("sec-fetch-site", "cross-site")],
    ];
    for extra in refused {
        let headers: Vec<(&str, &str)> = [FORM].into_iter().chain(extra.iter().copied()).collect();
        let (status, got, page) = raw(&app, Method::POST, "/auth/sign-in", &headers, &format!("token={ALICE}")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{headers:?}");
        assert!(page.contains("Sign in from this page."), "{headers:?}");
        assert!(set_cookies(&got).is_empty(), "{headers:?}");
    }
    assert_eq!(app.remote_auth.sessions.held(), 0);

    // What a browser sends from the page under its policy: this origin, same-origin.
    let (status, got, _) = raw(
        &app,
        Method::POST,
        "/auth/sign-in",
        &[
            FORM,
            ("origin", mine),
            ("sec-fetch-site", "same-origin"),
            ("referer", "https://krnl.example.com/auth/sign-in"),
        ],
        &format!("token={ALICE}"),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(cookie_pair(&got, "__Host-krnl_session").is_some());
}

/// On a core whose public address is https, the same host over plain http is another origin: a form there
/// (one injected into a plain-http answer on the way) signs no one in. Without a public address, or with an
/// http one, the core may be reached over http, and its own page there still signs in.
#[tokio::test]
async fn a_sign_in_from_plain_http_is_refused_on_an_https_core() {
    let sign_in = |app: Arc<App>, origin: &'static str| async move {
        let headers = [FORM, ("origin", origin), ("sec-fetch-site", "same-origin")];
        raw(&app, Method::POST, "/auth/sign-in", &headers, &format!("token={ALICE}")).await.0
    };
    let auth = || RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap();
    let (_https_dir, https) = hosted_app("origin-https", auth(), |app| {
        app.set_public_origin(crate::storage::parse_public_origin("https://krnl.example.com").unwrap())
    });
    assert_eq!(sign_in(https.clone(), "http://krnl.example.com").await, StatusCode::FORBIDDEN);
    assert_eq!(sign_in(https.clone(), "https://krnl.example.com").await, StatusCode::SEE_OTHER);

    let (_http_dir, http) = hosted_app("origin-http", auth(), |app| {
        app.set_public_origin(crate::storage::parse_public_origin("http://krnl.example.com").unwrap())
    });
    assert_eq!(sign_in(http, "http://krnl.example.com").await, StatusCode::SEE_OTHER);
    let (_none_dir, none) = hosted_app("origin-none", auth(), |_| {});
    assert_eq!(sign_in(none, "http://krnl.example.com").await, StatusCode::SEE_OTHER);
}

#[tokio::test]
async fn a_session_never_outlives_the_sign_in_it_was_made_from() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let (_app_dir, app) = hosted_app("session-exp", workos(&set, REFRESH_AT_MOST_EVERY), |_| {});
    let mut short = claims("user_short");
    let exp = now() + 120;
    short["exp"] = json!(exp);
    let (status, got, body) = raw(
        &app,
        Method::POST,
        "/auth/session",
        &[JSON],
        &json!({ "token": rs256(&k.rsa, "rsa-1", &short) }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(serde_json::from_str::<Value>(&body).unwrap()["expiresAt"].as_u64().unwrap() <= exp as u64 * 1000);
    let session = set_cookies(&got).into_iter().find(|c| c.starts_with("__Host-krnl_session=")).unwrap();
    let age: u64 = session.split("Max-Age=").nth(1).unwrap().parse().unwrap();
    assert!(age <= 120, "{session}");
    let jar = cookie_pair(&got, session::HOST_COOKIE).unwrap();
    let granted = trade(&app, &jar).await.2;
    assert_eq!(granted["canDeleteWorkspace"], false);
    assert_eq!(granted["canDeleteAccount"], false);
    // A WorkOS core's page signs no one in by itself: it says where to go.
    let (_, headers, page) = raw(&app, Method::GET, "/auth/sign-in", &[], "").await;
    assert!(page.contains("KRNL Cloud") && !page.contains("<form"), "{page}");
    // With no form to post, it keeps the strictest policy.
    assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
}

#[tokio::test]
async fn token_pages_keep_the_request_through_sign_in() {
    let ui = test_dir("krnl-token-ui-");
    std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
    std::fs::write(ui.path().join("theme-init.js"), "Theme").unwrap();
    let (_dir, app) = hosted_app("token-pages", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.ui = Some(ui.path().to_owned());
    });
    let stale = ("cookie", "__Host-krnl_session=gone; krnl_signed_in=1");
    let (_, _, body) = raw(&app, Method::POST, "/api/auth/token", &[stale, JSON], "{}").await;
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["homeAuth"], "token");
    for path in ["/", "/w/one/inbox?tab=all", "/connect/mcp?state=a%2Bb+c%26%3D&scope=read&response_type=code"] {
        let (status, headers, form) = raw(&app, Method::GET, path, &[stale], "").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        assert!(form.contains(r#"<form method="post" action="/auth/sign-in">"#));
        let hidden = format!(r#"name="return" value="{}""#, path.replace('&', "&amp;"));
        assert!(form.contains(&hidden));
        let submit = |token: &str| {
            url::form_urlencoded::Serializer::new(String::new())
                .append_pair("token", token)
                .append_pair("return", path)
                .finish()
        };
        let (status, _, retry) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &submit("wrong")).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(retry.contains(&hidden));
        let (status, headers, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &submit(ALICE)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert!(headers[header::LOCATION] == path);
        let jar = cookie_pair(&headers, session::HOST_COOKIE).unwrap();
        assert_eq!(raw(&app, Method::GET, path, &[("cookie", &jar)], "").await.2, "App shell");
        assert_eq!(trade(&app, &jar).await.2["homeAuth"], "token");
    }
    assert_eq!(raw(&app, Method::GET, "/theme-init.js", &[], "").await.2, "Theme");
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &keys().rsa)] }));
    let (_dir, cloud) = hosted_app("workos-pages", workos(&set, REFRESH_AT_MOST_EVERY), |app| {
        app.ui = Some(ui.path().to_owned());
    });
    for path in ["/", "/w/one/inbox", "/connect/mcp?state=s"] {
        assert_eq!(raw(&cloud, Method::GET, path, &[], "").await.2, "App shell");
    }
}

#[tokio::test]
async fn token_sign_in_only_returns_to_a_bounded_path_here() {
    let (_dir, app) = hosted_app("token-path", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let (_, headers, form) =
        raw(&app, Method::GET, "/auth/sign-in?return=%2Fw%2Fone%3Ftab%3Dall%23item", &[], "").await;
    assert!(form.contains(r#"name="return" value="/w/one?tab=all#item""#));
    assert_eq!(headers[header::REFERRER_POLICY], "strict-origin");
    let (_, _, form) = raw(&app, Method::GET, "/auth/sign-in?return=%2F%22%3E%3Cscript%3E", &[], "").await;
    assert!(!form.contains("<script"));
    for path in [
        "https://elsewhere.test",
        "javascript:alert(1)",
        "//elsewhere.test",
        "/\\elsewhere.test",
        "/\t/elsewhere.test",
        "/%5celsewhere.test",
        "/%2Felsewhere.test",
        "/.//elsewhere.test",
        "/a/..//elsewhere.test",
        "/%2e//elsewhere.test",
        "/x\r\nLocation:other",
        &format!("/{}", "x".repeat(9000)),
    ] {
        let body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("token", ALICE)
            .append_pair("return", path)
            .finish();
        let (status, headers, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &body).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(headers[header::LOCATION], "/");
    }
}

#[tokio::test]
async fn a_hosted_core_tells_the_ui_there_is_a_session_only_when_there_is() {
    let ui = test_dir("krnl-ui-hint-");
    std::fs::write(ui.path().join("index.html"), "<!doctype html><title>KRNL</title>").unwrap();
    let (_hosted_dir, hosted) = hosted_app("hint", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.ui = Some(ui.path().to_owned())
    });
    let (status, got, _) = raw(&hosted, Method::GET, "/", &[], "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(cookie_pair(&got, "krnl_signed_in").is_none(), "a visitor who never signed in was sent into the app");
    let (_, got, _) = raw(&hosted, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    let jar = cookie_pair(&got, "__Host-krnl_session").unwrap();
    let (_, got, _) = raw(&hosted, Method::GET, "/", &[("cookie", &jar)], "").await;
    assert_eq!(cookie_pair(&got, "krnl_signed_in").as_deref(), Some("krnl_signed_in=1"));
    // A made-up session cookie is no session.
    let fake = "__Host-krnl_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let (_, got, _) = raw(&hosted, Method::GET, "/", &[("cookie", fake)], "").await;
    assert!(cookie_pair(&got, "krnl_signed_in").is_none());
    // A core for one person always has its person.
    let (_local_dir, local) =
        hosted_app("hint-local", RemoteAuth::local(None).unwrap(), |app| app.ui = Some(ui.path().to_owned()));
    local.port.set(0).ok();
    let req = axum::http::Request::builder().uri("/").header("host", "127.0.0.1:0").body(Body::empty()).unwrap();
    let res = crate::router(local.clone()).oneshot(req).await.unwrap();
    assert_eq!(cookie_pair(res.headers(), "krnl_signed_in").as_deref(), Some("krnl_signed_in=1"));
}

#[tokio::test]
async fn the_root_is_the_home_page_only_for_someone_with_no_session() {
    let ui = test_dir("krnl-ui-home-");
    std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
    std::fs::write(ui.path().join("home.html"), "Home page").unwrap();
    std::fs::create_dir(ui.path().join("assets")).unwrap();
    for (file, _) in PICTURES {
        std::fs::write(ui.path().join("assets").join(file), "Picture").unwrap();
    }
    let with_ui = |app: &mut App| app.ui = Some(ui.path().to_owned());
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &keys().rsa)] }));
    let (_cloud_dir, cloud) = hosted_app("home-workos", workos(&set, REFRESH_AT_MOST_EVERY), with_ui);
    let (status, headers, body) = raw(&cloud, Method::GET, "/", &[], "").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "Home page"));
    assert_eq!(headers[header::CONTENT_TYPE], "text/html; charset=utf-8");
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert!(headers.contains_key("content-security-policy"));
    assert!(cookie_pair(&headers, "krnl_signed_in").is_none());
    // A query does not change whose page it is, and a hint left behind by an old session is not a session.
    let hint = ("cookie", "krnl_signed_in=1");
    assert_eq!(raw(&cloud, Method::GET, "/?ref=friend", &[hint], "").await.2, "Home page");
    // Every other page is the app's.
    for path in ["/w/one/inbox", "/privacy", "/connect/mcp?state=s"] {
        assert_eq!(raw(&cloud, Method::GET, path, &[], "").await.2, "App shell", "{path}");
    }
    // A server with one workspace opens at the way into it. One that holds several is no one workspace's own.
    let add = |name: &str| {
        let row = crate::functions::fields(json!({ "name": name }));
        cloud.store.write(|w| w.insert(krnl_core::Table::Workspaces, row).map(drop)).unwrap();
    };
    add("Studio");
    assert_eq!(raw(&cloud, Method::GET, "/", &[], "").await.2, "App shell");
    add("Second");
    assert_eq!(raw(&cloud, Method::GET, "/", &[], "").await.2, "Home page");
    // The page's pictures say what they are: with `nosniff` a browser shows them only then.
    for (file, kind) in PICTURES {
        let (_, headers, _) = raw(&cloud, Method::GET, &format!("/assets/{file}"), &[], "").await;
        assert_eq!(headers[header::CONTENT_TYPE], kind);
    }

    // KRNL OS's own site shows it with one workspace too, and does not say that workspace's name.
    let (_site_dir, site) = hosted_app("home-site", workos(&set, REFRESH_AT_MOST_EVERY), with_ui);
    site.set_public_origin(crate::storage::parse_public_origin("https://os.krnl.studio").unwrap());
    let row = crate::functions::fields(json!({ "name": "Studio" }));
    site.store.write(|w| w.insert(krnl_core::Table::Workspaces, row).map(drop)).unwrap();
    assert_eq!(raw(&site, Method::GET, "/", &[], "").await.2, "Home page");
    assert!(ask(&site, Method::GET, "/api/config", &[], Value::Null).await.body.get("workspace").is_none());
    let signin = |app: &Arc<App>| {
        let app = app.clone();
        async move { raw(&app, Method::GET, "/signin", &[], "").await.1[header::LOCATION].clone() }
    };
    assert_eq!(signin(&site).await, "/auth/sign-in");
    // Once its workspace has moved away, only that workspace's addresses say so. The site stays as it was, and
    // its way in is KRNL Cloud's.
    site.set_read_only(true).unwrap();
    let marker = json!({"url":"https://new.example.com","name":"KRNL Cloud","at":"2026-01-01T00:00:00Z"});
    std::fs::write(crate::moves::moved_path(site.store.path()), marker.to_string()).unwrap();
    assert_eq!(raw(&site, Method::GET, "/", &[], "").await.2, "Home page");
    assert_eq!(raw(&site, Method::GET, "/?ref=friend", &[], "").await.2, "Home page");
    let moved = raw(&site, Method::GET, "/w/one/inbox", &[], "").await.2;
    assert!(moved.contains(r#"href="https://new.example.com/w/one/inbox""#), "{moved}");
    assert_eq!(signin(&site).await, "https://app.krnlcloud.app/login");
    // Every public page of the hub, by its file, so a new one cannot be forgotten here.
    let pages = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub/src/pages/legal");
    let mut public = Vec::new();
    for (folder, at) in [(pages.clone(), ""), (pages.join("docs"), "/docs")] {
        for file in std::fs::read_dir(folder).unwrap() {
            let file = file.unwrap().path();
            if file.extension().is_some_and(|e| e == "md") {
                public.push(format!("{at}/{}", file.file_stem().unwrap().to_str().unwrap()));
            }
        }
    }
    assert!(public.len() > 8, "{public:?}");
    for page in &public {
        assert_eq!(raw(&site, Method::GET, page, &[], "").await.2, "App shell", "{page}");
        assert_eq!(raw(&site, Method::GET, &format!("{page}/?a=1"), &[], "").await.2, "App shell", "{page}/");
    }

    // On a token home the root asks for the token, and a session opens the app.
    let (_token_dir, token) = hosted_app("home-token", RemoteAuth::tokens(&tokens_json(), None).unwrap(), with_ui);
    assert!(raw(&token, Method::GET, "/", &[], "").await.2.contains("<form"));
    // With one workspace that page says its name, as text and nothing else.
    let row = crate::functions::fields(json!({ "name": "Fjord & <b>Co" }));
    token.store.write(|w| w.insert(krnl_core::Table::Workspaces, row).map(drop)).unwrap();
    let door = raw(&token, Method::GET, "/", &[], "").await.2;
    assert!(door.contains("Fjord &amp; &lt;b&gt;Co") && !door.contains("<b>Co"), "{door}");
    let (_, got, _) = raw(&token, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    let jar = cookie_pair(&got, session::HOST_COOKIE).unwrap();
    assert_eq!(raw(&token, Method::GET, "/", &[("cookie", &jar)], "").await.2, "App shell");

    // A core for one person always has its person, so its window never shows the home page.
    let (_local_dir, local) = hosted_app("home-local", RemoteAuth::local(None).unwrap(), with_ui);
    local.port.set(0).ok();
    let req = axum::http::Request::builder().uri("/").header("host", "127.0.0.1:0").body(Body::empty()).unwrap();
    let res = crate::router(local.clone()).oneshot(req).await.unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body, "App shell");

    // A UI built before the home page still opens.
    std::fs::remove_file(ui.path().join("home.html")).unwrap();
    assert_eq!(raw(&cloud, Method::GET, "/", &[], "").await.2, "App shell");
}

const PICTURES: [(&str, &str); 2] = [("print.avif", "image/avif"), ("og.jpg", "image/jpeg")];

#[tokio::test]
async fn healthz_says_whether_the_core_is_ready_and_stops_saying_so_when_it_stops() {
    let (_app_dir, app) = hosted_app("healthz", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let got = ask(&app, Method::GET, "/healthz", &[], Value::Null).await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!((got.body["ok"].clone(), got.body["ready"].clone()), (json!(true), json!(true)), "{}", got.body);
    assert_eq!(ask(&app, Method::GET, "/api/health", &[], Value::Null).await.status, StatusCode::OK);
    // Fenced, it still answers.
    app.set_read_only(true).unwrap();
    let got = ask(&app, Method::GET, "/healthz", &[], Value::Null).await;
    assert_eq!((got.status, got.body["readOnly"].clone()), (StatusCode::OK, json!(true)));
    app.set_read_only(false).unwrap();
    // Stopping, it is no longer ready, so a load balancer sends nothing new.
    app.begin_shutdown();
    let got = ask(&app, Method::GET, "/healthz", &[], Value::Null).await;
    assert_eq!((got.status, got.body["ready"].clone()), (StatusCode::SERVICE_UNAVAILABLE, json!(false)));
}

#[test]
fn file_links_name_the_public_origin_and_never_this_machine_for_a_hosted_core() {
    use crate::storage::parse_public_origin;
    for good in ["https://krnl.example.com", "https://krnl.example.com/", "http://10.0.0.5:8080"] {
        assert!(parse_public_origin(good).is_ok(), "{good}");
    }
    for bad in [
        "krnl.example.com",
        "ftp://krnl.example.com",
        "https://user:pw@krnl.example.com",
        "https://krnl.example.com/app",
        "https://krnl.example.com/?a=1",
        "https://krnl.example.com/#x",
        "https://",
    ] {
        assert!(parse_public_origin(bad).is_err(), "{bad}");
    }
    let (_hosted_dir, hosted) = hosted_app("origin", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    hosted.port.set(8080).ok();
    assert_eq!(crate::storage::public_origin(&hosted), "", "a hosted core named 127.0.0.1 in its links");
    hosted.set_public_origin(parse_public_origin("https://krnl.example.com").unwrap());
    assert_eq!(crate::storage::public_origin(&hosted), "https://krnl.example.com");
    assert_eq!(hosted.public_origin_text().as_deref(), Some("https://krnl.example.com"));
    let (_local_dir, local) = hosted_app("origin-local", RemoteAuth::local(None).unwrap(), |_| {});
    local.port.set(4321).ok();
    assert_eq!(crate::storage::public_origin(&local), "http://127.0.0.1:4321");
}

// ----- Realtime sockets and shutdown, through a served core -----

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn open_socket(port: u16) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let url = format!("ws://127.0.0.1:{port}/realtime/v1/websocket?apikey=x&vsn=1.0.0");
    tokio_tungstenite::connect_async(url).await.map(|(ws, _)| ws)
}

/// The close code the server sends next, within `wait`.
async fn closed_with(ws: &mut Ws, wait: Duration) -> Option<u16> {
    use futures_util::StreamExt as _;
    use tokio_tungstenite::tungstenite::Message;
    let until = tokio::time::Instant::now() + wait;
    loop {
        match tokio::time::timeout_at(until, ws.next()).await.ok()? {
            Some(Ok(Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
            Some(Ok(_)) => continue,
            _ => return None,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hosted_sockets_are_limited_must_sign_in_soon_and_close_when_the_core_stops() {
    use std::sync::atomic::Ordering::Relaxed;
    let (_app_dir, app) = hosted_app("sockets", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.sockets.per_address.store(1, Relaxed);
    app.sockets.auth_deadline_ms.store(300, Relaxed);
    let listener = crate::bind(0).await.unwrap();
    let (port, task) = crate::serve_on_until(app.clone(), listener, std::future::pending()).unwrap();

    // The first socket must sign in by the deadline, then give its place back.
    let mut late = open_socket(port).await.unwrap();
    assert_eq!(closed_with(&mut late, Duration::from_secs(5)).await, Some(1008));
    drop(late);
    tokio::time::timeout(Duration::from_secs(1), async {
        while !app.sockets.open.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a closed socket's place was never given back");

    // Check the address limit with the socket we keep open for shutdown.
    app.sockets.auth_deadline_ms.store(60_000, Relaxed);
    let mut open = open_socket(port).await.unwrap();
    let refused = open_socket(port).await.unwrap_err();
    assert!(refused.to_string().contains("503"), "{refused}");

    // Stopping: the open socket is told, the server stops, and nothing is left running.
    app.begin_shutdown();
    assert_eq!(closed_with(&mut open, Duration::from_secs(5)).await, Some(1001));
    drop(open);
    tokio::time::timeout(Duration::from_secs(10), task).await.expect("the server did not stop").unwrap();
    let left = app.finish_shutdown(tokio::time::Instant::now() + Duration::from_secs(10)).await;
    assert!(left.is_empty(), "{left:?}");
    assert!(open_socket(port).await.is_err());
}

/// Show a socket's pass to the core, by joining a topic with it, and wait for the core's answer.
async fn show_pass(ws: &mut Ws, pass: &Value) {
    use futures_util::{SinkExt as _, StreamExt as _};
    use tokio_tungstenite::tungstenite::Message;
    let join = json!({ "topic": "realtime:t", "event": "phx_join", "payload": { "access_token": pass["pass"]["token"] }, "ref": "1" });
    ws.send(Message::text(join.to_string())).await.unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("no answer to a join");
    assert!(answer.unwrap().unwrap().to_text().unwrap().contains("phx_reply"));
}

/// Wait until the core holds `count` socket places.
async fn places_held(app: &App, count: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while app.sockets.open.lock().unwrap().values().sum::<usize>() != count {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a closed socket's place was never given back");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signed_in_persons_sockets_count_for_the_person() {
    use std::sync::atomic::Ordering::Relaxed;
    let (_app_dir, app) = hosted_app("sockets-person", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.sockets.per_address.store(1, Relaxed);
    app.sockets.auth_deadline_ms.store(60_000, Relaxed);
    let listener = crate::bind(0).await.unwrap();
    let (port, _task) = crate::serve_on_until(app.clone(), listener, std::future::pending()).unwrap();
    let mut passes = Vec::new();
    for token in [ALICE, BOB] {
        let auth = [("authorization", &*format!("Bearer {token}"))];
        assert_eq!(rpc(&app, &auth, "mutation", "users:ensure").await.status, StatusCode::OK);
        passes.push(ask(&app, Method::POST, "/api/realtime-token", &auth, Value::Null).await.body);
    }
    let [alice, bob] = &passes[..] else { unreachable!() };

    // Two people at one address each have a share of their own.
    let mut first = open_socket(port).await.unwrap();
    show_pass(&mut first, alice).await;
    let mut other = open_socket(port).await.expect("one person's socket took another's place");
    show_pass(&mut other, bob).await;

    // One person's sockets past their share count for the address.
    let mut second = open_socket(port).await.unwrap();
    show_pass(&mut second, alice).await;
    let refused = open_socket(port).await.unwrap_err();
    assert!(refused.to_string().contains("503"), "{refused}");

    // A socket gives back the place it holds when it closes.
    drop(first);
    places_held(&app, 2).await;
    let refused = open_socket(port).await.unwrap_err();
    assert!(refused.to_string().contains("503"), "{refused}");
    drop(second);
    places_held(&app, 1).await;
    let mut again = open_socket(port).await.unwrap();
    show_pass(&mut again, alice).await;
    let last = open_socket(port).await.expect("a closed socket kept its person's place");
    drop((other, again, last));
    places_held(&app, 0).await;
    assert!(app.sockets.open.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_socket_with_no_persons_good_pass_counts_for_its_address() {
    use crate::realtime::{hosted_pass, pass, Limits};
    use std::sync::atomic::Ordering::Relaxed;
    let (_app_dir, app) = hosted_app("sockets-address", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.sockets.per_address.store(1, Relaxed);
    app.sockets.auth_deadline_ms.store(60_000, Relaxed);
    let listener = crate::bind(0).await.unwrap();
    let (port, _task) = crate::serve_on_until(app.clone(), listener, std::future::pending()).unwrap();
    let key = &app.secrets.realtime;
    let revoked = Limits { version: Some(uuid::Uuid::new_v4()), ..Limits::default() };
    for (why, pass) in [
        ("none", Value::Null),
        ("forged", pass(b"another key", Some("u"), &[], None)),
        ("run out", pass(key, Some("u"), &[], Some(now() as u64 - 1))),
        ("revoked", hosted_pass(key, Some("u"), &[], None, revoked)),
        ("an agent key's", pass(key, None, &["w".into()], None)),
    ] {
        let mut ws = open_socket(port).await.unwrap();
        show_pass(&mut ws, &pass).await;
        let refused = open_socket(port).await.expect_err(why);
        assert!(refused.to_string().contains("503"), "{why}: {refused}");
        drop(ws);
        places_held(&app, 0).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_socket_that_sends_a_message_past_the_cap_is_closed_before_it_is_read() {
    use futures_util::{SinkExt as _, StreamExt as _};
    use tokio_tungstenite::tungstenite::Message;
    let (_app_dir, app) = hosted_app("socket-cap", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.sockets.auth_deadline_ms.store(60_000, std::sync::atomic::Ordering::Relaxed);
    let listener = crate::bind(0).await.unwrap();
    let (port, _task) = crate::serve_on_until(app.clone(), listener, std::future::pending()).unwrap();
    let heartbeat = || {
        Message::Text(json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "1" }).to_string().into())
    };
    let reply = |m: Option<Result<Message, _>>| matches!(m, Some(Ok(Message::Text(t))) if t.contains("phx_reply"));

    // A heartbeat at the cap is answered.
    let mut ws = open_socket(port).await.unwrap();
    let pad = crate::realtime::MAX_MESSAGE - heartbeat().len() - r#","pad":"""#.len();
    let at_cap = json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "1", "pad": "x".repeat(pad) })
        .to_string();
    assert!(at_cap.len() <= crate::realtime::MAX_MESSAGE, "{}", at_cap.len());
    ws.send(Message::Text(at_cap.into())).await.unwrap();
    assert!(reply(tokio::time::timeout(Duration::from_secs(5), ws.next()).await.unwrap()));

    // One byte past it, the socket ends; a heartbeat sent after gets no answer.
    let past = format!("{} ", "x".repeat(crate::realtime::MAX_MESSAGE));
    let _ = ws.send(Message::Text(past.into())).await;
    let _ = ws.send(heartbeat()).await;
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("the socket stayed open") {
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            m => assert!(!reply(Some(m.unwrap())), "a message past the cap was read and the socket kept going"),
        }
    }
}

#[tokio::test]
async fn a_presented_token_must_have_a_bearer_tokens_form_even_when_only_its_hash_is_configured() {
    // A hash-backed entry for a token far too short to be configured as a token.
    let short = "abc";
    let tokens = json!([
        { "sha256": hex::encode(Sha256::digest(short.as_bytes())), "id": "short" },
        { "sha256": hex::encode(Sha256::digest("bad token with spaces 0123456789abcdef".as_bytes())), "id": "spaced" },
        { "sha256": hex::encode(Sha256::digest(BOB.as_bytes())), "id": "bob" },
    ])
    .to_string();
    let auth = RemoteAuth::tokens(&tokens, None).unwrap();
    assert!(auth.verify(short).await.is_none(), "a short token signed someone in by its hash");
    assert!(auth.verify_sign_in(short).await.is_none());
    assert!(auth.verify("bad token with spaces 0123456789abcdef").await.is_none());
    assert!(auth.verify("").await.is_none());
    assert_eq!(auth.verify(BOB).await.unwrap().identity.token_identifier, "token|bob");
    let admin = RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap();
    assert!(admin.is_admin_token(ADMIN) && !admin.is_admin_token(&format!(" {ADMIN}")));
}

#[tokio::test]
async fn the_session_cookie_is_host_prefixed_unless_the_core_is_plain_http_and_never_counts_twice() {
    let (_https_dir, https) = hosted_app("cookie-https", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_public_origin(url::Url::parse("https://krnl.example.com").unwrap())
    });
    let (status, got, _) = raw(&https, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let session = set_cookies(&got).into_iter().find(|c| c.starts_with("__Host-krnl_session=")).unwrap();
    for flag in ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"] {
        assert!(session.contains(flag), "{session}");
    }
    assert!(!session.to_ascii_lowercase().contains("domain="), "{session}");
    let jar = cookie_pair(&got, "__Host-krnl_session").unwrap();
    let token = |cookie: String| {
        let app = https.clone();
        async move { raw(&app, Method::POST, "/api/auth/token", &[("cookie", &cookie), JSON], "{}").await.0 }
    };
    assert_eq!(token(jar.clone()).await, StatusCode::OK);
    // The same cookie twice (one of them planted by a sibling host) is no session, in one header or two.
    assert_eq!(token(format!("{jar}; {jar}")).await, StatusCode::UNAUTHORIZED);
    let (status, _, _) =
        raw(&https, Method::POST, "/api/auth/token", &[("cookie", &jar), ("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // An unprefixed cookie of the same value is not the session on a secure core.
    assert_eq!(token(jar.replacen("__Host-", "", 1)).await, StatusCode::UNAUTHORIZED);

    // Only a core told it is plain http (local development) uses the unprefixed name, without Secure.
    let (_http_dir, http) = hosted_app("cookie-http", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_public_origin(url::Url::parse("http://127.0.0.1:3000").unwrap())
    });
    let (_, got, _) = raw(&http, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    let session = set_cookies(&got).into_iter().find(|c| c.starts_with("krnl_session=")).unwrap();
    assert!(!session.contains("Secure") && session.contains("HttpOnly"), "{session}");
    let jar = cookie_pair(&got, "krnl_session").unwrap();
    let (status, _, _) = raw(&http, Method::POST, "/api/auth/token", &[("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn only_the_configured_dashboard_origin_may_hand_a_browser_a_session_across_origins() {
    let dashboard = "https://dashboard.example.com";
    assert_eq!(session::parse_allowed_origin("https://dashboard.example.com/").unwrap(), dashboard);
    assert!(session::parse_allowed_origin("http://dashboard.example.com").is_err());
    assert!(session::parse_allowed_origin("https://dashboard.example.com/path").is_err());
    let (_app_dir, app) = hosted_app("dashboard", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_session_origin(dashboard.to_owned())
    });
    let body = json!({ "token": ALICE }).to_string();
    // Its preflight is answered for it alone.
    let preflight = [("origin", dashboard), ("access-control-request-method", "POST")];
    let (status, got, _) = raw(&app, Method::OPTIONS, "/auth/session", &preflight, "").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(got[header::ACCESS_CONTROL_ALLOW_ORIGIN], dashboard);
    assert_eq!(got[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
    assert!(got.get_all(header::VARY).iter().any(|v| v == "Origin"));
    let evil = [("origin", "https://evil.example"), ("access-control-request-method", "POST")];
    let (status, got, _) = raw(&app, Method::OPTIONS, "/auth/session", &evil, "").await;
    assert_ne!(status, StatusCode::NO_CONTENT);
    assert!(got.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    // Its POST, cross-site as a browser says, makes a session the dashboard may read the answer to.
    let (status, got, text) = raw(
        &app,
        Method::POST,
        "/auth/session",
        &[JSON, ("origin", dashboard), ("sec-fetch-site", "same-site")],
        &body,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert_eq!(got[header::ACCESS_CONTROL_ALLOW_ORIGIN], dashboard);
    assert_eq!(got[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
    assert!(cookie_pair(&got, "__Host-krnl_session").is_some());
    // Any other origin is refused, and told nothing.
    let (status, got, _) = raw(
        &app,
        Method::POST,
        "/auth/session",
        &[JSON, ("origin", "https://evil.example"), ("sec-fetch-site", "cross-site")],
        &body,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(got.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none() && set_cookies(&got).is_empty());
    // With none configured, the dashboard is another site like any other.
    let (_plain_dir, plain) = hosted_app("no-dashboard", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let (status, _, _) = raw(&plain, Method::POST, "/auth/session", &[JSON, ("origin", dashboard)], &body).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn the_uis_own_sign_in_page_sends_a_hosted_browser_to_the_cores_sign_in() {
    let (_app_dir, app) = hosted_app("signin", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    for path in ["/signin", "/signin?return=/x"] {
        let (status, got, _) = raw(&app, Method::GET, path, &[], "").await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{path}");
        assert_eq!(got[header::LOCATION], "/auth/sign-in");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_socket_that_stops_reading_gives_its_place_back_at_the_deadline() {
    use futures_util::SinkExt as _;
    use std::sync::atomic::Ordering::Relaxed;
    use tokio_tungstenite::tungstenite::Message;
    let (_app_dir, app) = hosted_app("ws-stall", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    app.sockets.auth_deadline_ms.store(500, Relaxed);
    let listener = crate::bind(0).await.unwrap();
    let (port, _task) = crate::serve_on_until(app.clone(), listener, std::future::pending()).unwrap();
    let ws = open_socket(port).await.unwrap();
    // Heartbeats whose replies echo a large ref, sent without ever reading a reply: the server's sends
    // fill the socket's buffers and stall.
    let beat =
        json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "r".repeat(256 * 1024) }).to_string();
    let writer = tokio::spawn(async move {
        let mut ws = ws;
        let until = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < until {
            match tokio::time::timeout(Duration::from_millis(200), ws.send(Message::text(beat.clone()))).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => break,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        ws
    });
    // The server gave up on the stalled peer at its deadline, and its place is back.
    let mut freed = false;
    for _ in 0..200 {
        if app.shutdown.sockets() == 0 {
            freed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(freed, "a peer that stopped reading held its socket past the deadline");
    drop(writer.await.unwrap());
}

#[tokio::test]
async fn the_dashboard_alone_answers_for_auth_session_whatever_the_general_cors_allows() {
    let dashboard = "https://dashboard.example.com";
    // The general CORS allows any origin, and the dashboard's too: neither may answer for /auth/session.
    for allowed in [vec!["*".to_owned()], vec![dashboard.to_owned(), "https://other.example".to_owned()]] {
        let cors = crate::hosted::Cors::new(allowed.clone()).unwrap();
        let (_app_dir, app) = hosted_app("dashboard-cors", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
            app.set_cors(cors);
            app.set_session_origin(dashboard.to_owned());
        });
        let preflight = [
            ("origin", dashboard),
            ("access-control-request-method", "POST"),
            ("access-control-request-headers", "content-type"),
        ];
        let (status, got, _) = raw(&app, Method::OPTIONS, "/auth/session", &preflight, "").await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{allowed:?}");
        assert_eq!(got[header::ACCESS_CONTROL_ALLOW_ORIGIN], dashboard, "{allowed:?}");
        assert_eq!(got.get_all(header::ACCESS_CONTROL_ALLOW_ORIGIN).iter().count(), 1);
        assert_eq!(got[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
        assert_eq!(got[header::ACCESS_CONTROL_ALLOW_METHODS], "POST, OPTIONS", "the general preflight answered");
        // Another origin the general CORS allows gets no preflight answer here.
        let other = [("origin", "https://other.example"), ("access-control-request-method", "POST")];
        let (status, got, _) = raw(&app, Method::OPTIONS, "/auth/session", &other, "").await;
        assert_ne!(status, StatusCode::NO_CONTENT, "{allowed:?}");
        assert!(got.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(), "{allowed:?}");
        // The POST's answer names the dashboard alone, never `*`, with credentials.
        let body = json!({ "token": ALICE }).to_string();
        let (status, got, text) = raw(
            &app,
            Method::POST,
            "/auth/session",
            &[JSON, ("origin", dashboard), ("sec-fetch-site", "cross-site")],
            &body,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{text}");
        let origins: Vec<_> = got.get_all(header::ACCESS_CONTROL_ALLOW_ORIGIN).iter().collect();
        assert_eq!(origins, vec![dashboard], "{allowed:?}");
        assert_eq!(got[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
        assert!(got.get(header::ACCESS_CONTROL_EXPOSE_HEADERS).is_none(), "the general CORS marked it");
        // Every other route is still the general CORS's.
        let (_, got, _) = raw(&app, Method::OPTIONS, "/api/rpc", &other, "").await;
        assert!(got.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_some(), "{allowed:?}");
    }
}

#[tokio::test]
async fn a_dashboard_on_another_site_gets_a_samesite_none_cookie_and_one_on_this_site_a_lax_one() {
    let session_cookie = |public: &'static str, dashboard: Option<&'static str>| async move {
        let (_app_dir, app) = hosted_app("samesite", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
            app.set_public_origin(url::Url::parse(public).unwrap());
            if let Some(d) = dashboard {
                app.set_session_origin(d.to_owned());
            }
        });
        let origin = dashboard.unwrap_or(public);
        let (status, got, text) = raw(
            &app,
            Method::POST,
            "/auth/session",
            &[JSON, ("origin", origin)],
            &json!({ "token": ALICE }).to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{text}");
        set_cookies(&got).into_iter().find(|c| c.starts_with("__Host-krnl_session=")).unwrap()
    };
    // Another site: the cookie a cross-site fetch sets is kept only as SameSite=None; Secure.
    let cross = session_cookie("https://ws.krnl-workspaces.example", Some("https://dashboard.krnl.example")).await;
    assert!(cross.contains("SameSite=None") && cross.contains("Secure") && !cross.contains("SameSite=Lax"), "{cross}");
    // A public suffix and a subdomain under it are cross-site in browsers, so they also get SameSite=None.
    let suffix = session_cookie("https://ws.fly.dev", Some("https://fly.dev")).await;
    assert!(
        suffix.contains("SameSite=None") && suffix.contains("Secure") && !suffix.contains("SameSite=Lax"),
        "{suffix}"
    );
    // The dashboard on the exact same host and scheme (different port): guaranteed same-site -> Lax.
    let same = session_cookie("https://ws.krnl.example:8443", Some("https://ws.krnl.example")).await;
    assert!(same.contains("SameSite=Lax") && !same.contains("SameSite=None"), "{same}");
    // No dashboard at all: Lax.
    let none = session_cookie("https://ws.krnl.example", None).await;
    assert!(none.contains("SameSite=Lax") && !none.contains("SameSite=None"), "{none}");
    // Another scheme is another site, and so is a dashboard with no public origin to tell it by.
    let (_scheme_dir, scheme) =
        hosted_app("samesite-scheme", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
            app.set_public_origin(url::Url::parse("https://krnl.example").unwrap());
            app.set_session_origin("http://krnl.example".into());
        });
    assert!(session::cross_site_dashboard(&scheme));
    let (_unknown_dir, unknown) =
        hosted_app("samesite-unknown", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
            app.set_session_origin("https://dashboard.krnl.example".into());
        });
    assert!(session::cross_site_dashboard(&unknown));
}

#[test]
fn only_plain_http_on_this_machine_drops_the_host_prefixed_cookie() {
    for origin in ["http://127.0.0.1:3000", "http://localhost:5173", "http://[::1]:8080"] {
        assert!(session::plain_http_loopback(&url::Url::parse(origin).unwrap()), "{origin}");
    }
    for origin in [
        "http://krnl.example.com",
        "http://192.168.1.4:3000",
        "http://127.0.0.1.example.com",
        "http://localhost.example.com",
        "https://127.0.0.1:3000",
        "https://localhost",
    ] {
        assert!(!session::plain_http_loopback(&url::Url::parse(origin).unwrap()), "{origin}");
    }
}

#[tokio::test]
async fn a_core_on_plain_http_elsewhere_still_sets_the_secure_host_prefixed_cookie() {
    let (_app_dir, app) = hosted_app("cookie-http-remote", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |app| {
        app.set_public_origin(url::Url::parse("http://krnl.example.com").unwrap())
    });
    let (_, got, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    let cookies = set_cookies(&got);
    let session = cookies.iter().find(|c| c.starts_with("__Host-krnl_session=")).expect("the __Host- cookie");
    assert!(session.contains("Secure"), "{session}");
    assert!(!cookies.iter().any(|c| c.starts_with("krnl_session=")), "{cookies:?}");
}

// ----- WorkOS AuthKit, run by this core (authkit.rs), and sessions kept across restarts -----

/// WorkOS's authenticate endpoint, played here: it answers what a test queues, in order, and keeps every
/// request it was sent. With a `gate`, the next answer waits until the test opens it.
#[derive(Default)]
struct FakeWorkos {
    answers: std::sync::Mutex<std::collections::VecDeque<(u16, Value)>>,
    calls: std::sync::Mutex<Vec<Value>>,
    gate: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

impl FakeWorkos {
    fn answer(&self, status: u16, body: Value) {
        self.answers.lock().unwrap().push_back((status, body));
    }

    fn calls(&self) -> Vec<Value> {
        self.calls.lock().unwrap().clone()
    }
}

impl authkit::WorkosApi for FakeWorkos {
    fn authenticate(&self, body: Value) -> authkit::Answer<'_> {
        self.calls.lock().unwrap().push(body);
        let next = self.answers.lock().unwrap().pop_front();
        let gate = self.gate.lock().unwrap().take();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            next.ok_or_else(|| anyhow::anyhow!("nothing queued"))
        })
    }
}

const CLIENT: &str = "client_test";
const API_KEY: &str = "sk_test_not_a_real_key";

fn authkit_auth(set: &Jwks, fake: &Arc<FakeWorkos>) -> RemoteAuth {
    let mut config = workos_config(set, REFRESH_AT_MOST_EVERY);
    config.audience = None;
    config.authkit = Some(AuthKitConfig { client_id: CLIENT.into(), api_key: API_KEY.into() });
    let mut auth = RemoteAuth::workos(config, None).unwrap();
    auth.set_workos_api(fake.clone());
    auth
}

fn new_dir(name: &str) -> TempDir {
    test_dir(&format!("krnl-authkit-{name}-"))
}

#[test]
fn authkit_drops_the_database_and_its_sidecars_with_the_fixture() {
    if std::env::var_os("KRNL_KEEP_TEST_DIRS").is_some_and(|value| value == "1") {
        return;
    }
    let dir = new_dir("cleanup");
    let path = dir.path().to_owned();
    let result = std::panic::catch_unwind(move || {
        let _app = fixture_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
        panic!("test failure");
    });
    assert!(result.is_err());
    assert!(!path.exists());
}

/// A hosted core on the database in `dir`, at https://krnl.example.com: what a restart opens again.
fn core_at(dir: &std::path::Path, auth: RemoteAuth) -> Arc<App> {
    let store = Store::open(&dir.join("krnl.db"), &[4u8; 32]).unwrap();
    hosted_core(store, auth)
}

fn fixture_at(dir: &std::path::Path, auth: RemoteAuth) -> Arc<App> {
    let store = Store::open_for_test(&dir.join("krnl.db"), &[4u8; 32]).unwrap();
    hosted_core(store, auth)
}

fn hosted_core(store: Store, auth: RemoteAuth) -> Arc<App> {
    let owner = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
    let mut app = App::new(store, owner, None);
    app.install_remote_auth(auth);
    app.set_public_origin(Url::parse("https://krnl.example.com").unwrap());
    Arc::new(app)
}

/// WorkOS's answer to a sign-in: an access token for `sub` ending at `exp`, and the user it names.
fn workos_answer(k: &Keys, sub: &str, exp: i64, refresh: &str, email_verified: bool) -> Value {
    let mut c = claims(sub);
    c["exp"] = json!(exp);
    c["sid"] = json!(format!("session_{sub}"));
    for gone in ["email", "first_name", "last_name"] {
        c.as_object_mut().unwrap().remove(gone);
    }
    json!({
        "user": { "object": "user", "id": sub, "email": format!("{sub}@example.com"), "email_verified": email_verified,
                  "first_name": "Grace", "last_name": "Hopper" },
        "organization_id": ORG_A,
        "access_token": rs256(&k.rsa, "rsa-1", &c),
        "refresh_token": refresh,
    })
}

/// `GET /auth/sign-in`: where it sends the browser, and the flow cookie's `name=value`.
async fn start_sign_in(app: &Arc<App>) -> (Url, String) {
    let (status, got, _) = raw(app, Method::GET, "/auth/sign-in", &[], "").await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = Url::parse(got[header::LOCATION].to_str().unwrap()).unwrap();
    (to, cookie_pair(&got, "__Host-krnl_oauth").unwrap())
}

/// The whole round trip: sign-in, WorkOS answering `answer`, and the callback. The session cookie.
async fn sign_in_through_workos(app: &Arc<App>, fake: &FakeWorkos, answer: Value) -> String {
    let (to, flow) = start_sign_in(app).await;
    let state = to.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned();
    fake.answer(200, answer);
    let (status, got, page) =
        raw(app, Method::GET, &format!("/auth/callback?code=code_1&state={state}"), &[("cookie", &flow)], "").await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{page}");
    cookie_pair(&got, "__Host-krnl_session").unwrap()
}

async fn trade(app: &Arc<App>, jar: &str) -> (StatusCode, axum::http::HeaderMap, Value) {
    let (status, got, body) = raw(app, Method::POST, "/api/auth/token", &[("cookie", jar), JSON], "{}").await;
    (status, got, serde_json::from_str(&body).unwrap_or(Value::Null))
}

struct GithubSetup {
    callback: String,
    cookies: String,
}

impl GithubSetup {
    async fn start(app: &Arc<App>, jar: &str) -> Self {
        use crate::functions::github_http::{tests, SETUP_PATH};
        app.outbound.set_env(&tests::ENV);
        let (status, _, token) = trade(app, jar).await;
        assert_eq!(status, StatusCode::OK);
        let access = bearer(token["accessToken"].as_str().unwrap());
        let auth = [("authorization", access.as_str()), ("cookie", jar)];
        let run = |path: &str, args: Value| {
            let call = json!({ "kind": "mutation", "path": path, "args": args });
            ask(app, Method::POST, "/api/rpc", &auth, json!({ "calls": [call] }))
        };
        let ensured = run("users:ensure", json!({})).await;
        assert_eq!(ensured.body["results"][0]["status"], "success", "{}", ensured.body);
        let result = run("workspaces:create", json!({ "name": "KRNL" })).await;
        let workspace = result.body["results"][0]["value"].as_str().unwrap_or_else(|| panic!("{}", result.body));
        let result = run("projects:create", json!({ "workspaceId": workspace, "name": "OS" })).await;
        let project = result.body["results"][0]["value"].as_str().unwrap_or_else(|| panic!("{}", result.body));
        let result = run("github:connectUrl", json!({ "projectId": project })).await;
        let url = result.body["results"][0]["value"].as_str().unwrap_or_else(|| panic!("{}", result.body));
        let url = Url::parse(url).unwrap();
        let state = url.query().unwrap();
        let proof = cookie_pair(&result.headers, "krnl_github_setup").unwrap();
        let callback = format!("{SETUP_PATH}?installation_id={}&code=abc&{state}", tests::INSTALLATION);
        Self { callback, cookies: format!("{jar}; {proof}") }
    }

    async fn finish(&self, app: &Arc<App>) -> Answer {
        ask(app, Method::GET, &self.callback, &[("cookie", &self.cookies)], Value::Null).await
    }
}

fn github_installations() -> Value {
    json!({ "installations": [{ "id": crate::functions::github_http::tests::INSTALLATION }] })
}

fn saved_installations(app: &App) -> u64 {
    app.store.read(|r| r.count(krnl_core::Table::GithubInstallations, &[])).unwrap()
}

#[tokio::test]
async fn github_setup_refreshes_a_restored_authkit_session_before_saving() {
    use crate::outbound::{Response, Routes};
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-authkit-github-");
    let first = core_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&first, &fake, workos_answer(&k, "user_5", now() + 300, "refresh_1", true)).await;
    let setup = GithubSetup::start(&first, &jar).await;
    drop(first);

    let app = core_at(dir.path(), authkit_auth(&set, &fake));
    app.outbound.set_env(&crate::functions::github_http::tests::ENV);
    fake.answer(200, workos_answer(&k, "user_5", now() + 300, "refresh_2", true));
    let calls = app.outbound.route(
        Routes::new()
            .on("POST https://github.com/login/oauth/access_token", move |_| {
                assert_eq!(fake.calls().last().unwrap()["refresh_token"], "refresh_1");
                Ok(Response::of_json(200, &json!({ "access_token": "github-test-token" })))
            })
            .json("GET https://api.github.com/user/installations", github_installations()),
    );
    let answer = setup.finish(&app).await;
    assert_eq!(answer.status, StatusCode::FOUND);
    assert!(answer.headers[header::LOCATION].to_str().unwrap().ends_with("?github=connected"));
    assert_eq!(calls.keys().len(), 2);
    assert_eq!(saved_installations(&app), 1);
}

#[tokio::test]
async fn github_setup_refuses_a_restored_authkit_session_when_workos_refuses() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-authkit-github-refused-");
    let first = core_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&first, &fake, workos_answer(&k, "user_5", now() + 300, "refresh_1", true)).await;
    let setup = GithubSetup::start(&first, &jar).await;
    drop(first);

    let app = core_at(dir.path(), authkit_auth(&set, &fake));
    app.outbound.set_env(&crate::functions::github_http::tests::ENV);
    let calls = app.outbound.route(crate::outbound::Routes::new());
    fake.answer(400, json!({ "error": "invalid_grant" }));
    let answer = setup.finish(&app).await;
    assert_eq!(answer.status, StatusCode::UNAUTHORIZED);
    assert_eq!(answer.body, json!({ "user": null, "error": "unauthenticated" }));
    assert_eq!(fake.calls().last().unwrap()["refresh_token"], "refresh_1");
    assert!(calls.keys().is_empty());
    assert_eq!(saved_installations(&app), 0);
}

#[tokio::test]
async fn github_setup_does_not_save_if_the_browser_signs_out_while_github_answers() {
    use crate::outbound::{Response, Routes};
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-authkit-github-signout-");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_5", now() + 300, "refresh_1", true)).await;
    let setup = GithubSetup::start(&app, &jar).await;
    let core = Arc::downgrade(&app);
    let runtime = tokio::runtime::Handle::current();
    let calls = app.outbound.route(
        Routes::new()
            .json("POST https://github.com/login/oauth/access_token", json!({ "access_token": "github-test-token" }))
            .on("GET https://api.github.com/user/installations", move |_| {
                let app = core.upgrade().unwrap();
                let headers = [("cookie", jar.as_str()), JSON];
                let sign_out = runtime.block_on(raw(&app, Method::POST, "/api/auth/signout", &headers, "{}"));
                assert_eq!(sign_out.0, StatusCode::OK);
                Ok(Response::of_json(200, &github_installations()))
            }),
    );
    let answer = setup.finish(&app).await;
    assert_eq!(answer.status, StatusCode::FOUND);
    assert_eq!(answer.headers[header::LOCATION], "/");
    assert_eq!(calls.keys().len(), 2);
    assert_eq!(saved_installations(&app), 0);
}

#[tokio::test]
async fn hosted_deletion_uses_the_original_workos_auth_time_even_after_refresh() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-workos-delete-");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let at = now();
    app.remote_auth.sessions.clock.store(at as u64, std::sync::atomic::Ordering::Relaxed);
    let (_, headers, _) = raw(&app, Method::GET, "/auth/sign-in?again=1", &[], "").await;
    let url = Url::parse(headers[header::LOCATION].to_str().unwrap()).unwrap();
    assert!(url.query_pairs().any(|(k, v)| k == "max_age" && v == "0"));

    let answer = |auth_time: Option<i64>, exp: i64| {
        let mut claims =
            json!({"iss": ISSUER, "org_id": ORG_A, "sub": "owner", "sid": "session_owner", "iat": at, "exp": exp});
        if let Some(time) = auth_time {
            claims["auth_time"] = json!(time);
        }
        json!({"access_token": rs256(&k.rsa, "rsa-1", &claims), "refresh_token": "refresh",
            "organization_id": ORG_A, "user": {"id": "owner", "email": "owner@example.com"}})
    };
    for time in [None, Some(at + 1), Some(at - 601), Some(at - 600)] {
        let jar = sign_in_through_workos(&app, &fake, answer(time, at + 30)).await;
        // The first trade must refresh. Even a new auth_time on a refresh grants no new proof.
        fake.answer(200, answer(Some(at), at + 300));
        let granted = trade(&app, &jar).await.2;
        assert_eq!(granted["canDeleteWorkspace"], true);
        assert_eq!(granted["canDeleteAccount"], true);
        assert_eq!(granted["backups"], Value::Null);
        let token = bearer(granted["accessToken"].as_str().unwrap());
        let call = |path: &'static str, args| deletion_call(&app, &jar, &token, path, args);
        call("users:ensure", json!({})).await;
        let scheduled = call("accountDeletion:schedule", json!({"confirm": "owner@example.com"})).await;
        if time == Some(at - 600) {
            assert!(scheduled["value"]["at"].is_number(), "{scheduled}");
            assert_eq!(call("accountDeletion:cancel", json!({})).await["status"], "success");
        } else {
            assert_eq!(scheduled["errorData"]["code"], "reauth", "{scheduled}");
        }
    }
}

#[tokio::test]
async fn hosted_workos_workspace_deletion_requires_a_fresh_browser_owner() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-workos-ws-delete-");
    let mut config = workos_config(&set, REFRESH_AT_MOST_EVERY);
    config.audience = None;
    config.authkit = Some(AuthKitConfig { client_id: CLIENT.into(), api_key: API_KEY.into() });
    let mut auth = RemoteAuth::workos(config, Some(ADMIN)).unwrap();
    auth.set_workos_api(fake.clone());
    let app = fixture_at(dir.path(), auth);
    let at = now();
    app.remote_auth.sessions.clock.store(at as u64, std::sync::atomic::Ordering::Relaxed);

    let jwt = |sub: &str, auth_time: Option<i64>, exp: i64| {
        let mut claims = json!({
            "iss": ISSUER, "org_id": ORG_A, "sub": sub, "sid": format!("session_{sub}"), "iat": at, "exp": exp
        });
        if let Some(time) = auth_time {
            claims["auth_time"] = json!(time);
        }
        rs256(&k.rsa, "rsa-1", &claims)
    };
    let answer = |sub: &str, auth_time: Option<i64>, exp: i64| {
        json!({
            "access_token": jwt(sub, auth_time, exp),
            "refresh_token": format!("refresh_{sub}"),
            "organization_id": ORG_A,
            "user": { "id": sub, "email": format!("{sub}@example.com"), "first_name": sub }
        })
    };

    // Fresh owner creates a workspace and schedules deletion, then cancels it.
    let owner_jar = sign_in_through_workos(&app, &fake, answer("owner", Some(at), at + 300)).await;
    let owner_token = bearer(trade(&app, &owner_jar).await.2["accessToken"].as_str().unwrap());
    deletion_call(&app, &owner_jar, &owner_token, "users:ensure", json!({})).await;
    let ws = deletion_call(&app, &owner_jar, &owner_token, "workspaces:create", json!({ "name": "Throwaway" })).await
        ["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let project = deletion_call(
        &app,
        &owner_jar,
        &owner_token,
        "projects:create",
        json!({ "workspaceId": ws, "name": "Launch" }),
    )
    .await["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let args = json!({ "workspaceId": ws, "confirm": "Throwaway" });
    let path = "workspaceDeletion:schedule";

    let scheduled = deletion_call(&app, &owner_jar, &owner_token, path, args.clone()).await;
    assert!(scheduled["value"]["at"].is_number(), "{scheduled}");
    assert_eq!(
        deletion_call(&app, &owner_jar, &owner_token, "workspaceDeletion:cancel", json!({ "workspaceId": ws })).await
            ["status"],
        "success"
    );

    // Owner whose sign-in is older than ten minutes gets reauth, both directly and after a WorkOS refresh.
    let old_jar = sign_in_through_workos(&app, &fake, answer("owner", Some(at - 601), at + 300)).await;
    let old_token = bearer(trade(&app, &old_jar).await.2["accessToken"].as_str().unwrap());
    let refused = deletion_call(&app, &old_jar, &old_token, path, args.clone()).await;
    assert_eq!(refused["errorData"]["code"], "reauth", "{refused}");

    let stale_jar = sign_in_through_workos(&app, &fake, answer("owner", Some(at - 601), at + 30)).await;
    let before_calls = fake.calls().len();
    fake.answer(200, answer("owner", Some(at), at + 300));
    let stale_token = bearer(trade(&app, &stale_jar).await.2["accessToken"].as_str().unwrap());
    assert_eq!(fake.calls().len(), before_calls + 1);
    assert_eq!(fake.calls().last().unwrap()["grant_type"], "refresh_token");
    let refused = deletion_call(&app, &stale_jar, &stale_token, path, args.clone()).await;
    assert_eq!(refused["errorData"]["code"], "reauth", "{refused}");

    // Fresh owner invites a member and a guest, and creates device and workspace API keys.
    let owner_jar = sign_in_through_workos(&app, &fake, answer("owner", Some(at), at + 300)).await;
    let owner_token = bearer(trade(&app, &owner_jar).await.2["accessToken"].as_str().unwrap());
    let member_code = deletion_call(&app, &owner_jar, &owner_token, "rooms:createCode", json!({ "workspaceId": ws }))
        .await["value"]["display"]
        .as_str()
        .unwrap()
        .to_owned();
    let guest_code = deletion_call(
        &app,
        &owner_jar,
        &owner_token,
        "rooms:createCode",
        json!({ "workspaceId": ws, "projectId": project }),
    )
    .await["value"]["display"]
        .as_str()
        .unwrap()
        .to_owned();
    let device_key =
        deletion_call(&app, &owner_jar, &owner_token, "keys:create", json!({ "workspaceId": ws, "label": "Runner" }))
            .await["value"]["key"]
            .as_str()
            .unwrap()
            .to_owned();
    let api_key = deletion_call(
        &app,
        &owner_jar,
        &owner_token,
        "keys:createWorkspaceKey",
        json!({ "workspaceId": ws, "name": "Bot", "projectIds": [project], "level": "write", "days": 7 }),
    )
    .await["value"]["key"]
        .as_str()
        .unwrap()
        .to_owned();

    // A member and a guest with fresh WorkOS sign-ins are each refused.
    for (sub, code, expected_role) in [("member", member_code, "member"), ("guest", guest_code, "guest")] {
        let jar = sign_in_through_workos(&app, &fake, answer(sub, Some(at), at + 300)).await;
        let token = bearer(trade(&app, &jar).await.2["accessToken"].as_str().unwrap());
        deletion_call(&app, &jar, &token, "users:ensure", json!({})).await;
        let entered = deletion_call(&app, &jar, &token, "rooms:enter", json!({ "code": code })).await;
        assert_eq!(entered["status"], "success", "{sub}: {entered}");
        let role = app
            .store
            .read(|r| {
                let user =
                    r.first(krnl_core::Table::Users, &[("tokenIdentifier", json!(format!("workos|{sub}")))])?.unwrap();
                let member = r
                    .first(krnl_core::Table::Members, &[("workspaceId", json!(ws)), ("userId", user["_id"].clone())])?
                    .unwrap();
                Ok(member["role"].as_str().unwrap().to_owned())
            })
            .unwrap();
        assert_eq!(role, expected_role);
        let refused = deletion_call(&app, &jar, &token, path, args.clone()).await;
        assert_eq!(refused["errorData"]["code"], "forbidden", "{sub}: {refused}");
    }

    // An agent / device key, workspace API key, admin API token and raw WorkOS API bearer token are each refused.
    let body = json!({ "calls": [{ "kind": "mutation", "path": path, "args": args }] });
    for raw_token in [&device_key, &api_key, ADMIN] {
        let auth = bearer(raw_token);
        for headers in [
            vec![("authorization", auth.as_str())],
            vec![("cookie", owner_jar.as_str()), ("authorization", auth.as_str())],
        ] {
            let res = ask(&app, Method::POST, "/api/rpc", &headers, body.clone()).await;
            assert_eq!(res.status, StatusCode::UNAUTHORIZED, "{raw_token}: {}", res.body);
        }
    }
    // Check the device key in so its agent exists and its live query succeeds, while deletion is refused.
    let device_auth = bearer(&device_key);
    let checked_in = ask(
        &app,
        Method::POST,
        "/api/agent",
        &[("authorization", device_auth.as_str())],
        json!({ "agent": "runner@device", "action": "checkin", "args": {} }),
    )
    .await;
    assert_eq!(checked_in.status, StatusCode::OK, "{}", checked_in.body);

    let keyed = ask(
        &app,
        Method::POST,
        "/api/rpc",
        &[],
        json!({
            "calls": [
                { "kind": "query", "path": "agentLive:feed", "args": { "token": device_key, "agent": "runner@device", "since": 0 } },
                { "kind": "mutation", "path": path, "args": args },
            ]
        }),
    )
    .await;
    assert_eq!(keyed.status, StatusCode::OK);
    assert_eq!(keyed.body["results"][0]["status"], "success", "{}", keyed.body);
    assert_eq!(keyed.body["results"][1]["code"], "unauthenticated", "{}", keyed.body);

    let workos_bearer = bearer(&jwt("owner", Some(at), at + 300));
    for cookie in ["", owner_jar.as_str()] {
        let refused = deletion_call(&app, cookie, &workos_bearer, path, args.clone()).await;
        assert_eq!(refused["errorData"]["code"], "reauth", "{refused}");
    }

    // None of the refused attempts scheduled a deletion.
    let row = app.store.read(|r| r.get(krnl_core::Table::Workspaces, &ws)).unwrap().unwrap();
    assert!(row.get("deletion").is_none_or(Value::is_null), "{row:?}");
    let pending: i64 = app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                [],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(pending, 0);
}

#[tokio::test]
async fn a_refresh_for_a_replaced_session_does_not_clear_the_new_sessions_cookie() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-refresh-replaced-");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));

    // Begin a refresh on the old session (gated at WorkOS), sign in again replacing it, then let the old refresh finish.
    for refresh_reply in
        [(200, workos_answer(&k, "user_4", now() + 300, "refresh_2", true)), (400, json!({ "error": "invalid_grant" }))]
    {
        let old_jar =
            sign_in_through_workos(&app, &fake, workos_answer(&k, "user_4", now() + 30, "refresh_1", true)).await;
        let (open, gate) = tokio::sync::oneshot::channel();
        let calls_before_refresh = fake.calls().len();
        *fake.gate.lock().unwrap() = Some(gate);
        fake.answer(refresh_reply.0, refresh_reply.1);
        // Wait until the gated refresh is in flight before signing in again with the old cookie.
        let sign_in_again = async {
            while fake.calls().len() <= calls_before_refresh {
                tokio::task::yield_now().await;
            }
            let (to, flow) = start_sign_in(&app).await;
            let state = to.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned();
            fake.answer(200, workos_answer(&k, "user_4", now() + 300, "refresh_new", true));
            let cookies = format!("{flow}; {old_jar}");
            let (status, got, page) = raw(
                &app,
                Method::GET,
                &format!("/auth/callback?code=code_again&state={state}"),
                &[("cookie", &cookies)],
                "",
            )
            .await;
            assert_eq!(status, StatusCode::SEE_OTHER, "{page}");
            let new_jar = cookie_pair(&got, "__Host-krnl_session").unwrap();
            assert_ne!(new_jar, old_jar);
            open.send(()).unwrap();
            new_jar
        };
        let ((status, headers, body), new_jar) = tokio::join!(trade(&app, &old_jar), sign_in_again);
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert!(
            set_cookies(&headers).is_empty(),
            "old refresh must not send Set-Cookie after replacement: {:?}",
            set_cookies(&headers)
        );
        // Any later request carrying the replaced cookie also answers bare 401 without clearing the newer cookie.
        let (later_status, later_headers, _) = trade(&app, &old_jar).await;
        assert_eq!(later_status, StatusCode::UNAUTHORIZED);
        assert!(set_cookies(&later_headers).is_empty(), "{:?}", set_cookies(&later_headers));
        // The fresh sign-in's cookie is untouched and still accepted.
        let (fresh_status, _, fresh_body) = trade(&app, &new_jar).await;
        assert_eq!(fresh_status, StatusCode::OK, "{fresh_body}");
        assert_eq!(fresh_body["user"]["id"], "workos|user_4");
    }
}

#[tokio::test]
async fn a_browser_signs_in_through_workos_authkit_run_by_this_core() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("flow");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));

    // The sign-in page sends the browser to WorkOS, with PKCE and a state its cookie holds.
    let (to, flow) = start_sign_in(&app).await;
    assert_eq!(to.origin().ascii_serialization(), "https://api.workos.com");
    assert_eq!(to.path(), "/user_management/authorize");
    let q: HashMap<String, String> = to.query_pairs().into_owned().collect();
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], CLIENT);
    assert_eq!(q["redirect_uri"], "https://krnl.example.com/auth/callback");
    assert_eq!(q["provider"], "authkit");
    assert_eq!(q["code_challenge_method"], "S256");
    assert!(!q.contains_key("client_secret") && !to.as_str().contains(API_KEY));
    let (_, value) = flow.split_once('=').unwrap();
    let (state, verifier) = value.split_once('.').unwrap();
    assert_eq!(q["state"], state);
    assert_eq!(q["code_challenge"], b64(&Sha256::digest(verifier.as_bytes())));
    let (_, got, _) = raw(&app, Method::GET, "/auth/sign-in", &[], "").await;
    let set_flow = set_cookies(&got).into_iter().find(|c| c.starts_with("__Host-krnl_oauth=")).unwrap();
    for flag in ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=600"] {
        assert!(set_flow.contains(flag), "{set_flow}");
    }
    // Each sign-in has its own state.
    assert_ne!(cookie_pair(&got, "__Host-krnl_oauth").unwrap(), flow);

    // A callback without this browser's cookie, or with another state, never reaches WorkOS.
    for (path, headers) in [
        (format!("/auth/callback?code=c&state={state}"), vec![]),
        (
            "/auth/callback?code=c&state=another-state-of-the-same-length-0123456".to_owned(),
            vec![("cookie", flow.as_str())],
        ),
        ("/auth/callback?code=c".to_owned(), vec![("cookie", flow.as_str())]),
    ] {
        let (status, got, _) = raw(&app, Method::GET, &path, &headers, "").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert!(cookie_pair(&got, "__Host-krnl_session").is_none());
        assert!(set_cookies(&got).iter().any(|c| c.starts_with("__Host-krnl_oauth=;") && c.contains("Max-Age=0")));
    }
    let (status, _, page) =
        raw(&app, Method::GET, &format!("/auth/callback?error=access_denied&state={state}"), &[("cookie", &flow)], "")
            .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(page.contains("cancelled") && page.contains(r#"href="/auth/sign-in""#), "{page}");
    assert!(fake.calls().is_empty());

    // The right one: the code and verifier are exchanged, with the client's key, and a session made.
    let exp = now() + 300;
    fake.answer(200, workos_answer(&k, "user_7", exp, "refresh_1", true));
    let (status, got, page) =
        raw(&app, Method::GET, &format!("/auth/callback?code=code_1&state={state}"), &[("cookie", &flow)], "").await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{page}");
    assert_eq!(got[header::LOCATION], "/");
    assert_eq!(
        fake.calls()[0],
        json!({ "grant_type": "authorization_code", "code": "code_1", "code_verifier": verifier,
                "client_id": CLIENT, "client_secret": API_KEY })
    );
    let jar = cookie_pair(&got, "__Host-krnl_session").unwrap();
    assert!(set_cookies(&got).iter().any(|c| c.starts_with("__Host-krnl_oauth=;")));
    // The person's email and name come from WorkOS's answer; the access tokens end with WorkOS's.
    let (status, _, body) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], "workos|user_7");
    assert_eq!(body["user"]["email"], "user_7@example.com");
    assert_eq!(body["user"]["firstName"], "Grace");
    assert!(body["expiresAt"].as_u64().unwrap() <= exp as u64 * 1000);
    let access = bearer(body["accessToken"].as_str().unwrap());
    assert_eq!(rpc(&app, &[("authorization", &access)], "mutation", "users:ensure").await.status, StatusCode::OK);
    let me = rpc(&app, &[("authorization", &access)], "query", "users:me").await.body;
    assert_eq!(me["results"][0]["value"]["name"], "Grace Hopper", "{me}");

    // Signing out ends it here and names where WorkOS ends its own session.
    let (status, _, body) = raw(&app, Method::POST, "/api/auth/signout", &[("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["logoutUrl"], "https://api.workos.com/user_management/sessions/logout?session_id=session_user_7");
    assert_eq!(trade(&app, &jar).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn an_authkit_sign_in_is_refused_for_another_person_or_organization() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("refused");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let callback = |answers: Vec<(u16, Value)>| {
        let (app, fake) = (app.clone(), fake.clone());
        async move {
            let (to, flow) = start_sign_in(&app).await;
            let state = to.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned();
            for (status, body) in answers {
                fake.answer(status, body);
            }
            let path = format!("/auth/callback?code=c&state={state}");
            let (status, got, _) = raw(&app, Method::GET, &path, &[("cookie", &flow)], "").await;
            (status, cookie_pair(&got, "__Host-krnl_session"))
        }
    };
    // An access token for someone other than the user WorkOS names.
    let mut other = workos_answer(&k, "user_1", now() + 300, "r", true);
    other["user"]["id"] = json!("user_2");
    assert_eq!(callback(vec![(200, other)]).await, (StatusCode::UNAUTHORIZED, None));
    // A code WorkOS refuses, and WorkOS failing.
    assert_eq!(callback(vec![(400, json!({ "error": "invalid_grant" }))]).await, (StatusCode::UNAUTHORIZED, None));
    assert_eq!(callback(vec![(503, json!({}))]).await, (StatusCode::BAD_GATEWAY, None));
    // A token for another organization is traded once for this core's, which a member gets ...
    let mut elsewhere = workos_answer(&k, "user_3", now() + 300, "r_elsewhere", true);
    elsewhere["organization_id"] = json!(ORG_B);
    let mut wrong_org = claims("user_3");
    wrong_org["org_id"] = json!(ORG_B);
    elsewhere["access_token"] = json!(rs256(&k.rsa, "rsa-1", &wrong_org));
    let before = fake.calls().len();
    let (status, jar) =
        callback(vec![(200, elsewhere.clone()), (200, workos_answer(&k, "user_3", now() + 300, "r_here", true))]).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(jar.is_some());
    let calls = fake.calls();
    assert_eq!(calls.len(), before + 2);
    assert_eq!(calls[before + 1]["grant_type"], "refresh_token");
    assert_eq!(calls[before + 1]["refresh_token"], "r_elsewhere");
    assert_eq!(calls[before + 1]["organization_id"], ORG_A);
    // ... and someone outside it does not.
    let (status, jar) =
        callback(vec![(200, elsewhere), (400, json!({ "error": "organization_not_authorized" }))]).await;
    assert_eq!((status, jar), (StatusCode::UNAUTHORIZED, None));
}

#[tokio::test]
async fn an_authkit_session_refreshes_at_workos_and_ends_when_workos_refuses() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("refresh");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    // A WorkOS access token about to run out: the first trade refreshes it, once, however many ask.
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_9", now() + 30, "refresh_1", true)).await;
    let fresh = now() + 300;
    fake.answer(200, workos_answer(&k, "user_9", fresh, "refresh_2", true));
    let (a, b) = tokio::join!(trade(&app, &jar), trade(&app, &jar));
    assert_eq!((a.0, b.0), (StatusCode::OK, StatusCode::OK), "{} {}", a.2, b.2);
    let calls = fake.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert_eq!(
        calls[1],
        json!({ "grant_type": "refresh_token", "refresh_token": "refresh_1", "organization_id": ORG_A,
                "client_id": CLIENT, "client_secret": API_KEY })
    );
    assert!(a.2["expiresAt"].as_u64().unwrap() > (now() as u64 + 60) * 1000);
    assert!(a.2["expiresAt"].as_u64().unwrap() <= fresh as u64 * 1000);
    // Good again: no call to WorkOS.
    assert_eq!(trade(&app, &jar).await.0, StatusCode::OK);
    assert_eq!(fake.calls().len(), 2);
    // The rotated refresh token is what the database keeps, and no session id is in it.
    let session_id = jar.split_once('=').unwrap().1.to_owned();
    let rows: Vec<(String, String, Option<String>)> = app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select id_hash, caller, refresh from browserSessions")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
        })
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, hex::encode(Sha256::digest(session_id.as_bytes())));
    assert_eq!(rows[0].2.as_deref(), Some("refresh_2"));
    assert!(!format!("{rows:?}").contains(&session_id));

    // WorkOS failing for a moment keeps the session; WorkOS refusing the refresh token ends it.
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_9", now() + 30, "refresh_3", true)).await;
    fake.answer(502, json!({}));
    let (status, _, body) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::OK, "the WorkOS token held is still good: {body}");
    assert!(body["expiresAt"].as_u64().unwrap() <= (now() as u64 + 30) * 1000);
    let gone = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_9", now() - 10, "refresh_4", true)).await;
    fake.answer(502, json!({}));
    assert_eq!(trade(&app, &gone).await.0, StatusCode::SERVICE_UNAVAILABLE);
    fake.answer(400, json!({ "error": "invalid_grant" }));
    let (status, got, _) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(set_cookies(&got).iter().any(|c| c.starts_with("__Host-krnl_session=;")));
    assert_eq!(trade(&app, &jar).await.0, StatusCode::UNAUTHORIZED);
    let left: i64 =
        app.store.read(|r| Ok(r.conn().query_row("select count(*) from browserSessions", [], |r| r.get(0))?)).unwrap();
    assert_eq!(left, 2, "the refused session's row is still there");
}

#[tokio::test]
async fn a_token_sign_in_is_kept_across_restarts_for_as_long_as_its_token_is_configured() {
    const DAY: u64 = 24 * 60 * 60;
    let dir = new_dir("restart-token");
    let start = |tokens: Value, second: u64| {
        let app = core_at(dir.path(), RemoteAuth::tokens(&tokens.to_string(), None).unwrap());
        app.remote_auth.sessions.clock.store(second, std::sync::atomic::Ordering::Relaxed);
        app
    };
    let signed_in = async |app: &Arc<App>, token: &str| {
        let (status, got, _) = raw(app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={token}")).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert!(set_cookies(&got).iter().all(|c| c.contains("Max-Age=2592000")), "{:?}", set_cookies(&got));
        cookie_pair(&got, "__Host-krnl_session").unwrap()
    };
    let both: Value = serde_json::from_str(&tokens_json()).unwrap();
    let began = now() as u64;

    let first = start(both.clone(), began);
    let alice = signed_in(&first, ALICE).await;
    let alice_elsewhere = signed_in(&first, ALICE).await;
    let bob = signed_in(&first, BOB).await;
    let access = trade(&first, &alice).await.2["accessToken"].as_str().unwrap().to_owned();
    drop(first);

    // A restart signs nobody out, and an access token in use goes on working.
    let second = start(both.clone(), began);
    assert_eq!(second.remote_auth.sessions.held(), 3);
    assert!(second.remote_auth.verify(&access).await.unwrap().is_admin);
    // Used again, it lasts longer.
    second.remote_auth.sessions.clock.store(began + 20 * DAY, std::sync::atomic::Ordering::Relaxed);
    let (status, got, body) = trade(&second, &alice).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], "token|alice");
    assert!(set_cookies(&got).iter().any(|c| c.starts_with(&alice) && c.contains("Max-Age=2592000")), "{got:?}");
    assert_eq!(trade(&second, &bob).await.0, StatusCode::OK);
    // Every row says when it ends, which is what makes an older core drop it. None holds the token.
    let rows: Vec<(i64, Option<i64>, String)> = second
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select seen, ends, caller || token from browserSessions order by seen")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(rows.iter().map(|r| r.0 as u64).collect::<Vec<_>>(), [began, began + 20 * DAY, began + 20 * DAY]);
    assert!(rows.iter().all(|(seen, ends, _)| *ends == Some(seen + session::IDLE_SECONDS as i64)), "{rows:?}");
    assert!(rows.iter().all(|(_, _, held)| !held.contains(ALICE) && !held.contains(BOB)), "{rows:?}");
    drop(second);

    // Thirty days unused ends one. Another is whoever its token names now, with the rights it gives now.
    let mut renamed = both.clone();
    renamed[0]["name"] = json!("Alice Stone");
    renamed[0]["admin"] = json!(false);
    let third = start(renamed, began + 40 * DAY);
    assert_eq!(trade(&third, &alice_elsewhere).await.0, StatusCode::UNAUTHORIZED);
    let (status, _, body) = trade(&third, &alice).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["lastName"], "Stone");
    let access = body["accessToken"].as_str().unwrap();
    assert!(!third.remote_auth.verify(access).await.unwrap().is_admin);
    drop(third);

    // A new token for the same person signs out the browsers that used the old one, and them only.
    let mut changed = both.clone();
    changed[0]["token"] = json!("alice-new-token-0123456789abcdef01234567");
    let fourth = start(changed, began + 41 * DAY);
    assert_eq!(trade(&fourth, &alice).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(trade(&fourth, &bob).await.0, StatusCode::OK);
    drop(fourth);
    // Putting the old token back does not bring them back.
    let fifth = start(both, began + 41 * DAY);
    assert_eq!(trade(&fifth, &alice).await.0, StatusCode::UNAUTHORIZED);

    // Signed out stays signed out.
    let (status, _, _) = raw(&fifth, Method::POST, "/api/auth/signout", &[("cookie", &bob), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
    drop(fifth);
    let sixth = start(serde_json::from_str(&tokens_json()).unwrap(), began + 41 * DAY);
    assert_eq!(sixth.remote_auth.sessions.held(), 0);
}

/// A database an older core made has no column for the token. A fenced core cannot add one, and still reads
/// the sessions there.
#[tokio::test]
async fn sessions_an_older_core_kept_are_read_before_the_table_can_change() {
    let dir = new_dir("older-sessions");
    let key = [4u8; 32];
    let store = Store::open(&dir.path().join("krnl.db"), &key).unwrap();
    let older = session::TABLES.replace(", token text", "");
    assert_ne!(older, session::TABLES);
    let id = "an-older-session-0123456789abcdef";
    store
        .write(|w| {
            w.conn().execute_batch(&older)?;
            w.conn().execute(
                "insert into browserSessions (id_hash, caller, seen) values (?1, ?2, ?3)",
                krnl_store::rusqlite::params![
                    hex::encode(session::hash(id)),
                    json!({ "t": "workos|user_9", "n": "Ada", "e": "", "a": false }).to_string(),
                    now()
                ],
            )?;
            Ok(())
        })
        .unwrap();
    let owner = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
    let mut app = App::new(store, owner, None);
    app.set_read_only(true).unwrap();
    app.install_remote_auth(RemoteAuth::tokens(&tokens_json(), None).unwrap());
    app.set_public_origin(Url::parse("https://krnl.example.com").unwrap());
    let app = Arc::new(app);
    let jar = format!("__Host-krnl_session={id}");
    assert_eq!(trade(&app, &jar).await.0, StatusCode::OK);

    app.set_read_only(false).unwrap();
    let (status, got, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let alice = cookie_pair(&got, "__Host-krnl_session").unwrap();
    drop(app);
    let app = core_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
    assert_eq!(trade(&app, &jar).await.0, StatusCode::OK);
    assert_eq!(trade(&app, &alice).await.0, StatusCode::OK);
}

#[tokio::test]
async fn authkit_sessions_are_kept_across_a_restart_only_under_the_rules_as_they_are_then() {
    // It is trusted for nothing until WorkOS refreshes it.
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("restart-authkit");
    let first = core_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&first, &fake, workos_answer(&k, "user_5", now() + 300, "refresh_1", true)).await;
    let (status, _, body) = trade(&first, &jar).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let access = body["accessToken"].as_str().unwrap().to_owned();
    drop(first);
    let second = core_at(dir.path(), authkit_auth(&set, &fake));
    assert_eq!(second.remote_auth.sessions.held(), 1);
    assert!(second.remote_auth.verify(&access).await.is_none(), "an access token from before the restart");
    fake.answer(200, workos_answer(&k, "user_5", now() + 300, "refresh_2", true));
    let (status, _, body) = trade(&second, &jar).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], "workos|user_5");
    assert_eq!(fake.calls().last().unwrap()["refresh_token"], "refresh_1");
    drop(second);

    // The core now serves another organization: the refreshed token is checked under that rule, and the
    // session ends.
    let mut config = workos_config(&set, REFRESH_AT_MOST_EVERY);
    config.audience = None;
    config.org_id = Some(ORG_B.into());
    config.authkit = Some(AuthKitConfig { client_id: CLIENT.into(), api_key: API_KEY.into() });
    let mut auth = RemoteAuth::workos(config, None).unwrap();
    auth.set_workos_api(fake.clone());
    let third = core_at(dir.path(), auth);
    assert_eq!(third.remote_auth.sessions.held(), 1);
    fake.answer(200, workos_answer(&k, "user_5", now() + 300, "refresh_3", true));
    assert_eq!(trade(&third, &jar).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(third.remote_auth.sessions.held(), 0);
    drop(third);

    // Ended stays ended.
    let fourth = core_at(dir.path(), authkit_auth(&set, &fake));
    assert_eq!(fourth.remote_auth.sessions.held(), 0);
    assert_eq!(trade(&fourth, &jar).await.0, StatusCode::UNAUTHORIZED);
}

/// KRNL Cloud's gateway signs that it keeps the session, holds its refresh token and asks WorkOS again
/// itself. So the session outlives the few minutes of the token it was made from, and a restart.
#[tokio::test]
async fn a_session_krnl_cloud_keeps_outlives_its_token_and_a_restart() {
    const DASHBOARD: &str = "https://dashboard.example.com";
    const DAY: u64 = 24 * 60 * 60;
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let dir = new_dir("cloud-keeps");
    let start = |readable: bool| {
        let auth = RemoteAuth::workos(workos_config(&set, REFRESH_AT_MOST_EVERY), Some(ADMIN)).unwrap();
        let store = Store::open(&dir.path().join("krnl.db"), &[4u8; 32]).unwrap();
        let mut app = App::new(
            store,
            Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() },
            None,
        );
        if readable {
            app.set_read_only(true).unwrap();
        }
        app.install_remote_auth(auth);
        app.set_public_origin(Url::parse("https://krnl.example.com").unwrap());
        app.set_session_origin(DASHBOARD.into());
        Arc::new(app)
    };
    let handed_over = async |app: &Arc<App>, user: &str, keep: bool| {
        let mut claims = claims(user);
        claims["exp"] = json!(now() + 300);
        let token = rs256(&k.rsa, "rsa-1", &claims);
        let profile = cloud_profile::sign(ADMIN, &token, "Ada", Some("ada@example.test"), keep);
        let headers = [("origin", DASHBOARD), (cloud_profile::HEADER, profile.as_str())];
        let answer = ask(app, Method::POST, "/auth/session", &headers, json!({ "token": token })).await;
        assert_eq!(answer.status, StatusCode::OK, "{}", answer.body);
        cookie_pair(&answer.headers, "__Host-krnl_session").unwrap()
    };
    let at = |app: &Arc<App>, second: u64| {
        app.remote_auth.sessions.clock.store(second, std::sync::atomic::Ordering::Relaxed)
    };
    let began = now() as u64;

    // The database this core opened took no writes yet, as one brought in from another server does not.
    let first = start(true);
    first.set_read_only(false).unwrap();
    let kept = handed_over(&first, "user_42", true).await;
    let other = handed_over(&first, "user_43", true).await;
    let short = handed_over(&first, "user_42", false).await;
    at(&first, began + DAY);
    let (status, got, body) = trade(&first, &kept).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["email"], "ada@example.test");
    assert_eq!(body["expiresAt"].as_u64().unwrap(), (began + DAY + 600) * 1000);
    assert!(set_cookies(&got).iter().any(|c| c.contains("Max-Age=2592000")), "used again, it lasts longer");
    assert_eq!(trade(&first, &short).await.0, StatusCode::UNAUTHORIZED, "nobody keeps this one");
    drop(first);

    let second = start(false);
    at(&second, began + 20 * DAY);
    assert_eq!(second.remote_auth.sessions.held(), 2);
    let (status, _, body) = trade(&second, &kept).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], "workos|user_42");
    // Somebody removed is signed out here, in memory and in the database.
    second.store.write(|w| second.remote_auth.sessions.end_person(&second, w, "workos|user_43")).unwrap();
    assert_eq!(trade(&second, &other).await.0, StatusCode::UNAUTHORIZED);
    drop(second);

    let third = start(false);
    assert_eq!(third.remote_auth.sessions.held(), 1);
    // Thirty days unused, or signed out, and it has ended.
    at(&third, began + 51 * DAY);
    assert_eq!(trade(&third, &kept).await.0, StatusCode::UNAUTHORIZED);
    at(&third, began + 21 * DAY);
    assert_eq!(trade(&third, &kept).await.0, StatusCode::OK);
    let (status, _, _) = raw(&third, Method::POST, "/api/auth/signout", &[("cookie", &kept), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
    drop(third);
    assert_eq!(start(false).remote_auth.sessions.held(), 0);
}

#[tokio::test]
async fn a_session_signed_out_while_it_refreshes_stays_signed_out() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("refresh-sign-out");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_4", now() + 30, "refresh_1", true)).await;
    // WorkOS answers the refresh only once the browser has signed out.
    let (open, gate) = tokio::sync::oneshot::channel();
    *fake.gate.lock().unwrap() = Some(gate);
    fake.answer(200, workos_answer(&k, "user_4", now() + 300, "refresh_2", true));
    let sign_out = async {
        while fake.calls().len() < 2 {
            tokio::task::yield_now().await;
        }
        let (status, _, _) = raw(&app, Method::POST, "/api/auth/signout", &[("cookie", &jar), JSON], "{}").await;
        open.send(()).unwrap();
        status
    };
    let ((refreshed, _, body), signed_out) = tokio::join!(trade(&app, &jar), sign_out);
    assert_eq!(signed_out, StatusCode::OK);
    assert_eq!(refreshed, StatusCode::UNAUTHORIZED, "{body}");
    assert_eq!(app.remote_auth.sessions.held(), 0);
    let left: i64 =
        app.store.read(|r| Ok(r.conn().query_row("select count(*) from browserSessions", [], |r| r.get(0))?)).unwrap();
    assert_eq!(left, 0);
    assert_eq!(trade(&app, &jar).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_session_signed_out_while_workos_asks_to_wait_stays_signed_out() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("refresh-429-sign-out");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_9", now() + 30, "refresh_1", true)).await;
    // WorkOS says to call again later, but only once the browser has signed out.
    let (open, gate) = tokio::sync::oneshot::channel();
    *fake.gate.lock().unwrap() = Some(gate);
    fake.answer(429, json!({ "error": "rate_limit_exceeded" }));
    let sign_out = async {
        while fake.calls().len() < 2 {
            tokio::task::yield_now().await;
        }
        let (status, _, _) = raw(&app, Method::POST, "/api/auth/signout", &[("cookie", &jar), JSON], "{}").await;
        open.send(()).unwrap();
        status
    };
    let ((answered, _, body), signed_out) = tokio::join!(trade(&app, &jar), sign_out);
    assert_eq!(signed_out, StatusCode::OK);
    assert_eq!(answered, StatusCode::UNAUTHORIZED, "{body}");
    assert_eq!(app.remote_auth.sessions.held(), 0);
}

#[tokio::test]
async fn a_refresh_that_makes_a_session_last_longer_sends_its_cookie_again() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("renew");
    let first = core_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&first, &fake, workos_answer(&k, "user_6", now() + 30, "refresh_1", true)).await;
    // Last used ten minutes ago (less than the hour between notes of use), read back by a restart.
    first
        .store
        .write(|w| {
            w.conn().execute("update browserSessions set seen = ?1", [now() - 600])?;
            Ok(())
        })
        .unwrap();
    drop(first);
    let app = core_at(dir.path(), authkit_auth(&set, &fake));
    fake.answer(200, workos_answer(&k, "user_6", now() + 300, "refresh_2", true));
    let (status, got, body) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let cookie = set_cookies(&got).into_iter().find(|c| c.starts_with(&format!("{jar};"))).expect("the cookie again");
    let age: u64 = cookie.split("Max-Age=").nth(1).unwrap().parse().unwrap();
    assert!(age > session::IDLE_SECONDS - 60, "{cookie}");
}

#[tokio::test]
async fn workos_asking_to_be_called_less_often_keeps_the_session() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("rate-limited");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_8", now() + 30, "refresh_1", true)).await;
    fake.answer(429, json!({ "error": "rate_limit_exceeded" }));
    let (status, _, body) = trade(&app, &jar).await;
    assert_eq!(status, StatusCode::OK, "the WorkOS token held is still good: {body}");
    fake.answer(200, workos_answer(&k, "user_8", now() + 300, "refresh_2", true));
    assert_eq!(trade(&app, &jar).await.0, StatusCode::OK);
    assert_eq!(fake.calls().last().unwrap()["refresh_token"], "refresh_1");
}

#[tokio::test]
async fn a_fenced_core_makes_no_session_but_answers_the_ones_it_has() {
    let dir = new_dir("fenced");
    let app = fixture_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
    let (_, got, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    let jar = cookie_pair(&got, "__Host-krnl_session").unwrap();
    app.set_read_only(true).unwrap();
    let (status, got, page) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={BOB}")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(page.contains("moving") && cookie_pair(&got, "__Host-krnl_session").is_none(), "{page}");
    let (status, _, _) = raw(&app, Method::POST, "/auth/session", &[JSON], &json!({ "token": BOB }).to_string()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(trade(&app, &jar).await.0, StatusCode::OK);
    // Signing out then is kept beside the fence, so a restart does not undo it.
    let (status, _, _) = raw(&app, Method::POST, "/api/auth/signout", &[("cookie", &jar), JSON], "{}").await;
    assert_eq!(status, StatusCode::OK);
    drop(app);
    let app = fixture_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
    assert_eq!(trade(&app, &jar).await.0, StatusCode::UNAUTHORIZED);
    app.set_read_only(false).unwrap();
}

/// The old server of a moved workspace answers an old link, a form link or a sign-in with where to go.
#[tokio::test]
async fn a_server_the_workspace_left_sends_signed_out_visitors_to_the_same_page() {
    let ui = new_dir("moved-ui");
    std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
    let (set, fake) = (jwks(json!({ "keys": [rsa_jwk("rsa-1", &keys().rsa)] })), Arc::new(FakeWorkos::default()));
    for auth in [RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), authkit_auth(&set, &fake)] {
        let (_dir, app) = hosted_app("moved", auth, |app| app.ui = Some(ui.path().to_owned()));
        let page = |path: &'static str| async { raw(&app, Method::GET, path, &[], "").await };
        app.set_read_only(true).unwrap();
        assert!(!page("/w/one/d/two?m=3").await.2.contains("moved"), "a fence alone can still come down");
        let marker = json!({"url":"https://new.example.com","name":"A <b> & C","at":"2026-01-01T00:00:00Z"});
        std::fs::write(crate::moves::moved_path(app.store.path()), marker.to_string()).unwrap();
        for (path, link) in [
            ("/w/one/d/two?m=3&n=4", "/w/one/d/two?m=3&amp;n=4"),
            ("/", "/"),
            ("/pricing-notes", "/pricing-notes"),
            ("/auth/sign-in", "/"),
            // Never the start of another address.
            ("/.//evil.example/", "/"),
        ] {
            let (status, headers, body) = page(path).await;
            assert_eq!(status, StatusCode::OK, "{path}");
            assert!(body.contains(&format!(r#"href="https://new.example.com{link}""#)), "{path}: {body}");
            assert!(body.contains("A &lt;b&gt; &amp; C") && !body.contains("<form"), "{path}: {body}");
            assert!(set_cookies(&headers).is_empty() && headers.get(header::LOCATION).is_none(), "{path}");
        }
        // The API still says so in its own way, and nothing here is open to a stranger.
        let (status, _, body) = raw(&app, Method::POST, "/api/agent", &[JSON], "{}").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(body.contains("https://new.example.com"), "{body}");
    }
}

/// An AI set up with the old address hears where the workspace is, on every path it may try. The copy used to
/// offer a sign-in that could never finish.
#[tokio::test]
async fn a_server_the_workspace_left_tells_an_ai_where_to_connect() {
    let (_dir, app) = hosted_app("moved-mcp", RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), |_| {});
    app.set_public_origin(crate::storage::parse_public_origin("https://os.example.com").unwrap());
    let hello = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
    let requests = [
        (Method::POST, "/api/mcp", hello),
        (Method::POST, "/api/mcp/", hello),
        (Method::GET, "/api/mcp", ""),
        (Method::POST, "/api/mcp/register", "{}"),
        (Method::POST, "/api/mcp/token", "grant_type=refresh_token"),
        (Method::GET, "/.well-known/oauth-protected-resource/api/mcp", ""),
        (Method::GET, "/.well-known/oauth-protected-resource", ""),
        (Method::GET, "/.well-known/oauth-authorization-server", ""),
    ];
    let send = |method: &Method, path: &'static str, body: &'static str, token: Option<&'static str>| {
        let (app, method) = (app.clone(), method.clone());
        async move {
            let bearer = token.map(bearer);
            let mut headers = vec![JSON];
            headers.extend(bearer.as_deref().map(|b| ("authorization", b)));
            raw(&app, method, path, &headers, body).await
        }
    };
    let offers = "/.well-known/oauth-authorization-server";

    // A fence that can still come down is an update: the sign-in stays on offer and a write is told to wait.
    app.set_read_only(true).unwrap();
    assert_eq!(send(&Method::GET, offers, "", None).await.0, StatusCode::OK);
    assert_eq!(send(&Method::POST, "/api/mcp", hello, None).await.0, StatusCode::SERVICE_UNAVAILABLE);

    let marker = json!({"url":"https://new.example.com","name":"A <b> & C","at":"2026-01-01T00:00:00Z"});
    std::fs::write(crate::moves::moved_path(app.store.path()), marker.to_string()).unwrap();
    for (method, path, body) in &requests {
        for token in [None, Some(BOB), Some("an-old-token-that-means-nothing-here-any-more")] {
            let (status, headers, said) = send(method, path, body, token).await;
            assert_eq!(status, StatusCode::GONE, "{method} {path}: {said}");
            assert!(headers.get(header::WWW_AUTHENTICATE).is_none(), "{method} {path} asks for a sign-in");
            assert!(headers.get(header::LOCATION).is_none(), "{method} {path}");
            assert_eq!(headers[header::CACHE_CONTROL], "no-store", "{method} {path}");
            let said: Value = serde_json::from_str(&said).unwrap();
            assert_eq!(said["error"], "workspace_moved", "{method} {path}: {said}");
            assert_eq!(said["mcpUrl"], "https://new.example.com/api/mcp", "{method} {path}");
            assert_eq!(said["movedTo"]["name"], "A <b> & C", "{method} {path}");
            let message = said["error_description"].as_str().unwrap();
            assert!(message.contains("https://new.example.com/api/mcp"), "{message}");
        }
    }
    // The person an AI sends here reads the same, and nothing of the request goes along.
    let (status, headers, page) = send(&Method::GET, "/api/mcp/authorize?client_id=c&state=s3cret", "", None).await;
    assert_eq!(status, StatusCode::GONE);
    assert!(headers.get(header::LOCATION).is_none());
    assert!(page.contains("https://new.example.com/api/mcp") && page.contains("A &lt;b&gt; &amp; C"), "{page}");
    assert!(!page.contains("s3cret"), "{page}");

    // A marker that cannot be read still says it moved, with no address to give.
    std::fs::write(crate::moves::moved_path(app.store.path()), "{").unwrap();
    let (status, _, said) = send(&Method::GET, offers, "", None).await;
    let said: Value = serde_json::from_str(&said).unwrap();
    assert_eq!((status, &said["mcpUrl"]), (StatusCode::GONE, &Value::Null));
    assert!(said["error_description"].as_str().unwrap().contains("its new address"), "{said}");
}

/// An old sign-in on it opens nothing: the site's root was an empty page to whoever still had one.
#[tokio::test]
async fn a_server_the_workspace_left_sends_someone_still_signed_in_on_as_well() {
    let ui = new_dir("moved-signed-in-ui");
    std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
    std::fs::write(ui.path().join("home.html"), "Home page").unwrap();
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let token = json!({ "token": rs256(&k.rsa, "rsa-1", &claims("user_1")) }).to_string();
    for site in [true, false] {
        let (_dir, app) = hosted_app("moved-signed-in", workos(&set, REFRESH_AT_MOST_EVERY), |app| {
            app.ui = Some(ui.path().to_owned())
        });
        let (status, got, body) = raw(&app, Method::POST, "/auth/session", &[JSON], &token).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let jar = cookie_pair(&got, session::HOST_COOKIE).unwrap();
        if site {
            app.set_public_origin(crate::storage::parse_public_origin("https://os.krnl.studio").unwrap());
        }
        let page = |path: &'static str| async { raw(&app, Method::GET, path, &[("cookie", &jar)], "").await };
        app.set_read_only(true).unwrap();
        for path in ["/", "/w/one/inbox"] {
            assert_eq!(page(path).await.2, "App shell", "a fence alone can still come down: {path}");
        }
        let marker = json!({"url":"https://new.example.com","name":"KRNL Cloud","at":"2026-01-01T00:00:00Z"});
        std::fs::write(crate::moves::moved_path(app.store.path()), marker.to_string()).unwrap();
        let (root, inbox, privacy) = (page("/").await, page("/w/one/inbox?m=3").await, page("/privacy").await);
        if site {
            assert_eq!(root.2, "Home page");
        } else {
            assert!(root.2.contains(r#"href="https://new.example.com/""#), "{}", root.2);
        }
        assert!(inbox.2.contains(r#"href="https://new.example.com/w/one/inbox?m=3""#), "{}", inbox.2);
        for (_, headers, _) in [&root, &inbox] {
            assert!(cookie_pair(headers, "krnl_signed_in").is_none(), "sent into the app");
        }
        assert_eq!(privacy.2, "App shell", "the public pages were never the workspace's");
    }
}

#[tokio::test]
async fn the_public_config_says_whether_people_sign_in_here_or_through_the_cloud() {
    let set = jwks(json!({ "keys": [] }));
    let fake = Arc::new(FakeWorkos::default());
    let mut config = workos_config(&set, REFRESH_AT_MOST_EVERY);
    config.audience = None;
    for (name, auth, way) in [
        ("way-account", authkit_auth(&set, &fake), "account"),
        ("way-cloud", RemoteAuth::workos(config, None).unwrap(), "cloud"),
    ] {
        let dir = new_dir(name);
        let app = core_at(dir.path(), auth);
        let answer = ask(&app, Method::GET, "/api/config", &[], Value::Null).await;
        assert_eq!((answer.status, &answer.body["signIn"]), (StatusCode::OK, &json!(way)));
    }
}

#[test]
fn a_workos_client_needs_its_key_and_says_where_its_keys_are() {
    let mut config = WorkosConfig::new(Url::parse("https://api.workos.com/sso/jwks/client_1").unwrap(), ISSUER);
    config.org_id = Some(ORG_A.into());
    for (client_id, api_key, why) in [
        ("client_1", "", "KRNL_WORKOS_API_KEY"),
        ("client 1", "sk", "not a WorkOS client id"),
        ("", "sk", "not a WorkOS client id"),
    ] {
        let mut c = config.clone();
        c.authkit = Some(AuthKitConfig { client_id: client_id.into(), api_key: api_key.into() });
        let err = RemoteAuth::workos(c, None).err().unwrap();
        assert!(err.to_string().contains(why), "{err}");
    }
    config.authkit = Some(AuthKitConfig { client_id: "client_1".into(), api_key: "sk_test".into() });
    assert!(RemoteAuth::workos(config.clone(), None).unwrap().has_authkit());
    assert!(!format!("{config:?}").contains("sk_test"));
    assert_eq!(AuthKitConfig::default_jwks_url("client_1"), "https://api.workos.com/sso/jwks/client_1");
    assert_eq!(AuthKitConfig::default_issuer("client_1"), "https://api.workos.com/user_management/client_1");
}

// ----- Rebinding members by email -----

/// A person moved from the legacy app: a user row with `email` and an old sign-in, in a workspace.
fn legacy_member(app: &App, email: &str, token: &str) -> String {
    app.store
        .write(|w| {
            let user = w.insert(
                krnl_core::Table::Users,
                crate::functions::fields(json!({ "tokenIdentifier": token, "name": "Cofounder", "email": email })),
            )?;
            let ws = w.insert(
                krnl_core::Table::Workspaces,
                crate::functions::fields(json!({ "name": "KRNL", "color": "#6366f1" })),
            )?;
            w.insert(
                krnl_core::Table::Members,
                crate::functions::fields(
                    json!({ "workspaceId": ws, "userId": user, "kind": "human", "name": "Cofounder", "role": "member" }),
                ),
            )?;
            Ok(user)
        })
        .unwrap()
}

async fn my_id(app: &Arc<App>, jar: &str) -> String {
    let (_, _, body) = trade(app, jar).await;
    let access = bearer(body["accessToken"].as_str().unwrap());
    let ensured = rpc(app, &[("authorization", &access)], "mutation", "users:ensure").await;
    ensured.body["results"][0]["value"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_workos_sign_in_with_a_verified_email_keeps_the_one_member_with_it() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("by-email");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let legacy = "https://api.workos.com/user_management/client_old|user_old";
    let cofounder = legacy_member(&app, "User_5@Example.com", legacy);
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_5", now() + 300, "r", true)).await;
    assert_eq!(my_id(&app, &jar).await, cofounder);
    let row = app.store.read(|r| r.get(krnl_core::Table::Users, &cofounder)).unwrap().unwrap();
    assert_eq!(row["tokenIdentifier"], "workos|user_5");
}

#[tokio::test]
async fn a_member_is_not_rebound_by_an_unverified_shared_or_already_bound_email() {
    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = new_dir("by-email-refused");
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    // Unverified: a new account.
    let unverified = legacy_member(&app, "user_1@example.com", "legacy|1");
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_1", now() + 300, "r", false)).await;
    assert_ne!(my_id(&app, &jar).await, unverified);
    // Two people with the email: neither.
    let (a, b) = (
        legacy_member(&app, "user_2@example.com", "legacy|2a"),
        legacy_member(&app, "user_2@example.com", "legacy|2b"),
    );
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_2", now() + 300, "r", true)).await;
    let got = my_id(&app, &jar).await;
    assert!(got != a && got != b);
    // Already bound to another WorkOS sign-in: kept as it is.
    let bound = legacy_member(&app, "user_3@example.com", "workos|user_other");
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_3", now() + 300, "r", true)).await;
    assert_ne!(my_id(&app, &jar).await, bound);
    // A sign-in already bound is never moved, even by a verified email.
    let later = legacy_member(&app, "user_1@example.com", "legacy|1b");
    let jar = sign_in_through_workos(&app, &fake, workos_answer(&k, "user_1", now() + 300, "r", true)).await;
    assert_ne!(my_id(&app, &jar).await, later);
}

#[test]
fn an_admin_rebinds_a_member_by_email_by_hand() {
    let dir = new_dir("rebind");
    let app = fixture_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
    let one = legacy_member(&app, "one@example.com", "legacy|one");
    legacy_member(&app, "two@example.com", "legacy|two-a");
    legacy_member(&app, "two@example.com", "legacy|two-b");
    let three = legacy_member(&app, "three@example.com", "workos|user_three");
    let store = &app.store;
    let done = crate::snapshot::rebind_email(store, "ONE@example.com", "workos|user_one").unwrap();
    assert_eq!((done.user_id.as_str(), done.from.as_str(), done.workspaces), (one.as_str(), "legacy|one", 1));
    assert_eq!(
        store.read(|r| krnl_store::sign_in::bound_user(r, "workos|user_one")).unwrap(),
        krnl_store::sign_in::Binding::Bound { user_id: one.clone(), via: krnl_store::sign_in::Via::Import }
    );
    // Again is the same.
    crate::snapshot::rebind_email(store, "one@example.com", "workos|user_one").unwrap();
    for (email, to, why) in [
        ("nobody@example.com", "workos|user_x", "nobody here has"),
        ("two@example.com", "workos|user_two", "more than one person"),
        ("three@example.com", "workos|user_one", "already signs in another person"),
        ("three@example.com", "workos|user_new", "already signs in with workos|user_three"),
        ("one@example.com", "nonsense", "--to"),
    ] {
        let err = crate::snapshot::rebind_email(store, email, to).unwrap_err().to_string();
        assert!(err.contains(why), "{email} {to}: {err}");
    }
    let row = store.read(|r| r.get(krnl_core::Table::Users, &three)).unwrap().unwrap();
    assert_eq!(row["tokenIdentifier"], "workos|user_three");
}

#[tokio::test]
async fn two_workos_sign_ins_share_one_membership_and_lose_it_together() {
    use krnl_core::Table;

    let k = keys();
    let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &k.rsa)] }));
    let fake = Arc::new(FakeWorkos::default());
    let dir = test_dir("krnl-second-sign-in");
    let db = dir.path().join("krnl.db");
    let email = "user_work@example.com";
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let user = legacy_member(&app, email, "legacy|cofounder");
    let workspace = app
        .store
        .read(|r| Ok(r.first(Table::Members, &[("userId", json!(user))])?.unwrap()["workspaceId"].clone()))
        .unwrap();
    crate::snapshot::rebind_email(&app.store, email, "workos|user_work").unwrap();
    drop(app);

    let added = crate::snapshot::add_workos_sign_in(&db, &[4; 32], email, "workos|user_personal").unwrap();
    assert_eq!(added.user_id, user);
    let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
    let mut sign_ins = Vec::new();
    for sub in ["user_work", "user_personal", "user_other"] {
        let mut answer = workos_answer(&k, sub, now() + 300, "r", true);
        if sub == "user_other" {
            // Even a verified email matching the account cannot add a WorkOS sign-in.
            answer["user"]["email"] = json!("user_personal@example.com");
        }
        let jar = sign_in_through_workos(&app, &fake, answer).await;
        let signed_in = my_id(&app, &jar).await;
        let (status, _, body) = trade(&app, &jar).await;
        assert_eq!(status, StatusCode::OK);
        let access = bearer(body["accessToken"].as_str().unwrap());
        let mine = rpc(&app, &[("authorization", &access)], "query", "workspaces:mine").await;
        let mine = &mine.body["results"][0]["value"];
        if sub == "user_other" {
            assert_ne!(signed_in, user);
            assert_eq!(*mine, json!([]));
        } else {
            assert_eq!(signed_in, user);
            assert_eq!(*mine, json!([{ "_id": workspace, "name": "KRNL", "role": "member", "color": "#6366f1" }]));
            sign_ins.push(access);
        }
    }

    let left = ask(
        &app,
        Method::POST,
        "/api/rpc",
        &[("authorization", &sign_ins[0])],
        json!({ "calls": [{ "kind": "mutation", "path": "members:leave", "args": { "workspaceId": workspace } }] }),
    )
    .await;
    assert_eq!(left.body["results"][0]["status"], "success", "{}", left.body);
    for access in &sign_ins {
        let mine = rpc(&app, &[("authorization", access)], "query", "workspaces:mine").await;
        assert_eq!(mine.body["results"][0]["value"], json!([]));
    }
}

#[tokio::test]
async fn a_snapshot_leaves_the_browser_sessions_behind() {
    let dir = new_dir("snapshot-sessions");
    let app = core_at(dir.path(), RemoteAuth::tokens(&tokens_json(), None).unwrap());
    let (_, got, _) = raw(&app, Method::POST, "/auth/sign-in", &[FORM], &format!("token={ALICE}")).await;
    assert!(cookie_pair(&got, "__Host-krnl_session").is_some());
    // Nor the invites and device tokens of a token core (invites.rs): they let devices in to this server.
    let alice = bearer(ALICE);
    let invite =
        ask(&app, Method::POST, "/api/admin/invites", &[("authorization", &alice)], json!({ "id": "cy" })).await;
    assert_eq!(invite.status, StatusCode::OK, "{}", invite.body);
    let redeemed =
        ask(&app, Method::POST, "/api/invites/redeem", &[], json!({ "code": invite.body["code"], "device": "d" }))
            .await;
    assert_eq!(redeemed.status, StatusCode::OK, "{}", redeemed.body);
    ask(&app, Method::POST, "/api/admin/invites", &[("authorization", &alice)], json!({ "id": "dee" })).await;
    let out = dir.path().join("out.krnl");
    crate::snapshot::export(&dir.path().join("krnl.db"), &[4u8; 32], &out, Default::default()).unwrap();
    let destination = new_dir("snapshot-sessions-into");
    let into = destination.path().join("krnl.db");
    crate::snapshot::import(&out, &into, &[4u8; 32], Default::default()).unwrap();
    let store = Store::open(&into, &[4u8; 32]).unwrap();
    let tables: i64 = store
        .read(|r| {
            Ok(r.conn().query_row(
                "select count(*) from sqlite_master
                 where name in ('browserSessions', 'browserSessionKey', 'remoteInvites', 'deviceTokens')",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(tables, 0);
}

// TS: hub/vercel.json:11-17. On the old host, pages move to os.krnl.studio for good; what devices call stays.
#[tokio::test]
async fn the_old_host_sends_pages_to_the_new_one_and_answers_devices_itself() {
    let (_app_dir, app) = hosted_app("old-host", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let at = |host: &'static str, path: &'static str| {
        let app = app.clone();
        async move {
            let req = axum::http::Request::builder().uri(path).header("host", host).body(Body::empty()).unwrap();
            let res = crate::router(app).oneshot(req).await.unwrap();
            (res.status(), res.headers().get(header::LOCATION).map(|l| l.to_str().unwrap().to_owned()))
        }
    };
    for (path, to) in [
        ("/", "https://os.krnl.studio/"),
        ("/w/abc/p/def?github=connected", "https://os.krnl.studio/w/abc/p/def?github=connected"),
        ("/devmode.js", "https://os.krnl.studio/devmode.js"),
        ("/api", "https://os.krnl.studio/api"),
        ("/healthzz", "https://os.krnl.studio/healthzz"),
    ] {
        assert_eq!(
            at("atlas.krnl.studio", path).await,
            (StatusCode::PERMANENT_REDIRECT, Some(to.to_owned())),
            "{path}"
        );
    }
    assert_eq!(at("ATLAS.krnl.studio:443", "/signin").await.0, StatusCode::PERMANENT_REDIRECT);
    for path in [
        "/api/health",
        "/agent/install.sh",
        "/.well-known/oauth-authorization-server",
        "/callback",
        "/connect/x",
        "/healthz",
        "/realtime/v1/websocket",
    ] {
        assert_ne!(at("atlas.krnl.studio", path).await.0, StatusCode::PERMANENT_REDIRECT, "{path}");
    }
    assert_eq!(at("atlas.krnl.studio", "/api/health").await.0, StatusCode::OK);
    assert_eq!(at("krnl.example.com", "/w/abc").await.1, None);
    // The www host only ever redirected, every path, as Vercel's domain redirect does.
    for path in ["/", "/w/abc?x=1", "/api/health", "/agent/install.sh", "/healthz"] {
        assert_eq!(
            at("www.os.krnl.studio", path).await,
            (StatusCode::PERMANENT_REDIRECT, Some(format!("https://os.krnl.studio{path}"))),
            "{path}"
        );
    }
}

// TS: hub/convex/users.test.ts, "a WorkOS sign-in with no email keeps none, whatever email the browser offers"
#[tokio::test]
async fn a_hosted_sign_in_with_no_email_keeps_none_whatever_email_the_app_offers() {
    let (_app_dir, app) = hosted_app("offered-email", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    let bob = bearer(BOB);
    let calls =
        json!({ "calls": [{ "kind": "mutation", "path": "users:ensure", "args": { "email": "alice@example.com" } }] });
    for _ in 0..2 {
        let got = ask(&app, Method::POST, "/api/rpc", &[("authorization", bob.as_str())], calls.clone()).await;
        assert_eq!(got.status, StatusCode::OK, "{}", got.body);
    }
    let me = rpc(&app, &[("authorization", bob.as_str())], "query", "users:me").await;
    assert_eq!(me.body["results"][0]["value"]["name"], "Bob", "{}", me.body);
    assert!(me.body["results"][0]["value"].get("email").is_none(), "{}", me.body);
}

mod desktop;

#[tokio::test]
async fn script_free_pages_use_the_same_origin_theme_even_before_sign_in() {
    let (_dir, app) = hosted_app("theme", RemoteAuth::tokens(&tokens_json(), Some(ADMIN)).unwrap(), |_| {});
    for path in ["/auth/sign-in", "/auth/invite"] {
        let (status, headers, html) = raw(&app, Method::GET, path, &[("cookie", "krnl-theme-0=mixed")], "").await;
        assert_eq!(status, StatusCode::OK);
        assert!(html.contains(r#"data-theme="mixed""#));
        assert!(!html.contains("<script"));
        crate::theme::assert_sheet(&html, &headers);
    }
}
