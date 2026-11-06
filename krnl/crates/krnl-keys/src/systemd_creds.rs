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
//! ever read as the other.
//!
//! Why not a key file the person unlocks with a passphrase: the app would ask for it at every
//! launch, and a headless machine has no one to ask. Why not the kernel keyring: it forgets the key
//! at reboot, and the database with it.

use std::fs::File;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{anyhow, ensure, Context, Result};

use super::{Fault, Store};

/// The start of the name systemd binds a database key credential to; the profile follows, in hex. A
/// credential made for anything else, by KRNL OS or another program, does not decrypt as one.
const KEY_NAME: &str = "krnl-os-database-key-";

/// The same for the device root, whose file is named after it (`NAME.cred`).
const ROOT_NAME: &str = "krnl-os-device-root-";

/// A key kept as a systemd credential: one database's, beside it, or the device root.
pub struct Credential {
    path: PathBuf,
    name: String,
}

impl Credential {
    /// `DATABASE.key.cred`, in the database's own folder, for the keychain profile `profile`.
    /// `database` is the database's real path (no links), as SQLite opens it.
    pub fn beside(database: &Path, profile: &str) -> Result<Self> {
        let file = database.file_name().with_context(|| format!("{} names no file", database.display()))?;
        let mut name = file.to_owned();
        name.push(".key.cred");
        // Hex, so any profile name makes a valid credential name, and two profiles never share one.
        Ok(Credential { path: database.with_file_name(name), name: format!("{KEY_NAME}{}", hex::encode(profile)) })
    }

    /// The device root's, in `folder` (the app's data folder), for the keychain profile `profile`:
    /// `krnl-os-device-root-PROFILE.cred`, named after its systemd name. Only hex digits or the `-`
    /// come before `.cred`, never `.key`, so no database's credential (`DATABASE.key.cred`) shares it.
    pub fn device_root(folder: &Path, profile: &str) -> Self {
        let name = format!("{ROOT_NAME}{}", hex::encode(profile));
        Credential { path: folder.join(format!("{name}.cred")), name }
    }

    /// The name systemd binds it to. Checked only when the credential is used, so a long profile
    /// name still works with a keychain.
    fn bound_name(&self) -> Result<&str> {
        ensure!(self.name.len() <= 200, "the keychain profile name is too long for a systemd credential");
        Ok(&self.name)
    }

    fn folder(&self) -> &Path {
        self.path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."))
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
        let mut child = Command::new("systemd-creds")
            .args(["encrypt", "--user", &format!("--name={}", self.bound_name()?), "-"])
            .arg(to)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .context("running systemd-creds")?;
        // Dropping stdin at the end of the statement closes it, which ends the input.
        child.stdin.take().context("no stdin for systemd-creds")?.write_all(hex.as_bytes())?;
        let out = child.wait_with_output()?;
        ensure!(
            out.status.success(),
            "systemd-creds could not encrypt the key (a user's credentials need systemd 256 or newer): {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        Ok(())
    }
}

impl Store for Credential {
    fn get(&self) -> Result<Option<String>, Fault> {
        let failed = |e: anyhow::Error| Fault::Failed(e);
        match std::fs::symlink_metadata(&self.path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            // A name too long for a file holds nothing: `set` could never have saved one there. The
            // device root's file is named after its profile, which can be that long and still work
            // with a keychain.
            Err(e) if e.kind() == std::io::ErrorKind::InvalidFilename => return Ok(None),
            Err(e) => return Err(failed(anyhow!(e).context(format!("looking for {}", self.path.display())))),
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

#[cfg(test)]
mod tests {
    use super::*;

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
        let other = Credential { path: dir.join("two.db.key.cred"), name: "some-other-credential".into() };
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
}
