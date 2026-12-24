use super::*;
use crate::db::ControlDb;

const NOW: i64 = 20_000;

fn codes(snapshot: &Snapshot) -> Vec<(&str, Option<&str>)> {
    snapshot.alerts.iter().map(|alert| (alert.code, alert.workspace_id.as_deref())).collect()
}

#[test]
fn alerts_follow_recorded_job_writer_review_and_control_backup_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.sqlite"), &[3; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch(
            "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
             INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                      billing_state, access_state, observed_state, generation, created_at)
             VALUES ('writer', 'writer', 'owner', 'Writer', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, 12799),
                    ('idle', 'idle', 'owner', 'Idle', 'solo', 1, 'sin', 'paid', 'active', 'stopped', 1, 1),
                    ('suspended', 'suspended', 'owner', 'Suspended', 'solo', 1, 'sin', 'paid', 'suspended', 'ready', 1, 1),
                    ('provisioning', 'provisioning', 'owner', 'Provisioning', 'solo', 1, 'sin', 'pending', 'active', 'absent', 1, 1);
             INSERT INTO resources (workspace_id, installed_image_digest, provision_review)
             VALUES ('writer', 'sha256:recorded', 'needs inspection');
             INSERT INTO checkout_attempts (id, workspace_id, owner_id, environment, generation,
                                            product_id, quantity, amount, trial_days, created_at, state)
             VALUES ('checkout', 'suspended', 'owner', 'test', 1, 'solo', 1, 1900, 0, 19700, 'bound');
             INSERT INTO billing_review (environment, reason, provider_reference, attempt_id)
             VALUES ('test', 'review', 'payment', 'checkout');
             INSERT INTO webhook_inbox (environment, delivery_id, event_type, received_at, details)
             VALUES ('test', 'delivery', 'payment', 19699, '{}');
             INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
             VALUES ('test', 'webhook', 'delivery', 'writer', 1, 19998),
                    ('test', 'checkout', 'checkout', 'suspended', 1, 24000),
                    ('test', 'subscription', 'subscription', 'writer', 1, 19999),
                    ('test', 'provision', 'provisioning', 'provisioning', 1, 19900);",
        )?;
        let telemetry = HashMap::new();
        let status = snapshot(conn, NOW, None, true, NOW - 1801, &telemetry)?;
        assert_eq!(
            codes(&status),
            vec![
                ("payment_job_lag", None),
                ("control_db_backup_stale", None),
                ("operator_review_required", Some("suspended")),
                ("stale_verified_backup", Some("writer")),
                ("operator_review_required", Some("writer")),
            ],
        );
        assert_eq!(status.fleet.active, 3);
        assert_eq!(status.fleet.suspended, 1);
        assert_eq!(status.fleet.provisioning, 1);
        assert_eq!(status.fleet.needs_review, 2);
        assert_eq!(status.fleet.payment_reconciliation_lag_secs, Some(1));
        let writer = status.workspaces.last().unwrap();
        assert_eq!(writer.provision_review.as_deref(), Some("needs inspection"));
        assert_eq!(writer.oldest_pending_job_age_secs, Some(301));
        assert_eq!(writer.image_digest.as_deref(), Some("sha256:recorded"));
        assert_eq!(writer.backup_age_secs, None);
        assert_eq!(writer.volume_used_pct, None);
        assert_eq!(writer.r2_bytes, None);
        assert_eq!(writer.cpu_seconds, None);

        conn.execute_batch(
            "UPDATE webhook_inbox SET received_at = 19700;
             UPDATE resources SET last_verified_backup_at = 12800, provision_review = NULL;
             DELETE FROM billing_review;",
        )?;
        let mut status = snapshot(conn, NOW, None, true, NOW - 1800, &telemetry)?;
        assert!(codes(&status).is_empty());
        assert_eq!(status.fleet.oldest_unhandled_payment_job_age_secs, Some(300));
        assert_eq!(status.workspaces.last().unwrap().backup_age_secs, Some(7200));

        let writer = status.workspaces.last_mut().unwrap();
        writer.volume_used_pct = Some(85.01);
        assert_eq!(evaluate(&status.fleet, &status.workspaces, NOW, false)[0].code, "volume_high");
        status.workspaces.last_mut().unwrap().volume_used_pct = Some(85.0);
        assert!(evaluate(&status.fleet, &status.workspaces, NOW, false).is_empty());

        let missing_backup = snapshot(conn, NOW, None, true, 0, &telemetry)?;
        assert_eq!(codes(&missing_backup), vec![("control_db_backup_stale", None)]);
        assert!(codes(&snapshot(conn, NOW, None, false, 0, &telemetry)?).is_empty());
        Ok(())
    }).unwrap();
}

#[test]
fn a_lifecycle_review_alone_raises_operator_review() {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.sqlite"), &[3; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch(
            "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
             INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                      billing_state, access_state, observed_state, generation, created_at)
             VALUES ('parked', 'parked', 'owner', 'Parked', 'solo', 1, 'sin', 'paid', 'suspended', 'stopped', 1, 1),
                    ('fine', 'fine', 'owner', 'Fine', 'solo', 1, 'sin', 'paid', 'suspended', 'stopped', 1, 1);
             INSERT INTO resources (workspace_id, lifecycle_review)
             VALUES ('parked', 'final backup failed'), ('fine', NULL);",
        )?;
        let telemetry = HashMap::new();
        let status = snapshot(conn, NOW, None, false, 0, &telemetry)?;
        assert_eq!(codes(&status), vec![("operator_review_required", Some("parked"))]);
        assert_eq!(status.fleet.needs_review, 1);
        assert_eq!(status.workspaces[1].lifecycle_review.as_deref(), Some("final backup failed"));

        conn.execute_batch("UPDATE resources SET lifecycle_review = NULL")?;
        assert!(codes(&snapshot(conn, NOW, None, false, 0, &telemetry)?).is_empty());
        Ok(())
    })
    .unwrap();
}

#[test]
fn payment_lag_excludes_healthy_future_polls_and_includes_subscription_retries() {
    use crate::billing::queue;
    use krnl_store::rusqlite::params;

    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.sqlite"), &[3; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch(
            "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
             INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                      billing_state, access_state, observed_state, generation, created_at)
             VALUES ('ws', 'workspace', 'owner', 'Workspace', 'solo', 1, 'sin', 'pending', 'active', 'absent', 1, 1);",
        )?;
        conn.execute(
            "INSERT INTO checkout_attempts (id, workspace_id, owner_id, environment, generation,
                                            product_id, quantity, amount, trial_days, created_at, state)
             VALUES ('checkout', 'ws', 'owner', 'test', 1, 'solo', 1, 1900, 0, ?1, 'open')",
            [NOW - 400],
        )?;
        queue::enqueue(conn, "test", "checkout", "checkout", Some(("ws", 1)), NOW + 290)?;
        let status = |conn: &Connection| snapshot(conn, NOW, None, false, 0, &HashMap::new());
        assert!(codes(&status(conn)?).is_empty());
        assert_eq!(status(conn)?.fleet.oldest_unhandled_payment_job_age_secs, None);

        conn.execute("UPDATE jobs SET run_after = ?1 WHERE action = 'checkout'", [NOW - 300])?;
        assert_eq!(codes(&status(conn)?), vec![("payment_job_lag", None)]);
        conn.execute("UPDATE jobs SET run_after = ?1, attempts = 1 WHERE action = 'checkout'", [NOW + 290])?;
        assert_eq!(status(conn)?.fleet.oldest_unhandled_payment_job_age_secs, Some(400));
        assert_eq!(codes(&status(conn)?), vec![("payment_job_lag", None)]);
        conn.execute("UPDATE jobs SET attempts = 0 WHERE action = 'checkout'", [])?;

        queue::enqueue(conn, "test", "subscription", "subscription", Some(("ws", 1)), NOW - 400)?;
        let job = queue::claim(conn, "test", NOW - 400, false)?.unwrap();
        queue::reschedule(conn, &job, NOW + 290, 6)?;
        let retried = status(conn)?;
        assert_eq!(retried.fleet.oldest_unhandled_payment_job_age_secs, Some(400));
        assert_eq!(retried.fleet.payment_reconciliation_lag_secs, Some(400));
        assert_eq!(codes(&retried), vec![("payment_job_lag", None)]);

        // Already queued retries have only the attempt count and next due time.
        conn.execute(
            "UPDATE jobs SET lease_token = NULL, run_after = ?1, attempts = ?2 WHERE action = 'subscription'",
            params![NOW + 290, 6],
        )?;
        assert_eq!(codes(&status(conn)?), vec![("payment_job_lag", None)]);
        Ok(())
    })
    .unwrap();
}

#[test]
fn partial_telemetry_reports_order_each_field_independently() {
    let mut telemetry = WorkspaceTelemetry::default();
    telemetry.record(WorkspaceTelemetry { cpu_seconds: Some(12.5), observed_at: Some(101), ..Default::default() });
    telemetry.record(WorkspaceTelemetry {
        writer_active: Some(false),
        volume_used_pct: Some(95.0),
        cpu_seconds: Some(1.0),
        observed_at: Some(100),
        ..Default::default()
    });
    assert_eq!(telemetry.cpu_seconds, Some(12.5));
    assert_eq!(telemetry.writer_active, Some(false));
    assert_eq!(telemetry.volume_used_pct, Some(95.0));
    assert_eq!(telemetry.observed_at, Some(101));
}

#[test]
fn a_workspace_raises_no_backup_alert_for_the_time_it_slept() {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.sqlite"), &[3; 32]).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch(
            "INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1);
             INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
                                      billing_state, access_state, observed_state, generation, created_at)
             VALUES ('trial', 'trial', 'owner', 'Trial', 'solo', 1, 'sin', 'open_trial', 'active', 'ready', 1, 1);
             INSERT INTO resources (workspace_id, last_verified_backup_at) VALUES ('trial', 5000);",
        )?;
        let stale = [("stale_verified_backup", Some("trial"))];
        for (step, woken_at, asleep, alerts) in [
            ("'asleep'", "NULL", true, &[][..]),
            // It has been awake for two hours at most.
            ("NULL", "12800", false, &[]),
            ("NULL", "12799", false, &stale),
            // Nobody knows yet whether it sleeps, so it counts as awake.
            ("'moving'", "NULL", false, &stale),
        ] {
            conn.execute_batch(&format!("UPDATE resources SET sleep_step = {step}, woken_at = {woken_at}"))?;
            let status = snapshot(conn, NOW, None, true, NOW, &HashMap::new())?;
            assert_eq!(codes(&status), alerts, "{step} {woken_at}");
            assert_eq!(status.workspaces[0].asleep, asleep);
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn a_day_near_the_front_doors_limit_is_an_alert_until_midnight() {
    let dir = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&dir.path().join("control.sqlite"), &[3; 32]).unwrap();
    let midnight = 3 * DAY_SECS;
    let counters = HttpCounters::default();
    for _ in 0..BUSY_DAY {
        counters.count(midnight - 1);
    }
    let alerts = |now| {
        db.with_connection(|conn| {
            let status = snapshot(conn, now, Some(counters.read(now)), false, 0, &HashMap::new())?;
            Ok(status.alerts.iter().map(|alert| alert.code).collect::<Vec<_>>())
        })
        .unwrap()
    };
    assert!(alerts(midnight - 1).is_empty());
    counters.count(midnight - 1);
    assert_eq!(alerts(midnight - 1), ["front_door_busy"]);
    assert!(alerts(midnight).is_empty());
    counters.count(midnight);
    assert_eq!(counters.read(midnight).requests_today, 1);
}
