//! The Linux fallback for the keychain: a systemd credential (`systemd-creds encrypt --user`,
//! systemd 256 or newer). systemd encrypts it with this machine's credential key (in the TPM when
//! there is one, otherwise /var/lib/systemd/credential.secret, which only root can read) and binds it
//! to this user and to the credential's name, so only this user, on this machine, through systemd,
//! can decrypt it. Another user, or a copy of the file taken elsewhere, can't. The key goes to
//! systemd on stdin and comes back on stdout, never on a command line or in a file in the clear.
//!
//! Each database has its own, beside it (`krnl.db.key.cred`), so a key made for one database is never
//! taken for another's, and the credential moves with its database. Its systemd name holds the
//! keychain profile, so a launch under another profile (a smoke test's, say) can't decrypt it.
//!
//! The device root belongs to the device, not to a database, so it is kept in the app's data folder
//! instead, one per keychain profile as in the keychain (`krnl-os-device-root-PROFILE.cred`, the
//! profile in hex): a smoke launch there makes its own rather than failing on the person's. Its file
//! never ends in `.key.cred` as a database's does, and its systemd name is its own, so neither is
//! ever read as the other. Its file counts as missing only while the folder is there: a folder that
//! is gone (on a volume that isn't mounted, say) says nothing about what it holds. A profile long
//! enough to make the file's name too long for the file system has none there, and still works with a
//! keychain.
//!
//! Beside it, a marker (`krnl-os-device-root-PROFILE.keychain`, `Marker`) says the root is in the OS
//! keychain instead, naming it by its fingerprint. It holds no key, and is written before a root from
//! the keychain is used. With a marker, a missing or different root in the keychain is an error and no
//! root is made. A launch that can't reach the keychain also fails rather than make a second root
//! here, which would come first once the keychain is back.
//!
//! Why not a key file the person unlocks with a passphrase: the app would ask for it at every
//! launch, and a headless machine has no one to ask. Why not the kernel keyring: it forgets the key
//! at reboot, and the database with it.

use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{anyhow, bail, ensure, Context, Result};

use super::{Fault, Record, Store};

/// The start of the name systemd binds a database key credential to; the profile follows, in hex. A
/// credential made for anything else, by KRNL OS or another program, does not decrypt as one.
const KEY_NAME: &str = "krnl-os-database-key-";

/// The same for the device root, whose file is named after it (`NAME.cred`).
const ROOT_NAME: &str = "krnl-os-device-root-";

/// The longest file name Linux file systems take, in bytes (NAME_MAX).
const NAME_MAX: usize = 255;

/// The device root's credential in `folder` (the app's data folder) for the keychain profile
/// `profile`, and its marker when it needs one (`Marker::device_root`).
pub fn device_root(folder: &Path, profile: &str) -> (Credential, Option<Marker>) {
    (Credential::device_root(folder, profile), Marker::device_root(folder, profile))
}

/// A key kept as a systemd credential: one database's, beside it, or the device root.
pub struct Credential {
    path: PathBuf,
    name: String,
    /// Whether it is the device root's, in the app's data folder, rather than a database's.
    root: bool,
}

impl Credential {
    /// `DATABASE.key.cred`, in the database's own folder, for the keychain profile `profile`.
    /// `database` is the database's real path (no links), as SQLite opens it.
    pub fn beside(database: &Path, profile: &str) -> Result<Self> {
        let file = database.file_name().with_context(|| format!("{} names no file", database.display()))?;
        let mut name = file.to_owned();
        name.push(".key.cred");
        // Hex, so any profile name makes a valid credential name, and two profiles never share one.
        Ok(Credential {
            path: database.with_file_name(name),
            name: format!("{KEY_NAME}{}", hex::encode(profile)),
            root: false,
        })
    }

    /// The device root's, in `folder` (the app's data folder), for the keychain profile `profile`:
    /// `krnl-os-device-root-PROFILE.cred`, named after its systemd name. Only hex digits or the `-`
    /// come before `.cred`, never `.key`, so no database's credential (`DATABASE.key.cred`) shares it.
    pub fn device_root(folder: &Path, profile: &str) -> Self {
        let name = format!("{ROOT_NAME}{}", hex::encode(profile));
        Credential { path: folder.join(format!("{name}.cred")), name, root: true }
    }

    /// The name systemd binds it to. Checked only when the credential is used, so a long profile
    /// name still works with a keychain.
    fn bound_name(&self) -> Result<&str> {
        ensure!(self.name.len() <= 200, "the keychain profile name is too long for a systemd credential");
        Ok(&self.name)
    }

    fn folder(&self) -> &Path {
        folder_of(&self.path)
    }

    /// The credential and its name, on the disk: the database is written with this key straight after.
    fn sync(&self) -> Result<()> {
        File::open(&self.path).and_then(|f| f.sync_all()).context("writing the credential to disk")?;
        File::open(self.folder())
            .and_then(|d| d.sync_all())
            .with_context(|| format!("writing {} to disk", self.folder().display()))
    }

    /// `systemd-creds encrypt`, the key in on stdin, the credential out to `to`.
    fn encrypt(&self, hex: &str, to: &Path) -> Result<()> {
        let child = Command::new("systemd-creds")
            .args(["encrypt", "--user", &format!("--name={}", self.bound_name()?), "-"])
            .arg(to)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .context("running systemd-creds")?;
        let out = feed_and_wait(child, hex.as_bytes())?;
        ensure!(
            out.status.success(),
            "systemd-creds could not encrypt the key (a user's credentials need systemd 256 or newer): {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        Ok(())
    }
}

/// Writes `input` to `child`'s stdin, closes it, which ends the input, and waits for the child. The
/// child is waited for even when the write fails, as it does when the child exits before reading (an
/// older systemd that refuses `--user`, say): returning at the write left it unreaped, and its status
/// and stderr, which say why, unread behind a bare "Broken pipe". A failed write by a child that then
/// says it succeeded is still an error.
fn feed_and_wait(mut child: std::process::Child, input: &[u8]) -> Result<std::process::Output> {
    let fed = match child.stdin.take() {
        Some(mut stdin) => stdin.write_all(input).context("handing the key to systemd-creds"),
        None => Err(anyhow!("no stdin for systemd-creds")),
    };
    let out = child.wait_with_output().context("waiting for systemd-creds")?;
    if out.status.success() {
        fed?;
    }
    Ok(out)
}

impl Store for Credential {
    fn get(&self) -> Result<Option<String>, Fault> {
        let failed = |e: anyhow::Error| Fault::Failed(e);
        // The device root's file is named after its profile, which can make the name too long for any
        // file while the profile still works with a keychain: no file can be there to read. A path too
        // long as a whole is another matter, and an error below.
        if self.root && self.path.file_name().is_some_and(|name| name.len() > NAME_MAX) {
            return Ok(None);
        }
        // A database's folder holds the database, whose own checks run first.
        let data_folder = self.root.then(|| self.folder());
        if !found(&self.path, data_folder).map_err(failed)? {
            return Ok(None);
        }
        let name = self.bound_name().map_err(failed)?;
        // One a launch linked but did not live to sync: on the disk before its key is used.
        self.sync().map_err(failed)?;
        let out = Command::new("systemd-creds")
            .args(["decrypt", "--user", &format!("--name={name}")])
            .arg(&self.path)
            .arg("-")
            .stdin(Stdio::null())
            .output()
            .map_err(|e| failed(anyhow!(e).context("running systemd-creds")))?;
        if !out.status.success() {
            return Err(failed(anyhow!(
                "systemd-creds could not decrypt {}: {}",
                self.path.display(),
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        String::from_utf8(out.stdout).map(Some).map_err(|_| failed(anyhow!("{} holds no key", self.path.display())))
    }

    fn set(&self, hex: &str) -> Result<()> {
        let file = self.path.file_name().context("the credential has no name")?.to_string_lossy();
        // Written beside its final name and then linked to it, so a credential already there is
        // never replaced (the link fails instead) and a crash leaves no half-written one.
        let temp = self.folder().join(format!(".{file}.{}.tmp", std::process::id()));
        let _ = std::fs::remove_file(&temp);
        let result = self.encrypt(hex, &temp).and_then(|()| {
            let written = File::open(&temp)?;
            written.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            written.sync_all().context("writing the credential to disk")?;
            std::fs::hard_link(&temp, &self.path).with_context(|| format!("saving {}", self.path.display()))
        });
        let _ = std::fs::remove_file(&temp);
        result?;
        self.sync()
    }

    fn name(&self) -> &'static str {
        "systemd credential"
    }
}

/// The note, beside the device root's credential, that the root is in the OS keychain instead
/// (`krnl-os-device-root-PROFILE.keychain`). Its fingerprint names the root without holding the key.
pub struct Marker {
    path: PathBuf,
    /// The keychain profile, in hex, for the words in it.
    profile: String,
}

impl Marker {
    /// The device root's, in `folder`, for the keychain profile `profile`. None for a profile too long
    /// to name the device root's credential (`bound_name`): no root can ever be made there to shadow
    /// the keychain's, and the marker's own name could be too long for a file.
    fn device_root(folder: &Path, profile: &str) -> Option<Self> {
        Credential::device_root(folder, profile).bound_name().ok()?;
        let profile = hex::encode(profile);
        Some(Marker { path: folder.join(format!("{ROOT_NAME}{profile}.keychain")), profile })
    }

    /// Its words, read by anyone who finds the file.
    fn words(&self) -> String {
        format!(
            "KRNL OS keeps this device's root for the keychain profile {} (in hex) in the OS keychain. \
             This file names the root by its fingerprint and holds no key: it stops KRNL OS making a \
             second root here when the keychain can't be reached.\n",
            self.profile
        )
    }

    /// A link publishes the whole marker without replacing anything at its name, as a rename would.
    fn write(&self, temp: &Path, fingerprint: &[u8; 32]) -> Result<()> {
        let saving = || format!("saving {}", self.path.display());
        let mut written =
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(temp).with_context(saving)?;
        written.set_permissions(std::fs::Permissions::from_mode(0o600)).with_context(saving)?;
        written.write_all(self.words().as_bytes()).with_context(saving)?;
        writeln!(written, "root: {}", hex::encode(fingerprint)).with_context(saving)?;
        written.sync_all().with_context(saving)?;
        match std::fs::hard_link(temp, &self.path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => bail!("{} is there already", self.path.display()),
            result => result.with_context(saving),
        }
    }
}

impl Record for Marker {
    fn noted(&self) -> Result<Option<[u8; 32]>> {
        if !found(&self.path, Some(folder_of(&self.path)))? {
            return Ok(None);
        }
        let invalid = || {
            anyhow!(
                "{} is not a marker KRNL OS wrote: remove it only if this device has no device root in use",
                self.path.display()
            )
        };
        let metadata = self.path.symlink_metadata().map_err(|_| invalid())?;
        if !metadata.is_file() || metadata.len() > 4096 {
            return Err(invalid());
        }
        let mut words = String::new();
        File::open(&self.path).and_then(|file| file.take(4097).read_to_string(&mut words)).map_err(|_| invalid())?;
        let hex = words
            .strip_prefix(&self.words())
            .and_then(|line| line.strip_prefix("root: "))
            .and_then(|line| line.strip_suffix('\n'))
            .filter(|hex| {
                words.len() <= 4096 && hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            })
            .ok_or_else(invalid)?;
        let mut fingerprint = [0u8; 32];
        hex::decode_to_slice(hex, &mut fingerprint).map_err(|_| invalid())?;
        Ok(Some(fingerprint))
    }

    fn note_keychain(&self, fingerprint: &[u8; 32]) -> Result<()> {
        let folder = folder_of(&self.path);
        let file = self.path.file_name().context("the marker has no name")?.to_string_lossy();
        let temp = folder.join(format!(".{file}.{}.tmp", std::process::id()));
        let _ = std::fs::remove_file(&temp);
        let result = self.write(&temp, fingerprint);
        let removed = std::fs::remove_file(&temp);
        result?;
        removed.with_context(|| format!("removing {}", temp.display()))?;
        File::open(folder).and_then(|d| d.sync_all()).with_context(|| format!("writing {} to disk", folder.display()))
    }

    fn name(&self) -> String {
        self.path.display().to_string()
    }
}

/// The folder `path` is in.
fn folder_of(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

/// Whether anything is at `path`. With `data_folder` (the app's data folder, which `path` is in), a
/// missing file counts as missing only while that folder is there, so it is checked first and again
/// after the file is not found: a folder that is gone (a volume that isn't mounted, say) says
/// nothing about what it holds.
fn found(path: &Path, data_folder: Option<&Path>) -> Result<bool> {
    let folder_is_there = || data_folder.map_or(Ok(()), is_there);
    folder_is_there()?;
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => folder_is_there().map(|()| false),
        Err(e) => Err(anyhow!(e).context(format!("looking for {}", path.display()))),
    }
}

/// That the app's data folder `folder` is there, and is a folder.
fn is_there(folder: &Path) -> Result<()> {
    match std::fs::metadata(folder) {
        Ok(m) if m.is_dir() => Ok(()),
        Ok(_) => bail!("the app's data folder {} is not there", folder.display()),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            bail!("the app's data folder {} is not there", folder.display())
        }
        Err(e) => Err(anyhow!(e).context(format!("looking at {}", folder.display()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a credential that failed says.
    fn failure(got: Result<Option<String>, Fault>) -> String {
        match got {
            Err(Fault::Failed(e)) => format!("{e:#}"),
            Err(Fault::Unreachable(e)) => panic!("unreachable rather than failed: {e:#}"),
            Ok(held) => panic!("no error: {held:?}"),
        }
    }

    /// A new, empty folder for one test.
    fn folder(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("krnl-keys-{test}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_database_s_credential_is_its_own_and_its_profile_s() {
        let a = Credential::beside(Path::new("/data/krnl-os/krnl.db"), "default").unwrap();
        let b = Credential::beside(Path::new("/data/krnl-os/other.db"), "default").unwrap();
        assert_eq!(a.path, Path::new("/data/krnl-os/krnl.db.key.cred"));
        assert_eq!(b.path, Path::new("/data/krnl-os/other.db.key.cred"));
        assert_eq!(a.name, "krnl-os-database-key-64656661756c74");
        let smoke = Credential::beside(Path::new("/data/krnl-os/krnl.db"), "smoke-0af3").unwrap();
        assert_eq!(smoke.path, a.path);
        assert_ne!(smoke.name, a.name);
        // Any profile name the keychain takes makes a valid credential name.
        assert!(Credential::beside(Path::new("/d/k.db"), "work.personal/../x")
            .unwrap()
            .name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-'));
        assert!(Credential::beside(Path::new("/"), "default").is_err());
        // A profile too long to name a credential still opens with a keychain: nothing beside it to read.
        let long = Credential::beside(Path::new("/nowhere/krnl.db"), &"p".repeat(120)).unwrap();
        assert!(matches!(long.get(), Ok(None)));
        assert!(long.set(&"11".repeat(32)).is_err());
    }

    #[test]
    fn the_device_root_s_credential_is_its_profile_s_and_never_a_database_s() {
        let folder = Path::new("/data/krnl-os");
        let root = Credential::device_root(folder, "default");
        assert_eq!(root.path, Path::new("/data/krnl-os/krnl-os-device-root-64656661756c74.cred"));
        assert_eq!(root.name, "krnl-os-device-root-64656661756c74");
        // A database named like the device root's credential, or anything else, has a credential of its own.
        for database in [
            "krnl.db",
            "krnl-os-device-root-64656661756c74",
            "krnl-os-device-root-64656661756c74.cred",
            "krnl-os-device-root-64656661756c74.cred.key",
            "krnl-os-device-root-64656661756c74.key",
        ] {
            let key = Credential::beside(&folder.join(database), "default").unwrap();
            assert_ne!(key.path, root.path, "{database}");
            assert_ne!(key.name, root.name, "{database}");
        }
        // One per profile, as in the keychain: a smoke launch in the same folder never meets the person's.
        let smoke = Credential::device_root(folder, "smoke-0af3");
        assert_ne!(smoke.path, root.path);
        assert_ne!(smoke.name, root.name);
        // Any profile name keeps it in the folder, under a valid credential name.
        let odd = Credential::device_root(folder, "work.personal/../x");
        assert_eq!(odd.path.parent(), Some(folder));
        assert!(odd.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        // A profile too long to name a credential still works with a keychain: nothing in the folder to
        // read, whether the file's name is one systemd refuses (95) or one the file system refuses (120).
        let here = std::env::temp_dir();
        for length in [95, 120] {
            let long = Credential::device_root(&here, &"p".repeat(length));
            assert!(matches!(long.get(), Ok(None)), "{length}");
            assert!(long.set(&"11".repeat(32)).is_err(), "{length}");
        }
    }

    #[test]
    fn a_device_root_s_name_too_long_for_a_file_holds_none() {
        // 25 bytes go round the profile's hex: 116 bytes of profile make a name of 257, 115 one of 255.
        let nowhere = Path::new("/nowhere");
        let long = Credential::device_root(nowhere, &"p".repeat(116));
        assert_eq!(long.path.file_name().unwrap().len(), 257);
        // None, without a look at the disk: not even the missing folder is noticed.
        assert!(matches!(long.get(), Ok(None)));
        assert!(long.set(&"11".repeat(32)).is_err());
        // A name that fits is looked for, so its folder must be there.
        let fits = Credential::device_root(nowhere, &"p".repeat(115));
        assert_eq!(fits.path.file_name().unwrap().len(), NAME_MAX);
        assert_eq!(failure(fits.get()), "the app's data folder /nowhere is not there");
    }

    #[test]
    fn a_path_too_long_for_the_file_system_is_an_error_not_a_missing_key() {
        // A folder whose own path fits, just, but not with a credential's name after it.
        let base = folder("deep");
        let mut deep = base.clone();
        while deep.as_os_str().len() < 4079 {
            let room = 4080 - deep.as_os_str().len() - 1;
            deep.push("d".repeat(room.min(200)));
        }
        std::fs::create_dir_all(&deep).unwrap();
        let root = Credential::device_root(&deep, "default");
        assert!(root.path.as_os_str().len() > 4095);
        assert!(failure(root.get()).starts_with("looking for "));
        assert!(Marker::device_root(&deep, "default").unwrap().noted().is_err());
        // A database's key there is an error too, as it always was: never a reason to use the keychain's.
        let key = Credential::beside(&deep.join("krnl.db"), "default").unwrap();
        assert!(key.path.as_os_str().len() > 4095);
        assert!(failure(key.get()).starts_with("looking for "));
        // And so is one whose own name is too long for a file.
        let key = Credential::beside(&base.join("d".repeat(250)), "default").unwrap();
        assert!(key.path.file_name().unwrap().len() > NAME_MAX);
        assert!(failure(key.get()).starts_with("looking for "));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_device_root_s_folder_must_be_there_for_anything_in_it_to_be_missing() {
        let dir = folder("data-folder");
        let root = Credential::device_root(&dir, "default");
        let marker = Marker::device_root(&dir, "default").unwrap();
        assert!(matches!(root.get(), Ok(None)));
        assert_eq!(marker.noted().unwrap(), None);
        // Gone (a volume that isn't mounted, say), or a file in its place.
        let gone = dir.join("unmounted");
        let file = dir.join("a-file");
        std::fs::write(&file, b"").unwrap();
        for place in [&gone, &file] {
            let not_there = format!("the app's data folder {} is not there", place.display());
            assert_eq!(failure(Credential::device_root(place, "default").get()), not_there);
            let marker = Marker::device_root(place, "default").unwrap();
            assert_eq!(format!("{:#}", marker.noted().unwrap_err()), not_there);
        }
        // A database's credential is as it was: its folder holds the database, whose own checks run first.
        assert!(matches!(Credential::beside(&gone.join("krnl.db"), "default").unwrap().get(), Ok(None)));
        assert!(
            failure(Credential::beside(&file.join("krnl.db"), "default").unwrap().get()).starts_with("looking for ")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_marker_says_the_root_is_in_the_keychain_and_holds_no_key() {
        let dir = folder("marker");
        let marker = Marker::device_root(&dir, "default").unwrap();
        assert_eq!(marker.path, dir.join("krnl-os-device-root-64656661756c74.keychain"));
        assert_eq!(marker.noted().unwrap(), None);
        let fingerprint = super::super::fingerprint(&[1; 32]);
        marker.note_keychain(&fingerprint).unwrap();
        assert_eq!(marker.noted().unwrap(), Some(fingerprint));
        assert_eq!(std::fs::metadata(&marker.path).unwrap().permissions().mode() & 0o777, 0o600);
        let words = std::fs::read_to_string(&marker.path).unwrap();
        assert!(words.contains("64656661756c74 (in hex) in the OS keychain"), "{words}");
        assert!(words.ends_with(&format!("root: {}\n", hex::encode(fingerprint))), "{words}");
        assert!(!words.contains(&hex::encode([1; 32])), "no key in it");
        // A second note never replaces the first, and leaves no temporary file behind.
        let before = std::fs::read(&marker.path).unwrap();
        let e = marker.note_keychain(&super::super::fingerprint(&[2; 32])).unwrap_err();
        assert_eq!(format!("{e:#}"), format!("{} is there already", marker.path.display()));
        assert_eq!(std::fs::read(&marker.path).unwrap(), before);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["krnl-os-device-root-64656661756c74.keychain"]);
        // Another profile's is its own.
        let smoke = Marker::device_root(&dir, "smoke-0af3").unwrap();
        assert_ne!(smoke.path, marker.path);
        assert_eq!(smoke.noted().unwrap(), None);
        // A profile too long for the root's credential needs none: no root can be kept there.
        assert!(Marker::device_root(&dir, &"p".repeat(90)).is_some());
        assert!(Marker::device_root(&dir, &"p".repeat(91)).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_marker_must_be_a_small_regular_file_with_one_fingerprint() {
        let dir = folder("marker-format");
        let marker = Marker::device_root(&dir, "default").unwrap();
        let root = format!("root: {}\n", "ab".repeat(32));
        let valid = format!("{}{root}", marker.words());
        let invalid = format!(
            "{} is not a marker KRNL OS wrote: remove it only if this device has no device root in use",
            marker.path.display()
        );
        for words in [
            String::new(),
            root.clone(),
            format!("{}root: {}\n", marker.words(), "ab".repeat(31)),
            format!("{}root: {}\n", marker.words(), "AB".repeat(32)),
            format!("{}root: {}\n", marker.words(), "gg".repeat(32)),
            format!("{valid}{root}"),
            format!("{valid}\n"),
            valid.trim_end().to_owned(),
            "x".repeat(4097),
        ] {
            std::fs::write(&marker.path, &words).unwrap();
            assert_eq!(format!("{:#}", marker.noted().unwrap_err()), invalid);
            assert_eq!(std::fs::read_to_string(&marker.path).unwrap(), words);
        }
        std::fs::write(&marker.path, [0xff]).unwrap();
        assert_eq!(format!("{:#}", marker.noted().unwrap_err()), invalid);
        std::fs::remove_file(&marker.path).unwrap();
        std::fs::create_dir(&marker.path).unwrap();
        assert_eq!(format!("{:#}", marker.noted().unwrap_err()), invalid);
        std::fs::remove_dir(&marker.path).unwrap();
        let target = dir.join("a-file");
        std::fs::write(&target, &valid).unwrap();
        std::os::unix::fs::symlink(&target, &marker.path).unwrap();
        assert_eq!(format!("{:#}", marker.noted().unwrap_err()), invalid);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The real thing: encrypt, decrypt, refuse to replace, refuse another name's credential. It
    /// needs `systemd-creds --user` (systemd 256 or newer), so CI runs it on purpose, on Ubuntu 26.04
    /// (`cargo test -p krnl-keys -- --ignored`), rather than skipping it where it can't run.
    #[test]
    #[ignore = "needs systemd-creds --user (systemd 256+): run with --ignored"]
    fn a_key_survives_systemd_and_stays_bound_to_its_name() {
        let dir = std::env::temp_dir().join(format!("krnl-keys-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let one = Credential::beside(&dir.join("one.db"), "default").unwrap();
        assert!(matches!(one.get(), Ok(None)));
        let hex = "11".repeat(32);
        one.set(&hex).unwrap();
        assert!(matches!(one.get(), Ok(Some(h)) if h == hex));
        let mode = std::fs::metadata(&one.path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // Never written over, and no temporary file left behind.
        assert!(one.set(&"22".repeat(32)).is_err());
        assert!(matches!(one.get(), Ok(Some(h)) if h == hex));
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["one.db.key.cred"]);
        // Bound to its profile: a smoke launch on the same database can't decrypt it.
        let smoke = Credential::beside(&dir.join("one.db"), "smoke-0af3").unwrap();
        assert!(matches!(smoke.get(), Err(Fault::Failed(_))));
        // Bound to its name: a credential made under another name does not decrypt as a database key.
        let other = Credential { path: dir.join("two.db.key.cred"), name: "some-other-credential".into(), root: false };
        other.set(&"33".repeat(32)).unwrap();
        let two = Credential::beside(&dir.join("two.db"), "default").unwrap();
        assert!(matches!(two.get(), Err(Fault::Failed(_))));
        // Nothing in the clear on disk.
        let bytes = std::fs::read(&one.path).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(&hex));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The same for the device root, which shares the folder with the databases.
    #[test]
    #[ignore = "needs systemd-creds --user (systemd 256+): run with --ignored"]
    fn a_device_root_survives_systemd_and_is_never_read_as_a_database_key() {
        let dir = std::env::temp_dir().join(format!("krnl-keys-root-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = Credential::device_root(&dir, "default");
        assert!(matches!(root.get(), Ok(None)));
        let hex = "44".repeat(32);
        root.set(&hex).unwrap();
        assert!(matches!(root.get(), Ok(Some(h)) if h == hex));
        let mode = std::fs::metadata(&root.path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // Never written over, and no temporary file left behind.
        assert!(root.set(&"55".repeat(32)).is_err());
        assert!(matches!(root.get(), Ok(Some(h)) if h == hex));
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["krnl-os-device-root-64656661756c74.cred"]);
        // A smoke launch in the same folder has its own, and the person's is untouched.
        let smoke = Credential::device_root(&dir, "smoke-0af3");
        assert!(matches!(smoke.get(), Ok(None)));
        smoke.set(&"66".repeat(32)).unwrap();
        assert!(matches!(root.get(), Ok(Some(h)) if h == hex));
        // A database's key beside it is its own, and the root copied into a database's place does not
        // decrypt as that database's key: the two systemd names differ.
        let database = Credential::beside(&dir.join("krnl.db"), "default").unwrap();
        assert!(matches!(database.get(), Ok(None)));
        std::fs::copy(&root.path, &database.path).unwrap();
        assert!(matches!(database.get(), Err(Fault::Failed(_))));
        // Nothing in the clear on disk.
        let bytes = std::fs::read(&root.path).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(&hex));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_helper_that_exits_before_reading_is_waited_for_and_says_why() {
        // More than a pipe holds, so the write is still going when the child exits without reading.
        let child = Command::new("sh")
            .args(["-c", "echo 'credentials need systemd 256' >&2; exit 3"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let out = feed_and_wait(child, &vec![b'0'; 1 << 20]).unwrap();
        assert_eq!(out.status.code(), Some(3));
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "credentials need systemd 256");
        // A child that reads it all and succeeds hands back its output as before.
        let child = Command::new("sh")
            .args(["-c", "wc -c >&2"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let out = feed_and_wait(child, b"0123456789abcdef").unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "16");
    }
}
