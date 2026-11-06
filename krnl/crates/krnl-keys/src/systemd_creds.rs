//! The Linux fallback for the database key: a systemd credential (`systemd-creds encrypt --user`,
//! systemd 256 or newer). systemd encrypts it with this machine's credential key (in the TPM when
//! there is one, otherwise /var/lib/systemd/credential.secret, which only root can read) and binds it
//! to this user and to the credential's name, so only this user, on this machine, through systemd,
//! can decrypt it. Another user, or a copy of the file taken elsewhere, can't. The key goes to
//! systemd on stdin and comes back on stdout, never on a command line or in a file in the clear.
//!
//! Why not a key file the person unlocks with a passphrase: the app would ask for it at every
//! launch, and a headless machine has no one to ask. Why not the kernel keyring: it forgets the key
//! at reboot, and the database with it.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{anyhow, ensure, Context, Result};

use super::{Fault, Store};

/// The database key of one keychain profile, as a systemd credential in the person's data folder.
pub struct Credential {
    path: PathBuf,
    name: String,
}

impl Credential {
    /// `$XDG_DATA_HOME/krnl-os/keys/database-key-PROFILE.cred`, `~/.local/share` when that is unset.
    pub fn for_profile(profile: &str) -> Result<Self> {
        ensure!(
            !profile.is_empty() && profile.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "a keychain profile is letters, digits, - and _, not {profile:?}"
        );
        let data = match std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|d| d.is_absolute()) {
            Some(d) => d,
            None => PathBuf::from(std::env::var_os("HOME").context("no HOME to keep the database key in")?)
                .join(".local/share"),
        };
        Ok(Credential {
            path: data.join("krnl-os").join("keys").join(format!("database-key-{profile}.cred")),
            name: format!("krnl-os-database-key-{profile}"),
        })
    }
}

impl Credential {
    /// `systemd-creds encrypt`, the key in on stdin, the credential out to `to`.
    fn encrypt(&self, hex: &str, to: &Path) -> Result<()> {
        let mut child = Command::new("systemd-creds")
            .args(["encrypt", "--user", &format!("--name={}", self.name), "-"])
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
        let out = Command::new("systemd-creds")
            .args(["decrypt", "--user", &format!("--name={}", self.name)])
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
        let dir = self.path.parent().context("the credential has no folder")?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .with_context(|| format!("making {}", dir.display()))?;
        // Written beside its final name and then linked to it, so a credential already there is
        // never replaced (the link fails instead) and a crash leaves no half-written one.
        let temp = dir.join(format!(".{}.{}.tmp", self.name, std::process::id()));
        let _ = std::fs::remove_file(&temp);
        let result = self.encrypt(hex, &temp).and_then(|()| {
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600))?;
            std::fs::hard_link(&temp, &self.path).with_context(|| format!("saving {}", self.path.display()))
        });
        let _ = std::fs::remove_file(&temp);
        result
    }

    fn name(&self) -> &'static str {
        "systemd credential"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The real thing: encrypt, decrypt, refuse to replace, refuse a renamed file. It needs
    /// `systemd-creds --user` (systemd 256 or newer), so CI runs it on purpose, on Ubuntu 26.04
    /// (`cargo test -p krnl-keys -- --ignored`), rather than skipping it where it can't run.
    #[test]
    #[ignore = "needs systemd-creds --user (systemd 256+): run with --ignored"]
    fn a_key_survives_systemd_and_stays_bound_to_its_name() {
        let dir = std::env::temp_dir().join(format!("krnl-keys-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let at = |profile: &str| Credential {
            path: dir.join(format!("database-key-{profile}.cred")),
            name: format!("krnl-os-database-key-{profile}"),
        };
        let one = at("one");
        assert!(matches!(one.get(), Ok(None)));
        let hex = "11".repeat(32);
        one.set(&hex).unwrap();
        assert!(matches!(one.get(), Ok(Some(h)) if h == hex));
        let mode = std::fs::metadata(&one.path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // Never written over.
        assert!(one.set(&"22".repeat(32)).is_err());
        assert!(matches!(one.get(), Ok(Some(h)) if h == hex));
        // Bound to its name: the same file under another profile's name does not decrypt.
        let two = at("two");
        std::fs::copy(&one.path, &two.path).unwrap();
        assert!(matches!(two.get(), Err(Fault::Failed(_))));
        // Nothing in the clear on disk.
        let bytes = std::fs::read(&one.path).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(&hex));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_profile_name_cannot_leave_the_folder() {
        for bad in ["", "../x", "a/b", "a b", "a.cred"] {
            assert!(Credential::for_profile(bad).is_err(), "{bad:?}");
        }
        assert!(Credential::for_profile("smoke-0af3").is_ok());
    }
}
