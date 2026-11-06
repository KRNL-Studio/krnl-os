//! The keys a device holds. For now, the key that opens the local database. It is 32 random bytes
//! made on first launch and kept only in the OS keychain: the macOS Keychain, the Windows Credential
//! Manager, or the Secret Service (GNOME Keyring, KWallet) on Linux. It never touches the disk in the
//! clear, and nothing in KRNL OS's servers ever sees it.
//!
//! A Linux machine with no Secret Service at all (no session bus, or nothing on it that provides
//! one: a headless box, a desktop without GNOME Keyring or KWallet) keeps a new database's key as a
//! systemd credential beside the database instead (`systemd_creds`): encrypted by systemd with the
//! machine's own key, in its TPM when it has one, and bound to this user, so another user, or a copy
//! of the file on another machine, can't open it. That needs systemd 256 or newer. A Secret Service
//! that is there but locked, refusing, slow or broken is an error, never a reason to use the fallback.
//! The credential belongs to its one database, and is read before the keychain, since that key has
//! opened that database from the start.
//!
//! Later (the KOB-18 design) the keychain also holds the device key that unwraps the user key, and
//! the database key is derived under it, so a new device is enrolled once rather than per database.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, ensure, Context, Result};
use rand::RngCore;

#[cfg(target_os = "linux")]
mod systemd_creds;

const SERVICE: &str = "KRNL OS";

/// Where the database key comes from.
pub enum KeySource {
    /// The OS keychain, under this profile name (one key per local profile).
    Keychain { profile: String },
    /// A key given as 64 hex digits, for tests and headless machines with no keychain.
    Hex(String),
}

/// The key of the database at `database`, made and kept when the database is new
/// (`database_is_new`). On Linux with no Secret Service, a new database's key is kept beside it as a
/// systemd credential, and a key kept there is the one used. Call it while holding the database's
/// lock, so two launches never both make a key.
pub fn database_key_for(source: &KeySource, database: &Path) -> Result<[u8; 32]> {
    // SQLite opens the file a link points at, and keeps its logs beside that file: so do the checks
    // and the credential.
    let database = real_path(database)?;
    let is_new = database_is_new(&database)?;
    match source {
        KeySource::Hex(hex) => decode(hex),
        KeySource::Keychain { profile } => {
            let keychain = OsKeychain::new(profile)?;
            #[cfg(target_os = "linux")]
            let credential = systemd_creds::Credential::beside(&database, profile)?;
            #[cfg(target_os = "linux")]
            let fallback = Some(&credential as &dyn Store);
            #[cfg(not(target_os = "linux"))]
            let fallback = None;
            key_from(&keychain, fallback, is_new)
        }
    }
}

/// The key from the keychain alone. With `may_create` false (the database already has data), a
/// missing key is an error: a new key could never open that file. `krnl-serve` still calls this; the
/// desktop app calls `database_key_for`, which also decides `may_create` from the files themselves.
pub fn database_key(source: &KeySource, may_create: bool) -> Result<[u8; 32]> {
    match source {
        KeySource::Hex(hex) => decode(hex),
        KeySource::Keychain { profile } => key_from(&OsKeychain::new(profile)?, None, may_create),
    }
}

/// Whether the database at `path` holds nothing yet, so a new key may be made for it: it and its
/// logs (`-wal`, `-journal`) are missing or empty. A main file that is empty while a log holds pages
/// (after a partial restore, say) is refused, whatever key there is: SQLite deletes either log when it
/// opens an empty file, and the pages with it.
pub fn database_is_new(path: &Path) -> Result<bool> {
    let size = |suffix: &str| -> Result<u64> {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        let file = PathBuf::from(name);
        match file.metadata() {
            Ok(m) => Ok(m.len()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(anyhow!(e).context(format!("looking at {}", file.display()))),
        }
    };
    let main = size("")?;
    for (suffix, log) in [("-wal", "write-ahead log"), ("-journal", "rollback journal")] {
        let held = size(suffix)?;
        ensure!(
            main > 0 || held == 0,
            "{} is empty, but its {log} holds {held} bytes. SQLite would delete that log on opening the \
             empty file, so KRNL OS won't open it: put the database and its log back together.",
            path.display()
        );
    }
    Ok(main == 0)
}

/// The database's real path, as SQLite opens it: every link resolved. A database not made yet is its
/// folder's real path and its name. Take the database's lock on this path too, so two names for one
/// file share one lock.
pub fn real_path(path: &Path) -> Result<PathBuf> {
    match std::fs::canonicalize(path) {
        Ok(real) => Ok(real),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ensure!(path.symlink_metadata().is_err(), "{} is a link to nothing", path.display());
            let name = path.file_name().with_context(|| format!("{} names no file", path.display()))?;
            let folder = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
            let folder = std::fs::canonicalize(folder).with_context(|| format!("finding {}", folder.display()))?;
            Ok(folder.join(name))
        }
        Err(e) => Err(anyhow!(e).context(format!("finding {}", path.display()))),
    }
}

/// Why a store gave no key.
enum Fault {
    /// The store isn't there at all (no Secret Service on the bus): the fallback may stand in.
    Unreachable(anyhow::Error),
    /// Anything else (locked, refused, slow, broken): an error, never a reason to make a key elsewhere.
    Failed(anyhow::Error),
}

/// Somewhere a key is kept: the OS keychain, or the Linux fallback.
trait Store {
    /// The key it holds, or `None` when it holds none.
    fn get(&self) -> Result<Option<String>, Fault>;
    /// Keep a new key, durably, before the database is written. Called only after `get` found none.
    fn set(&self, hex: &str) -> Result<()>;
    /// What to call it in a message.
    fn name(&self) -> &'static str;
}

/// The rules, apart from where the keys live (tested below with stand-ins).
fn key_from(keychain: &dyn Store, fallback: Option<&dyn Store>, may_create: bool) -> Result<[u8; 32]> {
    // A key in the fallback was made for this database because there was no keychain, and that key
    // has opened it since, so it comes first even once a keychain appears.
    if let Some(fallback) = fallback {
        match fallback.get() {
            Ok(Some(hex)) => return decode(&hex),
            Ok(None) => {}
            Err(Fault::Unreachable(e) | Fault::Failed(e)) => {
                return Err(e.context(format!("reading the database key from the {}", fallback.name())))
            }
        }
    }
    match keychain.get() {
        Ok(Some(hex)) => decode(&hex),
        Ok(None) if !may_create => {
            Err(anyhow!("the database already exists, but its key is not in the {}", keychain.name()))
        }
        Ok(None) => create(keychain),
        Err(Fault::Unreachable(e)) => match fallback {
            Some(fallback) if may_create => create(fallback).with_context(|| {
                format!(
                    "there is no {} ({e:#}), so the key went to the {}, which failed",
                    keychain.name(),
                    fallback.name()
                )
            }),
            Some(fallback) => Err(e.context(format!(
                "the database already exists, its key is not in the {}, and the {} can't be reached",
                fallback.name(),
                keychain.name()
            ))),
            None => Err(e.context(format!("reading the database key from the {}", keychain.name()))),
        },
        Err(Fault::Failed(e)) => Err(e.context(format!("reading the database key from the {}", keychain.name()))),
    }
}

/// A new random key, kept in `store` and read back.
fn create(store: &dyn Store) -> Result<[u8; 32]> {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    store.set(&hex::encode(key)).with_context(|| format!("saving the database key in the {}", store.name()))?;
    // Read it back: a store that accepts a write and drops it would lock the data out on the next launch.
    let stored = match store.get() {
        Ok(Some(hex)) => decode(&hex)?,
        Ok(None) => return Err(anyhow!("the {} lost the database key it was given", store.name())),
        Err(Fault::Unreachable(e) | Fault::Failed(e)) => return Err(e.context("reading back the database key")),
    };
    if stored != key {
        return Err(anyhow!("the {} returned a different key than it was given", store.name()));
    }
    Ok(key)
}

/// The OS keychain, through the `keyring` crate.
struct OsKeychain(keyring::Entry);

impl OsKeychain {
    fn new(profile: &str) -> Result<Self> {
        Ok(Self(keyring::Entry::new(SERVICE, &format!("database-key:{profile}")).context("opening the OS keychain")?))
    }
}

impl Store for OsKeychain {
    fn get(&self) -> Result<Option<String>, Fault> {
        match self.0.get_password() {
            Ok(hex) => Ok(Some(hex)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) if no_secret_service(&e, session_bus_missing()) => Err(Fault::Unreachable(anyhow!(e))),
            Err(e) => Err(Fault::Failed(anyhow!(e))),
        }
    }

    fn set(&self, hex: &str) -> Result<()> {
        Ok(self.0.set_password(hex)?)
    }

    fn name(&self) -> &'static str {
        "OS keychain"
    }
}

/// Whether a keychain error means there is no Secret Service at all: a bus on which nothing owns the
/// Secret Service's name or can be started for it, or, when libdbus had no way to any bus
/// (`session_bus_missing`), its errors for finding none. keyring reports a refusal (`AccessDenied`), a
/// timeout (`NoReply`) and a provider that failed to start as the same `PlatformFailure`, and its text
/// leaves out the D-Bus error's name, so the name is read from the backend's own error. Anything else
/// is not an absence, and neither are those bus errors while libdbus could still have reached a bus:
/// a running Secret Service can answer `NotSupported` itself. A locked keyring or a dismissed prompt
/// is `NoStorageAccess`, and never counts.
#[cfg(target_os = "linux")]
fn no_secret_service(e: &keyring::Error, bus_missing: bool) -> bool {
    let keyring::Error::PlatformFailure(inner) = e else { return false };
    let Some(dbus_secret_service::Error::Dbus(d)) = inner.downcast_ref::<dbus_secret_service::Error>() else {
        return false;
    };
    match d.name() {
        Some("org.freedesktop.DBus.Error.ServiceUnknown" | "org.freedesktop.DBus.Error.NameHasNoOwner") => true,
        Some(
            "org.freedesktop.DBus.Error.NotSupported"
            | "org.freedesktop.DBus.Error.NoServer"
            | "org.freedesktop.DBus.Error.FileNotFound"
            | "org.freedesktop.DBus.Error.BadAddress"
            | "org.freedesktop.DBus.Error.Spawn.ExecFailed",
        ) => bus_missing,
        _ => false,
    }
}

#[cfg(not(target_os = "linux"))]
fn no_secret_service(_: &keyring::Error, _: bool) -> bool {
    false
}

/// libdbus has no way to a session bus: no address in the environment, no socket where the user's bus
/// lives (`$XDG_RUNTIME_DIR/bus`), and no X11 display, through which it would find a running bus or
/// start one (autolaunch).
fn session_bus_missing() -> bool {
    no_way_to_a_bus(|name| std::env::var_os(name))
}

fn no_way_to_a_bus(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    let set = |name: &str| var(name).is_some_and(|v| !v.is_empty());
    let socket = var("XDG_RUNTIME_DIR").is_some_and(|d| !d.is_empty() && Path::new(&d).join("bus").exists());
    !set("DBUS_SESSION_BUS_ADDRESS") && !socket && !set("DISPLAY")
}

fn decode(hex: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(hex.trim()).context("the database key is not hex")?;
    bytes.try_into().map_err(|_| anyhow!("the database key must be 32 bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A store that answers as told and remembers what it was given.
    struct Fake {
        held: RefCell<Option<String>>,
        reach: Reach,
        drops_writes: bool,
    }

    #[derive(Clone, Copy)]
    enum Reach {
        Up,
        Unreachable,
        Failing,
    }

    impl Fake {
        fn new(held: Option<[u8; 32]>, reach: Reach) -> Self {
            Fake { held: RefCell::new(held.map(hex::encode)), reach, drops_writes: false }
        }
        fn held(&self) -> Option<[u8; 32]> {
            self.held.borrow().as_deref().map(|h| decode(h).unwrap())
        }
    }

    impl Store for Fake {
        fn get(&self) -> Result<Option<String>, Fault> {
            match self.reach {
                Reach::Up => Ok(self.held.borrow().clone()),
                Reach::Unreachable => Err(Fault::Unreachable(anyhow!("not on the bus"))),
                Reach::Failing => Err(Fault::Failed(anyhow!("locked"))),
            }
        }
        fn set(&self, hex: &str) -> Result<()> {
            assert!(self.held.borrow().is_none(), "a store is never written over");
            if !self.drops_writes {
                *self.held.borrow_mut() = Some(hex.to_owned());
            }
            Ok(())
        }
        fn name(&self) -> &'static str {
            "fake"
        }
    }

    const A: [u8; 32] = [1; 32];
    const B: [u8; 32] = [2; 32];

    fn run(keychain: &Fake, fallback: &Fake, may_create: bool) -> Result<[u8; 32]> {
        key_from(keychain, Some(fallback), may_create)
    }

    #[test]
    fn the_keychain_key_is_used() {
        let (k, f) = (Fake::new(Some(A), Reach::Up), Fake::new(None, Reach::Up));
        assert_eq!(run(&k, &f, false).unwrap(), A);
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_first_launch_keeps_its_key_in_the_keychain_when_there_is_one() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up));
        let key = run(&k, &f, true).unwrap();
        assert_eq!(k.held(), Some(key));
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_database_with_data_and_no_key_is_an_error() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up));
        assert!(run(&k, &f, false).is_err());
        assert_eq!((k.held(), f.held()), (None, None));
    }

    #[test]
    fn with_no_secret_service_a_first_launch_keeps_its_key_in_the_fallback() {
        let (k, f) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up));
        let key = run(&k, &f, true).unwrap();
        assert_eq!(f.held(), Some(key));
        // And the next launch, the database now holding data, reads the same key.
        assert_eq!(run(&k, &f, false).unwrap(), key);
    }

    #[test]
    fn with_no_secret_service_a_database_with_data_never_gets_a_new_key() {
        let (k, f) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up));
        let e = run(&k, &f, false).unwrap_err();
        assert!(format!("{e:#}").contains("can't be reached"), "{e:#}");
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_locked_keychain_is_an_error_not_a_reason_to_use_the_fallback() {
        let (k, f) = (Fake::new(Some(A), Reach::Failing), Fake::new(None, Reach::Up));
        assert!(run(&k, &f, true).is_err());
        assert_eq!(f.held(), None);
    }

    #[test]
    fn the_fallback_key_comes_first_once_a_keychain_appears() {
        // Made while there was no Secret Service; one has since started, holding another key.
        let (k, f) = (Fake::new(Some(B), Reach::Up), Fake::new(Some(A), Reach::Up));
        assert_eq!(run(&k, &f, false).unwrap(), A);
        assert_eq!(k.held(), Some(B));
    }

    #[test]
    fn a_fallback_that_cannot_decrypt_is_an_error_and_nothing_is_made() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Failing));
        assert!(run(&k, &f, true).is_err());
        assert_eq!(k.held(), None);
    }

    #[test]
    fn a_store_that_drops_the_key_is_caught_on_the_first_launch() {
        let mut k = Fake::new(None, Reach::Up);
        k.drops_writes = true;
        let f = Fake::new(None, Reach::Up);
        let e = run(&k, &f, true).unwrap_err();
        assert!(format!("{e:#}").contains("lost the database key"), "{e:#}");
    }

    #[test]
    fn with_no_fallback_an_unreachable_keychain_is_an_error() {
        let k = Fake::new(None, Reach::Unreachable);
        assert!(key_from(&k, None, true).is_err());
    }

    #[test]
    fn a_database_is_new_only_when_it_and_its_logs_are_empty() {
        let dir = std::env::temp_dir().join(format!("krnl-keys-new-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("krnl.db");
        let write = |name: &str, bytes: &[u8]| std::fs::write(dir.join(name), bytes).unwrap();
        assert!(database_is_new(&db).unwrap(), "missing");
        write("krnl.db", b"");
        write("krnl.db-wal", b"");
        write("krnl.db-shm", b"index only, rebuilt from the log");
        assert!(database_is_new(&db).unwrap(), "empty, with an empty log");
        write("krnl.db", b"pages");
        assert!(!database_is_new(&db).unwrap(), "a database with pages");
        write("krnl.db-wal", b"committed pages");
        write("krnl.db-journal", b"a rollback journal");
        assert!(!database_is_new(&db).unwrap(), "a database with pages and its logs");
        // A main file emptied by a partial restore, its pages still in a log: refused, key or not.
        write("krnl.db", b"");
        write("krnl.db-journal", b"");
        let e = database_is_new(&db).unwrap_err();
        assert!(format!("{e:#}").contains("write-ahead log holds 15 bytes"), "{e:#}");
        assert!(database_key_for(&KeySource::Hex("11".repeat(32)), &db).is_err());
        write("krnl.db-wal", b"");
        write("krnl.db-journal", b"a rollback journal");
        let e = database_is_new(&db).unwrap_err();
        assert!(format!("{e:#}").contains("rollback journal holds 18 bytes"), "{e:#}");
        assert!(database_key_for(&KeySource::Hex("11".repeat(32)), &db).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_checks_follow_a_link_to_the_database_itself() {
        let dir = std::env::temp_dir().join(format!("krnl-keys-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        let (real, link) = (dir.join("real.db"), dir.join("alias.db"));
        std::fs::write(&real, b"").unwrap();
        std::fs::write(dir.join("real.db-wal"), b"committed pages").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(real_path(&link).unwrap(), real);
        // The log beside the real file is found through the link.
        assert!(database_key_for(&KeySource::Hex("11".repeat(32)), &link).is_err());
        // A database not made yet, named relative to here or through a link to nothing.
        assert_eq!(real_path(&dir.join("new.db")).unwrap(), dir.join("new.db"));
        assert!(real_path(Path::new("new.db")).unwrap().is_absolute());
        std::os::unix::fs::symlink(dir.join("nowhere.db"), dir.join("dangling.db")).unwrap();
        assert!(real_path(&dir.join("dangling.db")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    mod secret_service {
        use super::super::no_secret_service;

        fn dbus(name: &str) -> keyring::Error {
            let e = dbus::Error::new_custom(name, "from the bus");
            keyring::Error::PlatformFailure(Box::new(dbus_secret_service::Error::Dbus(e)))
        }

        #[test]
        fn nothing_on_the_bus_providing_it_is_no_secret_service() {
            assert!(no_secret_service(&dbus("org.freedesktop.DBus.Error.ServiceUnknown"), false));
            assert!(no_secret_service(&dbus("org.freedesktop.DBus.Error.NameHasNoOwner"), false));
        }

        #[test]
        fn no_session_bus_to_find_is_no_secret_service() {
            for name in [
                "org.freedesktop.DBus.Error.NotSupported",
                "org.freedesktop.DBus.Error.NoServer",
                "org.freedesktop.DBus.Error.FileNotFound",
                "org.freedesktop.DBus.Error.Spawn.ExecFailed",
            ] {
                assert!(no_secret_service(&dbus(name), true), "{name}");
                // With a bus configured, the same failure is a broken bus, not a missing one.
                assert!(!no_secret_service(&dbus(name), false), "{name}");
            }
        }

        #[test]
        fn a_refusing_slow_or_broken_secret_service_is_not_absent() {
            for name in [
                "org.freedesktop.DBus.Error.AccessDenied",
                "org.freedesktop.DBus.Error.NoReply",
                "org.freedesktop.DBus.Error.Timeout",
                "org.freedesktop.DBus.Error.Spawn.ChildExited",
            ] {
                // Even with no way to a bus: an answer like these can only come from one.
                for bus_missing in [false, true] {
                    assert!(!no_secret_service(&dbus(name), bus_missing), "{name}, bus missing: {bus_missing}");
                }
            }
            let other = keyring::Error::PlatformFailure("not from the bus".into());
            assert!(!no_secret_service(&other, true));
        }

        #[test]
        fn libdbus_has_no_way_to_a_bus_only_without_an_address_a_socket_or_a_display() {
            use super::super::no_way_to_a_bus;
            let dir = std::env::temp_dir().join(format!("krnl-keys-bus-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let run = dir.to_str().unwrap();
            let with = |vars: &[(&str, &str)]| {
                no_way_to_a_bus(|name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).into()))
            };
            assert!(with(&[]));
            assert!(with(&[
                ("XDG_RUNTIME_DIR", run),
                ("DBUS_SESSION_BUS_ADDRESS", ""),
                ("WAYLAND_DISPLAY", "wayland-0")
            ]));
            assert!(!with(&[("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus")]));
            // libdbus finds a running bus through X11, or starts one there.
            assert!(!with(&[("DISPLAY", ":0")]));
            std::fs::write(dir.join("bus"), b"").unwrap();
            assert!(!with(&[("XDG_RUNTIME_DIR", run)]));
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_locked_keyring_is_never_absent_even_with_no_bus() {
            let locked = keyring::Error::NoStorageAccess(Box::new(dbus_secret_service::Error::Locked));
            assert!(!no_secret_service(&locked, true));
        }
    }
}
