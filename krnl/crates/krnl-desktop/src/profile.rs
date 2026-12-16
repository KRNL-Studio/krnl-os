//! Which local profile a launch is. The person's own is `default`. `krnl-desktop --profile NAME` is
//! another, for an agent, a test or the owner to drive a real window without touching the person's:
//!
//! - its keys live under the keychain profile NAME (the database key, GitHub, connectors and remote homes);
//! - its data folder is `profiles/NAME` inside the app's own, so its database, port file, krnld folder and
//!   connectors sit there, never beside the person's database;
//! - its start-up log is `profiles/NAME` inside the app's log folder;
//! - its window keeps its browser storage in its data folder (on a Mac, in a store of its own).
//!
//! It works in a release build. `--profile default` is the person's own launch, said out loud. Any other
//! spelling of it (`Default`, `DEFAULT`) is refused, because a keychain may not tell the two apart. The smoke
//! test's launch (`--smoke smoke-NAME`, a debug build only) is a profile of this kind too.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{bail, ensure, Result};

/// The person's own profile.
pub const DEFAULT: &str = "default";

/// The folder, inside the app's data and log folders, that named profiles live in.
const PROFILES: &str = "profiles";

/// The longest name: a keychain account and a folder name stay short.
const LONGEST: usize = 40;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
    name: String,
}

impl Profile {
    /// The person's own profile.
    pub fn person() -> Self {
        Profile { name: DEFAULT.into() }
    }

    /// The profile `args` (the launch's arguments, the program first) ask for: `--profile NAME`, or a smoke
    /// launch's `--smoke NAME` when `smoke` says the build has that feature. The two together are refused.
    pub fn from_args(args: &[String], smoke: bool) -> Result<Self> {
        let given = |flag: &str| -> Result<Option<String>> {
            match args.iter().position(|a| a == flag) {
                None => Ok(None),
                Some(i) => match args.get(i + 1).filter(|v| !v.starts_with("--")) {
                    Some(v) => Ok(Some(v.clone())),
                    None => bail!("{flag} needs a name after it"),
                },
            }
        };
        let named = given("--profile")?;
        let smoked = if smoke { given("--smoke")? } else { None };
        match (named, smoked) {
            (Some(_), Some(_)) => bail!("--profile and --smoke each name a profile: give one of them"),
            (Some(name), None) if name == DEFAULT => Ok(Self::person()),
            (Some(name), None) => Self::named(&name),
            // The smoke launch checks its own name (main.rs); it is never the person's.
            (None, Some(name)) => Self::named(&name),
            (None, None) => Ok(Self::person()),
        }
    }

    /// A profile other than the person's, named `name`: lowercase letters, digits and hyphens, starting
    /// with a letter or digit, at most 40 long.
    pub fn named(name: &str) -> Result<Self> {
        ensure!(
            !name.eq_ignore_ascii_case(DEFAULT),
            "the profile \"{name}\" would share the keychain with your own: use --profile default, or another name"
        );
        let first = name.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
        let rest = name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        ensure!(
            first && rest && name.len() <= LONGEST,
            "a profile is named with lowercase letters, digits and hyphens, at most {LONGEST} long, not \"{name}\""
        );
        Ok(Profile { name: name.into() })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn is_person(&self) -> bool {
        self.name == DEFAULT
    }

    /// Where this profile keeps its data, given the app's data folder.
    pub fn data_dir(&self, app_data: &Path) -> PathBuf {
        self.within(app_data)
    }

    /// Where this profile writes its start-up log, given the app's log folder.
    pub fn log_dir(&self, app_log: &Path) -> PathBuf {
        self.within(app_log)
    }

    /// The window's browser storage: Tauri's own for the person, a folder in the profile's data otherwise.
    pub fn webview_dir(&self, app_data: &Path) -> Option<PathBuf> {
        (!self.is_person()).then(|| self.data_dir(app_data).join("webview"))
    }

    /// On a Mac the window's storage is a store named by 16 bytes instead of a folder: one of this profile's
    /// own, or the system's default for the person.
    pub fn webview_store(&self) -> Option<[u8; 16]> {
        use sha2::Digest;
        if self.is_person() {
            return None;
        }
        let digest = sha2::Sha256::digest(format!("krnl-desktop profile {}", self.name));
        let mut id = [0u8; 16];
        id.copy_from_slice(&digest[..16]);
        Some(id)
    }

    fn within(&self, folder: &Path) -> PathBuf {
        if self.is_person() {
            folder.to_owned()
        } else {
            folder.join(PROFILES).join(&self.name)
        }
    }

    /// Refuses a database for another profile that sits in the person's data folder, so `--db` can't point a
    /// named profile at the person's database, its port file or its keys, by its own name or through a link.
    /// A folder that isn't there is nobody's: opening the database says so (startup.rs).
    pub fn check_database(&self, db: &Path, app_data: &Path) -> Result<()> {
        if self.is_person() {
            return Ok(());
        }
        let Ok(real) = krnl_keys::real_path(db) else { return Ok(()) };
        let Some(named) = real.parent().map(Path::to_owned) else { return Ok(()) };
        let person = std::fs::canonicalize(app_data).unwrap_or_else(|_| app_data.to_owned());
        ensure!(
            named != person,
            "the profile \"{}\" may not use a database in your own data folder ({})",
            self.name,
            person.display()
        );
        Ok(())
    }
}

/// The profile this launch's arguments ask for, read once.
static CHOSEN: OnceLock<Result<Profile, String>> = OnceLock::new();

/// This launch's profile, from its arguments.
pub fn chosen() -> Result<Profile> {
    CHOSEN
        .get_or_init(|| {
            let args: Vec<String> = std::env::args().collect();
            Profile::from_args(&args, cfg!(feature = "smoke")).map_err(|e| format!("{e:#}"))
        })
        .clone()
        .map_err(anyhow::Error::msg)
}

/// Where this launch writes its start-up log, given the app's log folder. A launch whose profile could not be
/// read logs in the app's own folder, where the person looks.
pub fn log_dir(app_log: &Path) -> PathBuf {
    chosen().map(|p| p.log_dir(app_log)).unwrap_or_else(|_| app_log.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("krnl-desktop").chain(list.iter().copied()).map(String::from).collect()
    }

    #[test]
    fn no_flag_and_an_explicit_default_are_the_persons_own() {
        assert!(Profile::from_args(&args(&[]), false).unwrap().is_person());
        assert!(Profile::from_args(&args(&["--profile", "default"]), false).unwrap().is_person());
        assert!(Profile::from_args(&args(&["--windows", "2"]), true).unwrap().is_person());
    }

    #[test]
    fn other_spellings_of_default_and_bad_names_are_refused() {
        for name in ["Default", "DEFAULT", "dEfault", "", "-x", "Agent", "a b", "a/b", "..", "a.b", "a_b", "ä"] {
            assert!(Profile::named(name).is_err(), "{name:?}");
        }
        assert!(Profile::named(&"a".repeat(41)).is_err());
        assert!(Profile::named(&"a".repeat(40)).is_ok());
        for list in [&["--profile"][..], &["--profile", "--db", "x"], &["--profile", "Default"]] {
            assert!(Profile::from_args(&args(list), false).is_err(), "{list:?}");
        }
    }

    #[test]
    fn smoke_names_a_profile_only_in_a_smoke_build_and_never_beside_profile() {
        let smoke = args(&["--smoke", "smoke-ab12", "--db", "/tmp/x.db"]);
        assert_eq!(Profile::from_args(&smoke, true).unwrap().name(), "smoke-ab12");
        assert!(Profile::from_args(&smoke, false).unwrap().is_person());
        let both = args(&["--profile", "agent", "--smoke", "smoke-ab12"]);
        assert!(Profile::from_args(&both, true).is_err());
    }

    #[test]
    fn a_named_profiles_folders_and_store_never_equal_the_persons() {
        let (data, logs) = (Path::new("/data/studio.krnl.os"), Path::new("/logs/studio.krnl.os"));
        let person = Profile::person();
        assert_eq!(person.data_dir(data), data);
        assert_eq!(person.log_dir(logs), logs);
        assert_eq!((person.webview_dir(data), person.webview_store()), (None, None));
        for name in ["agent", "w2-desktop", "0", "smoke-ab12"] {
            let p = Profile::named(name).unwrap();
            assert_eq!(p.data_dir(data), data.join("profiles").join(name));
            assert_eq!(p.log_dir(logs), logs.join("profiles").join(name));
            assert_ne!(p.data_dir(data), data);
            assert_ne!(p.log_dir(logs), logs);
            // The database, its port file and its keys follow the data folder.
            assert_ne!(p.data_dir(data).join("krnl.db"), data.join("krnl.db"));
            assert_eq!(p.webview_dir(data), Some(data.join("profiles").join(name).join("webview")));
            assert!(p.webview_store().is_some());
        }
        assert_ne!(Profile::named("a").unwrap().webview_store(), Profile::named("b").unwrap().webview_store());
    }

    #[test]
    fn a_named_profile_may_not_open_a_database_in_the_persons_folder() {
        let scratch = crate::tests::Scratch::new("profile-db");
        let data = scratch.path().join("studio.krnl.os");
        let own = Profile::named("agent").unwrap().data_dir(&data);
        std::fs::create_dir_all(&own).unwrap();
        let agent = Profile::named("agent").unwrap();
        assert!(agent.check_database(&data.join("krnl.db"), &data).is_err());
        // Through another name for the same folder, too.
        #[cfg(unix)]
        {
            let link = scratch.path().join("link");
            std::os::unix::fs::symlink(&data, &link).unwrap();
            assert!(agent.check_database(&link.join("krnl.db"), &data).is_err());
            // And through a link to the person's database itself, from a folder of the profile's own.
            std::fs::write(data.join("krnl.db"), b"").unwrap();
            std::os::unix::fs::symlink(data.join("krnl.db"), own.join("linked.db")).unwrap();
            assert!(agent.check_database(&own.join("linked.db"), &data).is_err());
        }
        assert!(agent.check_database(&own.join("krnl.db"), &data).is_ok());
        assert!(agent.check_database(&scratch.path().join("krnl.db"), &data).is_ok());
        assert!(agent.check_database(&scratch.path().join("not-there").join("krnl.db"), &data).is_ok());
        assert!(Profile::person().check_database(&data.join("krnl.db"), &data).is_ok());
    }
}
