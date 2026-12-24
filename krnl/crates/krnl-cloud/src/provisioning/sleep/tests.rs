use std::sync::atomic::AtomicI64;

use serde_json::json;

use super::super::tests::Fixture;
use super::*;
use crate::billing::queue;
use crate::providers::tests::{Escrow, WORKSPACE};
use crate::provisioning::upgrade;

const NOW: i64 = 2_000_000_000;
const HOUR: i64 = 60 * 60;
/// The payment page is open.
const CHECKOUT: &str = "INSERT INTO checkout_attempts
    (id, workspace_id, owner_id, environment, generation, product_id, quantity, amount, trial_days, created_at, state)
    SELECT 'attempt', id, owner_id, 'test', generation, 'pdt_solo', 1, 1900, 0, 1, 'open' FROM workspaces";

/// A time that stands still until a test moves it.
#[derive(Clone)]
pub(crate) struct Clock(Arc<AtomicI64>);

impl Clock {
    pub(crate) fn at(now: i64) -> Self {
        Self(Arc::new(AtomicI64::new(now)))
    }

    pub(crate) fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }

    pub(crate) fn pass(&self, seconds: i64) {
        self.0.fetch_add(seconds, Ordering::SeqCst);
    }

    /// Give a worker this time. Its machine's core has the same.
    pub(crate) fn wind(&self, worker: &mut Worker, cloud: &crate::providers::tests::ProvisioningCloud) {
        let (ours, theirs) = (self.clone(), self.clone());
        worker.power = Arc::new(Power::new(move || ours.now()));
        cloud.guest(|guest| guest.clock = Some(Box::new(move || theirs.now())));
    }
}

/// A trial with no card whose machine runs.
struct Trial {
    f: Fixture,
    worker: Arc<Worker>,
    clock: Clock,
    id: String,
}

impl Trial {
    async fn new() -> Self {
        let mut f = Fixture::at(Escrow::default(), false, NOW);
        let clock = Clock::at(NOW);
        let mut worker = Fixture::worker(&f.cloud, &f.escrow, false, None);
        clock.wind(&mut worker, &f.cloud);
        f.worker.power = worker.power.clone();
        f.run_to(Step::Complete).await;
        let trial = Self { f, worker: Arc::new(worker), clock, id: WORKSPACE.to_string() };
        trial.set("UPDATE workspaces SET billing_state = 'open_trial'");
        trial.f.cloud.commands();
        trial
    }

    async fn asleep() -> Self {
        let trial = Self::new().await;
        trial.clock.pass(IDLE);
        assert_eq!(trial.tick().await, ["suspend"]);
        assert_eq!(trial.step().as_deref(), Some("asleep"));
        trial
    }

    fn set(&self, sql: &str) {
        self.f.sql(|conn| Ok(conn.execute_batch(sql)?));
    }

    /// What Fly was sent.
    async fn tick(&self) -> Vec<String> {
        self.tick_with(true).await
    }

    async fn tick_with(&self, on: bool) -> Vec<String> {
        self.tick_as(Trials { sleep: on, ..Trials::default() }).await
    }

    async fn tick_as(&self, trials: Trials) -> Vec<String> {
        tick(&self.f.db, &self.worker, &self.f.gateway, trials).await.unwrap();
        self.f.cloud.commands()
    }

    async fn wake(&self) -> bool {
        self.worker.wake(&self.f.db, &self.id).await
    }

    /// How many of twenty requests that arrive together were let through.
    async fn crowd(&self) -> usize {
        let wakes = futures_util::future::join_all((0..20).map(|_| self.wake())).await;
        wakes.into_iter().filter(|awake| *awake).count()
    }

    fn enter(&self) -> InUse {
        self.f.sql(|conn| self.worker.power.enter(conn, &self.id))
    }

    fn step(&self) -> Option<String> {
        self.f.text("SELECT sleep_step FROM resources")
    }

    fn assert_awake(&self) {
        assert_eq!(self.step(), None);
        assert_eq!(self.f.cloud.machine_state(), "started");
    }

    /// The trial is over. This is what billing writes.
    fn close(&self) {
        self.f.sql(|conn| {
            let tx = conn.transaction()?;
            tx.execute("UPDATE workspaces SET billing_state = 'open_trial_ended', access_state = 'suspended'", [])?;
            let generation = crate::lifecycle::revoke_ingress(&tx, &self.id, 1)?;
            queue::enqueue(&tx, "test", "suspend", &self.id, Some((&self.id, generation)), self.clock.now())?;
            Ok(tx.commit()?)
        });
    }

    /// One turn of the worker that closes and opens workspaces.
    async fn lifecycle(&mut self) -> anyhow::Result<bool> {
        self.f.now = self.clock.now();
        self.f.try_tick().await
    }
}

#[tokio::test]
async fn a_quiet_trial_is_backed_up_and_sleeps_until_requests_wake_it_once() {
    let trial = Trial::new().await;
    let config = trial.f.cloud.machine_config();
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(IDLE - 1);
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(1);
    assert_eq!(trial.tick().await, ["suspend"]);
    assert_eq!(trial.step().as_deref(), Some("asleep"));
    assert_eq!(trial.f.cloud.machine_state(), "suspended");
    assert_eq!(trial.f.text("SELECT last_verified_backup FROM resources").as_deref(), Some("sleep-backup-1"));

    // Nothing wakes it for the night, not even for a backup.
    for _ in 0..8 {
        trial.clock.pass(HOUR);
        assert!(trial.tick().await.is_empty());
    }
    assert_eq!(trial.f.cloud.guest(|guest| guest.asked), 1);

    assert_eq!(trial.crowd().await, 20);
    assert_eq!(trial.f.cloud.commands(), ["start"]);
    trial.assert_awake();
    assert!(trial.wake().await, "awake already");
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick().await, ["suspend"]);

    // Fly itself can neither start nor stop it, asleep or awake.
    assert_eq!(trial.f.cloud.machine_config(), config);
    assert_eq!(config["services"][0]["autostart"], false);
    assert_eq!(config["services"][0]["autostop"], false);
}

#[tokio::test]
async fn nobody_is_cut_off_and_a_timer_keeps_nobody_awake() {
    let trial = Trial::new().await;
    let reading = trial.enter();
    trial.clock.pass(3 * HOUR);
    assert!(trial.tick().await.is_empty());
    drop(reading);
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(IDLE - 1);
    trial.enter().ignore();
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(1);
    trial.enter().ignore();
    assert_eq!(trial.tick().await, ["suspend"]);
    assert!(trial.enter().asleep);
}

#[tokio::test]
async fn somebody_who_comes_back_during_the_backup_keeps_it_awake() {
    let trial = Trial::new().await;
    trial.clock.pass(IDLE);
    let held = trial.worker.power.hold(WORKSPACE).await;
    let back = async {
        while trial.f.cloud.guest(|guest| guest.asked) == 0 {
            tokio::task::yield_now().await;
        }
        let using = trial.enter();
        assert!(!using.asleep);
        drop(held);
        using
    };
    let (sent, _using) = tokio::join!(trial.tick(), back);
    assert!(sent.is_empty());
    trial.assert_awake();
}

#[tokio::test]
async fn only_an_idle_trial_with_nothing_left_to_do_sleeps() {
    let trial = Trial::new().await;
    trial.clock.pass(IDLE);
    for sql in [
        "UPDATE workspaces SET billing_state = 'paid'",
        "UPDATE workspaces SET billing_state = 'trialing'",
        "UPDATE workspaces SET billing_state = 'comp'",
        "UPDATE workspaces SET billing_state = 'past_due'",
        "UPDATE workspaces SET billing_access_until = 1",
        "UPDATE workspaces SET access_state = 'suspended'",
        "UPDATE resources SET lifecycle_step = 'stop'",
        "UPDATE resources SET lifecycle_review = 'check'",
        "UPDATE resources SET provision_review = 'check'",
        "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
         SELECT 'test', 'export', id, id, generation, 0 FROM workspaces",
        CHECKOUT,
        "INSERT INTO cloud_people (id, workspace, email, role, account, expires, state, revision, pending_core)
         SELECT 'person', id, 'gus@example.test', 'admin', owner_id, 1, 'applying', 1, 1 FROM workspaces",
        "INSERT INTO image_upgrade_audit (workspace_id, generation, from_digest, to_digest, from_commit, to_commit,
                                          allow_downgrade, started_at)
         SELECT id, generation, 'a', 'b', 'a', 'b', 0, 1 FROM workspaces",
    ] {
        trial.set(&format!("SAVEPOINT refusal; {sql}"));
        assert!(trial.tick().await.is_empty(), "{sql}");
        assert_eq!(trial.step(), None, "{sql}");
        trial.set("ROLLBACK TO refusal; RELEASE refusal");
    }
    assert_eq!(trial.f.cloud.guest(|guest| guest.asked), 0);
    assert!(trial.tick_with(false).await.is_empty(), "the setting is off");
    assert_eq!(trial.f.cloud.guest(|guest| guest.asked), 0);

    // A core at work, or one that cannot back up, is asked again after another idle time.
    trial.f.cloud.guest(|guest| guest.busy = true);
    for asked in 1..=2 {
        assert!(trial.tick().await.is_empty());
        assert!(trial.tick().await.is_empty());
        assert_eq!(trial.f.cloud.guest(|guest| guest.asked), asked);
        trial.clock.pass(IDLE);
    }
    trial.f.cloud.guest(|guest| (guest.busy, guest.fail_backup) = (false, true));
    assert!(trial.tick().await.is_empty());
    trial.assert_awake();
    trial.f.cloud.guest(|guest| guest.fail_backup = false);
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick().await, ["suspend"]);
}

#[tokio::test]
async fn a_copy_that_takes_minutes_is_collected_a_minute_later() {
    let trial = Trial::new().await;
    let asked = || trial.f.cloud.guest(|guest| std::mem::take(&mut guest.asked));
    // Nobody is there. What is asked, and after how long.
    let waits = async |seconds: i64| {
        trial.clock.pass(seconds - 1);
        assert!(trial.tick().await.is_empty());
        assert_eq!(asked(), 0);
        trial.clock.pass(1);
        let sent = trial.tick().await;
        assert_eq!(asked(), 1);
        sent
    };

    trial.f.cloud.guest(|guest| (guest.late_copy, guest.busy) = (true, true));
    assert!(waits(IDLE).await.is_empty());
    assert!(waits(COPY_AGAIN).await.is_empty(), "the copy is still being made");
    trial.f.cloud.guest(|guest| guest.busy = false);
    assert_eq!(waits(COPY_AGAIN).await, ["suspend"]);
    assert!(trial.wake().await);
    trial.f.cloud.commands();

    // Late twice: something was written, and every ask costs a whole copy.
    for wait in [IDLE, COPY_AGAIN, IDLE, COPY_AGAIN] {
        trial.f.cloud.guest(|guest| guest.late_copy = true);
        assert!(waits(wait).await.is_empty());
    }
    // Busy for long after a late copy.
    trial.f.cloud.guest(|guest| (guest.late_copy, guest.busy) = (true, true));
    assert!(waits(IDLE).await.is_empty());
    for _ in 0..COPY_TRIES {
        assert!(waits(COPY_AGAIN).await.is_empty());
    }
    // Somebody who came back gets a full idle time.
    trial.f.cloud.guest(|guest| guest.late_copy = true);
    assert!(waits(IDLE).await.is_empty());
    drop(trial.enter());
    trial.f.cloud.guest(|guest| guest.busy = false);
    assert_eq!(waits(IDLE).await, ["suspend"]);
}

/// Somebody who comes back while the core copies is not put to sleep a minute later.
#[test]
fn a_late_copy_never_shortens_the_time_after_a_request() {
    let clock = Clock::at(NOW);
    let ours = clock.clone();
    let power = Power::new(move || ours.now());
    clock.pass(IDLE);
    assert!(power.quiet("a"));
    power.touch("a");
    power.stays("a", true);
    clock.pass(IDLE - 1);
    assert!(!power.quiet("a"));
    clock.pass(1);
    assert!(power.quiet("a"));
}

#[tokio::test]
async fn a_plan_or_the_setting_wakes_it_and_it_stays_awake() {
    for sql in
        ["UPDATE workspaces SET billing_state = 'paid'", "UPDATE workspaces SET billing_state = 'comp'", CHECKOUT]
    {
        let trial = Trial::asleep().await;
        trial.set(sql);
        // The first try is lost. The next one still finds it.
        trial.f.cloud.refuse_next_start();
        trial.set(
            "CREATE TEMP TRIGGER die BEFORE UPDATE OF woken_at ON resources
             BEGIN SELECT RAISE(ABORT, 'the worker died'); END",
        );
        trial.tick().await;
        assert_eq!(trial.step().as_deref(), Some("moving"), "{sql}");
        trial.set("DROP TRIGGER die");
        trial.tick().await;
        trial.assert_awake();
        trial.clock.pass(3 * HOUR);
        assert!(trial.tick().await.is_empty(), "{sql}");
        trial.assert_awake();
    }
    let trial = Trial::asleep().await;
    assert_eq!(trial.tick_with(false).await, ["start"]);
    trial.assert_awake();
    trial.clock.pass(3 * HOUR);
    assert!(trial.tick_with(false).await.is_empty());
}

#[tokio::test]
async fn a_paid_solo_workspace_sleeps_only_with_its_own_setting_and_a_team_never() {
    let solo = Trials { solo_sleep: true, ..Trials::default() };
    let trial = Trial::new().await;
    trial.set("UPDATE workspaces SET billing_state = 'paid', plan = 'solo', seats = 1");
    trial.clock.pass(IDLE);
    assert!(trial.tick().await.is_empty(), "the setting of trials is not its own");
    assert!(!trial.enter().sleeps(&Trials { sleep: true, ..Trials::default() }));
    trial.clock.pass(IDLE);
    assert!(trial.enter().sleeps(&solo));
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick_as(solo).await, ["suspend"]);
    assert!(trial.wake().await);
    assert_eq!(trial.f.cloud.commands(), ["start"]);
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick_as(solo).await, ["suspend"]);
    assert_eq!(trial.tick().await, ["start"], "it is woken with the setting off");
    trial.assert_awake();

    trial.set("UPDATE workspaces SET plan = 'team', seats = 2, workos_org_id = 'org_1'");
    trial.clock.pass(IDLE);
    assert!(trial.tick_as(solo).await.is_empty());
    assert!(!trial.enter().sleeps(&solo));
    trial.assert_awake();
}

#[tokio::test]
async fn a_sleep_that_nobody_finished_ends_awake() {
    // Fly slept it and the answer was lost.
    let trial = Trial::new().await;
    trial.clock.pass(IDLE);
    trial.f.cloud.lose_suspend_reply();
    assert_eq!(trial.tick().await, ["suspend"]);
    assert_eq!(trial.step().as_deref(), Some("moving"));
    assert_eq!(trial.f.cloud.machine_state(), "suspended");
    assert!(trial.enter().asleep, "a request still waits for it");
    assert_eq!(trial.tick().await, ["start"]);
    trial.assert_awake();

    // Fly did it only after everyone had stopped waiting. The record says it is awake.
    for ran in [true, false] {
        if !ran {
            trial.f.cloud.exit_machine();
        }
        trial.worker.unanswered(&trial.f.db, &trial.id).await.unwrap();
        assert_eq!(trial.enter().asleep, !ran);
        trial.f.cloud.commands();
    }
    assert_eq!(trial.tick().await, ["start"]);
    trial.assert_awake();

    // The worker died before it asked Fly.
    trial.set("UPDATE resources SET sleep_step = 'moving'");
    assert!(trial.tick().await.is_empty());
    trial.assert_awake();
}

#[tokio::test]
async fn a_trial_that_closes_asleep_is_backed_up_and_nothing_wakes_it_again() {
    let mut trial = Trial::asleep().await;
    trial.close();
    let refuse = |trial: &Trial| {
        assert!(trial.f.route().is_none());
        assert_eq!(trial.f.cloud.machine_config()["services"][0]["autostart"], false);
    };
    for (step, sent) in [("fence", vec!["start"]), ("backup", vec![]), ("stop", vec!["stop"])] {
        // A request that was on its way, and the sleep worker, change nothing before, during or after a step.
        trial.wake().await;
        assert!(trial.tick().await.is_empty(), "{step}");
        refuse(&trial);
        // The worker dies after the work and before it is written down.
        trial.set(
            "CREATE TEMP TRIGGER die BEFORE UPDATE OF lifecycle_step ON resources
             BEGIN SELECT RAISE(ABORT, 'the worker died'); END",
        );
        assert!(trial.lifecycle().await.unwrap_err().to_string().contains("the worker died"), "{step}");
        assert_eq!(trial.f.cloud.commands(), sent, "{step}");
        trial.set("DROP TRIGGER die");
        trial.wake().await;
        assert!(trial.tick().await.is_empty(), "{step}");
        trial.clock.pass(91);
        assert!(trial.lifecycle().await.unwrap(), "{step}");
        assert!(trial.f.cloud.commands().is_empty(), "{step}");
        refuse(&trial);
    }
    assert_eq!(trial.f.text("SELECT last_verified_backup FROM resources").as_deref(), Some("final-backup"));
    assert_eq!(trial.f.cloud.machine_state(), "stopped");
    trial.wake().await;
    assert!(trial.tick().await.is_empty());
    assert!(trial.tick_with(false).await.is_empty());
    assert_eq!(trial.f.cloud.machine_state(), "stopped");
    assert_eq!(trial.step(), None);
}

#[tokio::test(start_paused = true)]
async fn a_wake_under_way_when_the_trial_closes_is_over_before_the_final_stop() {
    let mut trial = Trial::asleep().await;
    trial.f.cloud.commands_down(true);
    let (worker, db, id) = (trial.worker.clone(), trial.f.db.clone(), trial.id.clone());
    let waking = tokio::spawn(async move { worker.wake(&db, &id).await });
    while trial.f.cloud.commands().is_empty() {
        tokio::task::yield_now().await;
    }
    trial.close();
    trial.f.cloud.commands_down(false);
    let mut sent = Vec::new();
    while trial.lifecycle().await.unwrap() {
        sent.extend(trial.f.cloud.commands());
    }
    waking.await.unwrap();
    sent.extend(trial.f.cloud.commands());
    assert_eq!(sent.last().map(String::as_str), Some("stop"), "{sent:?}");
    assert!(trial.tick().await.is_empty());
    assert_eq!(trial.f.cloud.machine_state(), "stopped");
}

#[tokio::test(start_paused = true)]
async fn it_is_awake_only_once_its_clock_is_right() {
    let trial = Trial::asleep().await;
    trial.f.cloud.guest(|guest| guest.late_clock = 3);
    assert!(trial.wake().await);
    assert_eq!(trial.f.cloud.commands(), ["start"]);
    assert_eq!(trial.f.cloud.guest(|guest| guest.now()), Some(trial.clock.now()));

    // One whose clock does not come right gets a cold start, which sets it.
    trial.clock.pass(IDLE);
    trial.f.cloud.guest(|guest| guest.late_clock = usize::MAX);
    assert_eq!(trial.tick().await, ["suspend"]);
    assert!(trial.wake().await);
    assert_eq!(trial.f.cloud.commands(), ["start", "stop", "start"]);
    assert_eq!(trial.f.cloud.guest(|guest| guest.now()), Some(trial.clock.now()));
    trial.assert_awake();
}

#[tokio::test]
async fn scheduled_work_wakes_it_when_due() {
    let trial = Trial::new().await;
    let due = NOW + IDLE + 5 * HOUR;
    trial.f.cloud.guest(|guest| guest.wake_at = Some(due));
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick().await, ["suspend"]);
    trial.clock.pass(5 * HOUR - 1);
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(1);
    assert_eq!(trial.tick().await, ["start"]);
    trial.assert_awake();
    // It has an idle time to do the work, and says itself when the next is due.
    trial.f.cloud.guest(|guest| guest.wake_at = None);
    assert!(trial.tick().await.is_empty());
    trial.clock.pass(IDLE);
    assert_eq!(trial.tick().await, ["suspend"]);
    trial.clock.pass(5 * HOUR);
    assert!(trial.tick().await.is_empty());
}

#[tokio::test(start_paused = true)]
async fn requests_share_one_failed_wake_and_a_later_one_succeeds() {
    let trial = Trial::asleep().await;
    trial.f.cloud.commands_down(true);
    let started = Instant::now();
    assert!(!trial.wake().await);
    let alone = trial.f.cloud.commands();
    assert_eq!(trial.crowd().await, 0);
    assert_eq!(trial.f.cloud.commands(), alone);
    assert!(started.elapsed() <= 2 * HOLD, "{:?}", started.elapsed());
    assert!(trial.enter().asleep);
    trial.f.cloud.commands_down(false);
    assert_eq!(trial.crowd().await, 20);
    assert_eq!(trial.f.cloud.commands(), ["start"]);
    trial.assert_awake();
}

#[tokio::test]
async fn a_machine_that_is_not_as_recorded_waits_for_an_operator() {
    let trial = Trial::asleep().await;
    trial.f.cloud.replace_flycast();
    assert!(!trial.wake().await);
    assert_eq!(trial.f.text("SELECT lifecycle_review FROM resources").as_deref(), Some(REVIEW));
    assert!(trial.tick().await.is_empty());
    assert_eq!(trial.f.cloud.machine_state(), "suspended");
}

#[tokio::test]
async fn an_upgrade_wakes_it_first() {
    let trial = Trial::asleep().await;
    let digest = |c: &str| format!("sha256:{}", c.repeat(64));
    let mut request = upgrade::Request {
        workspace: WORKSPACE,
        to: digest("b"),
        commit: Some("2".repeat(40)),
        dry_run: true,
        allow_downgrade: true,
    };
    for dry_run in [true, false] {
        request.dry_run = dry_run;
        let refused =
            upgrade::execute(&trial.f.db, &trial.worker, &request, &digest("b"), || NOW + IDLE).await.unwrap_err();
        assert!(refused.to_string().contains("asleep"), "{refused}");
        assert_eq!(trial.f.cloud.machine_state(), "suspended");
        assert_eq!(trial.tick().await, if dry_run { vec![] } else { vec!["start"] });
    }
    request.dry_run = true;
    let plan = upgrade::execute(&trial.f.db, &trial.worker, &request, &digest("b"), || NOW + IDLE).await.unwrap();
    assert_eq!(plan["action"], json!("upgrade"));
}
