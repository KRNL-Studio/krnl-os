//! Where a run may work (TS: atlas-runner.mjs).

use std::collections::HashSet;
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::bail;

use super::config::{self, join, project_dirs, resolve};
use super::tools::Level;
use super::{Config, Run};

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

// TS: atlas-runner.mjs SCRATCH_KEEP_MS
pub(super) const SCRATCH_KEEP_MS: f64 = 7.0 * 86_400_000.0;

// TS: atlas-runner.mjs scratchName
pub(super) fn scratch_name(id: &str) -> String {
    id.encode_utf16()
        .map(|c| match c {
            65..=90 | 97..=122 | 48..=57 | 95 | 45 => char::from_u32(u32::from(c)).unwrap(),
            _ => '_',
        })
        .collect()
}

// TS: atlas-runner.mjs scratchFor
pub(super) async fn scratch_for(cfg: &Config, run: &Run) -> io::Result<PathBuf> {
    let root = scratch(cfg);
    tokio::fs::DirBuilder::new().recursive(true).mode(0o700).create(&root).await?;
    let dir = PathBuf::from(join(&[&root.to_string_lossy(), &scratch_name(&run.id)]));
    tokio::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).await?;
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

// TS: atlas-runner.mjs sweepScratch
pub(super) fn sweep_scratch<'a>(cfg: &Config, active: impl IntoIterator<Item = &'a str>) {
    let root = scratch(cfg);
    let Ok(mut names) = fs::read_dir(&root)
        .and_then(|entries| entries.map(|entry| entry.map(|e| e.file_name())).collect::<io::Result<Vec<_>>>())
    else {
        return;
    };
    names.sort();
    let busy: HashSet<_> = active.into_iter().map(scratch_name).collect();
    for name in names {
        if busy.contains(name.to_string_lossy().as_ref()) {
            continue;
        }
        let dir = root.join(name);
        let remove = || -> io::Result<()> {
            let now = now_ms();
            let st = fs::symlink_metadata(&dir)?;
            if now - mtime_ms(&st) > SCRATCH_KEEP_MS {
                let result = if st.is_dir() { fs::remove_dir_all(&dir) } else { fs::remove_file(&dir) };
                if let Err(e) = result {
                    if e.kind() != io::ErrorKind::NotFound {
                        return Err(e);
                    }
                }
            }
            Ok(())
        };
        if let Err(e) = remove() {
            tracing::debug!("could not remove {}: {e}", dir.display());
        }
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
        return Some(touch(real).await);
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

    #[test]
    fn scratch_sweeping_keeps_busy_recent_and_external_link_targets() {
        let t = Temp::new();
        let cfg = t.config(&[]);
        sweep_scratch(&cfg, []);
        let stale = t.dir("runs/stale");
        fs::write(stale.join("output"), "old").unwrap();
        let busy = t.dir("runs/busy_run");
        let recent = t.dir("runs/recent");
        let file = t.0.join("runs/old-file");
        fs::write(&file, "old").unwrap();
        let external = t.dir("external");
        fs::write(external.join("keep"), "kept").unwrap();
        let link = t.0.join("runs/link");
        symlink(&external, &link).unwrap();
        for path in [&stale, &busy, &file] {
            old(path);
        }
        let path = CString::new(link.as_os_str().as_bytes()).unwrap();
        let at = ((now_ms() - SCRATCH_KEEP_MS - 60_000.0) / 1000.0) as libc::time_t;
        let times = [libc::timespec { tv_sec: at, tv_nsec: 0 }; 2];
        // SAFETY: path and times are valid; AT_SYMLINK_NOFOLLOW changes only this test's link.
        assert_eq!(
            unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) },
            0
        );
        sweep_scratch(&cfg, ["busy/run"]);
        assert!(!stale.exists());
        assert!(!file.exists());
        assert!(fs::symlink_metadata(link).is_err());
        assert!(busy.exists());
        assert!(recent.exists());
        assert!(external.join("keep").exists());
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
