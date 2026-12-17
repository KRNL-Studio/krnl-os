//! Moves a workspace exported from os.krnl.studio (`krnl/tools/export`) into a KRNL OS database.
//!
//!   krnl-import [--hosted-move] --db PATH (--keychain PROFILE | --key-hex HEX | --key-env NAME) --as EMAIL FILE
//!
//! `--key-env NAME` reads the 64 hex digits from the environment variable NAME, so the key is not in the
//! process list (the cutover runs it so, krnl/tools/cutover/cutover.sh).
//! `--as` is the email of the person the database belongs to, one of the workspace's members. The
//! desktop app does the same at launch with `--import FILE --as EMAIL`. A database is open in one
//! process at a time, so quit the app first.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};

const USAGE: &str =
    "usage: krnl-import [--hosted-move] --db PATH (--keychain PROFILE | --key-hex HEX | --key-env NAME) --as EMAIL FILE";

fn main() -> Result<()> {
    let (db, source, email, file, hosted_move) = parse(std::env::args().skip(1), |name| std::env::var(name).ok())?;
    let report = import_file(&db, &source, &file, &email, hosted_move)?;
    if hosted_move {
        println!("form links carried: {}", report.form_links);
    }
    print!("{report}");
    Ok(())
}

/// The command line: the database, where its key comes from, the owner's email and the export file.
fn parse(
    mut args: impl Iterator<Item = String>,
    env: impl Fn(&str) -> Option<String>,
) -> Result<(PathBuf, KeySource, String, PathBuf, bool)> {
    let mut hosted_move = false;
    let (mut db, mut source, mut email, mut file) = (None, None, None, None);
    while let Some(arg) = args.next() {
        let mut value = || args.next().with_context(|| format!("{arg} needs a value\n{USAGE}"));
        match arg.as_str() {
            "--hosted-move" => hosted_move = true,
            "--db" => db = Some(PathBuf::from(value()?)),
            "--keychain" => source = Some(KeySource::Keychain { profile: value()? }),
            "--key-hex" => source = Some(KeySource::Hex(value()?)),
            "--key-env" => {
                let name = value()?;
                let hex = env(&name)
                    .filter(|v| !v.is_empty())
                    .with_context(|| format!("--key-env {name}: that variable is not set"))?;
                source = Some(KeySource::Hex(hex));
            }
            "--as" => email = Some(value()?),
            _ if arg.starts_with("--") => bail!("unknown option {arg}\n{USAGE}"),
            _ if file.is_none() => file = Some(PathBuf::from(arg)),
            _ => bail!("one export file at a time\n{USAGE}"),
        }
    }
    let (Some(db), Some(source), Some(email), Some(file)) = (db, source, email, file) else { bail!(USAGE) };
    Ok((db, source, email, file, hosted_move))
}

fn import_file(
    db: &Path,
    source: &KeySource,
    file: &Path,
    email: &str,
    hosted_move: bool,
) -> Result<krnl_import::Report> {
    // As the desktop opens it: the real path for the lock, the key and the store.
    let lock = DbLock::take(db)?;
    lock.check_interrupted()?;
    let db = lock.path().to_owned();
    let key = krnl_keys::database_key_for(source, &db)?;
    let store = Store::open_locked(lock, &db, &key).with_context(|| format!("opening {}", db.display()))?;
    if hosted_move {
        krnl_import::import_hosted_move(&store, file, email)
    } else {
        krnl_import::import(&store, file, email)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::test_dir;

    #[test]
    fn the_key_can_come_from_a_named_variable_and_not_the_command_line() {
        let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>().into_iter();
        let env = |name: &str| (name == "THE_KEY").then(|| "ab".repeat(32));
        let (db, source, email, file, _) =
            parse(args(&["--db", "a.db", "--key-env", "THE_KEY", "--as", "me@example.test", "x.jsonl.gz"]), env)
                .unwrap();
        assert_eq!(
            (db, email, file),
            (PathBuf::from("a.db"), "me@example.test".to_owned(), PathBuf::from("x.jsonl.gz"))
        );
        assert!(matches!(source, KeySource::Hex(hex) if hex == "ab".repeat(32)));
        let missing =
            parse(args(&["--db", "a.db", "--key-env", "NOT_SET", "--as", "me@example.test", "x.jsonl.gz"]), env)
                .err()
                .unwrap();
        assert!(missing.to_string().contains("--key-env NOT_SET: that variable is not set"), "{missing:#}");
    }

    #[test]
    fn import_refuses_an_interrupted_replacement_before_opening_sqlite() {
        let dir = test_dir("krnl-jsonl-interrupted-");
        let db = dir.path().join("workspace.db");
        let key = [1; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = std::fs::read(&db).unwrap();
        std::fs::write(krnl_store::import_sentinel(&db), b"{}").unwrap();
        let source = KeySource::Hex("01".repeat(32));
        let error =
            import_file(&db, &source, &dir.path().join("missing.jsonl"), "test@example.test", false).err().unwrap();
        assert!(error.to_string().contains("was interrupted"), "{error:#}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
    }
}
