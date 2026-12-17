//! Where a run may work (TS: atlas-runner.mjs).

use std::collections::{BTreeMap, HashSet};
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::bail;

use super::config::{self, join, project_dirs, resolve};
use super::tools::Level;
use super::{state_dir, state_path, write_private, Config, Run};

// TS: atlas-runner.mjs norm
pub(super) fn norm(p: &[u8]) -> &[u8] {
    p
}

// TS: atlas-runner.mjs inside. It compares the paths' bytes, never a lossy string: two folders
// whose names are not UTF-8 would otherwise read the same (`project-\xff` and `project-\xfe`).
pub(super) fn inside(root: impl AsRef<Path>, p: impl AsRef<Path>) -> bool {
    let (root, p) = (norm(root.as_ref().as_os_str().as_bytes()), norm(p.as_ref().as_os_str().as_bytes()));
    p == root || (p.starts_with(root) && (root.ends_with(b"/") || p.get(root.len()) == Some(&b'/')))
}

// TS: atlas-runner.mjs expandHome, with os.homedir() supplied by the caller.
pub(super) fn expand_home(p: &str, home: &Path) -> String {
    if p == "~" || p.starts_with("~/") {
        join(&[&home.to_string_lossy(), &p[1..]])
    } else {
        config::expand_home(p)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Root {
    pub name: String,
    pub real: PathBuf,
}

// TS: atlas-runner.mjs rootsOf
pub(super) fn roots_of(dirs: &[(String, String)], home: &Path) -> Vec<Root> {
    let mut roots = Vec::new();
    for (name, raw) in dirs {
        match fs::canonicalize(resolve(&expand_home(raw, home))) {
            Ok(real) => roots.push(Root { name: name.clone(), real }),
            Err(_) => tracing::debug!("dirs[\"{name}\"] does not exist here"),
        }
    }
    roots
}

// TS: atlas-runner.mjs SCRATCH
pub(super) fn scratch(cfg: &Config) -> PathBuf {
    let kit = cfg.path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    PathBuf::from(join(&[&kit.to_string_lossy(), "runs"]))
}

/// `runs/` beside the config, made if need be, and made this account's alone (mode 0700). Refused
/// when it is a link, belongs to another account, or sits on a path another account could redirect
/// (`paths::private_dir`): a config given with --config may sit in a folder others can write, and
/// runs' folders and prompt files must not land where someone else chose. Checking only `runs/`
/// left a race: someone who can write the folder above could swap in a link after the check.
pub(super) async fn own_scratch(cfg: &Config) -> io::Result<PathBuf> {
    let root = scratch(cfg);
    tokio::fs::DirBuilder::new().recursive(true).mode(0o700).create(&root).await?;
    let checked = root.clone();
    tokio::task::spawn_blocking(move || crate::paths::private_dir(&checked)).await.map_err(io::Error::other)??;
    Ok(root)
}

// TS: atlas-runner.mjs SCRATCH_KEEP_MS
pub(super) const SCRATCH_KEEP_MS: f64 = 7.0 * 86_400_000.0;

/// Whether a hub-given run id may name a run's folder and files under `runs/`: 1 to 128 lower-case
/// letters, digits, `_` and `-`, so `scratch_name` keeps it as it is and no two ids share a folder
/// (`a.b` and `a_b` would, and so would `Ab` and `ab` on a Mac's disk, which ignores case), and an
/// empty id never names `runs/` itself. Both backends make ids in lower-case base32.
pub(super) fn safe_run_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

// TS: atlas-runner.mjs scratchName
pub(super) fn scratch_name(id: &str) -> String {
    id.encode_utf16()
        .map(|c| match c {
            65..=90 | 97..=122 | 48..=57 | 95 | 45 => char::from_u32(u32::from(c)).unwrap(),
            _ => '_',
        })
        .collect()
}

// The entries of `runs/` the runner made, with their device and inode, in its state folder.
// The sweep removes only these: a config given with --config may sit beside a `runs/` folder of
// someone else's, and a folder there that the TS runner made is the TS runner's to sweep. The
// list is not inside `runs/`, where the TS runner's sweep would remove it a week after its last
// change. An entry the runner made but could not list is never swept, which loses nothing.
fn made_path(cfg: &Config) -> PathBuf {
    state_path(cfg).join("scratch.json")
}

// One change to the list at a time in this krnld: a run starting while the sweep writes it.
static MADE: Mutex<()> = Mutex::new(());

// A name the runner gives an entry of `runs/`: a run's folder (scratchName) or its prompt file
// (`<scratchName>.stdin`). A list edited to name anything else (`..`, a path) names nothing.
pub(super) fn our_name(name: &str) -> bool {
    let stem = name.strip_suffix(".stdin").unwrap_or(name);
    !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

type Identity = (u64, u64);
type Made = BTreeMap<String, Option<Identity>>;

fn identity(st: &fs::Metadata) -> Identity {
    (st.dev(), st.ino())
}

fn read_made(cfg: &Config) -> Made {
    if state_dir(cfg, false).is_none() {
        return Made::new();
    }
    let Ok(text) = fs::read(made_path(cfg)) else { return Made::new() };
    let mut names: Made = serde_json::from_slice(&text).unwrap_or_else(|_| {
        // A legacy name is readable but does not identify the current entry.
        let legacy: Vec<String> = serde_json::from_slice(&text).unwrap_or_default();
        legacy.into_iter().map(|name| (name, None)).collect()
    });
    names.retain(|name, _| our_name(name));
    names
}

fn write_made(cfg: &Config, names: &Made) -> io::Result<()> {
    write_private(&made_path(cfg), serde_json::to_string(names)?.as_bytes())
}

fn change_made(cfg: &Config, change: impl FnOnce(&mut Made)) {
    let _one = MADE.lock().unwrap_or_else(|e| e.into_inner());
    if state_dir(cfg, true).is_none() {
        return;
    }
    let mut names = read_made(cfg);
    change(&mut names);
    if let Err(e) = write_made(cfg, &names) {
        tracing::debug!("could not keep the list of run folders in {}: {e}", made_path(cfg).display());
    }
}

/// Notes an entry of `runs/` the runner has just made, so its sweep may remove it later.
pub(super) fn made(cfg: &Config, name: &str, st: &fs::Metadata) {
    change_made(cfg, |names| {
        names.insert(name.to_owned(), Some(identity(st)));
    });
}

// TS: atlas-runner.mjs scratchFor. The folder goes on the list only when this call made it.
pub(super) async fn scratch_for(cfg: &Config, run: &Run) -> io::Result<PathBuf> {
    let root = own_scratch(cfg).await?;
    let name = scratch_name(&run.id);
    let dir = PathBuf::from(join(&[&root.to_string_lossy(), &name]));
    match tokio::fs::DirBuilder::new().mode(0o700).create(&dir).await {
        Ok(()) => {
            if let Some(st) = fs::symlink_metadata(&dir).ok().filter(fs::Metadata::is_dir) {
                made(cfg, &name, &st);
            }
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && tokio::fs::metadata(&dir).await?.is_dir() => {}
        Err(e) => return Err(e),
    }
    Ok(touch(tokio::fs::canonicalize(dir).await?).await)
}

// TS: atlas-runner.mjs touch
pub(super) async fn touch(dir: PathBuf) -> PathBuf {
    let now = now_ms();
    let t = libc::timeval {
        tv_sec: (now / 1000.0).floor() as libc::time_t,
        tv_usec: (now % 1000.0) as libc::suseconds_t * 1000,
    };
    let times = [t, t];
    let path = dir.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(path) = CString::new(path.as_os_str().as_bytes()) {
            // SAFETY: path is NUL-terminated and times holds both timevals utimes reads.
            unsafe { libc::utimes(path.as_ptr(), times.as_ptr()) };
        }
    })
    .await;
    dir
}

// The names in `runs/` that runs going now use: each one's own folder and prompt file, and the
// folder it works in when that is in `runs/`, such as a resumed run's, which is the folder of
// the run that began its conversation.
fn busy_names<'a>(root: &Path, active: impl IntoIterator<Item = (&'a str, Option<&'a Path>)>) -> HashSet<String> {
    let root = fs::canonicalize(root).ok();
    let mut busy = HashSet::new();
    for (id, cwd) in active {
        let name = scratch_name(id);
        busy.insert(format!("{name}.stdin"));
        busy.insert(name);
        let first = root.as_ref().zip(cwd).and_then(|(root, cwd)| cwd.strip_prefix(root).ok()?.components().next());
        if let Some(Component::Normal(first)) = first {
            busy.insert(first.to_string_lossy().into_owned());
        }
    }
    busy
}

/// TS: `touch(dir)` for a folder inside `runs/`. The entry of `runs/` it is in is touched too:
/// the sweep goes by that entry's time, and a run resumed in a folder below it (a run's
/// `sub/`) would otherwise leave it looking unused.
pub(super) async fn touch_scratch(cfg: &Config, dir: PathBuf) -> PathBuf {
    if let Ok(root) = tokio::fs::canonicalize(scratch(cfg)).await {
        if let Some(Component::Normal(first)) = dir.strip_prefix(&root).ok().and_then(|p| p.components().next()) {
            let top = root.join(first);
            if top != dir {
                touch(top).await;
            }
        }
    }
    touch(dir).await
}

// TS: atlas-runner.mjs sweepScratch, for the entries the runner made (KOB-414). `starting`: no
// run is going yet, so a prompt file left by a krnld that stopped mid-run goes now, not a week
// later.
pub(super) fn sweep_scratch<'a>(
    cfg: &Config,
    active: impl IntoIterator<Item = (&'a str, Option<&'a Path>)>,
    starting: bool,
) {
    let root = scratch(cfg);
    let busy = busy_names(&root, active);
    let mut gone = Vec::new();
    for (name, recorded) in read_made(cfg) {
        if busy.contains(&name) {
            continue;
        }
        let dir = root.join(&name);
        let remove = || -> io::Result<bool> {
            let now = now_ms();
            let st = match fs::symlink_metadata(&dir) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(true),
                st => st?,
            };
            let Some(recorded) = recorded else { return Ok(false) };
            if recorded != identity(&st) {
                return Ok(true);
            }
            let prompt = starting && name.ends_with(".stdin") && st.is_file();
            if !prompt && now - mtime_ms(&st) <= SCRATCH_KEEP_MS {
                return Ok(false);
            }
            let result = if st.is_dir() { fs::remove_dir_all(&dir) } else { fs::remove_file(&dir) };
            match result {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(true),
            }
        };
        match remove() {
            Ok(true) => gone.push((name, recorded)),
            Ok(false) => {}
            Err(e) => tracing::debug!("could not remove {}: {e}", dir.display()),
        }
    }
    if !gone.is_empty() {
        change_made(cfg, |names| {
            for (name, recorded) in &gone {
                if names.get(name) == Some(recorded) {
                    names.remove(name);
                }
            }
        });
    }
}

// TS: atlas-runner.mjs resolveCwd
pub(super) async fn resolve_cwd(cfg: &Config, home: &Path, run: &Run, level: Level) -> anyhow::Result<PathBuf> {
    if level != Level::Edit {
        return Ok(scratch_for(cfg, run).await?);
    }
    let dirs = project_dirs(cfg);
    let dir = |name: &str| dirs.iter().find(|(n, _)| n == name).map(|(_, d)| d.as_str());
    let raw = run
        .cwd
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| run.project.as_deref().filter(|s| !s.is_empty()).and_then(dir))
        .or_else(|| dir("default"));
    let Some(raw) = raw else { return Ok(scratch_for(cfg, run).await?) };
    let roots = roots_of(&dirs, home);
    let allowed = roots.iter().map(|r| format!("{} → {}", r.name, r.real.display())).collect::<Vec<_>>().join(", ");
    let allowed = if allowed.is_empty() {
        if dirs.is_empty() {
            "(none: this device has no projects folder)"
        } else {
            "(none exist)"
        }
    } else {
        &allowed
    };
    let want = resolve(&expand_home(raw, home));
    let unusable = |e: io::Error| anyhow::anyhow!("working directory {want} cannot be used ({})", error_code(&e));
    let real = tokio::fs::canonicalize(&want).await.map_err(unusable)?;
    if !tokio::fs::metadata(&real).await.map_err(unusable)?.is_dir() {
        bail!("working directory {want} cannot be used (not a directory)");
    }
    if !roots.iter().any(|r| inside(&r.real, &real)) {
        bail!("refusing to run in {want}: it is not inside any dirs entry. Allowed: {allowed}");
    }
    Ok(real)
}

// TS: atlas-runner.mjs resumeCwd
pub(super) async fn resume_cwd(cfg: &Config, home: &Path, raw: &str, level: Level) -> Option<PathBuf> {
    let real = tokio::fs::canonicalize(resolve(&expand_home(raw, home))).await.ok()?;
    let scratch = tokio::fs::canonicalize(scratch(cfg)).await.ok();
    if scratch.as_ref().is_some_and(|s| real != *s && inside(s, &real)) {
        return Some(touch_scratch(cfg, real).await);
    }
    if level == Level::Edit && roots_of(&project_dirs(cfg), home).iter().any(|r| inside(&r.real, &real)) {
        return Some(real);
    }
    None
}

pub(super) fn now_ms() -> f64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as f64,
        Err(e) => -(e.duration().as_millis() as f64),
    }
}

pub(super) fn system_ms(time: SystemTime) -> f64 {
    let millis = |d: std::time::Duration| d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1_000_000.0;
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => millis(d),
        Err(e) => -millis(e.duration()),
    }
}

pub(super) fn mtime_ms(st: &fs::Metadata) -> f64 {
    st.mtime() as f64 * 1000.0 + st.mtime_nsec() as f64 / 1_000_000.0
}

fn error_code(e: &io::Error) -> String {
    match e.raw_os_error() {
        Some(libc::EACCES) => "EACCES",
        Some(libc::EBADF) => "EBADF",
        Some(libc::EFAULT) => "EFAULT",
        Some(libc::EINVAL) => "EINVAL",
        Some(libc::EIO) => "EIO",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::EMFILE) => "EMFILE",
        Some(libc::ENAMETOOLONG) => "ENAMETOOLONG",
        Some(libc::ENFILE) => "ENFILE",
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::ENOMEM) => "ENOMEM",
        Some(libc::ENOSYS) => "ENOSYS",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EOVERFLOW) => "EOVERFLOW",
        Some(libc::EPERM) => "EPERM",
        Some(libc::ESTALE) => "ESTALE",
        _ if e.kind() == io::ErrorKind::InvalidInput => "ERR_INVALID_ARG_VALUE",
        _ => return e.to_string(),
    }
    .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::time::Duration;

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("krnld-test-cwd-{}", uuid::Uuid::now_v7().simple()));
            fs::create_dir_all(&dir).unwrap();
            // Its real path: on macOS the temporary folder is reached through a link.
            Self(fs::canonicalize(dir).unwrap())
        }

        fn dir(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(&path).unwrap();
            path
        }

        fn config(&self, dirs: &[(&str, &Path)]) -> Config {
            Config {
                path: self.0.join("agent.json"),
                url: String::new(),
                key: String::new(),
                device: String::new(),
                agents: Vec::new(),
                chat: Default::default(),
                presets: Default::default(),
                dirs: dirs.iter().map(|(n, p)| (n.to_string(), p.to_string_lossy().into_owned())).collect(),
                max_concurrent: 1,
                timeout_minutes: 60.0,
                auto_update: false,
                core_socket: None,
            }
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn run() -> Run {
        serde_json::from_str(r#"{"id":"run/one.😀", "agent":"a"}"#).unwrap()
    }

    fn old(path: &Path) {
        let at = SystemTime::now() - Duration::from_millis(SCRATCH_KEEP_MS as u64 + 60_000);
        fs::File::open(path).unwrap().set_times(fs::FileTimes::new().set_accessed(at).set_modified(at)).unwrap();
    }

    #[test]
    fn unix_containment_is_case_sensitive_and_checks_the_separator() {
        assert_eq!(norm(b"/A/./b"), b"/A/./b");
        assert!(inside("/a", "/a"));
        assert!(inside("/a", "/a/b"));
        assert!(inside("/a/", "/a/b"));
        assert!(inside("/", "/a"));
        assert!(!inside("/a", "/ab"));
        assert!(!inside("/a", "/A/b"));
        assert!(!inside("/a/", "/a"));
    }

    #[test]
    fn roots_expand_the_supplied_home_and_resolve_links_in_order() {
        let t = Temp::new();
        let project = t.dir("code");
        symlink(&project, t.0.join("linked")).unwrap();
        let dirs = vec![
            ("first".into(), "~/linked".into()),
            ("missing".into(), "~/gone".into()),
            ("second".into(), project.to_string_lossy().into_owned()),
        ];
        assert_eq!(
            roots_of(&dirs, &t.0),
            [Root { name: "first".into(), real: project.clone() }, Root { name: "second".into(), real: project }]
        );
        assert_eq!(expand_home("~", &t.0), t.0.to_string_lossy());
        assert_eq!(expand_home("~someone/code", &t.0), "~someone/code");
        assert_eq!(expand_home("~\\code", &t.0), "~\\code");
    }

    #[tokio::test]
    async fn scratch_names_replace_each_javascript_code_unit_and_folders_are_private_and_touched() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        assert_eq!(scratch_name("a-Z_09/..😀"), "a-Z_09_____");
        let dir = scratch_for(&cfg, &run()).await.unwrap();
        assert_eq!(dir, t.0.join("runs/run_one___"));
        for path in [scratch(&cfg), dir.clone()] {
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o700);
        }
        old(&dir);
        let before = now_ms();
        assert_eq!(scratch_for(&cfg, &run()).await.unwrap(), dir);
        assert!(mtime_ms(&fs::metadata(&dir).unwrap()) >= before - 1.0);
        assert_eq!(touch(t.0.join("gone")).await, t.0.join("gone"));
        let file = t.0.join("runs/not-a-folder");
        fs::write(&file, "").unwrap();
        let mut r = run();
        r.id = "not-a-folder".into();
        assert!(scratch_for(&cfg, &r).await.is_err());
    }

    #[tokio::test]
    async fn runs_beside_the_config_that_is_a_link_is_refused() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        let elsewhere = t.dir("elsewhere");
        symlink(&elsewhere, scratch(&cfg)).unwrap();
        let err = scratch_for(&cfg, &run()).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0, "nothing is made through the link");
    }

    #[test]
    fn a_run_id_that_could_share_a_folder_is_not_safe() {
        assert!(safe_run_id("k17abc_d-e"));
        for id in ["", ".", "..", "a/b", "a.b", "Ab", "\u{e9}", &"a".repeat(129)] {
            assert!(!safe_run_id(id), "{id:?}");
        }
    }

    #[tokio::test]
    async fn runs_in_a_folder_others_can_write_is_refused() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        // Others could rename runs/ away and put a link in its place once it was checked.
        fs::set_permissions(&t.0, fs::Permissions::from_mode(0o777)).unwrap();
        let err = scratch_for(&cfg, &run()).await;
        fs::set_permissions(&t.0, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(err.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        // A runs/ of ours that others could write is made private, so no one can plant a run's folder.
        fs::set_permissions(scratch(&cfg), fs::Permissions::from_mode(0o777)).unwrap();
        scratch_for(&cfg, &run()).await.unwrap();
        assert_eq!(fs::metadata(scratch(&cfg)).unwrap().permissions().mode() & 0o777, 0o700);
    }

    fn run_of(id: &str) -> Run {
        let mut r = run();
        r.id = id.into();
        r
    }

    fn old_link(link: &Path) {
        let path = CString::new(link.as_os_str().as_bytes()).unwrap();
        let at = ((now_ms() - SCRATCH_KEEP_MS - 60_000.0) / 1000.0) as libc::time_t;
        let times = [libc::timespec { tv_sec: at, tv_nsec: 0 }; 2];
        // SAFETY: path and times are valid; AT_SYMLINK_NOFOLLOW changes only this test's link.
        assert_eq!(
            unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) },
            0
        );
    }

    #[tokio::test]
    async fn scratch_sweeping_removes_old_entries_it_made_and_keeps_busy_recent_and_link_targets() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        sweep_scratch(&cfg, [], false);
        let stale = scratch_for(&cfg, &run_of("stale")).await.unwrap();
        fs::write(stale.join("output"), "old").unwrap();
        let busy = scratch_for(&cfg, &run_of("busy/run")).await.unwrap();
        let recent = scratch_for(&cfg, &run_of("recent")).await.unwrap();
        let file = t.0.join("runs/old-file.stdin");
        fs::write(&file, "old").unwrap();
        made(&cfg, "old-file.stdin", &fs::metadata(&file).unwrap());
        let external = t.dir("external");
        fs::write(external.join("keep"), "kept").unwrap();
        // A run that put a link where its folder was.
        let link = scratch_for(&cfg, &run_of("link")).await.unwrap();
        fs::rename(&link, t.0.join("original-link-dir")).unwrap();
        symlink(&external, &link).unwrap();
        for path in [&stale, &busy, &file] {
            old(path);
        }
        old_link(&link);
        sweep_scratch(&cfg, [("busy/run", None)], false);
        assert!(!stale.exists());
        assert!(!file.exists());
        assert!(fs::symlink_metadata(link).unwrap().is_symlink());
        assert!(busy.exists());
        assert!(recent.exists());
        assert!(external.join("keep").exists());
        assert_eq!(read_made(&cfg).into_keys().collect::<Vec<_>>(), ["busy_run", "recent"]);
        assert_eq!(fs::metadata(made_path(&cfg)).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[tokio::test]
    async fn scratch_sweeping_keeps_replacements_and_entries_without_an_identity() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        state_dir(&cfg, true).unwrap();
        fs::write(made_path(&cfg), r#"["legacy"]"#).unwrap();
        let legacy = t.dir("runs/legacy");
        fs::write(legacy.join("keep"), "replacement for a legacy name").unwrap();
        let path = scratch_for(&cfg, &run_of("replaced")).await.unwrap();
        fs::rename(&path, t.0.join("original")).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("keep"), "replacement").unwrap();
        old(&legacy);
        old(&path);

        sweep_scratch(&cfg, [], false);
        assert!(path.join("keep").exists());
        assert!(legacy.join("keep").exists());
        assert_eq!(read_made(&cfg), BTreeMap::from([("legacy".into(), None)]));
    }

    // KOB-414: a config beside a `runs/` folder of someone else's, or one the TS runner made.
    #[tokio::test]
    async fn scratch_sweeping_never_removes_an_entry_it_did_not_make() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        let theirs = t.dir("runs/experiment-1");
        fs::write(theirs.join("results.csv"), "1,2,3").unwrap();
        let their_file = t.0.join("runs/notes.txt");
        fs::write(&their_file, "mine").unwrap();
        // A folder there already, named as a run's would be, is not taken as the runner's either.
        let before = t.dir("runs/earlier");
        assert_eq!(scratch_for(&cfg, &run_of("earlier")).await.unwrap(), before);
        // A list edited to name something outside runs/ names nothing.
        state_dir(&cfg, true).unwrap();
        fs::write(made_path(&cfg), r#"["../external", "/tmp", "", "ok.stdin"]"#).unwrap();
        let external = t.dir("external");
        for path in [&theirs, &their_file, &before, &external] {
            old(path);
        }
        sweep_scratch(&cfg, [], true);
        assert!(theirs.join("results.csv").exists());
        assert!(their_file.exists());
        assert!(before.exists());
        assert!(external.exists());
        assert!(read_made(&cfg).is_empty());
    }

    #[tokio::test]
    async fn the_list_is_kept_apart_for_each_config_and_never_in_a_folder_others_can_change() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        // A config named as the list would be is not overwritten by it.
        let mut named = t.config(&[]);
        named.path = t.0.join("scratch.json");
        fs::write(&named.path, "{\"key\": \"kept\"}").unwrap();
        let theirs = scratch_for(&named, &run_of("theirs")).await.unwrap();
        assert_eq!(fs::read_to_string(&named.path).unwrap(), "{\"key\": \"kept\"}");
        let mine = scratch_for(&cfg, &run_of("mine")).await.unwrap();
        // Each config's runner sweeps only what it made.
        old(&theirs);
        old(&mine);
        sweep_scratch(&cfg, [], false);
        assert!(theirs.exists() && !mine.exists());
        // A state folder others may write is not trusted: nothing listed there is removed.
        fs::set_permissions(state_path(&named), fs::Permissions::from_mode(0o777)).unwrap();
        sweep_scratch(&named, [], false);
        assert!(theirs.exists());
        assert!(read_made(&named).is_empty());
    }

    #[tokio::test]
    async fn a_resumed_runs_folder_is_kept_while_it_goes_and_a_prompt_file_goes_at_the_first_sweep() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        let first = scratch_for(&cfg, &run_of("first")).await.unwrap();
        old(&first);
        // A later run of the same conversation works in the first run's folder.
        sweep_scratch(&cfg, [("later", Some(first.join("sub").as_path()))], false);
        assert!(first.exists());
        sweep_scratch(&cfg, [("later", Some(first.as_path()))], false);
        assert!(first.exists());
        sweep_scratch(&cfg, [], false);
        assert!(!first.exists());

        // Resumed in a folder below a run's own, that run's folder is kept a week from then.
        let top = scratch_for(&cfg, &run_of("top")).await.unwrap();
        let below = top.join("below");
        fs::create_dir(&below).unwrap();
        old(&top);
        assert_eq!(resume_cwd(&cfg, &t.0, &below.to_string_lossy(), Level::Chat).await, Some(below.clone()));
        sweep_scratch(&cfg, [], false);
        assert!(below.exists());

        // A prompt file left by a krnld that stopped mid-run: kept a week by later sweeps, but
        // the first one, before any run is going, removes it.
        let prompt = t.0.join("runs/cut.stdin");
        fs::write(&prompt, "secret prompt").unwrap();
        made(&cfg, "cut.stdin", &fs::metadata(&prompt).unwrap());
        sweep_scratch(&cfg, [], false);
        assert!(prompt.exists());
        sweep_scratch(&cfg, [("cut", None)], true);
        assert!(prompt.exists(), "a run going keeps its prompt file");
        sweep_scratch(&cfg, [], true);
        assert!(!prompt.exists());
    }

    #[tokio::test]
    async fn edit_folders_use_cwd_then_project_then_default_and_reread_config() {
        let t = Temp::new();
        let default = t.dir("default");
        let project = t.dir("project");
        let nested = t.dir("project/nested");
        let cfg = t.config(&[("default", &default), ("p", &project)]);
        let mut r = run();
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), default);
        r.project = Some("p".into());
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), project);
        r.cwd = Some(nested.to_string_lossy().into_owned());
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), nested);
        r.cwd = Some(String::new());
        r.project = Some("unknown".into());
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), default);
        fs::write(&cfg.path, r#"{"dirs": {"default": "~"}}"#).unwrap();
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), scratch_for(&cfg, &r).await.unwrap());
        r.cwd = Some(t.0.join("does-not-exist").to_string_lossy().into_owned());
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Chat).await.unwrap(), scratch_for(&cfg, &r).await.unwrap());
    }

    #[tokio::test]
    async fn cwd_refusals_keep_the_typescript_wording_and_order() {
        let t = Temp::new();
        let project = t.dir("code");
        let outside = t.dir("code-other");
        let cfg = t.config(&[("work", &project)]);
        let mut r = run();
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), scratch_for(&cfg, &r).await.unwrap());
        r.cwd = Some(outside.to_string_lossy().into_owned());
        assert_eq!(
            resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string(),
            format!(
                "refusing to run in {}: it is not inside any dirs entry. Allowed: work → {}",
                outside.display(),
                project.display()
            )
        );
        let gone = t.0.join("gone");
        r.cwd = Some(gone.to_string_lossy().into_owned());
        assert_eq!(
            resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string(),
            format!("working directory {} cannot be used (ENOENT)", gone.display())
        );
        let file = t.0.join("file");
        fs::write(&file, "").unwrap();
        r.cwd = Some(file.to_string_lossy().into_owned());
        assert_eq!(
            resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string(),
            format!("working directory {} cannot be used (not a directory)", file.display())
        );
        r.cwd = Some(file.join("child").to_string_lossy().into_owned());
        assert!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string().ends_with("(ENOTDIR)"));
        let nul = format!("{}/bad\0path", t.0.display());
        r.cwd = Some(nul.clone());
        assert_eq!(
            resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string(),
            format!("working directory {nul} cannot be used (ERR_INVALID_ARG_VALUE)")
        );
        r.cwd = Some(outside.to_string_lossy().into_owned());
        for (cfg, allowed) in [
            (t.config(&[]), "(none: this device has no projects folder)"),
            (t.config(&[("missing", &gone)]), "(none exist)"),
        ] {
            assert_eq!(
                resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string(),
                format!(
                    "refusing to run in {}: it is not inside any dirs entry. Allowed: {allowed}",
                    outside.display()
                )
            );
        }
        symlink(&outside, project.join("escape")).unwrap();
        r.cwd = Some(project.join("escape").to_string_lossy().into_owned());
        assert!(resolve_cwd(&cfg, &t.0, &r, Level::Edit)
            .await
            .unwrap_err()
            .to_string()
            .starts_with("refusing to run in "));
    }

    // macOS refuses file names that are not UTF-8, so only Linux can make these two folders.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn folders_whose_names_are_not_utf8_are_told_apart() {
        use std::ffi::OsStr;
        let t = Temp::new();
        let project = t.0.join(OsStr::from_bytes(b"project-\xff"));
        let other = t.0.join(OsStr::from_bytes(b"project-\xfe"));
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&other).unwrap();
        // The config and the run name them through links, since both are JSON strings.
        symlink(&project, t.0.join("work")).unwrap();
        symlink(&other, t.0.join("elsewhere")).unwrap();
        assert_eq!(project.to_string_lossy(), other.to_string_lossy());
        let cfg = t.config(&[("work", &t.0.join("work"))]);
        let mut r = run();
        r.cwd = Some(t.0.join("elsewhere").to_string_lossy().into_owned());
        let e = resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap_err().to_string();
        assert!(e.starts_with("refusing to run in "), "{e}");
        r.cwd = Some(t.0.join("work").to_string_lossy().into_owned());
        assert_eq!(resolve_cwd(&cfg, &t.0, &r, Level::Edit).await.unwrap(), project);
        assert_eq!(resume_cwd(&cfg, &t.0, "~/elsewhere", Level::Edit).await, None);
        assert_eq!(resume_cwd(&cfg, &t.0, "~/work", Level::Edit).await, Some(project));
    }

    #[tokio::test]
    async fn resumed_folders_allow_scratch_children_and_only_edit_projects() {
        let t = Temp::new();
        let project = t.dir("code");
        let cfg = t.config(&[("work", &project)]);
        let dir = scratch_for(&cfg, &run()).await.unwrap();
        old(&dir);
        let before = now_ms();
        assert_eq!(resume_cwd(&cfg, &t.0, &dir.to_string_lossy(), Level::Chat).await, Some(dir.clone()));
        assert!(mtime_ms(&fs::metadata(dir).unwrap()) >= before - 1.0);
        assert_eq!(resume_cwd(&cfg, &t.0, &scratch(&cfg).to_string_lossy(), Level::Chat).await, None);
        assert_eq!(resume_cwd(&cfg, &t.0, "~/code", Level::Edit).await, Some(project.clone()));
        assert_eq!(resume_cwd(&cfg, &t.0, "~/code", Level::Chat).await, None);
        assert_eq!(resume_cwd(&cfg, &t.0, "~/gone", Level::Edit).await, None);
        assert_eq!(resume_cwd(&cfg, &t.0, &t.0.to_string_lossy(), Level::Edit).await, None);
        let file = project.join("file");
        fs::write(&file, "").unwrap();
        assert_eq!(resume_cwd(&cfg, &t.0, &file.to_string_lossy(), Level::Edit).await, Some(file));
    }
}
