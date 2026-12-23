use std::collections::HashMap;
use std::io::{self, Write};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::{http::StatusCode, routing::post, Router};
use serde_json::Value;
use tracing::instrument::WithSubscriber;

use super::resend::{SendError, Sender};
use super::worker::{tick, RETRY_WINDOW_SECS};
use super::*;
use crate::db::ControlDb;

const NOW: i64 = 1_767_268_800; // 1 January 2026 at 12:00 UTC
const OWNER_EMAIL: &str = "owner@example.test";
const FROM: &str = "KRNL Cloud <support@krnl.studio>";
const DASHBOARD: &str = "https://app.krnlcloud.test/";

#[derive(Default)]
struct FakeResend {
    accepted: Mutex<HashMap<String, String>>,
    retry_once: bool,
}

#[async_trait]
impl Sender for FakeResend {
    async fn send(&self, id: &str, payload: String) -> Result<(), SendError> {
        match self.accepted.lock().unwrap().entry(id.into()) {
            std::collections::hash_map::Entry::Occupied(existing) => assert_eq!(existing.get(), &payload),
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(payload);
                if self.retry_once {
                    return Err(SendError::Transport);
                }
            }
        }
        Ok(())
    }
}

pub(crate) async fn send_one(db: &ControlDb, now: i64) -> Value {
    attempt_one(db, now, false).await
}

pub(crate) async fn attempt_one(db: &ControlDb, now: i64, retry_once: bool) -> Value {
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once, ..FakeResend::default() };
    assert!(tick(db, &dashboard, FROM, &sender, move || now).await.unwrap());
    assert!(!tick(db, &dashboard, FROM, &sender, move || now).await.unwrap());
    let accepted = sender.accepted.into_inner().unwrap();
    assert_eq!(accepted.len(), 1);
    serde_json::from_str(accepted.values().next().unwrap()).unwrap()
}

pub(crate) async fn retry_one(db: &ControlDb, now: i64) -> Value {
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once: true, ..FakeResend::default() };
    assert!(tick(db, &dashboard, FROM, &sender, move || now).await.unwrap());
    assert!(tick(db, &dashboard, FROM, &sender, move || now + 30).await.unwrap());
    assert!(!tick(db, &dashboard, FROM, &sender, move || now + 30).await.unwrap());
    let accepted = sender.accepted.into_inner().unwrap();
    assert_eq!(accepted.len(), 1);
    serde_json::from_str(accepted.values().next().unwrap()).unwrap()
}

pub(crate) async fn assert_no_delivery(db: &ControlDb, now: i64) {
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend::default();
    assert!(!tick(db, &dashboard, FROM, &sender, move || now).await.unwrap());
    assert!(sender.accepted.into_inner().unwrap().is_empty());
}

fn db() -> (tempfile::TempDir, ControlDb) {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.db"), &[1; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, workos_subject, created_at, verified_email)
             VALUES ('owner', 'subject', ?1, ?2), ('other', 'other', ?1, 'other@example.test')",
            params![NOW, OWNER_EMAIL],
        )?;
        conn.execute(
            "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state, access_state,
              observed_state, generation, created_at)
             VALUES ('ws', 'owner', 'Research & Development', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, ?1)",
            [NOW],
        )?;
        Ok(())
    })
    .unwrap();
    (dir, db)
}

fn queue_export(db: &ControlDb) {
    db.with_connection(|conn| {
        let tx = conn.transaction()?;
        enqueue_export_ready(&tx, "ws", "private-export-reference", NOW, NOW + 86_400)?;
        tx.commit()?;
        Ok(())
    })
    .unwrap();
}

fn state(db: &ControlDb) -> (i64, String, Option<i64>) {
    db.with_connection(|conn| {
        let count = conn.query_row("SELECT count(*) FROM email_outbox", [], |r| r.get(0))?;
        let (state, sent_at) =
            conn.query_row("SELECT state, sent_at FROM email_outbox", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok((count, state, sent_at))
    })
    .unwrap()
}

#[tokio::test]
async fn lost_response_reuses_the_same_payload_and_only_sends_once() {
    let (dir, db) = db();
    queue_export(&db);
    queue_export(&db);
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once: true, ..FakeResend::default() };
    assert!(tick(&db, &dashboard, FROM, &sender, || NOW).await.unwrap());
    assert_eq!(state(&db), (1, "pending".into(), None));
    drop(db);
    let db = ControlDb::open(&dir.path().join("control.db"), &[1; 32]).unwrap();
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW + 29).await.unwrap());
    assert!(tick(&db, &dashboard, "Updated sender <sender@example.test>", &sender, || NOW + 30).await.unwrap());
    queue_export(&db);
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW + 60).await.unwrap());
    assert_eq!(state(&db), (1, "sent".into(), Some(NOW + 30)));
    let accepted = sender.accepted.lock().unwrap();
    assert_eq!(accepted.len(), 1);
    let payload: Value = serde_json::from_str(accepted.values().next().unwrap()).unwrap();
    assert_eq!(payload["to"], serde_json::json!([OWNER_EMAIL]));
    assert_eq!(payload["reply_to"], "support@krnl.studio");
    assert!(!payload.to_string().contains("private-export-reference"));
}

#[tokio::test]
async fn outbox_waits_for_a_verified_owner_and_holds_retries_if_the_email_changes() {
    let (_dir, db) = db();
    let set_address = |address: Option<&str>| {
        db.with_connection(|conn| {
            conn.execute("UPDATE accounts SET verified_email = ?1 WHERE id = 'owner'", [address])?;
            Ok(())
        })
        .unwrap()
    };
    set_address(None);
    queue_export(&db);
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once: true, ..FakeResend::default() };
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW).await.unwrap());
    assert_eq!(state(&db), (1, "pending".into(), None));
    assert!(sender.accepted.lock().unwrap().is_empty());
    set_address(Some(OWNER_EMAIL));
    assert!(tick(&db, &dashboard, FROM, &sender, || NOW).await.unwrap());
    set_address(Some("new-owner-address@example.test"));
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW + 30).await.unwrap());
    assert_eq!(state(&db), (1, "held".into(), None));
}

#[tokio::test]
async fn a_timed_out_send_is_held_before_resend_forgets_the_idempotency_key() {
    let (_dir, db) = db();
    queue_export(&db);
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once: true, ..FakeResend::default() };
    assert!(tick(&db, &dashboard, FROM, &sender, || NOW).await.unwrap());
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW + RETRY_WINDOW_SECS + 1).await.unwrap());
    assert_eq!(state(&db), (1, "held".into(), None));
}

#[tokio::test]
async fn a_later_rejection_preserves_an_earlier_uncertain_attempt() {
    struct Reject;
    #[async_trait]
    impl Sender for Reject {
        async fn send(&self, _: &str, _: String) -> Result<(), SendError> {
            Err(SendError::Http(StatusCode::UNAUTHORIZED))
        }
    }

    let (_dir, db) = db();
    queue_export(&db);
    let dashboard = DASHBOARD.parse().unwrap();
    let sender = FakeResend { retry_once: true, ..FakeResend::default() };
    assert!(tick(&db, &dashboard, FROM, &sender, || NOW).await.unwrap());
    assert!(tick(&db, &dashboard, FROM, &Reject, || NOW + 30).await.unwrap());
    assert!(!tick(&db, &dashboard, FROM, &sender, || NOW + RETRY_WINDOW_SECS).await.unwrap());
    assert_eq!(state(&db), (1, "held".into(), None));
}

#[tokio::test]
async fn worker_supersedes_a_notice_for_an_earlier_suspension() {
    let (_dir, db) = db();
    let deadline = NOW + 30 * 24 * 60 * 60;
    db.with_connection(|conn| {
        let tx = conn.transaction()?;
        enqueue(
            &tx,
            "ws",
            "previous-suspension",
            Notice::Suspended { retention_deadline: deadline, trial: false },
            NOW,
        )?;
        tx.execute(
            "UPDATE workspaces SET access_state = 'suspended', suspended_at = ?1, retention_deadline = ?2",
            params![NOW + 1, deadline + 1],
        )?;
        tx.commit()?;
        Ok(())
    })
    .unwrap();
    assert_no_delivery(&db, NOW + 1).await;
    assert_eq!(state(&db), (1, "superseded".into(), None));
}

#[test]
fn templates_show_utc_dates_and_usd_in_text_and_html() {
    let dashboard = DASHBOARD.parse().unwrap();
    let examples = [
        (
            Notice::Trial { charge_at: NOW, cents: 5_025 },
            "US$50.25 before tax",
            "https://app.krnlcloud.test/workspaces/ws/billing-portal",
        ),
        (
            Notice::PaymentFailed { grace_end: NOW },
            "grace period",
            "https://app.krnlcloud.test/workspaces/ws/billing-portal",
        ),
        (
            Notice::PaymentDeadlineChanged { grace_end: NOW },
            "replaces the deadline",
            "https://app.krnlcloud.test/workspaces/ws/billing-portal",
        ),
        (Notice::Suspended { retention_deadline: NOW, trial: false }, "30 days", DASHBOARD),
        (Notice::Suspended { retention_deadline: NOW, trial: true }, "Nothing is deleted yet", DASHBOARD),
        (Notice::OpenTrialEnding { ends_at: NOW }, "you are not charged", DASHBOARD),
        (Notice::ExportReady { expires_at: NOW }, "24 hours", DASHBOARD),
    ];
    for (notice, expected, link) in examples {
        let message = notice.render(&dashboard, "ws", "Research & Development", FROM, OWNER_EMAIL.into()).unwrap();
        for body in [&message.text, &message.html] {
            assert!(body.contains("01 January 2026 at 12:00:00 UTC"), "{body}");
            assert!(body.contains(expected), "{body}");
            assert!(body.contains(link), "{body}");
        }
        assert!(message.html.contains("Research &amp; Development"));
    }
}

#[test]
fn migration_backfills_only_unanimous_verified_session_addresses() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let key = [1; 32];
    let conn = krnl_store::open_encrypted_connection(&path, &key).unwrap();
    for sql in [
        include_str!("../../migrations/001-control.sql"),
        include_str!("../../migrations/002-workos-session.sql"),
        include_str!("../../migrations/003-workspace-invites.sql"),
        include_str!("../../migrations/004-workspace-attempt-quota.sql"),
        include_str!("../../migrations/005-resources.sql"),
        include_str!("../../migrations/006-billing.sql"),
        include_str!("../../migrations/007-billing-review.sql"),
    ] {
        conn.execute_batch(sql).unwrap();
    }
    conn.pragma_update(None, "application_id", 0x4b434c44).unwrap();
    conn.pragma_update(None, "user_version", 7).unwrap();
    conn.execute(
        "INSERT INTO accounts VALUES ('conflict', 'conflict-subject', ?1), ('agreed', 'agreed-subject', ?1),
         ('unverified', 'unverified-subject', ?1), ('no-sessions', 'no-sessions-subject', ?1)",
        [NOW],
    )
    .unwrap();
    let expires_at = crate::now() + 3600;
    for (index, (account, email)) in [
        ("conflict", Some(OWNER_EMAIL)),
        ("conflict", Some("old-address@example.test")),
        ("agreed", Some(OWNER_EMAIL)),
        ("agreed", Some(OWNER_EMAIL)),
        ("unverified", Some(OWNER_EMAIL)),
        ("unverified", None),
    ]
    .into_iter()
    .enumerate()
    {
        conn.execute(
            "INSERT INTO dashboard_sessions (digest, account_id, refresh_ciphertext, expires_at,
              workos_sid, access_until, verified_email) VALUES (?1, ?2, x'00', ?3, 'sid', ?3, ?4)",
            params![[index as u8; 32], account, expires_at, email],
        )
        .unwrap();
    }
    drop(conn);

    for _ in 0..2 {
        let db = ControlDb::open(&path, &key).unwrap();
        db.with_connection(|conn| {
            for (account, expected) in
                [("conflict", None), ("agreed", Some(OWNER_EMAIL)), ("unverified", None), ("no-sessions", None)]
            {
                let address: Option<String> =
                    conn.query_row("SELECT verified_email FROM accounts WHERE id = ?1", [account], |row| row.get(0))?;
                assert_eq!(address.as_deref(), expected);
            }
            Ok(())
        })
        .unwrap();
    }

    let db = ControlDb::open(&path, &key).unwrap();
    db.with_connection(|conn| {
        let address = |conn: &krnl_store::rusqlite::Connection| {
            conn.query_row("SELECT verified_email FROM accounts WHERE id = 'conflict'", [], |row| {
                row.get::<_, Option<String>>(0)
            })
        };
        let owner = crate::db::keep_refresh(
            conn,
            [1; 32],
            crate::db::RefreshedSession {
                access_until: expires_at,
                ciphertext: vec![0],
                verified_email: Some("old-address@example.test".into()),
            },
        )?;
        assert_eq!(owner.as_deref(), Some("conflict"));
        assert_eq!(address(conn)?, None);
        crate::db::start_session(
            conn,
            "conflict-subject",
            crate::db::NewSession {
                digest: [7; 32],
                invite_digest: None,
                verified_email: Some(OWNER_EMAIL.into()),
                sid: "new-sid".into(),
                access_until: expires_at,
                refresh_ciphertext: vec![0],
                authenticated_at: None,
                expires_at,
            },
            None,
            NOW,
        )?;
        assert_eq!(address(conn)?.as_deref(), Some(OWNER_EMAIL));
        Ok(())
    })
    .unwrap();
}

#[test]
fn enqueue_uses_the_callers_transaction() {
    let (_dir, db) = db();
    db.with_connection(|conn| {
        let tx = conn.transaction()?;
        enqueue_export_ready(&tx, "ws", "export", NOW, NOW + 86_400)?;
        tx.rollback()?;
        assert_eq!(conn.query_row("SELECT count(*) FROM email_outbox", [], |r| r.get::<_, u32>(0))?, 0);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn a_401_retries_with_a_fixed_resend_key_after_the_hold_window() {
    const FIXED_KEY: &str = "synthetic-fixed-key";
    let (_dir, db) = db();
    queue_export(&db);
    let accepted = Arc::new(Mutex::new(Vec::new()));
    let accepted_by_server = accepted.clone();
    let app = Router::new().route(
        "/emails",
        post(move |headers: axum::http::HeaderMap| {
            let accepted = accepted_by_server.clone();
            async move {
                if headers["authorization"] != format!("Bearer {FIXED_KEY}") {
                    return StatusCode::UNAUTHORIZED;
                }
                accepted.lock().unwrap().push(headers["idempotency-key"].clone());
                StatusCode::OK
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/emails", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let sender = |key: &str| {
        let mut sender = Resend::read(|name| (name == "KRNL_CLOUD_RESEND_API_KEY").then(|| key.into())).unwrap();
        sender.set_test_endpoint(endpoint.clone());
        sender
    };

    let dashboard = DASHBOARD.parse().unwrap();
    let wrong = sender("synthetic-rejected-key");
    let fixed = sender(FIXED_KEY);
    assert!(tick(&db, &dashboard, FROM, &wrong, || NOW).await.unwrap());
    assert_eq!(state(&db), (1, "pending".into(), None));
    assert!(!tick(&db, &dashboard, FROM, &fixed, || NOW + 29).await.unwrap());
    assert!(accepted.lock().unwrap().is_empty());

    let resumed_at = NOW + RETRY_WINDOW_SECS + 1;
    assert!(tick(&db, &dashboard, FROM, &fixed, move || resumed_at).await.unwrap());
    assert!(!tick(&db, &dashboard, FROM, &fixed, move || resumed_at + 1).await.unwrap());
    assert_eq!(state(&db), (1, "sent".into(), Some(resumed_at)));
    assert_eq!(accepted.lock().unwrap().len(), 1);
    server.abort();
}

#[derive(Clone, Default)]
struct LogCapture(Arc<Mutex<Vec<u8>>>);

impl Write for LogCapture {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn resend_request_has_safe_headers_and_errors_do_not_log_provider_content() {
    const KEY: &str = "synthetic-resend-key";
    let (_dir, db) = db();
    queue_export(&db);
    let app = Router::new().route(
        "/emails",
        post(|headers: axum::http::HeaderMap, body: String| async move {
            assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
            assert_eq!(headers["content-type"], "application/json");
            assert!(Uuid::parse_str(headers["idempotency-key"].to_str().unwrap()).is_ok());
            assert!(body.contains(OWNER_EMAIL));
            (StatusCode::SERVICE_UNAVAILABLE, format!("{KEY} {body}"))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/emails", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut sender = Resend::read(|name| (name == "KRNL_CLOUD_RESEND_API_KEY").then(|| KEY.into())).unwrap();
    assert_eq!(sender.from, FROM);
    sender.set_test_endpoint(endpoint);
    let capture = LogCapture::default();
    let writer = capture.clone();
    let subscriber =
        tracing_subscriber::fmt().with_writer(move || writer.clone()).without_time().with_ansi(false).finish();
    // Keep unscoped tests from caching this callsite as disabled on every thread.
    let _other_threads = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    assert!(tick(&db, &DASHBOARD.parse().unwrap(), &sender.from, &sender, || NOW)
        .with_subscriber(subscriber)
        .await
        .unwrap());
    server.abort();
    let log = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("customer email send failed") && log.contains("503"), "{log}");
    assert!(!log.contains(KEY));
    assert!(!log.contains(OWNER_EMAIL));
    assert!(!log.contains("Research"));
    assert_eq!(state(&db), (1, "pending".into(), None));
}

#[test]
fn empty_key_and_invalid_sender_are_disabled() {
    assert!(Resend::read(|_| None).is_none());
    assert!(Resend::read(|_| Some(String::new())).is_none());
    assert!(Resend::read(|name| match name {
        "KRNL_CLOUD_RESEND_API_KEY" => Some("synthetic-resend-key".into()),
        "KRNL_CLOUD_RESEND_FROM" => Some("invalid sender".into()),
        _ => None,
    })
    .is_none());
}

#[test]
fn invitation_body_is_owned_by_a_zeroising_buffer() {
    let payload: Zeroizing<Vec<u8>> =
        invitation_payload("sender@example.test", "person@example.test", "A & B").unwrap();
    let message: serde_json::Value = serde_json::from_slice(&payload).unwrap();
    assert_eq!(message["text"], "A & B");
    assert_eq!(message["html"], "<pre>A &amp; B</pre>");
}
