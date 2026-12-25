use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use krnl_core::Table;
use krnl_store::rusqlite::types::ValueRef;
use krnl_store::test_support::{test_dir, TempDir};
use serde_json::json;

use super::*;
use crate::backup::{
    final_after_prepared, prepare_final, restore, restore_latest, verified_info, FirstBackup, RestoreOptions,
    ScheduledBackups,
};
use crate::functions::world::World;
use crate::storage_s3::tests::{attached, mock_s3, MockS3};

const KEY: [u8; 32] = [6; 32];

struct Core {
    w: World,
    s3: MockS3,
    config: BackupConfig,
    whole: ScheduledBackups,
}

impl Core {
    /// A core that sends changes, with its first whole backup made.
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s3 = mock_s3();
        w.app.install_blob_store(s3.config("vps/ws"));
        w.app.install_maintenance(KEY).unwrap();
        let config = BackupConfig {
            backoff: std::time::Duration::from_millis(1),
            attempts: 2,
            changes: Some(std::time::Duration::from_secs(30)),
            ..BackupConfig::new(std::time::Duration::from_secs(3600), 5).unwrap()
        };
        w.app.install_backups(config.clone()).unwrap();
        let mut core = Self { w, s3, config, whole: Default::default() };
        core.back_up();
        core
    }

    fn client(&self) -> S3Client {
        S3Client::new(self.s3.config("vps/ws"))
    }

    fn back_up(&mut self) -> BackupInfo {
        self.whole.tick(&self.w.app, &self.config, Instant::now()).unwrap().expect("a whole backup")
    }

    /// The hourly look does not hear of it (`send_changes` tells it), so it makes a whole backup of any new word.
    fn send(&self) -> Sent {
        self.w.app.changes().send(&self.w.app, &self.config).unwrap()
    }

    /// Send, and say which number it got.
    fn sent(&self) -> u32 {
        match self.send() {
            Sent::Pages { number, .. } => number,
            Sent::Nothing => panic!("nothing was sent"),
            Sent::Whole(why) => panic!("a whole backup was asked for: {why}"),
        }
    }

    /// The store answers this many requests with an error.
    fn fail(&self, requests: usize) {
        self.s3.state.lock().unwrap().fail_next = requests;
    }

    fn add(&self, name: &str) {
        self.w.put(Table::Users, json!({ "name": name }));
    }

    fn sql(&self, sql: &str) {
        self.w.app.store.write(|w| Ok(w.conn().execute_batch(sql)?)).unwrap();
    }

    fn objects(&self) -> Vec<String> {
        self.client().list("vps/ws/changes/").unwrap().into_iter().map(|item| item.key).collect()
    }

    fn restored(&self) -> (TempDir, PathBuf, BackupInfo) {
        let dir = test_dir("krnl-changes-restore-");
        let db = dir.path().join("krnl.db");
        // Says why, should it have to do without the changes.
        let log = tracing_subscriber::fmt().with_test_writer().finish();
        let info = tracing::subscriber::with_default(log, || restore_latest(&self.client(), &db, &KEY, false).unwrap());
        (dir, db, info)
    }

    /// The restored database holds the same rows as the running one in every table.
    fn assert_same(&self, db: &Path) {
        let live = rows(self.w.app.store.path());
        let back = rows(db);
        assert_eq!(live.len(), back.len());
        for (table, rows) in &live {
            assert_eq!(rows, &back[table], "{table} differs");
        }
    }
}

fn rows(db: &Path) -> std::collections::BTreeMap<String, Vec<String>> {
    let conn = snapshot::open_keyed(db, &KEY, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let tables: Vec<String> = conn
        .prepare("select name from sqlite_schema where type = 'table' and sql not like 'create virtual%' order by 1")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut all = std::collections::BTreeMap::new();
    for table in tables {
        let mut read = conn.prepare(&format!("select * from \"{table}\"")).unwrap();
        let columns = read.column_count();
        let mut rows: Vec<String> = read
            .query_map([], |row| {
                Ok((0..columns)
                    .map(|at| match row.get_ref(at).unwrap() {
                        ValueRef::Text(text) => format!("{}|", String::from_utf8_lossy(text)),
                        other => format!("{other:?}|"),
                    })
                    .collect::<String>())
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        // `restore` opens a hosted core's database as a local one does here, and that is noted.
        rows.retain(|row| !row.starts_with("hosted_journal_opened_locally|"));
        rows.sort();
        all.insert(table, rows);
    }
    all
}

fn has(db: &Path, name: &str) -> bool {
    rows(db)["users"].iter().any(|row| row.contains(name))
}

#[test]
fn a_restore_brings_back_what_was_written_after_the_whole_backup() {
    let core = Core::new("changes-restore");
    assert!(matches!(core.send(), Sent::Nothing));
    for name in ["Ada", "Grace", "Hedy"] {
        core.add(name);
        core.sent();
        assert!(matches!(core.send(), Sent::Nothing), "{name} was sent twice");
    }
    assert_eq!(core.objects().len(), 3);
    let (_dir, db, info) = core.restored();
    let applied = info.changes.expect("the changes were put on top");
    assert_eq!(applied.count, 3);
    assert!(applied.until_ms / 1000 >= info.created_at);
    assert!(has(&db, "Hedy"));
}

/// Growth, deletion, a file cut short, a log that starts again many times: every table comes back the same.
#[test]
fn every_table_comes_back_the_same_after_heavy_work() {
    let mut core = Core::new("changes-heavy");
    core.sql("create table heavy (id integer primary key, body blob);");
    for round in 0..12 {
        core.sql(&format!(
            "insert into heavy (body) with recursive n(i) as (select 1 union all select i + 1 from n where i < {})
                 select randomblob(50 + i * 37 % 6000) from n;
             update heavy set body = randomblob(300) where id % 7 = {};
             delete from heavy where id % 5 = {};",
            40 + round * 45 % 300,
            round % 7,
            round % 5,
        ));
        core.add(&format!("person {round}"));
        core.sent();
        if round == 5 {
            // A whole backup in between: the changes go on from there.
            core.back_up();
        }
    }
    core.sql("delete from heavy where id % 3 > 0;");
    core.sent();
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 7);
    core.assert_same(&db);
}

/// `vacuum` gives pages back to the disk, so the restored file must get shorter too.
#[test]
fn a_database_that_got_smaller_comes_back_smaller() {
    let core = Core::new("changes-smaller");
    core.sql("create table heavy (id integer primary key, body blob);");
    core.sql("insert into heavy (body) with recursive n(i) as (select 1 union all select i + 1 from n where i < 900) select randomblob(4000) from n;");
    core.sent();
    core.sql("delete from heavy;");
    let pages = |db: &Path| -> u32 {
        let conn = snapshot::open_keyed(db, &KEY, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row("pragma page_count", [], |row| row.get(0)).unwrap()
    };
    let before = pages(core.w.app.store.path());
    core.w
        .app
        .store
        .write(|w| {
            w.conn().execute_batch("commit; vacuum; begin immediate;")?;
            Ok(())
        })
        .unwrap();
    assert!(pages(core.w.app.store.path()) < before / 2);
    core.sent();
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.expect("the changes were put on top").count, 2);
    assert!(pages(&db) <= pages(core.w.app.store.path()) + 8, "{} pages came back", pages(&db));
    core.assert_same(&db);
}

/// Pages added at the end and given back within one write count towards the size.
#[test]
fn pages_added_and_given_back_in_one_write_are_counted() {
    let core = Core::new("changes-unwritten");
    core.sql("create table heavy (id integer primary key, body blob);");
    core.sent();
    for round in 0..3 {
        core.sql(
            "insert into heavy (body) with recursive n(i) as (select 1 union all select i + 1 from n where i < 700)
                 select randomblob(4000) from n;
             delete from heavy;",
        );
        core.add(&format!("person {round}"));
        core.sent();
    }
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.expect("the changes were put on top").count, 4);
    core.assert_same(&db);
}

/// Something written while a whole backup is being made is in the backup, in the first changes after it, or both.
#[test]
fn nothing_written_during_a_whole_backup_is_lost() {
    let mut core = Core::new("changes-during");
    core.add("before");
    core.sent();
    let app = core.w.app.clone();
    crate::backup::tests::BEFORE_COPY.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            app.store
                .write(|w| {
                    w.insert(Table::Users, crate::functions::fields(json!({ "name": "just before the copy" })))?;
                    Ok(())
                })
                .unwrap();
        }));
    });
    core.back_up();
    core.add("after");
    assert_eq!(core.sent(), 1);
    let (_dir, db, _) = core.restored();
    for name in ["before", "just before the copy", "after"] {
        assert!(has(&db, name), "{name} is gone");
    }
    core.assert_same(&db);
}

#[test]
fn a_failed_send_is_made_good_by_the_next() {
    let core = Core::new("changes-failed");
    core.add("Ada");
    core.fail(1000);
    core.w.app.changes().send(&core.w.app, &core.config).err().expect("the store was down");
    core.fail(0);
    core.add("Grace");
    assert_eq!(core.sent(), 1);
    let (_dir, db, _) = core.restored();
    assert!(has(&db, "Ada") && has(&db, "Grace"));
}

#[test]
fn a_whole_backup_that_fails_leaves_the_chain_before_it_going() {
    let mut core = Core::new("changes-whole-failed");
    core.add("Ada");
    assert_eq!(core.sent(), 1);
    core.add("Grace");
    core.fail(1000);
    core.whole.tick(&core.w.app, &core.config, Instant::now()).unwrap_err();
    core.fail(0);
    assert_eq!(core.sent(), 2);
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 2);
    assert!(has(&db, "Grace"));
}

#[test]
fn a_damaged_or_missing_part_stops_the_changes_there_and_the_rest_is_kept() {
    let core = Core::new("changes-damaged");
    for name in ["one", "two", "three"] {
        core.add(name);
        core.sent();
    }
    let second = core.objects()[1].clone();
    let whole = core.client().get_range(&second, 0, core.client().head(&second).unwrap().unwrap() - 1).unwrap();
    let mut damaged = whole.clone();
    let middle = damaged.len() / 2;
    damaged[middle] ^= 1;
    core.client().put(&second, Bytes::from(damaged)).unwrap();
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 1);
    assert!(has(&db, "one") && !has(&db, "two") && !has(&db, "three"));

    core.client().delete(&second).unwrap();
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 1);
    assert!(has(&db, "one") && !has(&db, "three"));

    // The third under the second's name: whole and authentic, but not what belongs there.
    let third = core.objects()[1].clone();
    let bytes = core.client().get_range(&third, 0, core.client().head(&third).unwrap().unwrap() - 1).unwrap();
    core.client().put(&second, Bytes::from(bytes)).unwrap();
    assert_eq!(core.restored().2.changes.unwrap().count, 1);
}

/// A store that does not answer says nothing about the changes. Leaving them out would quietly bring back older work.
#[test]
fn a_store_error_on_the_changes_stops_the_restore() {
    let core = Core::new("changes-unanswered");
    core.add("Ada");
    core.sent();
    let object = core.objects()[0].clone();
    core.s3.state.lock().unwrap().fail_gets_of = Some(object);
    let dir = test_dir("krnl-changes-unanswered-");
    let db = dir.path().join("krnl.db");
    let error = restore_latest(&core.client(), &db, &KEY, false).unwrap_err();
    assert!(format!("{error:#}").contains("nothing was restored"), "{error:#}");
    assert!(!db.exists());
}

#[test]
fn a_chosen_backup_comes_back_as_it_was_unless_the_changes_are_asked_for() {
    let mut core = Core::new("changes-chosen");
    core.add("in the backup");
    let chosen = core.back_up().object;
    core.add("after it");
    core.sent();
    for (changes, count) in [(false, None), (true, Some(1))] {
        let dir = test_dir("krnl-changes-chosen-");
        let db = dir.path().join("krnl.db");
        let options = RestoreOptions { backup: Some(chosen.clone()), changes, ..Default::default() };
        let info = restore(&core.client(), &db, &KEY, &options).unwrap();
        assert_eq!(info.changes.map(|applied| applied.count), count);
        assert!(has(&db, "in the backup"));
        assert_eq!(has(&db, "after it"), changes);
    }
}

#[test]
fn a_write_from_elsewhere_asks_for_a_whole_backup() {
    let mut core = Core::new("changes-elsewhere");
    core.add("Ada");
    core.sent();
    let other = snapshot::open_keyed(core.w.app.store.path(), &KEY, snapshot::read_write()).unwrap();
    other.execute_batch("create table elsewhere (id integer);").unwrap();
    assert!(matches!(core.send(), Sent::Whole(_)));
    assert!(matches!(core.send(), Sent::Whole(_)), "it is asked for until it is made");
    core.back_up();
    core.add("Grace");
    assert_eq!(core.sent(), 1);
    let (_dir, db, _) = core.restored();
    core.assert_same(&db);
}

/// A device that is connected to the core, and its runner. It calls every few minutes, and has nothing to do.
struct Device {
    api: crate::functions::agent_api::tests::World,
    key: String,
}

const DEVICE_AGENT: &str = "codex@lab";

impl Device {
    /// `core` keeps its journal as a hosted one does, and has a whole backup that knows the device.
    fn connect(core: &mut Core) -> Self {
        Arc::get_mut(&mut core.w.app).unwrap().store.stop_recording_legacy_ops().unwrap();
        let made = core.w.ok(&core.w.owner, "keys:create", json!({ "workspaceId": core.w.ws, "label": "lab" }));
        let key = crate::functions::agent_api::tests::sha256(made["key"].as_str().unwrap());
        let device =
            Self { api: crate::functions::agent_api::tests::World { app: core.w.app.clone(), _dir: None }, key };
        device.call();
        core.back_up();
        device
    }

    fn call(&self) {
        let args =
            json!({ "device": "lab", "agents": [DEVICE_AGENT], "sealed": true, "levels": true, "authorize": true });
        let reply = self.api.dispatch(&self.key, DEVICE_AGENT, "runner_poll", args);
        assert!(matches!(reply, crate::functions::agent_dispatch::Reply::Result(_)));
    }

    /// Call once more, as if long after the last time.
    fn calls_later(&self) {
        let status = self.api.first(Table::AgentStatus, &[]).unwrap()["_id"].as_str().unwrap().to_owned();
        let key = self.api.id_of(Table::ApiKeys, &[("tokenHash", json!(self.key))]);
        let long_ago = |w: &krnl_store::Write| {
            w.note_seen(Table::AgentStatus, &status, &["lastSeen"], &json!(1))?;
            w.note_seen(Table::ApiKeys, &key, &["lastUsedAt"], &json!(1))
        };
        self.api.app.store.write(long_ago).unwrap();
        self.call();
        assert!(self.api.first(Table::AgentStatus, &[]).unwrap()["lastSeen"].as_f64().unwrap() > 1.0);
        assert!(self.api.first(Table::ApiKeys, &[]).unwrap()["lastUsedAt"].as_f64().unwrap() > 1.0);
    }
}

#[test]
fn a_connected_device_with_nothing_to_do_makes_no_whole_backup() {
    let mut core = Core::new("changes-idle-device");
    let device = Device::connect(&mut core);
    let start = Instant::now();
    let hour = core.config.interval;
    let app = core.w.app.clone();
    for n in 1..=3 {
        device.calls_later();
        assert_eq!(core.sent(), n, "when it was last seen is still sent");
        app.backed_up_at.store(0, Ordering::Relaxed);
        assert!(core.whole.tick(&app, &core.config, start + hour * n).unwrap().is_none());
        assert!(app.backed_up_at.load(Ordering::Relaxed) > 0);
    }
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 3);
    core.assert_same(&db);

    // One word from a person, among the calls, and the next look makes a copy.
    device.calls_later();
    core.add("Ada");
    device.calls_later();
    let made = core.whole.tick(&app, &core.config, start + hour * 4).unwrap().expect("a whole backup");
    assert!(core.whole.tick(&app, &core.config, start + hour * 5).unwrap().is_none());
    // So does a day of nothing but calls, before the copy is older than that.
    device.calls_later();
    assert!(core.whole.tick(&app, &core.config, start + hour * 27).unwrap().is_none());
    let last = start + hour * 27 + std::time::Duration::from_secs(1);
    assert!(core.whole.tick(&app, &core.config, last).unwrap().is_some_and(|next| next != made));
}

#[test]
fn a_restore_never_rests_on_too_many_changes() {
    let mut core = Core::new("changes-idle-device-chain");
    let device = Device::connect(&mut core);
    let (app, now) = (core.w.app.clone(), Instant::now());
    app.changes().chain.as_mut().unwrap().next = LONGEST;
    device.calls_later();
    assert!(core.whole.tick(&app, &core.config, now).unwrap().is_none());
    assert_eq!(core.sent(), LONGEST);
    assert!(core.whole.tick(&app, &core.config, now).unwrap().is_some());
    device.calls_later();
    assert_eq!(core.sent(), 1);
}

/// What people write is sent every half minute. A whole backup of it all every hour would be most of what a small
/// workspace's processor does.
#[test]
fn a_whole_backup_stands_for_some_hours_while_what_is_written_gets_through() {
    let mut core = Core::new("changes-stand");
    let (app, start, hour) = (core.w.app.clone(), Instant::now(), core.config.interval);
    let wrote = |core: &Core, name: &str| {
        core.add(name);
        assert!(matches!(crate::scheduler::send_changes(&app, &core.config, false).unwrap(), Sent::Pages { .. }));
    };
    for n in 1..=5 {
        wrote(&core, &format!("person {n}"));
        app.backed_up_at.store(0, Ordering::Relaxed);
        assert!(core.whole.tick(&app, &core.config, start + hour * n).unwrap().is_none(), "hour {n}");
        assert!(app.backed_up_at.load(Ordering::Relaxed) > 0);
    }
    let (_dir, db, info) = core.restored();
    assert_eq!(info.changes.unwrap().count, 5);
    core.assert_same(&db);
    let sixth = core.whole.tick(&app, &core.config, start + hour * 6).unwrap().expect("four a day");

    // It is young again, and stands only while the changes are few, small and getting through.
    wrote(&core, "Ada");
    let next = start + hour * 7;
    assert!(core.whole.tick(&app, &core.config, next).unwrap().is_none());
    let mut spoilt = |what: &str, spoil: &dyn Fn(&mut Chain)| {
        spoil(app.changes().chain.as_mut().unwrap());
        assert!(core.whole.tick(&app, &core.config, next).unwrap().is_some(), "{what}");
        wrote(&core, what);
        assert!(core.whole.tick(&app, &core.config, next).unwrap().is_none(), "after {what}");
    };
    spoilt("many", &|chain| chain.next = LONGEST + 1);
    spoilt("large", &|chain| chain.bytes = chain.whole_bytes / LIGHT + 1);
    spoilt("late", &|_| {
        app.changes_sent_at.fetch_sub(UNSENT.as_secs() as i64 + 1, Ordering::Relaxed);
    });
    // Who stops the machine still gets one that holds everything by itself.
    let whole = core.whole.current(&app, &core.config, next).unwrap();
    assert_ne!(whole.object, sixth.object);
    let (_dir, db, info) = core.restored();
    assert!(info.changes.is_none());
    core.assert_same(&db);
}

#[test]
fn a_backup_for_sleep_holds_even_when_a_device_was_last_seen() {
    let mut core = Core::new("changes-idle-device-sleep");
    let device = Device::connect(&mut core);
    let hourly = core.whole.newest.clone().unwrap();
    device.calls_later();
    let copy = core.whole.current(&core.w.app, &core.config, Instant::now()).unwrap();
    assert_ne!(copy, hourly);
    let dir = test_dir("krnl-changes-sleep-");
    let db = dir.path().join("krnl.db");
    let alone = RestoreOptions { backup: Some(copy.object.clone()), ..Default::default() };
    assert!(restore(&core.client(), &db, &KEY, &alone).unwrap().changes.is_none());
    core.assert_same(&db);
    assert_eq!(
        core.whole.current(&core.w.app, &core.config, Instant::now()).unwrap(),
        copy,
        "nothing was written since"
    );
}

#[test]
fn a_new_start_makes_a_whole_backup_first_and_only_when_allowed() {
    let core = Core::new("changes-start");
    *core.w.app.changes() = Changes::default();
    core.add("Ada");
    let backups = || crate::backup::verified(&core.client()).unwrap().len();
    let before = backups();
    assert!(matches!(crate::scheduler::send_changes(&core.w.app, &core.config, false).unwrap(), Sent::Whole(_)));
    assert_eq!(backups(), before);
    assert_eq!(core.w.app.changes_sent_at.load(std::sync::atomic::Ordering::Relaxed), 0);
    crate::scheduler::send_changes(&core.w.app, &core.config, true).unwrap();
    assert_eq!(backups(), before + 1);
    core.add("Grace");
    assert!(matches!(crate::scheduler::send_changes(&core.w.app, &core.config, true).unwrap(), Sent::Pages { .. }));
    assert!(core.w.app.changes_sent_at.load(std::sync::atomic::Ordering::Relaxed) > 0);
}

#[test]
fn only_the_newest_whole_backups_keep_their_changes() {
    let mut core = Core::new("changes-prune");
    for round in 0..6 {
        core.add(&format!("person {round}"));
        core.sent();
        core.add(&format!("other {round}"));
        core.back_up();
    }
    let kept: std::collections::BTreeSet<String> =
        core.objects().iter().map(|key| key.rsplit_once('/').unwrap().0.to_owned()).collect();
    // The newest has none yet, so the two before it are left.
    assert_eq!(kept.len(), KEPT - 1, "{kept:?}");
    let (_dir, db, _) = core.restored();
    core.assert_same(&db);
}

/// A core about to be updated.
impl Core {
    fn prepare(&self) -> BackupInfo {
        prepare_final(&self.w.app, Instant::now()).unwrap().expect("the copy for the update")
    }

    /// The final backup, behind the fence.
    fn finish(&self) -> FirstBackup {
        self.w.app.set_read_only(true).unwrap();
        final_after_prepared(&self.w.app, jiff::Timestamp::now()).unwrap()
    }

    fn wholes(&self) -> usize {
        crate::backup::verified(&self.client()).unwrap().len()
    }

    /// The updated core starts: it knows nothing of the chain, and people write again.
    fn updated(&mut self) {
        self.w.app.set_read_only(false).unwrap();
        *self.w.app.changes() = Changes::default();
        self.whole = Default::default();
    }

    fn named(&self, reference: &str) -> Result<(TempDir, PathBuf, BackupInfo)> {
        let dir = test_dir("krnl-changes-named-");
        let db = dir.path().join("krnl.db");
        let options = RestoreOptions { backup: Some(reference.to_owned()), ..Default::default() };
        let info = restore(&self.client(), &db, &KEY, &options)?;
        Ok((dir, db, info))
    }
}

/// The way back when an update goes wrong. However much the updated core writes and backs up, the database from
/// right before the update comes back, for as long as the whole copy under it is kept.
#[test]
fn the_state_before_an_update_comes_back_after_many_newer_backups() {
    let mut core = Core::new("changes-update");
    core.add("before the copy");
    let whole = core.prepare();
    core.add("while the copy was made");
    core.sent();
    core.add("right before the fence");
    let wholes = core.wholes();
    let done = core.finish();
    assert_eq!(core.wholes(), wholes, "no whole copy is made behind the fence");
    assert_eq!(whole_under(&core.client(), &done.reference), Some(whole.object.clone()));
    let before = rows(core.w.app.store.path());

    core.updated();
    for round in 0..KEPT + 1 {
        core.add(&format!("after the update {round}"));
        core.back_up();
        core.add(&format!("and more {round}"));
        core.sent();
    }
    let info = verified_info(&core.client(), Some(&done.reference)).unwrap();
    assert_eq!((&info.object, info.created_at, info.bytes), (&done.reference, done.created_at, whole.bytes));
    assert_eq!(info.changes.unwrap().count, 2);
    let (_dir, db, info) = core.named(&done.reference).unwrap();
    assert_eq!((info.object, info.changes.unwrap().count), (whole.object.clone(), 2));
    assert_eq!(rows(&db), before);
    // The whole copy's own name still means that copy alone, and the newest state is still the newest.
    let (_dir, db, info) = core.named(&whole.object).unwrap();
    assert!(info.changes.is_none() && has(&db, "before the copy") && !has(&db, "right before the fence"));
    core.assert_same(&core.restored().1);

    // The changes go when the whole copy under them does.
    let folder = done.reference.rsplit_once('/').unwrap().0.to_owned();
    let kept = |core: &Core| core.objects().iter().filter(|key| key.starts_with(&folder)).count();
    assert_eq!(kept(&core), 3, "two changes and their receipt");
    for round in 0..core.config.retain {
        core.add(&format!("much later {round}"));
        core.back_up();
    }
    assert!(!crate::backup::verified(&core.client()).unwrap().contains(&whole.object));
    assert_eq!(kept(&core), 0);
    core.named(&done.reference).unwrap_err();
}

#[test]
fn nothing_is_added_to_a_state_that_a_receipt_names() {
    let core = Core::new("changes-update-closed");
    core.prepare();
    core.add("before the fence");
    let done = core.finish();
    let objects = core.objects();
    // The update did not happen, and the same core goes on.
    core.w.app.set_read_only(false).unwrap();
    core.add("after it");
    assert!(matches!(core.send(), Sent::Whole(_)));
    assert_eq!(core.objects(), objects);
    assert!(!has(&core.named(&done.reference).unwrap().1, "after it"));
}

#[test]
fn a_workspace_nobody_wrote_to_needs_only_the_copy_that_was_prepared() {
    let core = Core::new("changes-update-quiet");
    let whole = core.prepare();
    let done = core.finish();
    assert_eq!(done.reference, whole.object);
    assert!(done.created_at >= whole.created_at);
    assert!(core.objects().is_empty());
}

/// Whatever keeps the changes from standing for the database, a whole copy is made behind the fence as before.
#[test]
fn an_update_falls_back_to_a_whole_copy() {
    type Break = fn(&mut Core);
    let cases: [(&str, Break); 7] = [
        ("nothing-prepared", |core| *core.w.app.changes() = Changes::default()),
        ("a-write-from-elsewhere", |core| {
            let other = snapshot::open_keyed(core.w.app.store.path(), &KEY, snapshot::read_write()).unwrap();
            other.execute_batch("create table elsewhere (id integer);").unwrap();
        }),
        ("a-newer-whole-copy", |core| {
            let app = core.w.app.clone();
            app.changes().whole_begins(&app).unwrap();
            let made = crate::backup::backup_once(&app, &core.config).unwrap();
            app.changes().whole_ends(&app, Some(&made)).unwrap();
        }),
        ("missing-changes", |core| core.client().delete(&core.objects()[0]).unwrap()),
        ("damaged-changes", |core| {
            let object = core.objects()[0].clone();
            core.s3.state.lock().unwrap().objects.get_mut(&object).unwrap()[100] ^= 1;
        }),
        ("a-store-that-does-not-answer", |core| {
            let object = core.objects()[0].clone();
            core.s3.state.lock().unwrap().fail_gets_of = Some(object);
        }),
        ("the-copy-is-gone", |core| {
            let whole = whole_under(&core.client(), &core.objects()[0]).unwrap();
            core.client().delete(&whole).unwrap();
        }),
    ];
    for (name, break_it) in cases {
        let mut core = Core::new(&format!("changes-update-{name}"));
        core.prepare();
        core.add("while the copy was made");
        core.sent();
        core.add("right before the fence");
        break_it(&mut core);
        let done = core.finish();
        assert!(whole_under(&core.client(), &done.reference).is_none(), "{name}: {}", done.reference);
        let (_dir, db, info) = core.named(&done.reference).unwrap();
        assert!(info.changes.is_none(), "{name}");
        core.assert_same(&db);
        assert!(!core.objects().iter().any(|key| key.ends_with(MARKER)), "{name} left a receipt");
    }
}

/// Older work must never come back without a word. Whoever wants the copy alone can name it.
#[test]
fn a_named_state_comes_back_whole_or_not_at_all() {
    let core = Core::new("changes-update-damaged");
    let whole = core.prepare();
    core.add("Ada");
    core.sent();
    core.add("Grace");
    let done = core.finish();
    let object = core.objects()[0].clone();
    core.s3.state.lock().unwrap().objects.get_mut(&object).unwrap()[100] ^= 1;
    let error = format!("{:#}", core.named(&done.reference).unwrap_err());
    assert!(error.contains("not all changes up to"), "{error}");
    assert!(core.named(&whole.object).unwrap().2.changes.is_none());

    core.client().delete(&format!("{}{MARKER}", done.reference)).unwrap();
    verified_info(&core.client(), Some(&done.reference)).unwrap_err();
    for other in ["vps/ws/changes/x/000001.krnl-pages.zenc", &done.reference.replace("vps/ws/", "vps/other/")] {
        core.named(other).unwrap_err();
    }
}

/// The hourly backup would take the chain from an update that is about to finish it, and make people wait for a whole
/// copy after all. An update that never comes holds it off for a quarter of an hour.
#[test]
fn the_hourly_backup_leaves_the_changes_to_an_update_that_is_due() {
    let mut core = Core::new("changes-update-hourly");
    let start = Instant::now();
    prepare_final(&core.w.app, start).unwrap().unwrap();
    core.add("Ada");
    let app = core.w.app.clone();
    let mut tick = |minutes: u64| {
        let now = start + std::time::Duration::from_secs(minutes * 60);
        core.whole.tick(&app, &core.config, now).unwrap()
    };
    assert!(tick(14).is_none());
    assert!(tick(15).is_some());
}

#[test]
fn a_file_uploaded_after_the_copy_is_checked_behind_the_fence_and_kept_afterwards() {
    use crate::storage::{self, OffloadState};
    let mut core = Core::new("changes-update-files");
    core.w.app.set_blob_delete_grace(std::time::Duration::ZERO);
    let upload = |core: &Core, bytes: &[u8]| {
        let id = attached(&core.w, bytes).0;
        assert_eq!(storage::offload_pass(&core.w.app, &mut OffloadState::default()).unwrap().uploaded, 1);
        id
    };
    let old = upload(&core, b"in the copy");
    core.prepare();
    let new = upload(&core, b"after the copy");
    let heads = || {
        let log = core.s3.log();
        let count = |id: &str| log.iter().filter(|line| line.starts_with("HEAD ") && line.contains(id)).count();
        (count(&old), count(&new))
    };
    let before = heads();
    let done = core.finish();
    let after = heads();
    assert_eq!((after.0 - before.0, after.1 - before.1), (0, 1), "only the file the copy did not name is checked");

    // The updated core deletes both files. The state before it still names them.
    core.updated();
    for id in [&old, &new] {
        core.w.app.store.write(|w| storage::delete(w, id)).unwrap();
    }
    for round in 0..KEPT + 1 {
        core.add(&format!("after the update {round}"));
        core.back_up();
    }
    assert_eq!(storage::offload_pass(&core.w.app, &mut OffloadState::default()).unwrap().deleted, 0);
    core.named(&done.reference).unwrap();
}

#[test]
fn a_file_that_is_missing_stops_the_final_backup() {
    use crate::storage::{self, OffloadState};
    let core = Core::new("changes-update-lost-file");
    core.prepare();
    let id = attached(&core.w, b"after the copy").0;
    storage::offload_pass(&core.w.app, &mut OffloadState::default()).unwrap();
    let object = core.s3.keys().into_iter().find(|key| key.contains(&id)).unwrap();
    core.client().delete(&object).unwrap();
    core.w.app.set_read_only(true).unwrap();
    assert!(final_after_prepared(&core.w.app, jiff::Timestamp::now()).is_err());
}

/// Nothing of what people wrote can be read from what is sent.
#[test]
fn what_is_sent_is_encrypted() {
    let core = Core::new("changes-secret");
    core.add("a name nobody else may read");
    core.sent();
    let object = &core.objects()[0];
    let bytes = core.client().get_range(object, 0, core.client().head(object).unwrap().unwrap() - 1).unwrap();
    let text = String::from_utf8_lossy(&bytes);
    assert!(!text.contains("nobody else") && !text.contains("SQLite"));
}

#[test]
fn a_head_reads_back_and_refuses_nonsense() {
    let head = Head { number: 3, page_size: 4096, page_count: 90, changed: 7, at_ms: 5, previous: [9; 32] };
    assert_eq!(Head::read(&head.bytes()).unwrap(), head);
    for bad in [
        Head { page_size: 4000, ..head },
        Head { page_size: 0, ..head },
        Head { page_count: 0, ..head },
        Head { changed: 0, ..head },
        Head { changed: 91, ..head },
    ] {
        Head::read(&bad.bytes()).unwrap_err();
    }
    Head::read(&head.bytes()[..60]).unwrap_err();
}
