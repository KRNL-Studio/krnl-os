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
use crate::backup::{restore, restore_latest, RestoreOptions, ScheduledBackups};
use crate::functions::world::World;
use crate::storage_s3::tests::{mock_s3, MockS3};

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
