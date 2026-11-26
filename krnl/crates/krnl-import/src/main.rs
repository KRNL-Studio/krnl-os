//! Moves a workspace exported from os.krnl.studio (`krnl/tools/export`) into a KRNL OS database.
//!
//!   krnl-import --db PATH (--keychain PROFILE | --key-hex HEX) --as EMAIL FILE
//!
//! `--as` is the email of the person the database belongs to, one of the workspace's members. The
//! desktop app does the same at launch with `--import FILE --as EMAIL`. A database is open in one
//! process at a time, so quit the app first.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};

const USAGE: &str = "usage: krnl-import --db PATH (--keychain PROFILE | --key-hex HEX) --as EMAIL FILE";

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let (mut db, mut source, mut email, mut file) = (None, None, None, None);
    while let Some(arg) = args.next() {
        let mut value = || args.next().with_context(|| format!("{arg} needs a value\n{USAGE}"));
        match arg.as_str() {
            "--db" => db = Some(PathBuf::from(value()?)),
            "--keychain" => source = Some(KeySource::Keychain { profile: value()? }),
            "--key-hex" => source = Some(KeySource::Hex(value()?)),
            "--as" => email = Some(value()?),
            _ if arg.starts_with("--") => bail!("unknown option {arg}\n{USAGE}"),
            _ if file.is_none() => file = Some(PathBuf::from(arg)),
            _ => bail!("one export file at a time\n{USAGE}"),
        }
    }
    let (Some(db), Some(source), Some(email), Some(file)) = (db, source, email, file) else { bail!(USAGE) };
    let report = import_file(&db, &source, &file, &email)?;
    print!("{report}");
    Ok(())
}

fn import_file(db: &Path, source: &KeySource, file: &Path, email: &str) -> Result<krnl_import::Report> {
    // As the desktop opens it: the real path for the lock, the key and the store.
    let lock = DbLock::take(db)?;
    lock.check_interrupted()?;
    let db = lock.path().to_owned();
    let key = krnl_keys::database_key_for(source, &db)?;
    let store = Store::open_locked(lock, &db, &key).with_context(|| format!("opening {}", db.display()))?;
    krnl_import::import(&store, file, email)
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::test_dir;

    #[test]
    fn import_refuses_an_interrupted_replacement_before_opening_sqlite() {
        let dir = test_dir("krnl-jsonl-interrupted-");
        let db = dir.path().join("workspace.db");
        let key = [1; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = std::fs::read(&db).unwrap();
        std::fs::write(krnl_store::import_sentinel(&db), b"{}").unwrap();
        let source = KeySource::Hex("01".repeat(32));
        let error = import_file(&db, &source, &dir.path().join("missing.jsonl"), "test@example.test").err().unwrap();
        assert!(error.to_string().contains("was interrupted"), "{error:#}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
    }
}
