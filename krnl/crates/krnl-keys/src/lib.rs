//! The keys a device holds. There are two: the key that opens the local database (`database_key_for`),
//! and the device root (`device_root`), from which `krnl-identity` derives the device's signing, iroh,
//! HPKE and database keys (the KOB-18 design). Each is 32 random bytes made on first launch and kept
//! only in the OS keychain, in an entry of its own: the macOS Keychain, the Windows Credential Manager,
//! or the Secret Service (GNOME Keyring, KWallet) on Linux. They never touch the disk in the clear,
//! and nothing in KRNL OS's servers ever sees them. The device root's entry names its profile in
//! lowercase hex (`device-root-hex:HEX`): the Windows Credential Manager ignores case, and two
//! profiles that differ only in case must never share a root. The prefix keeps it apart from any
//! earlier account name.
//!
//! A Linux machine with no Secret Service at all (no session bus, or nothing on it that provides
//! one: a headless box, a desktop without GNOME Keyring or KWallet) keeps a new key as a systemd
//! credential instead (`systemd_creds`): encrypted by systemd with the machine's own key, in its TPM
//! when it has one, and bound to this user, so another user, or a copy of the file on another
//! machine, can't open it. That needs systemd 256 or newer. A Secret Service that is there but locked,
//! refusing, slow or broken is an error, never a reason to use the fallback. A database's key is kept
//! beside its one database, and the device root in the app's data folder, one per keychain profile.
//! A credential is read before the keychain, since its key has been the one in use from the start.
//!
//! So the device root's folder must be there for its credential to count as missing: a folder that is
//! gone (on a volume that isn't mounted, say) is an error, not a reason to use the keychain's root. And
//! before a root from the keychain is used, a marker in the folder names it by its fingerprint (no key
//! in it). With a marker, a missing or different root in the keychain is an error and no root is made.
//! A launch that can't reach the keychain also fails rather than make a second root in the credential,
//! which would come first once the keychain is back. A marker beside a credential is two roots, and
//! an error.
//!
//! For now the database key is still made at random for each database; once `krnl-identity` derives
//! it from the device root, a new device is enrolled once rather than per database.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, ensure, Context, Result};
use rand::RngCore;
use sha2::{Digest, Sha256};

#[cfg(target_os = "linux")]
mod systemd_creds;

const SERVICE: &str = "KRNL OS";

/// Where the device's keys come from.
pub enum KeySource {
    /// The OS keychain, under this profile name (one of each key per local profile).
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
            let keychain = OsKeychain::new(Secret::DatabaseKey, profile)?;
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
        KeySource::Keychain { profile } => key_from(&OsKeychain::new(Secret::DatabaseKey, profile)?, None, may_create),
    }
}

/// The device root: 32 random bytes from which `krnl-identity` derives the device's other keys. With
/// `may_create` false (something made from the root already exists, which a new root could never
/// make again), a missing root is an error, never a new one. Its keychain entry is
/// `device-root-hex:HEX`, the profile in lowercase hex, apart from any earlier account name.
///
/// On Linux with no Secret Service, a new root is kept as a systemd credential in `folder` (the app's
/// data folder, where the databases live), one per profile, and a root kept there is the one used.
/// `folder` must be there and be a folder, or it is an error: a folder that is gone can't say whether
/// it holds a root. Before a root from the keychain is returned, a marker in `folder` names it by its
/// fingerprint (`krnl-os-device-root-HEX.keychain`). With the marker, a missing or different root in
/// the keychain, or a keychain that can't be reached, is an error whatever `may_create` says, and no
/// root is made. A credential as well is two roots, and an error.
///
/// Call it while holding a lock no other launch under this profile can take, so two launches never
/// both make a root: the keychain would keep whichever was written last.
pub fn device_root(source: &KeySource, folder: &Path, may_create: bool) -> Result<[u8; 32]> {
    match source {
        KeySource::Hex(hex) => Secret::DeviceRoot.decode(hex),
        KeySource::Keychain { profile } => {
            let keychain = OsKeychain::new(Secret::DeviceRoot, profile)?;
            #[cfg(target_os = "linux")]
            let (credential, marker) = systemd_creds::device_root(folder, profile);
            #[cfg(target_os = "linux")]
            let (fallback, record) = (Some(&credential as &dyn Store), marker.as_ref().map(|m| m as &dyn Record));
            // Only Linux keeps anything in the folder.
            #[cfg(not(target_os = "linux"))]
            let (fallback, record) = {
                let _ = folder;
                (None, None)
            };
            secret_from(Secret::DeviceRoot, &keychain, fallback, record, may_create)
        }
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
    /// Keep a new key, durably, before anything is made with it. Called only after `get` found none.
    fn set(&self, hex: &str) -> Result<()>;
    /// What to call it in a message.
    fn name(&self) -> &'static str;
}

/// A note, beside the fallback, naming the key in use by its fingerprint, so a missing or different
/// key in the keychain is an error and the fallback never comes to hold a second one. Only the device
/// root keeps one (on Linux); the database key has none.
trait Record {
    /// The fingerprint of the root it says the keychain holds, or `None` when there is no marker.
    fn noted(&self) -> Result<Option<[u8; 32]>>;
    /// Say so, durably, before the root is used, never replacing anything already at its name.
    fn note_keychain(&self, fingerprint: &[u8; 32]) -> Result<()>;
    /// What to call it in a message.
    fn name(&self) -> String;
}

/// Names a root without revealing it: the root is 32 random bytes, so its hash gives nothing back.
/// The marker on the disk can then say which root the keychain holds.
fn fingerprint(root: &[u8; 32]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(b"krnl-os device root marker v1\0");
    hash.update(root);
    hash.finalize().into()
}

/// Which key is kept. Each has its own keychain entry and credential, and its own words in messages
/// (the database key's are worded as they always were).
#[derive(Clone, Copy)]
enum Secret {
    /// The key that opens the local database.
    DatabaseKey,
    /// The device's root, from which its other keys are derived.
    DeviceRoot,
}

impl Secret {
    /// Its keychain account under the profile `profile`.
    fn account(self, profile: &str) -> String {
        match self {
            Secret::DatabaseKey => format!("database-key:{profile}"),
            // In hex, as its systemd credential's name is: the Windows Credential Manager ignores case,
            // so `smoke-AbC` and `smoke-abc` would otherwise share one root.
            Secret::DeviceRoot => format!("device-root-hex:{}", hex::encode(profile)),
        }
    }

    /// What a message calls it.
    fn noun(self) -> &'static str {
        match self {
            Secret::DatabaseKey => "database key",
            Secret::DeviceRoot => "device root",
        }
    }

    /// What a message calls it where the database key's messages say just "key".
    fn short(self) -> &'static str {
        match self {
            Secret::DatabaseKey => "key",
            Secret::DeviceRoot => "device root",
        }
    }

    /// The error when it is not in `keychain` and a new one may not be made.
    fn missing(self, keychain: &str) -> String {
        match self {
            Secret::DatabaseKey => format!("the database already exists, but its key is not in the {keychain}"),
            Secret::DeviceRoot => format!("the device root is not in the {keychain}"),
        }
    }

    /// The error when it is not in `fallback`, `keychain` can't be reached, and a new one may not be made.
    fn out_of_reach(self, fallback: &str, keychain: &str) -> String {
        match self {
            Secret::DatabaseKey => format!(
                "the database already exists, its key is not in the {fallback}, and the {keychain} can't be reached"
            ),
            Secret::DeviceRoot => {
                format!("the device root is not in the {fallback}, and the {keychain} can't be reached")
            }
        }
    }

    fn decode(self, hex: &str) -> Result<[u8; 32]> {
        let bytes = hex::decode(hex.trim()).with_context(|| format!("the {} is not hex", self.noun()))?;
        bytes.try_into().map_err(|_| anyhow!("the {} must be 32 bytes", self.noun()))
    }
}

/// The database key's rules (`secret_from`).
fn key_from(keychain: &dyn Store, fallback: Option<&dyn Store>, may_create: bool) -> Result<[u8; 32]> {
    secret_from(Secret::DatabaseKey, keychain, fallback, None, may_create)
}

/// The rules, apart from where the keys live (tested below with stand-ins). Only the device root has
/// a `record` naming the keychain's root by its fingerprint. With a marker, a missing or different
/// root in the keychain is an error and no root is made, whatever `may_create` says.
fn secret_from(
    what: Secret,
    keychain: &dyn Store,
    fallback: Option<&dyn Store>,
    record: Option<&dyn Record>,
    may_create: bool,
) -> Result<[u8; 32]> {
    // A key in the fallback was made there because there was no keychain, and has been the one in use
    // since (opening its database, or under the device's keys), so it comes first even once a keychain
    // appears.
    let mut in_fallback = None;
    if let Some(fallback) = fallback {
        match fallback.get() {
            Ok(held) => in_fallback = held.map(|hex| (fallback, hex)),
            Err(Fault::Unreachable(e) | Fault::Failed(e)) => {
                return Err(e.context(format!("reading the {} from the {}", what.noun(), fallback.name())))
            }
        }
    }
    // The record, when it says a key from the keychain has been used: one in the fallback is then a
    // second, as a new one made there would be.
    let marked = match record {
        Some(record) => record.noted().with_context(|| format!("reading {}", record.name()))?,
        None => None,
    };
    if let Some((fallback, hex)) = in_fallback {
        // Either may be the one in use, so neither is picked.
        if let Some(record) = record.filter(|_| marked.is_some()) {
            return Err(anyhow!(
                "the {} holds a {}, and {} says the {} holds another. KRNL OS won't choose between them",
                fallback.name(),
                what.noun(),
                record.name(),
                keychain.name()
            ));
        }
        return what.decode(&hex);
    }
    // Before a key from the keychain is used, it must match the record, or be noted if none is there.
    let noted = |key: [u8; 32]| -> Result<[u8; 32]> {
        if let Some(record) = record {
            let fingerprint = fingerprint(&key);
            if let Some(marked) = marked {
                ensure!(
                    fingerprint == marked,
                    "the {} holds a different {} from the one {} says this device uses. KRNL OS won't use it",
                    keychain.name(),
                    what.noun(),
                    record.name()
                );
            } else {
                record.note_keychain(&fingerprint).with_context(|| {
                    format!("noting in {} that the {} is in the {}", record.name(), what.noun(), keychain.name())
                })?;
            }
        }
        Ok(key)
    };
    match keychain.get() {
        Ok(Some(hex)) => what.decode(&hex).and_then(noted),
        Ok(None) => {
            if let Some(record) = record.filter(|_| marked.is_some()) {
                return Err(anyhow!(
                    "the {} is not in the {}, though {} says it was. KRNL OS won't make another",
                    what.noun(),
                    keychain.name(),
                    record.name()
                ));
            }
            if may_create {
                create(what, keychain).and_then(noted)
            } else {
                Err(anyhow!(what.missing(keychain.name())))
            }
        }
        Err(Fault::Unreachable(e)) => match (record.filter(|_| marked.is_some()), fallback) {
            // Whatever `may_create` says: a new one in the fallback would shadow the one in use.
            (Some(record), _) => Err(e.context(format!(
                "the {} is in the {}, which can't be reached ({} says so)",
                what.noun(),
                keychain.name(),
                record.name()
            ))),
            (None, Some(fallback)) if may_create => create(what, fallback).with_context(|| {
                format!(
                    "there is no {} ({e:#}), so the {} went to the {}, which failed",
                    keychain.name(),
                    what.short(),
                    fallback.name()
                )
            }),
            (None, Some(fallback)) => Err(e.context(what.out_of_reach(fallback.name(), keychain.name()))),
            (None, None) => Err(e.context(format!("reading the {} from the {}", what.noun(), keychain.name()))),
        },
        Err(Fault::Failed(e)) => Err(e.context(format!("reading the {} from the {}", what.noun(), keychain.name()))),
    }
}

/// A new random key, kept in `store` and read back.
fn create(what: Secret, store: &dyn Store) -> Result<[u8; 32]> {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    store.set(&hex::encode(key)).with_context(|| format!("saving the {} in the {}", what.noun(), store.name()))?;
    // Read it back: a store that accepts a write and drops it would lock the data out on the next launch.
    let stored = match store.get() {
        Ok(Some(hex)) => what.decode(&hex)?,
        Ok(None) => return Err(anyhow!("the {} lost the {} it was given", store.name(), what.noun())),
        Err(Fault::Unreachable(e) | Fault::Failed(e)) => {
            return Err(e.context(format!("reading back the {}", what.noun())))
        }
    };
    if stored != key {
        return Err(anyhow!("the {} returned a different {} than it was given", store.name(), what.short()));
    }
    Ok(key)
}

/// The OS keychain, through the `keyring` crate.
struct OsKeychain(keyring::Entry);

impl OsKeychain {
    fn new(what: Secret, profile: &str) -> Result<Self> {
        Ok(Self(keyring::Entry::new(SERVICE, &what.account(profile)).context("opening the OS keychain")?))
    }
}

impl Store for OsKeychain {
    fn get(&self) -> Result<Option<String>, Fault> {
        // The bus first: with none to reach, there is no Secret Service and keyring is not asked. Once
        // there is one, keyring's errors are answers from the bus or the provider, never "no bus".
        if let Some(e) = no_session_bus() {
            return Err(Fault::Unreachable(e));
        }
        match self.0.get_password() {
            Ok(hex) => Ok(Some(hex)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) if no_secret_service(&e) => Err(Fault::Unreachable(anyhow!(e))),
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

/// One GitHub credential record in the OS keychain. Its account is scoped to the canonical,
/// locked database path and the keychain profile. This entry never uses the systemd fallback.
pub struct GitHubEntry {
    account: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GitHubKeychainError {
    Unavailable,
    Refused,
}

impl GitHubEntry {
    pub fn new(profile: &str, database: &Path) -> Self {
        let mut scope = Sha256::new();
        scope.update((profile.len() as u64).to_be_bytes());
        scope.update(profile);
        scope.update(database.as_os_str().as_encoded_bytes());
        Self { account: format!("github-device:{}", hex::encode(scope.finalize())) }
    }

    fn entry(&self) -> std::result::Result<keyring::Entry, GitHubKeychainError> {
        // On other targets keyring may choose an in-memory mock.
        if !cfg!(any(target_os = "macos", target_os = "linux", target_os = "windows")) || no_session_bus().is_some() {
            return Err(GitHubKeychainError::Unavailable);
        }
        keyring::Entry::new(SERVICE, &self.account).map_err(github_keychain_error)
    }

    pub fn load(&self) -> std::result::Result<Option<String>, GitHubKeychainError> {
        match self.entry()?.get_password() {
            Ok(record) => Ok(Some(record)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(github_keychain_error(error)),
        }
    }

    pub fn save(&self, record: &str) -> std::result::Result<(), GitHubKeychainError> {
        self.entry()?.set_password(record).map_err(github_keychain_error)
    }

    pub fn remove(&self) -> std::result::Result<(), GitHubKeychainError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(github_keychain_error(error)),
        }
    }
}

/// What a keychain entry of the app's own (GitHub's sign-in, a remote home's token) can fail with.
pub type KeychainEntryError = GitHubKeychainError;

/// The sign-in for one remote home (a VPS or KRNL Cloud core) in the OS keychain: a record the desktop
/// app writes (krnl-desktop `remote_homes`). Its account is scoped to the keychain profile and the
/// home's `auth_ref`, so two profiles never share a home's token. Like `GitHubEntry`, it never falls
/// back to a file.
pub struct RemoteHomeEntry {
    account: String,
}

impl RemoteHomeEntry {
    pub fn new(profile: &str, auth_ref: &str) -> Self {
        let mut scope = Sha256::new();
        scope.update((profile.len() as u64).to_be_bytes());
        scope.update(profile);
        scope.update(auth_ref);
        Self { account: format!("remote-home:{}", hex::encode(scope.finalize())) }
    }

    fn entry(&self) -> std::result::Result<keyring::Entry, KeychainEntryError> {
        if !cfg!(any(target_os = "macos", target_os = "linux", target_os = "windows")) || no_session_bus().is_some() {
            return Err(GitHubKeychainError::Unavailable);
        }
        keyring::Entry::new(SERVICE, &self.account).map_err(github_keychain_error)
    }

    pub fn load(&self) -> std::result::Result<Option<String>, KeychainEntryError> {
        match self.entry()?.get_password() {
            Ok(record) => Ok(Some(record)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(github_keychain_error(error)),
        }
    }

    pub fn save(&self, record: &str) -> std::result::Result<(), KeychainEntryError> {
        self.entry()?.set_password(record).map_err(github_keychain_error)
    }

    pub fn remove(&self) -> std::result::Result<(), KeychainEntryError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(github_keychain_error(error)),
        }
    }
}

/// The connectors sidecar's record in the OS keychain (krnl-desktop `connectors`): its vault's master
/// key, the workspace key it reaches the core with, and the keys people enter for each connector, in
/// one record. Its account is scoped like `GitHubEntry`'s, to the keychain profile and the canonical
/// database path, so each local database has its own. Like the other entries, it never falls back to
/// a file.
pub struct ConnectorsEntry {
    account: String,
}

impl ConnectorsEntry {
    pub fn new(profile: &str, database: &Path) -> Self {
        let mut scope = Sha256::new();
        scope.update((profile.len() as u64).to_be_bytes());
        scope.update(profile);
        scope.update(database.as_os_str().as_encoded_bytes());
        Self { account: format!("connectors:{}", hex::encode(scope.finalize())) }
    }

    fn entry(&self) -> std::result::Result<keyring::Entry, KeychainEntryError> {
        if !cfg!(any(target_os = "macos", target_os = "linux", target_os = "windows")) || no_session_bus().is_some() {
            return Err(GitHubKeychainError::Unavailable);
        }
        keyring::Entry::new(SERVICE, &self.account).map_err(github_keychain_error)
    }

    pub fn load(&self) -> std::result::Result<Option<String>, KeychainEntryError> {
        match self.entry()?.get_password() {
            Ok(record) => Ok(Some(record)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(github_keychain_error(error)),
        }
    }

    pub fn save(&self, record: &str) -> std::result::Result<(), KeychainEntryError> {
        self.entry()?.set_password(record).map_err(github_keychain_error)
    }

    pub fn remove(&self) -> std::result::Result<(), KeychainEntryError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(github_keychain_error(error)),
        }
    }
}

/// 32 random bytes from the OS, as 64 hex digits: a new master key for the connectors sidecar's vault.
pub fn new_hex_key() -> String {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    let hex = hex::encode(key);
    key.fill(0);
    hex
}

fn github_keychain_error(error: keyring::Error) -> GitHubKeychainError {
    if no_secret_service(&error) {
        GitHubKeychainError::Unavailable
    } else {
        GitHubKeychainError::Refused
    }
}

#[cfg(test)]
#[test]
fn github_keychain_entries_are_scoped_and_distinct_from_device_keys() {
    let database = Path::new("/profiles/work/krnl.db");
    let entry = GitHubEntry::new("Work", database);
    assert_eq!(entry.account, GitHubEntry::new("Work", database).account);
    assert_ne!(entry.account, GitHubEntry::new("work", database).account);
    assert_ne!(entry.account, GitHubEntry::new("Work", Path::new("/another/krnl.db")).account);
    assert_ne!(entry.account, Secret::DeviceRoot.account("Work"));
    assert_ne!(entry.account, Secret::DatabaseKey.account("Work"));
}

#[cfg(test)]
#[test]
fn remote_home_entries_are_scoped_to_profile_and_home() {
    let entry = RemoteHomeEntry::new("default", "ref_0123456789abcdef");
    assert!(entry.account.starts_with("remote-home:"));
    assert_eq!(entry.account, RemoteHomeEntry::new("default", "ref_0123456789abcdef").account);
    assert_ne!(entry.account, RemoteHomeEntry::new("Default", "ref_0123456789abcdef").account);
    assert_ne!(entry.account, RemoteHomeEntry::new("default", "ref_0123456789abcdeF").account);
    // The profile's length is part of the scope, so moving characters between the two never collides.
    assert_ne!(RemoteHomeEntry::new("ab", "cdefghij").account, RemoteHomeEntry::new("abc", "defghij").account);
    assert_ne!(entry.account, GitHubEntry::new("default", Path::new("ref_0123456789abcdef")).account);
}

#[cfg(test)]
#[test]
fn connectors_entries_are_scoped_and_distinct_from_other_entries() {
    let database = Path::new("/profiles/work/krnl.db");
    let entry = ConnectorsEntry::new("Work", database);
    assert!(entry.account.starts_with("connectors:"));
    assert_eq!(entry.account, ConnectorsEntry::new("Work", database).account);
    assert_ne!(entry.account, ConnectorsEntry::new("work", database).account);
    assert_ne!(entry.account, ConnectorsEntry::new("Work", Path::new("/another/krnl.db")).account);
    assert_ne!(ConnectorsEntry::new("ab", Path::new("c")).account, ConnectorsEntry::new("a", Path::new("bc")).account);
    assert_ne!(entry.account, GitHubEntry::new("Work", database).account);
    assert_ne!(entry.account, Secret::DeviceRoot.account("Work"));
    assert_ne!(entry.account, Secret::DatabaseKey.account("Work"));
}

#[cfg(test)]
#[test]
fn new_hex_keys_are_32_random_bytes() {
    let (a, b) = (new_hex_key(), new_hex_key());
    assert_eq!(a.len(), 64);
    assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(a, b);
}

/// Whether a keychain error, from a session bus that was there, means there is no Secret Service on
/// it: nothing owns the Secret Service's name or can be started for it. keyring reports a refusal
/// (`AccessDenied`), a timeout (`NoReply`) and a provider that failed to start as the same
/// `PlatformFailure`, and its text leaves out the D-Bus error's name, so the name is read from the
/// backend's own error. Anything else is not an absence: a running Secret Service can even answer
/// `NotSupported` itself. A locked keyring or a dismissed prompt is `NoStorageAccess`, and never counts.
#[cfg(target_os = "linux")]
fn no_secret_service(e: &keyring::Error) -> bool {
    let keyring::Error::PlatformFailure(inner) = e else { return false };
    let Some(dbus_secret_service::Error::Dbus(d)) = inner.downcast_ref::<dbus_secret_service::Error>() else {
        return false;
    };
    matches!(d.name(), Some("org.freedesktop.DBus.Error.ServiceUnknown" | "org.freedesktop.DBus.Error.NameHasNoOwner"))
}

#[cfg(not(target_os = "linux"))]
fn no_secret_service(_: &keyring::Error) -> bool {
    false
}

/// Why there is no session bus, when there is none: libdbus, asked for one as keyring asks, finds none
/// and can start none (by its address, its socket, or X11). Only errors that say no bus is there count;
/// a bus that refuses the connection is not an absent one.
#[cfg(target_os = "linux")]
fn no_session_bus() -> Option<anyhow::Error> {
    let e = dbus::blocking::Connection::new_session().err()?;
    no_bus(e.name()).then(|| anyhow!("no session bus: {}", e.message().unwrap_or("libdbus found none")))
}

#[cfg(not(target_os = "linux"))]
fn no_session_bus() -> Option<anyhow::Error> {
    None
}

/// The D-Bus errors for connecting to no bus at all.
#[cfg(target_os = "linux")]
fn no_bus(name: Option<&str>) -> bool {
    matches!(
        name,
        Some(
            "org.freedesktop.DBus.Error.NotSupported"
                | "org.freedesktop.DBus.Error.NoServer"
                | "org.freedesktop.DBus.Error.FileNotFound"
                | "org.freedesktop.DBus.Error.BadAddress"
                | "org.freedesktop.DBus.Error.Spawn.ExecFailed"
        )
    )
}

fn decode(hex: &str) -> Result<[u8; 32]> {
    Secret::DatabaseKey.decode(hex)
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
    fn the_database_key_s_messages_read_as_before() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up));
        let e = run(&k, &f, false).unwrap_err();
        assert_eq!(format!("{e:#}"), "the database already exists, but its key is not in the fake");
        let k = Fake::new(None, Reach::Unreachable);
        let e = run(&k, &f, false).unwrap_err();
        assert_eq!(
            format!("{e:#}"),
            "the database already exists, its key is not in the fake, and the fake can't be reached: not on the bus"
        );
        let mut f = Fake::new(None, Reach::Up);
        f.drops_writes = true;
        let e = run(&k, &f, true).unwrap_err();
        assert_eq!(
            format!("{e:#}"),
            "there is no fake (not on the bus), so the key went to the fake, which failed: the fake lost the \
             database key it was given"
        );
    }

    /// A record of the device root's fingerprint, that says what it was told and can fail to be written.
    struct Note {
        noted: RefCell<Option<[u8; 32]>>,
        fails: bool,
    }

    impl Note {
        fn new(noted: Option<[u8; 32]>) -> Self {
            Note { noted: RefCell::new(noted), fails: false }
        }
    }

    impl Record for Note {
        fn noted(&self) -> Result<Option<[u8; 32]>> {
            Ok(*self.noted.borrow())
        }
        fn note_keychain(&self, fingerprint: &[u8; 32]) -> Result<()> {
            ensure!(!self.fails, "the disk is full");
            assert!(self.noted.borrow().is_none(), "a note is never written over");
            *self.noted.borrow_mut() = Some(*fingerprint);
            Ok(())
        }
        fn name(&self) -> String {
            "the note".into()
        }
    }

    /// The device root under the same rules, with the same stand-ins, and a record of where it is.
    fn root(keychain: &Fake, fallback: &Fake, note: &Note, may_create: bool) -> Result<[u8; 32]> {
        secret_from(Secret::DeviceRoot, keychain, Some(fallback), Some(note), may_create)
    }

    /// A store that keeps something other than what it was given.
    struct Altering(RefCell<Option<String>>);

    impl Store for Altering {
        fn get(&self) -> Result<Option<String>, Fault> {
            Ok(self.0.borrow().clone())
        }
        fn set(&self, _: &str) -> Result<()> {
            *self.0.borrow_mut() = Some(hex::encode(B));
            Ok(())
        }
        fn name(&self) -> &'static str {
            "altering store"
        }
    }

    #[test]
    fn the_device_root_s_fingerprint_uses_its_own_domain() {
        assert_eq!(hex::encode(fingerprint(&A)), "fed69fc0b706d589a6ce98edc3f5801b12c8b9a12199d04a58814cbe799e5544");
        assert_ne!(fingerprint(&A), A);
    }

    #[test]
    fn a_device_root_given_as_hex_is_used_and_bad_hex_is_refused() {
        let folder = Path::new("/nowhere");
        assert_eq!(device_root(&KeySource::Hex("11".repeat(32)), folder, false).unwrap(), [0x11; 32]);
        let e = device_root(&KeySource::Hex("zz".repeat(32)), folder, true).unwrap_err();
        assert!(format!("{e:#}").starts_with("the device root is not hex"), "{e:#}");
        let e = device_root(&KeySource::Hex("11".repeat(31)), folder, true).unwrap_err();
        assert_eq!(format!("{e:#}"), "the device root must be 32 bytes");
    }

    #[test]
    fn a_first_launch_makes_a_device_root_and_reads_it_back() {
        let (k, f, n) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up), Note::new(None));
        let made = root(&k, &f, &n, true).unwrap();
        assert_eq!(k.held(), Some(made));
        assert_eq!(f.held(), None);
        assert_eq!(*n.noted.borrow(), Some(fingerprint(&made)));
        assert_ne!(fingerprint(&made), made);
        assert_eq!(root(&k, &f, &n, false).unwrap(), made);
    }

    #[test]
    fn a_missing_device_root_is_an_error_when_none_may_be_made() {
        let (k, f, n) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up), Note::new(None));
        let e = root(&k, &f, &n, false).unwrap_err();
        assert_eq!(format!("{e:#}"), "the device root is not in the fake");
        assert_eq!((k.held(), f.held()), (None, None));
        assert!(n.noted.borrow().is_none());
    }

    #[test]
    fn a_store_that_drops_or_alters_the_device_root_is_caught() {
        let mut k = Fake::new(None, Reach::Up);
        k.drops_writes = true;
        let n = Note::new(None);
        let e = root(&k, &Fake::new(None, Reach::Up), &n, true).unwrap_err();
        assert!(format!("{e:#}").contains("the fake lost the device root it was given"), "{e:#}");
        assert!(n.noted.borrow().is_none(), "a root that was never kept is never noted");
        let e = secret_from(Secret::DeviceRoot, &Altering(RefCell::new(None)), None, None, true).unwrap_err();
        assert!(format!("{e:#}").contains("the altering store returned a different device root"), "{e:#}");
        // The same check when the root goes to the fallback.
        let k = Fake::new(None, Reach::Unreachable);
        let e = secret_from(Secret::DeviceRoot, &k, Some(&Altering(RefCell::new(None))), None, true).unwrap_err();
        assert!(
            format!("{e:#}").starts_with(
                "there is no fake (not on the bus), so the device root went to the altering store, which failed: \
                 the altering store returned a different device root"
            ),
            "{e:#}"
        );
    }

    #[test]
    fn with_no_secret_service_a_device_root_goes_to_the_fallback_and_stays_there() {
        let (k, f, n) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up), Note::new(None));
        let made = root(&k, &f, &n, true).unwrap();
        assert_eq!(f.held(), Some(made));
        assert_eq!(root(&k, &f, &n, false).unwrap(), made);
        assert!(n.noted.borrow().is_none());
    }

    #[test]
    fn with_no_secret_service_a_device_root_is_never_made_when_none_may_be() {
        let (k, f, n) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up), Note::new(None));
        let e = root(&k, &f, &n, false).unwrap_err();
        assert_eq!(
            format!("{e:#}"),
            "the device root is not in the fake, and the fake can't be reached: not on the bus"
        );
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_locked_keychain_or_fallback_is_an_error_for_the_device_root_too() {
        let (k, f, n) = (Fake::new(Some(A), Reach::Failing), Fake::new(None, Reach::Up), Note::new(None));
        let e = root(&k, &f, &n, true).unwrap_err();
        assert_eq!(format!("{e:#}"), "reading the device root from the fake: locked");
        assert_eq!(f.held(), None);
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Failing));
        let e = root(&k, &f, &n, true).unwrap_err();
        assert_eq!(format!("{e:#}"), "reading the device root from the fake: locked");
        assert_eq!(k.held(), None);
        assert!(n.noted.borrow().is_none());
    }

    #[test]
    fn the_fallback_device_root_comes_first_once_a_keychain_appears() {
        let (k, f, n) = (Fake::new(Some(B), Reach::Up), Fake::new(Some(A), Reach::Up), Note::new(None));
        assert_eq!(root(&k, &f, &n, false).unwrap(), A);
        assert_eq!(root(&k, &f, &n, true).unwrap(), A);
        assert_eq!(k.held(), Some(B));
        // The keychain's root was never used, so nothing says it was.
        assert!(n.noted.borrow().is_none());
    }

    #[test]
    fn a_device_root_from_the_keychain_is_noted_before_it_is_used() {
        // One made there.
        let (k, f, n) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up), Note::new(None));
        let made = root(&k, &f, &n, true).unwrap();
        assert_eq!(*n.noted.borrow(), Some(fingerprint(&made)));
        // One already there, whose fingerprint has not been noted yet.
        let (k, n) = (Fake::new(Some(A), Reach::Up), Note::new(None));
        assert_eq!(root(&k, &f, &n, false).unwrap(), A);
        assert_eq!(*n.noted.borrow(), Some(fingerprint(&A)));
    }

    #[test]
    fn a_device_root_noted_in_the_keychain_is_never_made_again_when_it_is_missing() {
        for may_create in [true, false] {
            let (k, f, n) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up), Note::new(Some(fingerprint(&A))));
            let e = root(&k, &f, &n, may_create).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                "the device root is not in the fake, though the note says it was. KRNL OS won't make another"
            );
            assert_eq!((k.held(), f.held()), (None, None));
            assert_eq!(*n.noted.borrow(), Some(fingerprint(&A)));
        }
    }

    #[test]
    fn a_device_root_that_differs_from_its_note_is_never_used() {
        for may_create in [true, false] {
            let (k, f, n) =
                (Fake::new(Some(B), Reach::Up), Fake::new(None, Reach::Up), Note::new(Some(fingerprint(&A))));
            let e = root(&k, &f, &n, may_create).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                "the fake holds a different device root from the one the note says this device uses. KRNL OS \
                 won't use it"
            );
            assert_eq!((k.held(), f.held()), (Some(B), None));
            assert_eq!(*n.noted.borrow(), Some(fingerprint(&A)));
        }
    }

    #[test]
    fn a_device_root_that_matches_its_note_is_used_without_noting_it_again() {
        let (k, f) = (Fake::new(Some(A), Reach::Up), Fake::new(None, Reach::Up));
        // A second note would fail, so returning the root proves none was written.
        let n = Note { noted: RefCell::new(Some(fingerprint(&A))), fails: true };
        for may_create in [true, false] {
            assert_eq!(root(&k, &f, &n, may_create).unwrap(), A);
            assert_eq!((k.held(), f.held()), (Some(A), None));
            assert_eq!(*n.noted.borrow(), Some(fingerprint(&A)));
        }
    }

    #[test]
    fn a_device_root_noted_in_the_keychain_is_never_made_again_in_the_fallback() {
        // Launch 1 used the keychain's root; this one is headless, with no Secret Service.
        for may_create in [true, false] {
            let (k, f, n) =
                (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up), Note::new(Some(fingerprint(&A))));
            let e = root(&k, &f, &n, may_create).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                "the device root is in the fake, which can't be reached (the note says so): not on the bus"
            );
            assert_eq!((k.held(), f.held()), (None, None));
        }
    }

    #[test]
    fn a_device_root_in_the_fallback_while_noted_in_the_keychain_is_two_roots_and_an_error() {
        for keychain in [Some(B), None] {
            let (k, f, n) =
                (Fake::new(keychain, Reach::Up), Fake::new(Some(A), Reach::Up), Note::new(Some(fingerprint(&A))));
            let e = root(&k, &f, &n, true).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                "the fake holds a device root, and the note says the fake holds another. KRNL OS won't choose \
                 between them"
            );
            assert_eq!((k.held(), f.held()), (keychain, Some(A)));
        }
    }

    #[test]
    fn a_device_root_that_cannot_be_noted_is_not_returned() {
        let note = Note { noted: RefCell::new(None), fails: true };
        // Made in the keychain just now, or there already.
        for held in [None, Some(A)] {
            let (k, f) = (Fake::new(held, Reach::Up), Fake::new(None, Reach::Up));
            let e = root(&k, &f, &note, true).unwrap_err();
            assert_eq!(format!("{e:#}"), "noting in the note that the device root is in the fake: the disk is full");
            assert_eq!(f.held(), None);
        }
    }

    #[test]
    fn the_database_key_and_the_device_root_never_share_a_keychain_entry() {
        assert_eq!(Secret::DatabaseKey.account("default"), "database-key:default");
        assert_eq!(Secret::DeviceRoot.account("default"), "device-root-hex:64656661756c74");
        // Not for any two profiles either, even one named like the other's entry, nor where case is
        // ignored (the Windows Credential Manager).
        let profiles = ["default", "", "smoke-0af3", "device-root:default", "database-key:default", "root:x"];
        for a in profiles {
            assert!(!Secret::DeviceRoot.account(a).to_ascii_lowercase().starts_with("device-root:"), "{a}");
            for b in profiles {
                let (key, root) = (Secret::DatabaseKey.account(a), Secret::DeviceRoot.account(b));
                assert!(!key.eq_ignore_ascii_case(&root), "{a} {b}");
            }
        }
    }

    #[test]
    fn profiles_that_differ_only_in_case_never_share_a_device_root() {
        let (upper, lower) = (Secret::DeviceRoot.account("smoke-AbC"), Secret::DeviceRoot.account("smoke-abc"));
        assert!(!upper.eq_ignore_ascii_case(&lower), "{upper} {lower}");
        // Only lowercase hex follows the prefix, whatever the profile holds.
        for profile in ["default", "smoke-AbC", "SMOKE", "", "work.personal/../x", "Ünïcödé", "device-root:X"] {
            let account = Secret::DeviceRoot.account(profile);
            assert!(!account.to_ascii_lowercase().starts_with("device-root:"), "{account}");
            let hex = account.strip_prefix("device-root-hex:").unwrap();
            assert!(hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')), "{account}");
            assert_eq!(hex::decode(hex).unwrap(), profile.as_bytes());
        }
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

    /// The device root's own files in a temporary folder, as `device_root` makes them (its credential
    /// and its marker), with stand-ins for the keychain. Nothing here runs systemd-creds: no test
    /// finds a credential or makes one, unless the rules are broken.
    #[cfg(target_os = "linux")]
    mod data_folder {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        const MARKER: &str = "krnl-os-device-root-64656661756c74.keychain";

        /// A new, empty folder for one test.
        fn folder(test: &str) -> PathBuf {
            let dir = std::env::temp_dir().join(format!("krnl-keys-{test}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        }

        fn names(dir: &Path) -> Vec<String> {
            let mut names: Vec<_> =
                std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            names
        }

        /// The device root for the profile "default" in `folder`, `fallback` standing in for its
        /// credential (None: the real one).
        fn root_in(folder: &Path, keychain: &Fake, fallback: Option<&Fake>, may_create: bool) -> Result<[u8; 32]> {
            let (credential, marker) = systemd_creds::device_root(folder, "default");
            let fallback = fallback.map_or(&credential as &dyn Store, |f| f as &dyn Store);
            let marker = marker.unwrap();
            secret_from(Secret::DeviceRoot, keychain, Some(fallback), Some(&marker), may_create)
        }

        #[test]
        fn a_device_root_made_in_the_keychain_writes_the_marker_first() {
            let dir = folder("marker-made");
            let k = Fake::new(None, Reach::Up);
            let made = root_in(&dir, &k, None, true).unwrap();
            assert_eq!(k.held(), Some(made));
            // The marker alone, readable by this user only, with no temporary file left behind.
            assert_eq!(names(&dir), [MARKER]);
            let marker = dir.join(MARKER);
            assert_eq!(std::fs::metadata(&marker).unwrap().permissions().mode() & 0o777, 0o600);
            let words = std::fs::read_to_string(&marker).unwrap();
            assert!(words.contains("in the OS keychain"), "{words}");
            assert!(words.ends_with(&format!("root: {}\n", hex::encode(fingerprint(&made)))), "{words}");
            assert!(!words.contains(&hex::encode(made)), "no key in it");
            // The next launch reads the same root, and the marker stays as it is.
            assert_eq!(root_in(&dir, &k, None, false).unwrap(), made);
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), words);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_device_root_already_in_the_keychain_gets_a_marker() {
            let dir = folder("marker-late");
            assert_eq!(root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap(), A);
            assert_eq!(names(&dir), [MARKER]);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_different_root_in_the_keychain_is_an_error_and_the_marker_stays_as_it_is() {
            let dir = folder("marker-different");
            root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap();
            let marker = dir.join(MARKER);
            let before = std::fs::read(&marker).unwrap();
            for may_create in [true, false] {
                let k = Fake::new(Some(B), Reach::Up);
                let e = root_in(&dir, &k, None, may_create).unwrap_err();
                assert_eq!(
                    format!("{e:#}"),
                    format!(
                        "the fake holds a different device root from the one {} says this device uses. KRNL OS \
                         won't use it",
                        marker.display()
                    )
                );
                assert_eq!(k.held(), Some(B));
                assert_eq!(std::fs::read(&marker).unwrap(), before);
                assert_eq!(names(&dir), [MARKER]);
            }
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_marker_krnl_os_did_not_write_is_an_error_and_nothing_is_made() {
            let dir = folder("marker-invalid");
            let marker = dir.join(MARKER);
            std::fs::write(&marker, b"hello").unwrap();
            for reach in [Reach::Up, Reach::Unreachable] {
                let k = Fake::new(None, reach);
                let e = root_in(&dir, &k, None, true).unwrap_err();
                assert_eq!(
                    format!("{e:#}"),
                    format!(
                        "reading {}: {} is not a marker KRNL OS wrote: remove it only if this device has no \
                         device root in use",
                        marker.display(),
                        marker.display()
                    )
                );
                assert_eq!(k.held(), None);
                assert_eq!(std::fs::read(&marker).unwrap(), b"hello");
                assert_eq!(names(&dir), [MARKER]);
            }
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_marker_never_replaces_anything_at_its_name() {
            let dir = folder("marker-taken");
            let path = dir.join(MARKER);
            std::fs::write(&path, b"already here").unwrap();
            let marker = systemd_creds::device_root(&dir, "default").1.unwrap();
            let e = marker.note_keychain(&fingerprint(&A)).unwrap_err();
            assert_eq!(format!("{e:#}"), format!("{} is there already", path.display()));
            assert_eq!(std::fs::read(&path).unwrap(), b"already here");
            assert_eq!(names(&dir), [MARKER]);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn with_the_marker_an_unreachable_keychain_is_an_error_and_nothing_is_made() {
            let dir = folder("marker-unreachable");
            root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap();
            // Headless now, with no Secret Service: even a launch that may make a root makes none,
            // in the credential (the real one here) or anywhere else.
            for may_create in [true, false] {
                let k = Fake::new(None, Reach::Unreachable);
                let e = root_in(&dir, &k, None, may_create).unwrap_err();
                assert_eq!(
                    format!("{e:#}"),
                    format!(
                        "the device root is in the fake, which can't be reached ({} says so): not on the bus",
                        dir.join(MARKER).display()
                    )
                );
                assert_eq!(k.held(), None);
                assert_eq!(names(&dir), [MARKER]);
            }
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn the_marker_beside_a_root_in_the_fallback_is_an_error() {
            let dir = folder("marker-two");
            root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap();
            let (k, f) = (Fake::new(Some(A), Reach::Up), Fake::new(Some(B), Reach::Up));
            let e = root_in(&dir, &k, Some(&f), true).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                format!(
                    "the fake holds a device root, and {} says the fake holds another. KRNL OS won't choose \
                     between them",
                    dir.join(MARKER).display()
                )
            );
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_marker_that_cannot_be_written_keeps_the_root_back() {
            let dir = folder("marker-fails");
            // Something in the way of the marker's temporary file (its name is this process's).
            let temp = dir.join(format!(".{MARKER}.{}.tmp", std::process::id()));
            std::fs::create_dir_all(temp.join("in the way")).unwrap();
            let k = Fake::new(None, Reach::Up);
            let e = root_in(&dir, &k, None, true).unwrap_err();
            let e = format!("{e:#}");
            assert!(
                e.starts_with(&format!(
                    "noting in {} that the device root is in the fake: saving {}",
                    dir.join(MARKER).display(),
                    dir.join(MARKER).display()
                )),
                "{e}"
            );
            // Made in the keychain, but not returned, and no marker says it is there.
            assert!(k.held().is_some());
            assert!(!dir.join(MARKER).exists());
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_missing_data_folder_is_an_error_and_nothing_is_made() {
            let dir = folder("gone");
            // A volume that isn't mounted, say.
            let gone = dir.join("unmounted");
            for (held, reach) in [(None, Reach::Up), (None, Reach::Unreachable), (Some(A), Reach::Up)] {
                let k = Fake::new(held, reach);
                let e = root_in(&gone, &k, None, true).unwrap_err();
                assert_eq!(
                    format!("{e:#}"),
                    format!(
                        "reading the device root from the systemd credential: the app's data folder {} is not there",
                        gone.display()
                    )
                );
                assert_eq!(k.held(), held);
                assert!(!gone.exists());
            }
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_data_folder_that_is_a_file_is_an_error() {
            let dir = folder("file");
            let file = dir.join("not-a-folder");
            std::fs::write(&file, b"").unwrap();
            let k = Fake::new(Some(A), Reach::Up);
            let e = root_in(&file, &k, None, true).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                format!(
                    "reading the device root from the systemd credential: the app's data folder {} is not there",
                    file.display()
                )
            );
            assert_eq!(names(&dir), ["not-a-folder"]);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        /// The same with the real credential. It needs `systemd-creds --user`, as in `systemd_creds`.
        #[test]
        #[ignore = "needs systemd-creds --user (systemd 256+): run with --ignored"]
        fn a_root_in_the_credential_is_never_noted_and_a_marker_beside_it_is_an_error() {
            let dir = folder("two-roots");
            // Made in the credential while there was no Secret Service, and used from there once there is.
            let made = root_in(&dir, &Fake::new(None, Reach::Unreachable), None, true).unwrap();
            assert_eq!(root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap(), made);
            assert_eq!(names(&dir), ["krnl-os-device-root-64656661756c74.cred"]);
            // A marker beside it as well: two roots, and neither is picked.
            systemd_creds::device_root(&dir, "default").1.unwrap().note_keychain(&fingerprint(&A)).unwrap();
            let e = root_in(&dir, &Fake::new(Some(A), Reach::Up), None, false).unwrap_err();
            assert_eq!(
                format!("{e:#}"),
                format!(
                    "the systemd credential holds a device root, and {} says the fake holds another. KRNL OS \
                     won't choose between them",
                    dir.join(MARKER).display()
                )
            );
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_profile_too_long_for_a_credential_gets_its_root_from_the_keychain_with_no_marker() {
            let dir = folder("long");
            // No root can ever be kept in its credential, so none can shadow the keychain's.
            let (credential, marker) = systemd_creds::device_root(&dir, &"p".repeat(120));
            assert!(marker.is_none());
            let k = Fake::new(None, Reach::Up);
            let made = secret_from(Secret::DeviceRoot, &k, Some(&credential), None, true).unwrap();
            assert_eq!(k.held(), Some(made));
            assert!(names(&dir).is_empty());
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(target_os = "linux")]
    mod secret_service {
        use super::super::{no_bus, no_secret_service};

        fn dbus(name: &str) -> keyring::Error {
            let e = dbus::Error::new_custom(name, "from the bus");
            keyring::Error::PlatformFailure(Box::new(dbus_secret_service::Error::Dbus(e)))
        }

        const NO_BUS: [&str; 5] = [
            "org.freedesktop.DBus.Error.NotSupported",
            "org.freedesktop.DBus.Error.NoServer",
            "org.freedesktop.DBus.Error.FileNotFound",
            "org.freedesktop.DBus.Error.BadAddress",
            "org.freedesktop.DBus.Error.Spawn.ExecFailed",
        ];

        const REFUSING: [&str; 4] = [
            "org.freedesktop.DBus.Error.AccessDenied",
            "org.freedesktop.DBus.Error.NoReply",
            "org.freedesktop.DBus.Error.Timeout",
            "org.freedesktop.DBus.Error.Spawn.ChildExited",
        ];

        #[test]
        fn nothing_on_the_bus_providing_it_is_no_secret_service() {
            assert!(no_secret_service(&dbus("org.freedesktop.DBus.Error.ServiceUnknown")));
            assert!(no_secret_service(&dbus("org.freedesktop.DBus.Error.NameHasNoOwner")));
        }

        #[test]
        fn the_errors_for_no_bus_count_only_when_connecting_to_one() {
            for name in NO_BUS {
                assert!(no_bus(Some(name)), "{name}");
                // From keyring, after the bus was found, the same name is an answer: a Secret Service
                // that takes only plain sessions answers NotSupported itself.
                assert!(!no_secret_service(&dbus(name)), "{name}");
            }
            assert!(!no_bus(None));
        }

        #[test]
        fn a_refusing_slow_or_broken_bus_or_secret_service_is_not_absent() {
            for name in REFUSING {
                assert!(!no_secret_service(&dbus(name)), "{name}");
                assert!(!no_bus(Some(name)), "{name}");
            }
            assert!(!no_bus(Some("org.freedesktop.DBus.Error.ServiceUnknown")));
            let other = keyring::Error::PlatformFailure("not from the bus".into());
            assert!(!no_secret_service(&other));
        }

        #[test]
        fn a_locked_keyring_is_never_absent() {
            let locked = keyring::Error::NoStorageAccess(Box::new(dbus_secret_service::Error::Locked));
            assert!(!no_secret_service(&locked));
        }
    }
}
