//! Finding Node.js on this computer. The connectors sidecar needs Node 22.13 or newer (for the
//! built-in `node:sqlite`). An app opened from the Dock or Finder does not get the PATH a terminal
//! has, so the places Node is usually installed are looked at too.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub(crate) const MINIMUM: Version = Version(22, 13, 0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Version(pub u32, pub u32, pub u32);

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// `node --version`'s answer, such as `v22.14.0`.
pub(crate) fn parse_version(text: &str) -> Option<Version> {
    let text = text.trim();
    let digits = text.strip_prefix('v').unwrap_or(text);
    let mut parts = digits.split('.').map(|p| p.parse::<u32>().ok());
    let version = Version(parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(version)
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Found {
    Ready {
        path: PathBuf,
        version: Version,
    },
    /// Node is here, but older than `MINIMUM`: the newest one found.
    TooOld {
        path: PathBuf,
        version: Version,
    },
    Missing,
}

const NODE: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// Every place to look, best first, without duplicates: `KRNL_NODE` if set, then each folder on
/// PATH, then where installers and version managers put it, and last the Node this app downloaded
/// (`own`, node_download.rs). `list` reads a folder's entries.
pub(crate) fn candidates(
    explicit: Option<OsString>,
    path: Option<OsString>,
    home: Option<PathBuf>,
    own: Option<PathBuf>,
    list: impl Fn(&Path) -> Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut add = |p: PathBuf| {
        if !out.contains(&p) {
            out.push(p);
        }
    };
    if let Some(explicit) = explicit.filter(|e| !e.is_empty()) {
        add(PathBuf::from(explicit));
    }
    for dir in path.as_deref().map(std::env::split_paths).into_iter().flatten() {
        if dir.is_absolute() {
            add(dir.join(NODE));
        }
    }
    let fixed: &[&str] = if cfg!(windows) {
        &[r"C:\Program Files\nodejs"]
    } else {
        &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin", "/snap/bin"]
    };
    for dir in fixed {
        add(Path::new(dir).join(NODE));
    }
    if let Some(home) = home {
        for dir in [".volta/bin", ".asdf/shims", ".local/bin", ".nodenv/shims", "n/bin"] {
            add(home.join(dir).join(NODE));
        }
        // Version managers keep one folder per version: newest first.
        let managed = [
            (home.join(".nvm/versions/node"), "bin"),
            (home.join(".local/share/fnm/node-versions"), "installation/bin"),
            (home.join("Library/Application Support/fnm/node-versions"), "installation/bin"),
        ];
        for (root, bin) in managed {
            let mut versions: Vec<(Option<Version>, PathBuf)> = list(&root)
                .into_iter()
                .map(|d| (d.file_name().and_then(|n| n.to_str()).and_then(parse_version), d))
                .collect();
            versions.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, dir) in versions {
                add(dir.join(bin).join(NODE));
            }
        }
    }
    if let Some(own) = own {
        add(own);
    }
    out
}

/// The first candidate new enough, or else the newest too old, or `Missing`. `version_of` asks a
/// candidate its version and where its real program is (None when the file is not there or not
/// Node), so a version manager's shim is gone through once here, and the sidecar runs Node itself.
pub(crate) fn choose(candidates: &[PathBuf], version_of: impl Fn(&Path) -> Option<(Version, PathBuf)>) -> Found {
    let mut old: Option<(PathBuf, Version)> = None;
    for candidate in candidates {
        let Some((version, path)) = version_of(candidate) else { continue };
        if version >= MINIMUM {
            return Found::Ready { path, version };
        }
        if old.as_ref().is_none_or(|(_, v)| version > *v) {
            old = Some((path, version));
        }
    }
    old.map_or(Found::Missing, |(path, version)| Found::TooOld { path, version })
}

/// What `node -p ANSWER` prints: its version, a space, and its real program's path.
const ANSWER: &str = "process.version + ' ' + process.execPath";

pub(crate) fn parse_answer(text: &str) -> Option<(Version, PathBuf)> {
    let (version, path) = text.trim_end_matches(['\r', '\n']).split_once(' ')?;
    let path = PathBuf::from(path);
    let version = parse_version(version)?;
    path.is_absolute().then_some((version, path))
}

/// Asks `path` its version and its real program, a few seconds at most. Of our environment it gets
/// only HOME and PATH, which a version manager's shim needs; nothing like `NODE_OPTIONS` reaches it.
pub(crate) fn version_of(path: &Path) -> Option<(Version, PathBuf)> {
    if !path.is_file() {
        return None;
    }
    let mut command = Command::new(path);
    command.env_clear();
    for name in ["HOME", "USERPROFILE", "PATH", "SystemRoot"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let mut child =
        command.args(["-p", ANSWER]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut text = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut text).ok()?;
    parse_answer(&text)
}

/// Looks for Node on this computer, `own` (the Node this app downloaded) last.
pub(crate) fn find(own: Option<PathBuf>) -> Found {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    let list = |dir: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).collect()
    };
    let all = candidates(std::env::var_os("KRNL_NODE"), std::env::var_os("PATH"), home, own, list);
    choose(&all, version_of)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_read_from_node_s_answer() {
        assert_eq!(parse_version("v22.13.0\n"), Some(Version(22, 13, 0)));
        assert_eq!(parse_version("24.1.2"), Some(Version(24, 1, 2)));
        for bad in ["", "v22", "v22.13", "v22.13.0.1", "node 22.13.0", "v22.x.0"] {
            assert_eq!(parse_version(bad), None, "{bad}");
        }
        assert!(Version(22, 12, 9) < MINIMUM && Version(22, 13, 0) >= MINIMUM && Version(23, 0, 0) > MINIMUM);
    }

    #[cfg(unix)]
    #[test]
    fn candidates_put_the_explicit_path_and_path_first_and_newest_managed_versions_next() {
        let home = PathBuf::from("/home/me");
        let list = |dir: &Path| -> Vec<PathBuf> {
            if dir == Path::new("/home/me/.nvm/versions/node") {
                ["v20.11.0", "v22.14.0", "v22.9.0", "notes"].iter().map(|v| dir.join(v)).collect()
            } else {
                Vec::new()
            }
        };
        let found = candidates(
            Some("/custom/node".into()),
            Some("/usr/local/bin:relative/bin:/opt/homebrew/bin".into()),
            Some(home),
            Some("/data/node/v22.23.5/bin/node".into()),
            list,
        );
        assert_eq!(found[0], PathBuf::from("/custom/node"));
        assert_eq!(found[1], PathBuf::from("/usr/local/bin/node"));
        assert_eq!(found[2], PathBuf::from("/opt/homebrew/bin/node"));
        assert!(!found.iter().any(|p| p.starts_with("relative")));
        assert_eq!(found.iter().filter(|p| *p == Path::new("/usr/local/bin/node")).count(), 1);
        let nvm: Vec<&PathBuf> = found.iter().filter(|p| p.starts_with("/home/me/.nvm")).collect();
        assert_eq!(nvm[0], &PathBuf::from("/home/me/.nvm/versions/node/v22.14.0/bin/node"));
        assert_eq!(nvm[1], &PathBuf::from("/home/me/.nvm/versions/node/v22.9.0/bin/node"));
        assert_eq!(nvm[2], &PathBuf::from("/home/me/.nvm/versions/node/v20.11.0/bin/node"));
        // The app's own download comes last: a Node the person installed is used first.
        assert_eq!(found.last(), Some(&PathBuf::from("/data/node/v22.23.5/bin/node")));
    }

    #[test]
    fn the_first_new_enough_node_wins_and_an_old_one_is_named() {
        let paths: Vec<PathBuf> = ["a", "b", "c", "d"].iter().map(PathBuf::from).collect();
        // Each answers with its real program, as a shim does: that is the one chosen.
        let real = |p: &Path| p.with_extension("real");
        let versions = |p: &Path| match p.to_str() {
            Some("a") => None,
            Some("b") => Some((Version(20, 11, 0), real(p))),
            Some("c") => Some((Version(22, 14, 0), real(p))),
            Some("d") => Some((Version(24, 0, 0), real(p))),
            _ => None,
        };
        assert_eq!(choose(&paths, versions), Found::Ready { path: "c.real".into(), version: Version(22, 14, 0) });
        let old = |p: &Path| match p.to_str() {
            Some("b") => Some((Version(20, 11, 0), real(p))),
            Some("c") => Some((Version(22, 12, 0), real(p))),
            _ => None,
        };
        assert_eq!(choose(&paths, old), Found::TooOld { path: "c.real".into(), version: Version(22, 12, 0) });
        assert_eq!(choose(&paths, |_| None), Found::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn version_of_runs_the_program_and_reads_its_answer() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("krnl-node-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("node");
        // A shim: it answers with the program it really runs.
        std::fs::write(&fake, "#!/bin/sh\n[ \"$1\" = -p ] && echo 'v22.13.1 /opt/node 22/bin/node'\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(version_of(&fake), Some((Version(22, 13, 1), PathBuf::from("/opt/node 22/bin/node"))));
        assert_eq!(parse_answer("v22.13.1 relative/node\n"), None);
        assert_eq!(parse_answer("v22.13.1\n"), None);
        assert_eq!(version_of(&dir.join("absent")), None);
        let _ = std::fs::remove_dir_all(dir);
    }
}
