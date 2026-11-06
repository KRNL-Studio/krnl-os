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
    // As the desktop opens it: the real path for the lock, the key and the store.
    let db = krnl_keys::real_path(&db)?;
    let lock = DbLock::take(&db)?;
    let key = krnl_keys::database_key_for(&source, &db)?;
    let store = Store::open_locked(lock, &db, &key).with_context(|| format!("opening {}", db.display()))?;
    let report = krnl_import::import(&store, Path::new(&file), &email)?;
    print!("{report}");
    Ok(())
}
