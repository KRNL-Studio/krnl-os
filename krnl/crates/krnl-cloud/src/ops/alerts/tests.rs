use std::sync::Mutex;

use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use serde_json::Value;

use super::*;

const NOW: i64 = 1_800_000_000;
const KEY: &str = "synthetic-resend-key";
const TO: &str = "ops@example.test";

fn lines(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_owned()).collect()
}

#[test]
fn a_notice_goes_when_the_list_changes_each_day_it_stays_and_when_it_clears() {
    let none: Vec<String> = Vec::new();
    let one = lines(&["control_db_backup_stale"]);
    let two = lines(&["control_db_backup_stale", "volume_high on alice (ws)"]);
    // Nothing before and nothing now: quiet, including on a fresh database.
    assert_eq!(decide(None, &none, NOW), None);
    assert_eq!(decide(Some((&none, NOW - 10 * REMIND_AFTER_SECS)), &none, NOW), None);
    // New alerts are sent at once, unless the last email went out less than the gap ago.
    assert_eq!(decide(None, &one, NOW), Some(Notice::Raised(one.clone())));
    assert_eq!(decide(Some((&none, NOW - MIN_GAP_SECS)), &one, NOW), Some(Notice::Raised(one.clone())));
    assert_eq!(decide(Some((&none, NOW - MIN_GAP_SECS + 1)), &one, NOW), None);
    // The same list stays quiet for a day, then gets a reminder.
    assert_eq!(decide(Some((&one, NOW - 60)), &one, NOW), None);
    assert_eq!(decide(Some((&one, NOW - REMIND_AFTER_SECS + 1)), &one, NOW), None);
    assert_eq!(decide(Some((&one, NOW - REMIND_AFTER_SECS)), &one, NOW), Some(Notice::Reminder(one.clone())));
    // Any change to the list is news, growing or shrinking.
    assert_eq!(decide(Some((&one, NOW - MIN_GAP_SECS)), &two, NOW), Some(Notice::Raised(two.clone())));
    assert_eq!(decide(Some((&two, NOW - MIN_GAP_SECS)), &one, NOW), Some(Notice::Raised(one.clone())));
    // The last one clearing is news too.
    assert_eq!(decide(Some((&two, NOW - MIN_GAP_SECS)), &none, NOW), Some(Notice::Cleared));
}

#[test]
fn an_alert_that_flaps_sends_at_most_one_email_per_gap() {
    let none: Vec<String> = Vec::new();
    let one = lines(&["volume_high on alice (ws)"]);
    // Raised, then cleared and raised again within the gap: nothing more is sent.
    assert_eq!(decide(Some((&one, NOW - 60)), &none, NOW), None);
    assert_eq!(decide(Some((&one, NOW - 60)), &one, NOW), None);
    // An hour of flapping every minute gives at most one email per gap.
    let mut sent: (Vec<String>, i64) = (one.clone(), NOW);
    let mut emails = 0;
    for minute in 1..=60 {
        let now = NOW + minute * 60;
        let current = if minute % 2 == 0 { one.clone() } else { none.clone() };
        if decide(Some((&sent.0, sent.1)), &current, now).is_some() {
            emails += 1;
            sent = (current, now);
        }
    }
    assert!(emails <= 60 * 60 / MIN_GAP_SECS, "{emails} emails in an hour");
}

#[test]
fn alerts_need_an_address_and_resend() {
    let settings = |to: Option<&'static str>, key: Option<&'static str>| {
        move |name: &str| match name {
            "KRNL_CLOUD_ALERT_EMAIL" => to.map(str::to_owned),
            "KRNL_CLOUD_RESEND_API_KEY" => key.map(str::to_owned),
            _ => None,
        }
    };
    // Unset or blank is off.
    assert!(Alerting::read(settings(None, Some(KEY))).unwrap().is_none());
    assert!(Alerting::read(settings(Some("  "), Some(KEY))).unwrap().is_none());
    // Set but unusable stops the start, rather than leaving alerts off quietly.
    let error = Alerting::read(settings(Some("not an address"), Some(KEY))).err().unwrap();
    assert!(error.to_string().contains("KRNL_CLOUD_ALERT_EMAIL"), "{error:#}");
    let error = Alerting::read(settings(Some(TO), None)).err().unwrap();
    assert!(error.to_string().contains("KRNL_CLOUD_RESEND_API_KEY"), "{error:#}");
    let alerting = Alerting::read(settings(Some(" Ops@Example.test "), Some(KEY))).unwrap().unwrap();
    assert_eq!(alerting.to, crate::invites::normalise_email(TO).unwrap());
}

type Received = Arc<Mutex<Vec<(String, Value)>>>;

/// A stand-in for Resend that answers each request with the next status in `answers`, then 200.
async fn resend(answers: Vec<StatusCode>) -> (Resend, Received, tokio::task::JoinHandle<()>) {
    let received: Received = Arc::default();
    let answers = Arc::new(Mutex::new(answers));
    let app = Router::new().route(
        "/emails",
        post({
            let received = received.clone();
            move |headers: HeaderMap, body: String| {
                let received = received.clone();
                let answers = answers.clone();
                async move {
                    assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
                    let key = headers["idempotency-key"].to_str().unwrap().to_owned();
                    received.lock().unwrap().push((key, serde_json::from_str(&body).unwrap()));
                    let mut answers = answers.lock().unwrap();
                    if answers.is_empty() {
                        StatusCode::OK
                    } else {
                        answers.remove(0)
                    }
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/emails", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut sender = Resend::read(|name| (name == "KRNL_CLOUD_RESEND_API_KEY").then(|| KEY.into())).unwrap();
    sender.set_test_endpoint(endpoint);
    (sender, received, server)
}

fn db() -> (tempfile::TempDir, ControlDb) {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.db"), &[1; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, workos_subject, created_at, verified_email)
             VALUES ('owner', 'subject', ?1, 'owner@example.test')",
            [NOW],
        )?;
        conn.execute(
            "INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region, billing_state,
              access_state, observed_state, generation, created_at)
             VALUES ('ws', 'alice-data', 'owner', 'Alice', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, ?1)",
            [NOW],
        )?;
        Ok(())
    })
    .unwrap();
    (dir, db)
}

fn evidence() -> Evidence {
    Evidence {
        http: Arc::default(),
        backup_configured: true,
        latest_backup: Arc::default(),
        telemetry: Arc::default(),
        started_at: NOW - SETTLE_SECS,
    }
}

fn recorded(db: &ControlDb) -> Option<(String, i64)> {
    db.with_connection(|conn| {
        Ok(conn
            .query_row("SELECT alerts, sent_at FROM ops_alert_notices", [], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?)
    })
    .unwrap()
}

#[tokio::test]
async fn the_operator_hears_once_when_alerts_start_and_once_when_they_clear() {
    let (_dir, db) = db();
    let (sender, received, server) = resend(Vec::new()).await;
    let alerting = Alerting::for_test(TO, sender);
    let evidence = evidence();
    // No control database backup yet, and a workspace volume past 80%.
    let mut full = metrics::WorkspaceTelemetry::default();
    full.volume_used_pct = Some(91.0);
    // Idle, so its own backup age raises nothing while the clock moves on below.
    full.writer_active = Some(false);
    evidence.telemetry.write().unwrap().insert("ws".into(), full);

    let raised = tick(&db, &evidence, &alerting, NOW).await.unwrap();
    let expected = lines(&["control_db_backup_stale", "volume_high on alice-data (ws)"]);
    assert_eq!(raised, Some(Notice::Raised(expected.clone())));
    {
        let received = received.lock().unwrap();
        assert_eq!(received.len(), 1);
        let (key, body) = &received[0];
        assert_eq!(key.len(), 64);
        assert_eq!(body["to"], serde_json::json!([TO]));
        assert_eq!(body["subject"], "KRNL Cloud: 2 operator alerts");
        let text = body["text"].as_str().unwrap();
        assert!(text.contains("- control_db_backup_stale\n- volume_high on alice-data (ws)\n"), "{text}");
        assert!(body["html"].as_str().unwrap().starts_with("<pre>"));
    }
    assert_eq!(recorded(&db), Some((expected.join("\n"), NOW)));

    // The same alerts a minute later, or after a restart reads the same record: nothing more.
    assert_eq!(tick(&db, &evidence, &alerting, NOW + 60).await.unwrap(), None);
    assert_eq!(received.lock().unwrap().len(), 1);

    // A day on, still open: one reminder.
    let later = NOW + REMIND_AFTER_SECS;
    assert_eq!(tick(&db, &evidence, &alerting, later).await.unwrap(), Some(Notice::Reminder(expected.clone())));
    assert_eq!(received.lock().unwrap()[1].1["subject"], "KRNL Cloud: 2 operator alerts still open");

    // The backup lands and the volume shrinks: one all-clear, then quiet.
    evidence.latest_backup.store(later, Ordering::Relaxed);
    let mut idle = metrics::WorkspaceTelemetry::default();
    idle.writer_active = Some(false);
    evidence.telemetry.write().unwrap().insert("ws".into(), idle);
    // Not until the gap since the reminder has passed.
    assert_eq!(tick(&db, &evidence, &alerting, later + 60).await.unwrap(), None);
    let cleared = later + MIN_GAP_SECS;
    assert_eq!(tick(&db, &evidence, &alerting, cleared).await.unwrap(), Some(Notice::Cleared));
    assert_eq!(received.lock().unwrap()[2].1["subject"], "KRNL Cloud: operator alerts cleared");
    assert_eq!(tick(&db, &evidence, &alerting, cleared + 60).await.unwrap(), None);
    assert_eq!(received.lock().unwrap().len(), 3);
    assert_eq!(recorded(&db), Some((String::new(), cleared)));
    server.abort();
}

#[tokio::test]
async fn a_refused_send_is_retried_with_the_same_key_and_recorded_only_once_accepted() {
    let (_dir, db) = db();
    let (sender, received, server) = resend(vec![StatusCode::SERVICE_UNAVAILABLE]).await;
    let alerting = Alerting::for_test(TO, sender);
    let evidence = evidence();

    let error = tick(&db, &evidence, &alerting, NOW).await.unwrap_err();
    assert!(error.to_string().contains("503"), "{error:#}");
    assert!(!error.to_string().contains(KEY));
    assert_eq!(recorded(&db), None);

    let sent = tick(&db, &evidence, &alerting, NOW + 60).await.unwrap();
    assert_eq!(sent, Some(Notice::Raised(lines(&["control_db_backup_stale"]))));
    let received = received.lock().unwrap();
    assert_eq!(received.len(), 2);
    assert_eq!(received[0].0, received[1].0, "the retry reuses the idempotency key");
    assert_eq!(recorded(&db), Some(("control_db_backup_stale".into(), NOW + 60)));
    server.abort();
}

#[test]
fn a_new_database_has_no_notice_recorded() {
    let (_dir, db) = db();
    assert_eq!(db.with_connection(|conn| read_previous(conn)).unwrap(), None);
}

#[tokio::test]
async fn nothing_is_sent_until_the_start_has_settled() {
    let (_dir, db) = db();
    let (sender, received, server) = resend(Vec::new()).await;
    let alerting = Alerting::for_test(TO, sender);
    // Just started: the control database backup is stale, but telemetry may not have come back yet.
    let evidence = Evidence { started_at: NOW, ..evidence() };
    assert_eq!(tick(&db, &evidence, &alerting, NOW + 60).await.unwrap(), None);
    assert_eq!(tick(&db, &evidence, &alerting, NOW + SETTLE_SECS - 1).await.unwrap(), None);
    assert!(received.lock().unwrap().is_empty());
    assert_eq!(recorded(&db), None);
    let sent = tick(&db, &evidence, &alerting, NOW + SETTLE_SECS).await.unwrap();
    assert_eq!(sent, Some(Notice::Raised(lines(&["control_db_backup_stale"]))));
    server.abort();
}
