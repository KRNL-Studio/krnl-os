//! The Linux fallback for the database key: a systemd credential (`systemd-creds encrypt --user`,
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
const NAME: &str = "krnl-os-database-key-";

/// The key of one database, as a systemd credential beside it.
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
        Ok(Credential { path: database.with_file_name(name), name: format!("{NAME}{}", hex::encode(profile)) })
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
}
