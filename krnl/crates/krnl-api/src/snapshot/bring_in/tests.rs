use krnl_store::test_support::test_dir;

use super::*;
use crate::storage_s3::tests::mock_s3;

const OLD: [u8; 32] = [4; 32];
const NEW: [u8; 32] = [5; 32];

/// A workspace bound to `id`, as staging leaves it, with this much in it.
fn bound_store(db: &Path, id: Uuid, mib: u32) -> Store {
    let store = Store::open_for_serving(DbLock::take(db).unwrap(), db, &NEW, true).unwrap();
    store
        .write(|w| {
            w.conn().execute_batch(&format!(
                "create table bulk (n integer primary key, bytes blob);
                 with recursive each(n) as (select 1 union all select n + 1 from each where n < {mib})
                 insert into bulk select n, zeroblob(1048576) from each;"
            ))?;
            use crate::hosted::provisioning::{SEED, WORKSPACE_ROW};
            for (key, value) in [
                ("cloud_workspace_id", id.to_string()),
                (WORKSPACE_ROW, "moved".into()),
                (SEED, Uuid::nil().to_string()),
            ] {
                w.conn().execute("insert into meta(key, value) values (?1, ?2)", [key, &value])?;
            }
            Ok(())
        })
        .unwrap();
    store
}

/// A backup is written under the new key as it is restored. The old key opens nothing here.
#[test]
fn a_backup_from_another_workspace_is_restored_under_the_new_key_only() {
    let dir = test_dir("krnl-bring-in-key-");
    let source = dir.path().join("source.db");
    drop(Store::open(&source, &OLD).unwrap());
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("vps/ws"));
    let info = backup::migration_backup(&source, &OLD, &client).unwrap();
    let db = dir.path().join("stage.db");
    assert!(from_backup(&db, &client, &info.object, &info.sha256, &NEW, &OLD).is_err());
    assert!(!db.exists());
    drop(from_backup(&db, &client, &info.object, &info.sha256, &OLD, &NEW).unwrap());
    assert!(krnl_store::open_encrypted_connection(&db, &NEW).is_ok());
    assert!(krnl_store::open_encrypted_connection(&db, &OLD).is_err());
}

/// The control machine has 1 GB for everything on it. The peak is the whole process's, so this runs in a
/// process of its own.
#[cfg(target_os = "linux")]
#[test]
fn publishing_never_holds_the_workspace_in_memory() {
    const ALONE: &str = "KRNL_TEST_PUBLISH_MEMORY";
    const MIB: u32 = 64;
    if std::env::var_os(ALONE).is_none() {
        let name = std::thread::current().name().unwrap().to_owned();
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env(ALONE, "1")
            .output()
            .unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        return;
    }
    let dir = test_dir("krnl-bring-in-memory-");
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("vps/ws"));
    let id = Uuid::new_v4();
    let prepared = prepare(bound_store(&dir.path().join("stage.db"), id, MIB)).unwrap();
    let mib = |field: &str| {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let line = status.lines().find_map(|line| line.strip_prefix(field)).unwrap();
        line.trim().trim_end_matches(" kB").parse::<u32>().unwrap() / 1024
    };
    // Start the peak again from what is in use now.
    std::fs::write("/proc/self/clear_refs", "5").unwrap();
    let before = mib("VmRSS:");
    publish(prepared, &NEW, &client, &dir.path().join("verify.db"), id).unwrap();
    let held = mib("VmHWM:") - before;
    assert!(held < MIB, "publishing {MIB} MiB held {held} MiB");
}
