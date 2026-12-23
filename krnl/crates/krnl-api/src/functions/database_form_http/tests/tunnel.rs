use super::*;
use crate::public_ingress::tests::{connector, Directory, HOST};
use crate::public_ingress::PublicIngress;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::Notify;
use tokio::time::{timeout, Duration};

const ADDRESS: &str = "192.0.2.1";

async fn plain_form(app: Arc<App>, request: Request<Body>) -> Response {
    handle(app, request, &|_| None, |_, _| async { panic!("Turnstile must use a fixture") }).await
}

fn start(f: &Fixture, dir: &Directory) -> PublicIngress {
    let mut ingress = PublicIngress::bind_with(dir.path(), HOST, &f.w.ws, plain_form).unwrap();
    ingress.set_profile(Some(f.w.app.clone()));
    ingress
}

async fn form_request(
    ingress: &PublicIngress,
    method: &str,
    token: &str,
    ip: &str,
    body: Value,
) -> (u16, HeaderMap, String) {
    let body = if method == "GET" { String::new() } else { body.to_string() };
    connector(ingress, method, token, ip, &body).await
}

fn record((status, headers, html): (u16, HeaderMap, String), token: &str) -> Value {
    let headers: Map<String, Value> = [
        "content-type",
        "cache-control",
        "content-security-policy",
        "referrer-policy",
        "x-content-type-options",
        "permissions-policy",
        "strict-transport-security",
        "location",
    ]
    .into_iter()
    .map(|name| (name.to_owned(), json!(headers.get(name).map(|value| value.to_str().unwrap()))))
    .collect();
    json!({
        "status": status,
        "headers": headers,
        "htmlSha256": crate::functions::keys::sha256(&html.replace(token, "{token}")),
    })
}

// TS: hub/convex/databaseForms.test.ts, "hosted public form responses match the member ingress fixtures".
#[tokio::test]
async fn hosted_and_tunnel_page_submit_validation_and_redirect_match() {
    let expected: Value = serde_json::from_str(include_str!("tunnel.json")).unwrap();
    let f = fixture("form-tunnel-parity");
    let hosted = fixture("form-hosted-parity");
    let dir = Directory::new();
    let ingress = start(&f, &dir);
    let token = &f.token;
    for (name, method, body) in [
        ("page", "GET", Value::Null),
        ("submit", "POST", good("Acme")),
        ("validation", "POST", json!({"title":"Keep <this>","email":"bad"})),
        ("redirect", "POST", good("Acme")),
    ] {
        if name == "redirect" {
            for form in [&f, &hosted] {
                form.w.patch(Table::DatabaseForms, &form.form, json!({"redirect":"https://example.com/thanks"}));
            }
        }
        let direct = if method == "GET" {
            hosted.get(&format!("/api/forms/{}", hosted.token), ADDRESS).await
        } else {
            hosted.post(body.clone(), ADDRESS).await
        };
        let tunnel = record(form_request(&ingress, method, token, ADDRESS, body).await, token);
        assert_eq!(tunnel, expected[name], "{name}");
        assert_eq!(record(direct, &hosted.token), tunnel, "hosted and tunnel {name}");
    }
    assert_eq!(hosted.count(), 2);
    assert_eq!(f.count(), 2);
}

#[tokio::test]
async fn controller_buckets_are_per_address_and_honeypot_keeps_its_own_bucket() {
    let f = fixture("form-tunnel-budget");
    let dir = Directory::new();
    let ingress = start(&f, &dir);
    f.w.app
        .store
        .write(|w| {
            for (bucket, tokens) in [(&FORM_IP, 10.0), (&FORM_PAGE, 60.0)] {
                assert!(limit(w, bucket, &caller_key(Some(ADDRESS)), tokens, now_ms() + 5_000.0)?.is_ok());
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(form_request(&ingress, "GET", &f.token, ADDRESS, Value::Null).await.0, 429);
    assert_eq!(form_request(&ingress, "GET", &f.token, "192.0.2.2", Value::Null).await.0, 200);
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, good("Limited")).await.0, 429);
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, json!({"_atlas_contact":"bot"})).await.0, 200);
    assert!(f.bucket(&FORM_TRAPPED, &f.form).is_some());
    assert_eq!(f.count(), 0);
    assert_eq!(form_request(&ingress, "POST", &f.token, "192.0.2.2", good("Saved")).await.0, 200);
    assert_eq!(f.count(), 1);
}

#[tokio::test]
async fn another_workspace_token_is_refused_and_only_the_home_workspace_shows_an_https_url() {
    let f = fixture("form-tunnel-workspaces");
    let other_ws = f.w.ok(&f.w.owner, "workspaces:create", json!({"name":"Other workspace"}));
    let db = f.w.ok(
        &f.w.owner,
        "databases:create",
        json!({
            "workspaceId":other_ws, "name":"Other database", "properties":[{"id":"title","name":"Name","type":"title"}]
        }),
    );
    let other_form = f.w.ok(
        &f.w.owner,
        "databaseForms:save",
        json!({
            "databaseId":db, "name":"Other form", "defaults":{}, "thankYou":"Thanks",
            "fields":[{"propertyId":"title","label":"Name","help":"","required":true}]
        }),
    );
    f.w.ok(&f.w.owner, "databaseForms:publish", json!({"databaseId":db,"formId":other_form,"enabled":true}));
    let other_forms = || f.w.ok(&f.w.owner, "databaseForms:list", json!({"databaseId":db}));
    let unconfigured = f.ui("databaseForms:list", json!({}));
    assert!(unconfigured[0].get("publicationUrl").is_none());

    let dir = Directory::new();
    let mut ingress = start(&f, &dir);
    assert_eq!(
        f.ui("databaseForms:list", json!({}))[0]["publicationUrl"],
        format!("https://{HOST}/api/forms/{}", f.token)
    );
    let other = other_forms();
    assert!(other[0].get("publicationUrl").is_none());
    let other_token = other[0]["token"].as_str().unwrap();
    assert_eq!(f.get(&format!("/api/forms/{other_token}"), ADDRESS).await.0, 200);

    assert_eq!(form_request(&ingress, "GET", other_token, ADDRESS, Value::Null).await.0, 404);
    assert_eq!(form_request(&ingress, "POST", other_token, ADDRESS, good("Wrong workspace")).await.0, 404);
    assert!(f.bucket(&FORM_TOTAL, other_form.as_str().unwrap()).is_none());
    assert_eq!(f.w.ok(&f.w.owner, "databases:get", json!({"databaseId":db}))["database"]["rowCount"], 0);

    ingress.set_profile(None);
    assert!(f.ui("databaseForms:list", json!({}))[0].get("publicationUrl").is_none());
    assert_eq!(connector(&ingress, "GET", &f.token, ADDRESS, "").await.0, 503);
}

#[tokio::test]
async fn rotated_tokens_and_revoked_publisher_stop_serving() {
    let f = fixture("form-tunnel-revocation");
    let dir = Directory::new();
    let ingress = start(&f, &dir);
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":true,"regenerate":true}));
    let forms = f.ui("databaseForms:list", json!({}));
    let token = forms[0]["token"].as_str().unwrap();
    assert_ne!(token, f.token);
    assert_eq!(connector(&ingress, "GET", &f.token, ADDRESS, "").await.0, 404);
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, good("Old link")).await.0, 404);
    assert_eq!(connector(&ingress, "GET", token, ADDRESS, "").await.0, 200);
    f.w.patch(Table::Members, &f.w.me, json!({"removed":true}));
    assert_eq!(connector(&ingress, "GET", token, ADDRESS, "").await.0, 404);
    assert_eq!(form_request(&ingress, "POST", token, ADDRESS, good("Late reply")).await.0, 404);
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
}

#[tokio::test]
async fn turnstile_is_checked_on_tunnel_and_honeypot_never_calls_it() {
    let f = fixture("form-tunnel-proof");
    let dir = Directory::new();
    let proofs = Arc::new(AtomicUsize::new(0));
    let watched = proofs.clone();
    let mut ingress = PublicIngress::bind_with(dir.path(), HOST, &f.w.ws, move |app, request| {
        let watched = watched.clone();
        async move {
            handle(
                app,
                request,
                &|key| match key {
                    "TURNSTILE_SITE_KEY" => Some("fixture-site-key".into()),
                    "TURNSTILE_SECRET_KEY" => Some("fixture-secret".into()),
                    _ => None,
                },
                move |secret, proof| {
                    assert_eq!(secret, "fixture-secret");
                    watched.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if proof == "pass" {
                            Verdict::Passed
                        } else {
                            Verdict::Failed
                        }
                    }
                },
            )
            .await
        }
    })
    .unwrap();
    ingress.set_profile(Some(f.w.app.clone()));

    let (_, headers, html) = connector(&ingress, "GET", &f.token, ADDRESS, "").await;
    assert_html_headers(&headers, true);
    assert!(html.contains("fixture-site-key"));
    assert!(!html.contains("fixture-secret"));
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, json!({"_atlas_contact":"bot"})).await.0, 200);
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, good("No proof")).await.0, 400);
    assert_eq!(proofs.load(Ordering::SeqCst), 0);
    let mut values = good("Proof");
    values[TURNSTILE_FIELD] = json!("bad");
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, values.clone()).await.0, 403);
    values[TURNSTILE_FIELD] = json!("pass");
    assert_eq!(form_request(&ingress, "POST", &f.token, ADDRESS, values).await.0, 200);
    assert_eq!(proofs.load(Ordering::SeqCst), 2);
    assert_eq!(f.count(), 1);
}

#[tokio::test]
async fn withdrawing_the_profile_during_proof_refuses_the_pending_write() {
    let f = fixture("form-tunnel-withdrawn");
    let dir = Directory::new();
    let verifying = Arc::new(Notify::new());
    let mut ingress = PublicIngress::bind_with(dir.path(), HOST, &f.w.ws, {
        let verifying = verifying.clone();
        move |app, request| {
            let verifying = verifying.clone();
            async move {
                handle(app, request, &|_| Some("fixture-key".into()), move |_, _| {
                    verifying.notify_one();
                    std::future::pending::<Verdict>()
                })
                .await
            }
        }
    })
    .unwrap();
    ingress.set_profile(Some(f.w.app.clone()));

    let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
    let mut body = good("Pending proof");
    body[TURNSTILE_FIELD] = json!("fixture-proof");
    let body = body.to_string();
    stream.write_all(format!(
        "POST /api/forms/{} HTTP/1.1\r\nHost: {HOST}\r\ncf-connecting-ip: {ADDRESS}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        f.token, body.len()
    ).as_bytes()).await.unwrap();
    timeout(Duration::from_secs(5), verifying.notified()).await.unwrap();

    ingress.set_profile(None);
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 503 "));
    assert!(answer.contains("retry-after: 5\r\n"));
    assert_eq!(f.count(), 0);
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
}

struct ResponseDropped(Arc<Notify>);

impl Drop for ResponseDropped {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

#[tokio::test]
async fn disconnect_before_body_writes_nothing_and_disconnect_after_commit_is_never_replayed() {
    let f = fixture("form-tunnel-disconnect");
    let dir = Directory::new();
    let committed = Arc::new(Notify::new());
    let response_dropped = Arc::new(Notify::new());
    let count = Arc::new(AtomicUsize::new(0));
    let mut ingress = PublicIngress::bind_with(dir.path(), HOST, &f.w.ws, {
        let (committed, response_dropped, count) = (committed.clone(), response_dropped.clone(), count.clone());
        move |app, request: Request<Body>| {
            let (committed, response_dropped, count) = (committed.clone(), response_dropped.clone(), count.clone());
            async move {
                let post = request.method() == Method::POST;
                let response = plain_form(app, request).await;
                if post {
                    assert_eq!(response.status(), StatusCode::OK);
                    count.fetch_add(1, Ordering::SeqCst);
                    let _held = ResponseDropped(response_dropped);
                    committed.notify_one();
                    std::future::pending::<()>().await;
                }
                response
            }
        }
    })
    .unwrap();
    ingress.set_profile(Some(f.w.app.clone()));
    let body = good("One submission").to_string();
    let request = format!(
        "POST /api/forms/{} HTTP/1.1\r\nHost: {HOST}\r\ncf-connecting-ip: {ADDRESS}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        f.token, body.len()
    );

    let mut early = UnixStream::connect(ingress.socket_path()).await.unwrap();
    early.write_all(format!("{request}Expect: 100-continue\r\n\r\n").as_bytes()).await.unwrap();
    let mut ack = [0; b"HTTP/1.1 100 Continue\r\n\r\n".len()];
    early.read_exact(&mut ack).await.unwrap();
    assert_eq!(&ack, b"HTTP/1.1 100 Continue\r\n\r\n");
    early.write_all(&body.as_bytes()[..3]).await.unwrap();
    drop(early);
    assert_eq!(connector(&ingress, "GET", &f.token, ADDRESS, "").await.0, 200);
    assert_eq!(f.count(), 0);
    assert!(f.bucket(&FORM_IP, &caller_key(Some(ADDRESS))).is_none());

    let mut late = UnixStream::connect(ingress.socket_path()).await.unwrap();
    late.write_all(format!("{request}\r\n{body}").as_bytes()).await.unwrap();
    timeout(Duration::from_secs(5), committed.notified()).await.unwrap();
    assert_eq!(f.count(), 1);
    drop(late);
    timeout(Duration::from_secs(5), response_dropped.notified()).await.unwrap();
    drop(ingress);
    assert!(UnixStream::connect(dir.path().join("public.sock")).await.is_err());
    let restarted = start(&f, &dir);
    assert_eq!(connector(&restarted, "GET", &f.token, ADDRESS, "").await.0, 200);
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(f.count(), 1);
}
