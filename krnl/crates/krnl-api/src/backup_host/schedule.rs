//! The launch owns this task and must await its shutdown before releasing the profile lock.

use std::future::Future;
use std::time::Duration;

use anyhow::Result;
use tokio::sync::watch;
use tokio::time::{self, Instant, MissedTickBehavior};

use krnl_sync::profile::now_ms;

const POLL: Duration = Duration::from_secs(15);
const QUIET: Duration = Duration::from_secs(120);
const MIN_GAP: Duration = Duration::from_secs(60 * 60);
const DAILY: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_RETRY: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Copy)]
pub struct BackupActivity {
    pub outbox: u64,
    pub completed_outbox: u64,
    pub last_checkpoint_ms: Option<u64>,
    pub checkpoint_needed: bool,
}

#[derive(Default)]
struct Schedule {
    observed: Option<(u64, Instant)>,
    failures: u32,
    retry_at: Option<Instant>,
}

impl Schedule {
    fn due(&mut self, activity: BackupActivity, instant: Instant, wall_ms: u64) -> bool {
        if self.observed.is_none_or(|(head, _)| head != activity.outbox) {
            self.observed = Some((activity.outbox, instant));
        }
        if let Some(retry) = self.retry_at {
            return retry <= instant;
        }
        if activity.checkpoint_needed {
            return true;
        }
        let Some(last) = activity.last_checkpoint_ms else { return true };
        let age = Duration::from_millis(wall_ms.saturating_sub(last));
        let quiet = self.observed.is_some_and(|(_, since)| instant - since >= QUIET);
        age >= DAILY || (age >= MIN_GAP && activity.outbox > activity.completed_outbox && quiet)
    }

    fn succeeded(&mut self) {
        self.failures = 0;
        self.retry_at = None;
    }

    fn failed(&mut self, now: Instant) {
        let delay = (Duration::from_secs(5) * (1 << self.failures.min(8))).min(MAX_RETRY);
        self.failures = self.failures.saturating_add(1);
        self.retry_at = Some(now + delay);
    }
}

/// The activity read is local-only. Return None for an opted-out or unopened workspace.
/// The checkpoint callback runs the normal staged upload flow, including pending uploads.
/// A lock or shutdown cancels the callback and leaves its durable stage for the next launch.
pub async fn run_backup_scheduler<C>(
    mut unlocked: watch::Receiver<bool>,
    mut activity: impl FnMut() -> Result<Option<BackupActivity>>,
    mut checkpoint: impl FnMut() -> C,
) -> Result<()>
where
    C: Future<Output = Result<()>>,
{
    let mut schedule = Schedule::default();
    let mut poll = time::interval(POLL);
    poll.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _ = unlocked.wait_for(|open| !*open) => return Ok(()),
            _ = poll.tick() => {}
        }
        if schedule.retry_at.is_some_and(|retry| retry > Instant::now()) {
            continue;
        }
        let local = match activity() {
            Ok(Some(local)) => local,
            Ok(None) => {
                schedule = Schedule::default();
                continue;
            }
            Err(error) => {
                tracing::debug!(%error, "local backup activity will retry");
                schedule.failed(Instant::now());
                continue;
            }
        };
        if !schedule.due(local, Instant::now(), now_ms()) {
            continue;
        }
        if !*unlocked.borrow() {
            return Ok(());
        }
        tokio::select! {
            biased;
            _ = unlocked.wait_for(|open| !*open) => return Ok(()),
            result = checkpoint() => {
                if result.is_ok() {
                    schedule.succeeded();
                } else {
                    schedule.failed(Instant::now());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_schedule_resumes_and_caps_retries() {
        let mut clock = Schedule::default();
        let now = Instant::now();
        let work =
            BackupActivity { outbox: 5, completed_outbox: 4, last_checkpoint_ms: Some(20), checkpoint_needed: true };
        assert!(clock.due(work, now, 25));
        for _ in 0..20 {
            clock.failed(now);
        }
        assert!(!clock.due(work, now + MAX_RETRY - Duration::from_secs(1), 25));
        assert!(clock.due(work, now + MAX_RETRY, 25));
        clock.succeeded();
        assert!(clock.due(work, now + MAX_RETRY, 25));
    }

    #[test]
    fn backup_schedule_waits_for_quiet_and_enforces_daily_checkpoint() {
        let mut clock = Schedule::default();
        let now = Instant::now();
        let hour = MIN_GAP.as_millis() as u64 + 20;
        let work =
            BackupActivity { outbox: 5, completed_outbox: 4, last_checkpoint_ms: Some(20), checkpoint_needed: false };
        assert!(!clock.due(work, now, hour));
        let next = BackupActivity { outbox: 6, ..work };
        assert!(!clock.due(next, now + QUIET, hour));
        assert!(clock.due(next, now + QUIET * 2, hour));
        let clean = BackupActivity { completed_outbox: 6, ..next };
        assert!(!clock.due(clean, now + QUIET * 2, hour));
        assert!(clock.due(clean, now + QUIET * 2, DAILY.as_millis() as u64 + 20));
    }

    #[tokio::test]
    async fn backup_schedule_does_no_work_when_locked() {
        let (_lock, unlocked) = watch::channel(false);
        run_backup_scheduler(
            unlocked,
            || panic!("locked profile was read"),
            || async { panic!("locked profile attempted a checkpoint") },
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn backup_schedule_cancels_an_inflight_checkpoint_when_profile_closes() {
        let (lock, unlocked) = watch::channel(true);
        let started = std::sync::Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let task = tokio::spawn(run_backup_scheduler(
            unlocked,
            || {
                Ok(Some(BackupActivity {
                    outbox: 5,
                    completed_outbox: 4,
                    last_checkpoint_ms: None,
                    checkpoint_needed: true,
                }))
            },
            move || {
                started.notify_one();
                std::future::pending()
            },
        ));
        received.notified().await;
        lock.send_replace(false);
        time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap().unwrap();
    }
}
