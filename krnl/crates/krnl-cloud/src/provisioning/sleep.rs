//! The machine of a trial with no card, of the Personal space of a Team seat or of a paid Solo workspace sleeps
//! while nobody uses it, and wakes on the next request.
//!
//! Fly's own autostart and autostop stay off. This worker takes a verified backup, asks the core whether
//! anything is running, and suspends the machine. The gateway starts it again. So a workspace closed for
//! billing has nothing that could wake it, and a paid Team has nothing that could put it to sleep.
//!
//! `resources.sleep_step` is NULL while awake. It is 'moving' from before Fly is asked for either change, so a
//! step that nobody finishes is found by `tick` and ends awake. Only 'asleep' is left alone.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tokio::time::{sleep, timeout, Instant};

use super::journal::UpgradeJournal;
use super::*;
use crate::billing::trial::Trials;
use crate::gateway::Gateway;

const TICK: Duration = Duration::from_secs(5);
/// How long nobody has used a workspace before it sleeps.
pub(crate) const IDLE: i64 = 15 * 60;
/// The copy of a large workspace takes longer than one answer may. The core finishes it all the same, so ask
/// again this soon, and this often while it is still busy.
const COPY_AGAIN: i64 = 60;
const COPY_TRIES: u32 = 5;
/// How long the gateway holds a request while the workspace wakes.
const HOLD: Duration = Duration::from_secs(12);
/// How long a resumed machine may take to answer with the right time before it gets a cold start.
const WARM: Duration = Duration::from_secs(10);
const COLD: Duration = Duration::from_secs(40);
const LOOK: Duration = Duration::from_millis(200);
/// A core whose clock is further out than this would date rows, sessions and tokens wrongly.
const CLOCK_SKEW: i64 = 5;
const REVIEW: &str = "the sleeping machine does not match its recorded configuration";

/// A workspace that is open, with nothing else changing its machine. ?2 is now.
pub(super) const OPEN: &str = "w.access_state = 'active' AND w.billing_access_until > ?2
    AND r.provision_step = 'complete' AND r.provision_generation = w.generation
    AND r.provision_review IS NULL AND r.lifecycle_step IS NULL
    AND NOT EXISTS (SELECT 1 FROM workspace_restore_audit WHERE workspace_id = w.id AND finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM image_upgrade_audit WHERE workspace_id = w.id AND finished_at IS NULL)";
/// The Personal space of a Team seat sleeps. Each with its own setting on, so do a trial with no card and a paid Solo
/// workspace. It sleeps only with no work waiting for it: an export, a payment, a person.
/// The regular check of a subscription does not count. A paid workspace always has one waiting, and it needs no machine.
fn may_sleep(trials: &Trials) -> String {
    let trial = if trials.sleep { " OR w.billing_state = 'open_trial'" } else { "" };
    let solo = if trials.solo_sleep { " OR w.billing_state = 'paid' AND w.plan = 'solo'" } else { "" };
    format!(
        "(w.billing_state = 'seat'{trial}{solo}) AND w.observed_state = 'ready' AND r.lifecycle_review IS NULL
         AND NOT EXISTS (SELECT 1 FROM jobs WHERE workspace_id = w.id AND action <> 'subscription')
         AND NOT EXISTS (SELECT 1 FROM checkout_attempts WHERE workspace_id = w.id AND state = 'open')
         AND NOT EXISTS (SELECT 1 FROM cloud_people WHERE workspace = w.id AND pending_core IS NOT NULL)"
    )
}

#[derive(Default)]
struct Place {
    active: usize,
    last: i64,
    /// How often we asked since the core was first late with its copy, while nobody came back.
    late: u32,
    turn: Arc<Turn>,
}

impl Place {
    fn quiet(&self, started: i64, now: i64) -> bool {
        self.active == 0 && self.last.max(started) + IDLE <= now
    }
}

/// Held while a machine is started, suspended or stopped, so that none of these can cross.
#[derive(Default)]
struct Turn {
    lock: Arc<tokio::sync::Mutex<()>>,
    failed: AtomicU64,
    /// The last wake failed.
    stuck: AtomicBool,
    /// Somebody was shown the waiting page, and the wake it began is not over.
    begun: AtomicBool,
}

/// Who is using each workspace. Kept in memory: after a restart everyone gets a full idle time again.
pub(crate) struct Power {
    clock: Box<dyn Fn() -> i64 + Send + Sync>,
    started: i64,
    places: Mutex<HashMap<String, Place>>,
}

impl Power {
    pub(crate) fn new(clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self { started: clock(), clock: Box::new(clock), places: Mutex::default() }
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn place<T>(&self, id: &str, f: impl FnOnce(&mut Place) -> T) -> T {
        f(self.places.lock().unwrap_or_else(|e| e.into_inner()).entry(id.to_owned()).or_default())
    }

    fn touch(&self, id: &str) {
        let now = self.now();
        self.place(id, |p| (p.last, p.late) = (now, 0));
    }

    /// It stays awake for now. Asking again makes no second copy while nothing is written. One that is late once
    /// more did write, so it gets a full idle time first, as after any other no.
    fn stays(&self, id: &str, late: bool) {
        let now = self.now();
        self.place(id, |p| {
            let quiet = p.quiet(self.started, now);
            let soon = quiet && if late { p.late == 0 } else { (1..COPY_TRIES).contains(&p.late) };
            (p.last, p.late) = if soon { (now - IDLE + COPY_AGAIN, p.late + 1) } else { (now, 0) };
        });
    }

    fn quiet(&self, id: &str) -> bool {
        let now = self.now();
        self.place(id, |p| p.quiet(self.started, now))
    }

    fn turn(&self, id: &str) -> Arc<Turn> {
        self.place(id, |p| p.turn.clone())
    }

    /// No wake or sleep may start or finish while this is held.
    pub(super) async fn hold(&self, id: Uuid) -> tokio::sync::OwnedMutexGuard<()> {
        self.turn(&id.to_string()).lock.clone().lock_owned().await
    }

    /// Count a request. Call it inside the database closure that reads the route: `rest` decides under the
    /// same lock, so it either sees this request or this request sees the workspace asleep.
    pub(crate) fn enter(self: &Arc<Self>, conn: &Connection, id: &str) -> anyhow::Result<InUse> {
        let (state, solo, asleep) = conn
            .query_row(
                "SELECT w.billing_state, w.plan = 'solo', r.sleep_step IS NOT NULL
                 FROM workspaces w JOIN resources r ON r.workspace_id = w.id WHERE w.id = ?1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
            .unwrap_or_default();
        let (trial, seat) = (state == "open_trial", state == "seat");
        let solo = solo && state == "paid";
        self.place(id, |p| p.active += 1);
        Ok(InUse { power: self.clone(), id: id.to_owned(), counts: true, trial, seat, solo, asleep })
    }
}

/// One request, until its response has been sent in full.
pub(crate) struct InUse {
    power: Arc<Power>,
    id: String,
    counts: bool,
    trial: bool,
    seat: bool,
    solo: bool,
    pub asleep: bool,
}

impl InUse {
    /// Whether its machine is one that sleeps while nobody uses it.
    pub(crate) fn sleeps(&self, trials: &Trials) -> bool {
        self.seat || self.trial && trials.sleep || self.solo && trials.solo_sleep
    }

    /// Nobody made this request: a timer did.
    pub(crate) fn ignore(mut self) {
        self.counts = false;
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        if self.counts {
            self.power.touch(&self.id);
        }
        self.power.place(&self.id, |p| p.active -= 1);
    }
}

fn uncertain<T>(_: T) -> Error {
    Error::Uncertain
}

impl Worker {
    /// Wake a workspace for a request, and wait a little for it. Requests that arrive together start it once.
    /// The wake runs on by itself, so a person who gives up does not leave it half done.
    pub(crate) async fn wake(self: &Arc<Self>, db: &ControlDb, id: &str) -> bool {
        let (worker, db, id) = (self.clone(), db.clone(), id.to_owned());
        let waking = tokio::spawn(async move { worker.rouse(&db, &id).await });
        matches!(timeout(HOLD, waking).await, Ok(Ok(Ok(()))))
    }

    /// Start a wake and do not wait for it. False if one is under way, or if the last one failed: then wait for it.
    pub(crate) fn begin(self: &Arc<Self>, db: &ControlDb, id: &str) -> bool {
        let turn = self.power.turn(id);
        // `begun` is set here, so whoever asks next waits even if the task below has not had its first turn.
        if turn.stuck.load(Ordering::SeqCst) || turn.lock.try_lock().is_err() || turn.begun.swap(true, Ordering::SeqCst)
        {
            return false;
        }
        let (worker, db, id) = (self.clone(), db.clone(), id.to_owned());
        tokio::spawn(async move {
            // `rouse` keeps the failure for whoever asks next.
            let _ = worker.rouse(&db, &id).await;
            turn.begun.store(false, Ordering::SeqCst);
        });
        true
    }

    /// For a call the control plane makes to the core because of something a person did.
    pub(crate) async fn engage(self: &Arc<Self>, db: &ControlDb, id: &str) -> anyhow::Result<InUse> {
        let (power, key) = (self.power.clone(), id.to_owned());
        let using = db.run(move |conn| power.enter(conn, &key)).await?;
        ensure!(!using.asleep || self.wake(db, id).await, "the workspace is still waking");
        Ok(using)
    }

    /// Start a sleeping machine, if its workspace is still open, and wait until its core is fit for use.
    pub(crate) async fn rouse(&self, db: &ControlDb, id: &str) -> Result<()> {
        let turn = self.power.turn(id);
        let failed = turn.failed.load(Ordering::SeqCst);
        let _held = turn.lock.lock().await;
        // Whoever held the turn tried for everyone who waited for it.
        if turn.failed.load(Ordering::SeqCst) != failed {
            return Err(Error::Uncertain);
        }
        let result = self.rouse_held(db, id).await;
        turn.stuck.store(result.is_err(), Ordering::SeqCst);
        if result.is_err() {
            turn.failed.fetch_add(1, Ordering::SeqCst);
        }
        result
    }

    async fn rouse_held(&self, db: &ControlDb, id: &str) -> Result<()> {
        let workspace = Uuid::parse_str(id).map_err(uncertain)?;
        let (key, now) = (id.to_owned(), self.power.now());
        let generation: Option<i64> = db
            .run(move |conn| {
                Ok(conn
                    .query_row(
                        &format!(
                            "UPDATE resources SET sleep_step = 'moving' WHERE sleep_step IS NOT NULL AND workspace_id =
                                (SELECT w.id FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                                  WHERE w.id = ?1 AND {OPEN}) RETURNING provision_generation"
                        ),
                        params![key, now],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await
            .map_err(uncertain)?;
        let Some(generation) = generation else {
            // Awake already, or closed. A closed workspace has no route either, so nobody waits for it.
            return Ok(());
        };
        let result = self.bring_up(db, workspace).await;
        let (key, now) = (id.to_owned(), self.power.now());
        let review = matches!(result, Err(Error::OperatorReview(_) | Error::Config(_)));
        let up = result.is_ok();
        db.run(move |conn| {
            if up {
                conn.execute(
                    "UPDATE resources SET sleep_step = NULL, wake_at = NULL, woken_at = ?3,
                            lifecycle_review = nullif(lifecycle_review, ?4)
                     WHERE workspace_id = ?1 AND provision_generation = ?2",
                    params![key, generation, now, REVIEW],
                )?;
            } else if review
                && conn.execute(
                    "UPDATE resources SET lifecycle_review = ?3
                     WHERE workspace_id = ?1 AND provision_generation = ?2 AND lifecycle_review IS NULL",
                    params![key, generation, REVIEW],
                )? == 1
            {
                tracing::warn!(workspace = %key, reason = REVIEW, "a sleeping workspace needs operator review");
            }
            Ok(())
        })
        .await
        .map_err(uncertain)?;
        self.power.touch(id);
        result
    }

    /// A workspace that sleeps did not answer. Fly may have suspended it after we stopped waiting for that, so look. If it does
    /// not run, the next request or `tick` starts it.
    pub(crate) async fn unanswered(&self, db: &ControlDb, id: &str) -> Result<()> {
        let workspace = Uuid::parse_str(id).map_err(uncertain)?;
        // Somebody else is seeing to it.
        let Ok(_held) = self.power.turn(id).lock.clone().try_lock_owned() else { return Ok(()) };
        let (fly, machine) = self.sleeper(db, workspace).await?;
        if !matches!(
            fly.verify_running_machine(workspace, self.machine_settings(&machine)?).await,
            Err(Error::Uncertain)
        ) {
            return Ok(());
        }
        let (key, now) = (id.to_owned(), self.power.now());
        db.run(move |conn| {
            conn.execute(
                &format!(
                    "UPDATE resources SET sleep_step = 'moving' WHERE sleep_step IS NULL AND workspace_id =
                        (SELECT w.id FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                          WHERE w.id = ?1 AND {OPEN})"
                ),
                params![key, now],
            )?;
            Ok(())
        })
        .await
        .map_err(uncertain)
    }

    /// Start a machine that may be suspended. The caller holds the turn. A resumed machine can keep the time
    /// it slept at until it has asked the network, so wait for the right one. A cold start sets the clock and
    /// reads the volume again, which also saves a snapshot that does not come back.
    pub(super) async fn bring_up(&self, db: &ControlDb, id: Uuid) -> Result<()> {
        let (fly, machine) = self.sleeper(db, id).await?;
        match self.start(&*fly, id, &machine, true).await {
            Err(Error::Uncertain) => {}
            done => return done,
        }
        tracing::warn!(workspace = %id, "a workspace did not resume in time, so it gets a cold start");
        fly.stop_machine(id).await?;
        fly.wait_for_machine(id, MachineState::Stopped).await?;
        self.start(&*fly, id, &machine, false).await
    }

    async fn start(&self, fly: &dyn ProvisioningFly, id: Uuid, machine: &MachineBinding, resumed: bool) -> Result<()> {
        let until = Instant::now() + if resumed { WARM } else { COLD };
        let (target, mut started) = (machine.target()?, false);
        loop {
            if !started {
                match fly.start_machine(id, self.machine_settings(machine)?).await {
                    Err(error @ (Error::OperatorReview(_) | Error::Config(_))) => return Err(error),
                    result => started = result.is_ok(),
                }
            }
            if started {
                let health = timeout(Duration::from_secs(2), self.core.health(&target)).await;
                let right = |at: Option<i64>| at.is_some_and(|at| (self.power.now() - at).abs() <= CLOCK_SKEW);
                if matches!(health, Ok(Ok(health)) if !resumed || right(health.now)) {
                    return Ok(());
                }
            }
            if Instant::now() >= until {
                return Err(Error::Uncertain);
            }
            // Fly takes one start a second for each machine.
            sleep(if started { LOOK } else { LOOK * 5 }).await;
        }
    }

    async fn sleeper(&self, db: &ControlDb, id: Uuid) -> Result<(Box<dyn ProvisioningFly>, MachineBinding)> {
        let domain = self.binding.base_domain.clone();
        let machine = db.run(move |conn| binding(conn, &id.to_string(), &domain)).await.map_err(uncertain)?;
        let (mut fly, _) = (self.connect)(Arc::new(UpgradeJournal(db.clone(), id)));
        fly.use_image_digest(recorded_image(&machine)?)?;
        Ok((fly, machine))
    }

    /// Back up, check that nothing is running, and suspend. An error leaves 'moving', and `tick` wakes it.
    async fn rest(&self, db: &ControlDb, gateway: &Gateway, id: &str, trials: Trials) -> Result<()> {
        let stays = |late| {
            self.power.stays(id, late);
            Ok(())
        };
        let workspace = Uuid::parse_str(id).map_err(uncertain)?;
        let (fly, machine) = self.sleeper(db, workspace).await?;
        let keys = WorkspaceSecrets::load_escrowed(workspace, &*self.keys).await?;
        let rest = match self.core.prepare_sleep(&machine.target()?, keys.admin_token()).await {
            Ok(Some(rest)) => rest,
            Ok(None) => return stays(false),
            Err(Error::Uncertain) => {
                tracing::warn!(workspace = %id, "a quiet workspace was not ready to sleep in time");
                return stays(true);
            }
            Err(error) => return Err(error),
        };
        let _held = self.power.hold(workspace).await;
        let (power, key) = (self.power.clone(), id.to_owned());
        let agreed = db
            .run(move |conn| {
                // The copy takes time. Somebody may have come back since.
                let agreed = power.quiet(&key)
                    && conn.execute(
                        &format!(
                            "UPDATE resources SET sleep_step = 'moving', wake_at = ?3,
                                last_verified_backup = ?4,
                                last_verified_backup_at = max(coalesce(last_verified_backup_at, 0), ?5)
                             WHERE workspace_id = (SELECT w.id FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                                 WHERE w.id = ?1 AND r.sleep_step IS NULL AND {OPEN} AND {})",
                            may_sleep(&trials)
                        ),
                        params![key, power.now(), rest.wake_at, rest.reference, rest.created_at],
                    )? == 1;
                if agreed {
                    crate::ais::keep_counts(conn, &key, rest.waiting.as_deref(), power.now())?;
                }
                Ok(agreed)
            })
            .await
            .map_err(uncertain)?;
        if !agreed {
            return stays(false);
        }
        gateway.drop_connections(id, None);
        fly.suspend_machine(workspace, self.machine_settings(&machine)?).await?;
        fly.wait_for_machine(workspace, MachineState::Suspended).await?;
        let key = id.to_owned();
        db.run(move |conn| {
            conn.execute(
                "UPDATE resources SET sleep_step = 'asleep' WHERE workspace_id = ?1 AND sleep_step = 'moving'",
                [key],
            )?;
            Ok(())
        })
        .await
        .map_err(uncertain)?;
        tracing::info!(workspace = %id, "a workspace nobody was using went to sleep");
        Ok(())
    }
}

/// Wake what must not sleep any longer, then put at most one quiet workspace to sleep. Every trial, and every Solo
/// workspace, is woken here and stays awake with its setting off, and so is every other one once a plan is chosen.
pub(crate) async fn tick(
    db: &ControlDb,
    worker: &Arc<Worker>,
    gateway: &Gateway,
    trials: Trials,
) -> anyhow::Result<()> {
    let power = worker.power.clone();
    let (due, quiet) = db
        .run(move |conn| {
            let now = power.now();
            let may_sleep = may_sleep(&trials);
            let list = |wanted: String| -> anyhow::Result<Vec<String>> {
                let sql = format!(
                    "SELECT w.id FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                     WHERE {OPEN} AND ({wanted}) ORDER BY w.id"
                );
                let mut query = conn.prepare(&sql)?;
                // OPEN has the time second.
                let rows = query.query_map(params![Option::<i64>::None, now], |row| row.get(0))?;
                Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
            };
            let due = list(format!(
                "r.sleep_step IS NOT NULL AND r.lifecycle_review IS NULL
                 AND (r.sleep_step = 'moving' OR r.wake_at <= ?2 OR NOT ({may_sleep}))"
            ))?;
            let awake = list(format!("r.sleep_step IS NULL AND {may_sleep}"))?;
            Ok((due, awake.into_iter().find(|id| power.quiet(id))))
        })
        .await?;
    let mut waking = tokio::task::JoinSet::new();
    for id in due {
        let (db, worker) = (db.clone(), worker.clone());
        waking.spawn(async move {
            if worker.rouse(&db, &id).await.is_err() {
                tracing::warn!(workspace = %id, "a sleeping workspace did not wake yet");
            }
        });
    }
    while waking.join_next().await.is_some() {}
    if let Some(id) = quiet {
        if let Err(error) = worker.rest(db, gateway, &id, trials).await {
            tracing::warn!(workspace = %id, %error, "a quiet workspace could not be put to sleep");
            // Ask again after another idle time.
            worker.power.touch(&id);
        }
    }
    Ok(())
}

pub(crate) async fn run(db: ControlDb, worker: Arc<Worker>, gateway: Arc<Gateway>, trials: Trials) {
    loop {
        if tick(&db, &worker, &gateway, trials).await.is_err() {
            tracing::error!("cloud sleep worker database operation failed");
        }
        sleep(TICK).await;
    }
}

#[cfg(test)]
pub(crate) mod tests;
