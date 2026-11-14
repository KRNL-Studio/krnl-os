use super::*;
use serde_json::json;
use std::io::Write;
use std::sync::Mutex;

// TS: hub/convex/databaseForms.test.ts:673,688,808; turnstile.ts:12.
#[test]
fn challenge_has_off_incomplete_and_trimmed_on_states() {
    assert!(matches!(Settings::default().challenge(), Setup::Off));
    for (site, secret) in [("site", ""), ("", "secret"), (" \u{feff}", "secret")] {
        assert!(matches!(Settings::configured(site.into(), secret.into()).challenge(), Setup::Incomplete));
    }
    let settings = Settings::configured(" site \u{feff}".into(), " secret ".into());
    let Setup::On(check) = settings.challenge() else { panic!("both keys must enable the check") };
    assert_eq!(check.site_key, "site");
    assert_eq!(check.secret, "secret");
    assert_eq!(TIMEOUT, Duration::from_secs(5));
}

// TS: hub/convex/databaseForms.test.ts:700-722; turnstile.ts:42-47. Inspects the real production request, never sends it.
#[tokio::test]
async fn siteverify_request_uses_only_the_fixed_endpoint_and_encoded_fields() {
    let request = request("secret &+=\n", "proof &+=\n").unwrap();
    assert_eq!(SITEVERIFY, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert_eq!(request.method(), "POST");
    assert_eq!(request.uri().path(), "/turnstile/v0/siteverify");
    assert_eq!(request.headers()["host"], "challenges.cloudflare.com");
    assert_eq!(request.headers()["content-type"], "application/x-www-form-urlencoded");
    let bytes = request.into_body().collect().await.unwrap().to_bytes();
    let values: url::form_urlencoded::Parse<'_> = url::form_urlencoded::parse(&bytes);
    assert_eq!(
        values.into_owned().collect::<Vec<_>>(),
        vec![("secret".into(), "secret &+=\n".into()), ("response".into(), "proof &+=\n".into())]
    );
}

#[derive(Clone)]
struct Log(Arc<Mutex<Vec<u8>>>);
impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// TS: hub/convex/databaseForms.test.ts:725,758,772. All reasons are considered, only documented codes logged.
#[test]
fn verdicts_fail_closed_and_logs_never_copy_unknown_codes_tokens_or_error_bodies() {
    let log = Log(Arc::new(Mutex::new(Vec::new())));
    let writer = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || writer.clone())
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        let answer = |body: Value| Ok((200, serde_json::to_vec(&body).unwrap()));
        assert_eq!(verdict(answer(json!({"success":true,"error-codes":["invalid-input-secret"]}))), Verdict::Passed);
        assert_eq!(verdict(answer(json!({"success":"true"}))), Verdict::Failed);
        assert_eq!(
            verdict(answer(
                json!({"success":false,"error-codes":["secret-for-test","SYNTHETIC_TOKEN_DO_NOT_LOG","invalid-input-response","forged\nline\u{1b}[31m",7,null]})
            )),
            Verdict::Failed
        );
        for code in ["missing-input-secret", "invalid-input-secret", "internal-error"] {
            let mut codes = vec![json!("invalid-input-response"); 5];
            codes.push(json!(code));
            assert_eq!(verdict(answer(json!({"success":false,"error-codes":codes}))), Verdict::Unavailable);
        }
        assert_eq!(
            verdict(answer(json!({"error-codes":["made-up-secret","invalid-input-response"]}))),
            Verdict::Failed
        );
        assert_eq!(verdict(Ok((502, b"secret-for-test SYNTHETIC_TOKEN_DO_NOT_LOG".to_vec()))), Verdict::Unavailable);
        for body in [b"not json".to_vec(), b"null".to_vec()] {
            assert_eq!(verdict(Ok((200, body))), Verdict::Unavailable);
        }
        assert_eq!(verdict(Err(Failure::Timeout)), Verdict::Unavailable);
        assert_eq!(verdict(Err(Failure::Unreadable)), Verdict::Unavailable);
    });
    let logged = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    for forbidden in ["secret-for-test", "SYNTHETIC", "forged", "made-up-secret"] {
        assert!(!logged.contains(forbidden), "{forbidden} was copied to the log");
    }
    for safe in [
        "invalid-input-response",
        "invalid-input-secret",
        "internal-error",
        "others: 5",
        "timeout",
        "unreachable or unreadable",
    ] {
        assert!(logged.contains(safe), "missing safe diagnostic {safe}");
    }
    assert_eq!(
        reasons(Some(&json!(["invalid-input-response", "invalid-input-response", "unknown", false]))),
        Reasons { codes: vec!["invalid-input-response"], others: 2 }
    );
    assert_eq!(reasons(Some(&json!("invalid-input-secret"))), Reasons { codes: vec![], others: 0 });
}
