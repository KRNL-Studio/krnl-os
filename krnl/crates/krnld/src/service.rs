//! krnld as the person's own always-on service: a systemd user unit on Linux, a launchd agent on
//! macOS. It starts when they log in (on Linux also when the machine boots, where their services
//! may linger), and starts again whenever it stops. It runs as them, with the PATH their own
//! terminal has, so the agents it starts find the same `claude`, `codex` and node.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context};

/// Written into every service definition krnld writes, so krnld replaces or removes only its
/// own, and into every krnld binary, so installing over SSH replaces only a krnld.
pub const MARK: &str = "Written by krnld service install";

/// Names the KRNL OS app (krnl-desktop's bundle identifier) in a launchd agent. macOS tells the person that
/// krnld can run in the background, and with this it says KRNL OS. Without it, it says the program's name,
/// or the name on the certificate that signed it.
const APP_LINK: &str =
    "  <key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>studio.krnl.os</string>\n  </array>\n";
const PROGRAM_KEY: &str = "  <key>ProgramArguments</key>\n";

/// One krnld run by the service manager.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Service {
    /// The systemd unit `<name>.service`, the launchd label `studio.krnl.<name>`. `krnld` for the
    /// person's own; tests and a second krnld beside the first use another starting `krnld-`, so
    /// no other program's service can be named.
    pub name: String,
    /// The krnld binary it runs, and the arguments after it.
    pub program: PathBuf,
    pub args: Vec<String>,
    pub path_env: String,
}

/// What the service manager says of a service.
/// What an installed definition runs: a krnld, and its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Definition {
    pub program: PathBuf,
    pub args: Vec<String>,
}

impl Definition {
    /// The value it gives `flag`, as `--socket` in `serve --socket S`.
    pub fn arg(&self, flag: &str) -> Option<&str> {
        self.args.iter().position(|a| a == flag).and_then(|i| self.args.get(i + 1)).map(String::as_str)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub file: PathBuf,
    pub installed: bool,
    pub pid: Option<u32>,
    /// Linux only: whether the person's services run while they are not logged in.
    pub linger: Option<bool>,
}

impl Service {
    /// The service running `program serve` on `dirs`, named in full so the service uses the
    /// folders chosen here whatever its own environment would choose, with this process's PATH
    /// (see `with_terminal_path`). Refuses a name that is not `krnld` or `krnld-` and letters,
    /// digits, `-` and `_`, and a path a definition could not hold as it is.
    pub fn new(name: &str, program: PathBuf, dirs: &crate::paths::Dirs) -> anyhow::Result<Service> {
        let word = |r: &str| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if name != "krnld" && !name.strip_prefix("krnld-").is_some_and(word) {
            bail!("a service name is krnld, or krnld- followed by letters, digits, - and _");
        }
        let args = vec![
            "serve".into(),
            "--name".into(),
            name.into(),
            "--socket".into(),
            plain_path(&dirs.socket)?,
            "--state".into(),
            plain_path(&dirs.state)?,
        ];
        plain_path(&program)?;
        let path_env = std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into());
        Ok(Service { name: name.to_string(), program, args, path_env: merge_paths(None, &path_env) })
    }

    /// The same service with the PATH the person's own terminal has: their login shell's, run as
    /// an interactive login shell so their profile and rc files add what they add (Homebrew, nvm,
    /// `~/.local/bin`), followed by anything else on this process's PATH. A shell over SSH or a
    /// service manager's own PATH has far less. `KRNLD_RESOLVING_ENVIRONMENT=1` is set while the
    /// shell runs, so a profile can skip what it should not do then.
    pub fn with_terminal_path(self) -> Service {
        let path_env = merge_paths(login_shell_path().as_deref(), &self.path_env);
        Service { path_env, ..self }
    }

    /// The same service, running the device runner too (`serve --runner`) for the homes paired
    /// in its state folder, or only for `home` when one is named (`--home`).
    pub fn with_runner(mut self, home: Option<&str>) -> anyhow::Result<Service> {
        if !self.args.iter().any(|a| a == "--runner") {
            self.args.push("--runner".into());
        }
        if let Some(home) = home {
            let url = crate::homes::home_url(home)?;
            self.args.push("--home".into());
            self.args.push(url.as_str().trim_end_matches('/').to_owned());
        }
        Ok(self)
    }

    /// Where the definition goes.
    pub fn file(&self) -> anyhow::Result<PathBuf> {
        let home = home()?;
        if cfg!(target_os = "macos") {
            return Ok(home.join("Library/LaunchAgents").join(format!("{}.plist", self.label())));
        }
        let config = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()).map(PathBuf::from);
        Ok(config.unwrap_or_else(|| home.join(".config")).join("systemd/user").join(self.unit_name()))
    }

    pub fn label(&self) -> String {
        format!("studio.krnl.{}", self.name)
    }

    fn unit_name(&self) -> String {
        format!("{}.service", self.name)
    }

    /// The systemd user unit.
    pub fn unit(&self) -> String {
        let exec: Vec<String> = std::iter::once(self.program.display().to_string())
            .chain(self.args.clone())
            .map(|a| systemd_quote(&a))
            .collect();
        format!(
            "# {MARK}; krnld service uninstall removes it.\n\
             [Unit]\nDescription=KRNL helper (krnld)\n\n[Service]\nExecStart={}\nEnvironment={}\n\
             Restart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n",
            exec.join(" "),
            systemd_env_quote(&format!("PATH={}", self.path_env))
        )
    }

    /// The launchd agent. Its standard error goes to `log`.
    pub fn plist(&self, log: &Path) -> String {
        let args: String = std::iter::once(self.program.display().to_string())
            .chain(self.args.clone())
            .map(|a| format!("    <string>{}</string>\n", xml(&a)))
            .collect();
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
             <!-- {MARK}; krnld service uninstall removes it. -->\n\
             <plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{label}</string>\n\
             {APP_LINK}{PROGRAM_KEY}  <array>\n{args}  </array>\n\
             \x20 <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>{path}</string>\n  </dict>\n\
             \x20 <key>RunAtLoad</key>\n  <true/>\n\
             \x20 <key>KeepAlive</key>\n  <true/>\n\
             \x20 <key>ThrottleInterval</key>\n  <integer>5</integer>\n\
             \x20 <key>StandardErrorPath</key>\n  <string>{log}</string>\n</dict>\n</plist>\n",
            label = xml(&self.label()),
            path = xml(&self.path_env),
            log = xml(&log.display().to_string()),
        )
    }

    /// What the installed definition runs, if one is installed. Refuses a file at that place that
    /// krnld did not write.
    pub fn installed(&self) -> anyhow::Result<Option<Definition>> {
        let file = self.file()?;
        let text = match std::fs::read_to_string(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            read => read.with_context(|| format!("could not read {}", file.display()))?,
        };
        if !text.contains(MARK) {
            bail!("{} was not written by krnld, so it is left alone; give krnld another --name", file.display());
        }
        let words = if cfg!(target_os = "macos") {
            plist_words(&text)
        } else {
            text.lines().find_map(|l| l.strip_prefix("ExecStart=")).and_then(systemd_words)
        };
        match words {
            Some(mut words) if !words.is_empty() => {
                let program = words.remove(0).into();
                Ok(Some(Definition { program, args: words }))
            }
            _ => bail!("could not read what {} runs", file.display()),
        }
    }

    /// Whether launchd is already running the requested definition.
    pub fn launchd_install_is_noop(&self) -> anyhow::Result<bool> {
        Ok(self.plist_matches(&self.file()?, &self.launchd_log()?)? && self.main_pid()?.is_some())
    }

    /// Installs the definition and starts the service. A matching launchd job stays loaded.
    /// Returns notes for the person.
    pub fn install(&self, force: bool) -> anyhow::Result<Vec<String>> {
        let file = self.file()?;
        self.installed()?;
        std::fs::create_dir_all(file.parent().context("no folder for the service file")?)?;
        let mut notes = Vec::new();
        if cfg!(target_os = "macos") {
            let log = self.launchd_log()?;
            std::fs::create_dir_all(log.parent().context("no folder for the log")?)?;
            if !force && self.plist_matches(&file, &log)? {
                if let Some((domain, said)) = self.printed()? {
                    if launchd_pid(&said)?.is_none() {
                        run("launchctl", &["kickstart", &format!("{domain}/{}", self.label())])?;
                    }
                    return Ok(notes);
                }
            } else {
                // Leave the old definition on disk until launchd has let it go. A failed
                // bootout can then be retried without treating the old job as current.
                self.boot_out()?;
                write_definition(&file, &self.plist(&log), force)?;
            }
            notes.extend(bootstrap(&file)?);
        } else {
            let elsewhere = run("systemctl", &["--user", "show", "-p", "FragmentPath", "--value", &self.unit_name()])?;
            let elsewhere = elsewhere.trim();
            if !elsewhere.is_empty() && Path::new(elsewhere) != file {
                bail!(
                    "systemd already has a {} at {elsewhere}, so it is left alone; give krnld another --name",
                    self.unit_name()
                );
            }
            write_definition(&file, &self.unit(), false)?;
            run("systemctl", &["--user", "daemon-reload"])?;
            run("systemctl", &["--user", "enable", &self.unit_name()])?;
            run("systemctl", &["--user", "restart", &self.unit_name()])?;
            if linger() == Some(false) {
                let asked = run("loginctl", &["--no-ask-password", "enable-linger"]);
                if asked.is_err() || linger() != Some(true) {
                    notes.push(format!(
                        "krnld runs only while you are logged in to this machine. To keep it running after you \
                         log out and after a restart, ask an administrator to run: loginctl enable-linger {}",
                        std::env::var("USER").unwrap_or_else(|_| "<you>".into())
                    ));
                }
            }
        }
        Ok(notes)
    }

    fn launchd_log(&self) -> anyhow::Result<PathBuf> {
        let log = home()?.join("Library/Logs/KRNL").join(format!("{}.log", self.name));
        plain_path(&log)?;
        Ok(log)
    }

    fn plist_matches(&self, file: &Path, log: &Path) -> anyhow::Result<bool> {
        let text = match std::fs::read_to_string(file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            read => read.with_context(|| format!("could not read {}", file.display()))?,
        };
        let Some((path, _)) =
            text.split_once("    <key>PATH</key>\n    <string>").and_then(|(_, rest)| rest.split_once("</string>"))
        else {
            return Ok(false);
        };
        let path = unxml(path);
        // Keep the installed search order when the set of directories is the same.
        fn entries(path: &str) -> std::collections::BTreeSet<&str> {
            path.split(':').collect()
        }
        if entries(&path) != entries(&self.path_env) {
            return Ok(false);
        }
        Ok(text == Service { path_env: path, ..self.clone() }.plist(log))
    }

    /// Starts the new binary using the installed definition, keeping a loaded job registered.
    /// Returns the old pid, if any, so the caller can wait for the replacement.
    pub fn restart_launchd(&self) -> anyhow::Result<(Option<u32>, Option<String>)> {
        let Some((domain, said)) = self.printed()? else {
            return Ok((None, bootstrap(&self.file()?)?));
        };
        let target = format!("{domain}/{}", self.label());
        let pid = launchd_pid(&said)?;
        if pid.is_some() {
            // Give krnld time to finish shutting down. KeepAlive starts the new binary.
            run("launchctl", &["kill", "SIGTERM", &target])?;
        } else {
            run("launchctl", &["kickstart", &target])?;
        }
        Ok((pid, None))
    }

    /// Stops the service and removes its definition. Safe when it is not installed; refuses a
    /// definition krnld did not write.
    pub fn uninstall(&self) -> anyhow::Result<()> {
        let file = self.file()?;
        if self.installed()?.is_none() {
            return Ok(());
        }
        if cfg!(target_os = "macos") {
            self.boot_out()?;
            remove(&file)?;
        } else {
            let _ = run("systemctl", &["--user", "disable", "--now", &self.unit_name()]);
            remove(&file)?;
            run("systemctl", &["--user", "daemon-reload"])?;
            let _ = run("systemctl", &["--user", "reset-failed", &self.unit_name()]);
        }
        Ok(())
    }

    pub fn status(&self) -> anyhow::Result<Status> {
        let file = self.file()?;
        let installed = file.exists();
        let (pid, linger) = if cfg!(target_os = "macos") {
            let said = self.loaded().map(|(_, said)| said).unwrap_or_default();
            (launchd_pid(&said).ok().flatten(), None)
        } else {
            let said = run("systemctl", &["--user", "show", "-p", "MainPID", "--value", &self.unit_name()]);
            (said.ok().and_then(|s| s.trim().parse().ok()).filter(|&p| p != 0), linger())
        };
        Ok(Status { file, installed, pid, linger })
    }

    /// The pid of the krnld the service manager runs for this service, or None when it runs none.
    /// Unlike `status`, a service manager that does not answer is an error, not a stopped service.
    pub fn main_pid(&self) -> anyhow::Result<Option<u32>> {
        if cfg!(target_os = "macos") {
            let Some((_, said)) = self.printed()? else { return Ok(None) };
            launchd_pid(&said)
        } else {
            let said = run("systemctl", &["--user", "show", "-p", "MainPID", "--value", &self.unit_name()])?;
            let pid: u32 =
                said.trim().parse().with_context(|| format!("systemd gave {:?} as the service's pid", said.trim()))?;
            Ok((pid != 0).then_some(pid))
        }
    }

    /// The launchd domain the job is loaded in, and what `launchctl print` says of it.
    fn loaded(&self) -> Option<(String, String)> {
        launchd_domains().into_iter().find_map(|domain| {
            let said = run("launchctl", &["print", &format!("{domain}/{}", self.label())]).ok()?;
            Some((domain, said))
        })
    }

    /// As `loaded`, but a launchctl that fails for any reason other than not having the job in a
    /// domain is an error, so a launchd that does not answer never reads as a job not loaded.
    fn printed(&self) -> anyhow::Result<Option<(String, String)>> {
        // What launchctl print exits with for a job the domain does not have.
        const NOT_IN_DOMAIN: i32 = 113;
        // The GUI domain may be unavailable over SSH. The user domain can still have the job.
        const DOMAIN_UNSUPPORTED: i32 = 125;
        for domain in launchd_domains() {
            let job = format!("{domain}/{}", self.label());
            let out = Command::new("launchctl")
                .args(["print", &job])
                .stdin(Stdio::null())
                .output()
                .context("could not run launchctl")?;
            match out.status.code() {
                Some(0) => return Ok(Some((domain, String::from_utf8_lossy(&out.stdout).into_owned()))),
                Some(NOT_IN_DOMAIN) => {}
                Some(DOMAIN_UNSUPPORTED) if domain.starts_with("gui/") => {}
                _ => bail!("launchctl print {job} failed: {}", String::from_utf8_lossy(&out.stderr).trim()),
            }
        }
        Ok(None)
    }

    /// Takes the launchd job out of whichever domain has it and waits until launchd has let it
    /// go, so it can be loaded again.
    fn boot_out(&self) -> anyhow::Result<()> {
        let Some((domain, _)) = self.printed()? else { return Ok(()) };
        let target = format!("{domain}/{}", self.label());
        let out = run("launchctl", &["bootout", &target]);
        let deadline = Instant::now() + Duration::from_secs(10);
        while run("launchctl", &["print", &target]).is_ok() {
            if Instant::now() > deadline {
                let why = out.err().map(|e| format!(": {e:#}")).unwrap_or_default();
                bail!("launchd still has {target} loaded{why}");
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }
}

/// Adds the app to the launchd agents that run a krnld in `dir` and were written before krnld named it.
/// launchd keeps the job it has loaded; macOS reads the file when it next looks at the agent, at a login or
/// when it checks a krnld that has replaced the one it knew.
pub fn link_to_app(dir: &Path) -> anyhow::Result<()> {
    link_agents(&home()?.join("Library/LaunchAgents"), dir)
}

fn link_agents(agents: &Path, dir: &Path) -> anyhow::Result<()> {
    let dir = dir.canonicalize()?;
    let entries = match std::fs::read_dir(agents) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        read => read.with_context(|| format!("could not read {}", agents.display()))?,
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_str().is_some_and(|n| n.starts_with("studio.krnl.krnld") && n.ends_with(".plist")) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
        let program = plist_words(&text).and_then(|words| words.into_iter().next()).map(PathBuf::from);
        let runs_here = program.and_then(|p| p.parent()?.canonicalize().ok()).is_some_and(|d| d == dir);
        if runs_here && text.contains(MARK) && !text.contains("<key>AssociatedBundleIdentifiers</key>") {
            write_definition(
                &entry.path(),
                &text.replacen(PROGRAM_KEY, &format!("{APP_LINK}{PROGRAM_KEY}"), 1),
                false,
            )?;
        }
    }
    Ok(())
}

/// Whether this machine's service manager will take a service from this user: the systemd user
/// manager, or launchd. A machine with no user manager (a container, a CI runner's Linux user)
/// says why.
pub fn manager() -> anyhow::Result<()> {
    if cfg!(target_os = "macos") {
        run("launchctl", &["print", &launchd_domains()[1]]).map(drop)
    } else {
        run("systemctl", &["--user", "show-environment"]).map(drop)
    }
}

/// The person's two launchd domains: `gui/<uid>`, their desktop session, where launchd loads
/// LaunchAgents at login, and `user/<uid>`, the background one that is there without it.
fn launchd_domains() -> [String; 2] {
    let uid = crate::paths::uid();
    [format!("gui/{uid}"), format!("user/{uid}")]
}

fn bootstrap(file: &Path) -> anyhow::Result<Option<String>> {
    let [gui, user] = launchd_domains();
    let plist = file.display().to_string();
    if let Err(in_gui) = run("launchctl", &["bootstrap", &gui, &plist]) {
        // Over SSH, or with no one at the desktop, the desktop's domain may refuse it.
        run("launchctl", &["bootstrap", &user, &plist])
            .with_context(|| format!("launchd would not load it into {gui} either: {in_gui:#}"))?;
        return Ok(Some(format!(
            "launchd took krnld in the background ({user}), not the desktop session ({gui}); it moves to the \
             desktop session at the next login."
        )));
    }
    Ok(None)
}

/// A `key = value` field of the job itself in `launchctl print`'s output: a line one tab in. The
/// sections inside it have fields of their own one tab further in (a coalition's `state = active`).
fn launchd_field<'a>(said: &'a str, key: &str) -> Option<&'a str> {
    said.lines()
        .filter_map(|l| l.strip_prefix('\t').filter(|l| !l.starts_with('\t')))
        .find_map(|l| l.strip_prefix(key)?.trim_start().strip_prefix('=').map(str::trim))
}

/// The pid of a job from `launchctl print`'s output: None while it is not running, and an error
/// when the output gives no state, or says the job runs and gives no pid that can be read.
fn launchd_pid(said: &str) -> anyhow::Result<Option<u32>> {
    match launchd_field(said, "state") {
        Some("running") => {}
        Some(_) => return Ok(None),
        None => bail!("launchctl print gave no state for the service"),
    }
    let pid = launchd_field(said, "pid").context("launchd says the service is running but gives no pid")?;
    pid.parse().map(Some).with_context(|| format!("launchd gave {pid:?} as the service's pid"))
}

/// Linux: whether systemd keeps this user's services running while they are logged out.
fn linger() -> Option<bool> {
    let said = run("loginctl", &["show-user", &crate::paths::uid().to_string(), "-p", "Linger", "--value"]).ok()?;
    Some(said.trim() == "yes")
}

/// The PATH the person's login shell has, run as an interactive login shell as a terminal runs
/// it (see `Service::with_terminal_path`), within ten seconds. A program the profile leaves
/// running with the shell's output does not hold it up: the PATH is taken from the line the
/// shell prints, not from the end of its output.
fn login_shell_path() -> Option<String> {
    use std::io::BufRead;
    // A mark of this run's own, so nothing a profile prints can pass for the PATH.
    let said = format!("KRNLD_PATH_{}=", uuid::Uuid::now_v7().simple());
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/'))?;
    let mut child = Command::new(shell)
        .args(["-i", "-l", "-c", &format!("printf '\\n{said}%s\\n' \"$PATH\"")])
        .env("KRNLD_RESOLVING_ENVIRONMENT", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).lines() {
            match line {
                Ok(line) => match line.strip_prefix(said.as_str()) {
                    Some(path) => drop(tx.send(path.to_string())),
                    None => continue,
                },
                Err(_) => break,
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    let path = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok();
    while !matches!(child.try_wait(), Ok(Some(_))) {
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    path
}

/// `theirs` followed by the rest of `mine`, each folder once. A folder a definition could not
/// hold as it is (one with a control character) is left out.
fn merge_paths(theirs: Option<&str>, mine: &str) -> String {
    let mut seen = Vec::new();
    for dir in theirs.into_iter().flat_map(|p| p.split(':')).chain(mine.split(':')) {
        if !dir.is_empty() && !dir.chars().any(char::is_control) && !seen.contains(&dir) {
            seen.push(dir);
        }
    }
    seen.join(":")
}

/// A path as text a service definition holds as it is: UTF-8, with no control characters.
fn plain_path(path: &Path) -> anyhow::Result<String> {
    match path.to_str() {
        Some(p) if !p.chars().any(char::is_control) => Ok(p.to_string()),
        _ => bail!("{} has characters a service definition cannot hold", path.display()),
    }
}

fn home() -> anyhow::Result<PathBuf> {
    Ok(PathBuf::from(std::env::var_os("HOME").filter(|h| !h.is_empty()).context("HOME is not set")?))
}

/// Puts `text` in `file` if it changed or the write is forced. Written to a new file beside
/// it (never one that is there, nor where a link points), then renamed over it.
fn write_definition(file: &Path, text: &str, force: bool) -> anyhow::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if !force && std::fs::read_to_string(file).ok().as_deref() == Some(text) {
        return Ok(());
    }
    let name = file.file_name().context("no name for the service file")?.to_string_lossy();
    for n in 0..100u32 {
        let tmp = file.with_file_name(format!(".{name}.krnld-{}-{n}", std::process::id()));
        let mut f = match std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            opened => opened.with_context(|| format!("could not write {}", tmp.display()))?,
        };
        let written =
            f.write_all(text.as_bytes()).and_then(|()| f.sync_all()).and_then(|()| std::fs::rename(&tmp, file));
        if let Err(e) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(e).with_context(|| format!("could not write {}", file.display()));
        }
        return Ok(());
    }
    bail!("could not find a free name beside {}", file.display())
}

fn remove(file: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// Runs a service manager command, returning what it printed, or an error with what it said.
fn run(program: &str, args: &[&str]) -> anyhow::Result<String> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("could not run {program}"))?;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr);
        bail!("{program} {} failed: {}", args.join(" "), said.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A word of `ExecStart=` that systemd reads as it is: double-quoted, with `\` and `"` escaped,
/// and `$` and `%` doubled, since systemd would expand them there.
fn systemd_quote(s: &str) -> String {
    quote_for_systemd(s, true)
}

/// An `Environment=` assignment systemd reads as it is. There `$` is not expanded, so it is not
/// doubled; `%` still is.
fn systemd_env_quote(s: &str) -> String {
    quote_for_systemd(s, false)
}

fn quote_for_systemd(s: &str, dollars: bool) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' if dollars => out.push_str("$$"),
            '%' => out.push_str("%%"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The words of an `ExecStart=` line `systemd_quote` wrote, read back.
fn systemd_words(line: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut chars = line.chars();
    loop {
        match chars.find(|&c| c != ' ') {
            None => return Some(words),
            Some('"') => {}
            Some(_) => return None,
        }
        let mut word = String::new();
        loop {
            match chars.next()? {
                '"' => break,
                '\\' => word.push(chars.next()?),
                c @ ('$' | '%') if chars.next()? == c => word.push(c),
                '$' | '%' => return None,
                c => word.push(c),
            }
        }
        words.push(word);
    }
}

/// The `ProgramArguments` of a plist `Service::plist` wrote, read back.
fn plist_words(text: &str) -> Option<Vec<String>> {
    let (_, rest) = text.split_once("<key>ProgramArguments</key>")?;
    let (array, _) = rest.split_once("</array>")?;
    let words = array.lines().filter_map(|l| l.trim().strip_prefix("<string>")?.strip_suffix("</string>"));
    Some(words.map(unxml).collect())
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn unxml(s: &str) -> String {
    s.replace("&quot;", "\"").replace("&gt;", ">").replace("&lt;", "<").replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service() -> Service {
        Service {
            name: "krnld".into(),
            program: "/home/ada/My Apps/krnld".into(),
            args: vec!["serve".into(), "--dir".into(), "/tmp/k 1".into()],
            path_env: "/home/ada/.local/bin:/usr/bin:$weird%".into(),
        }
    }

    #[test]
    fn the_unit_runs_this_krnld_with_the_terminals_path_and_always_restarts_it() {
        let unit = service().unit();
        assert!(unit.contains("ExecStart=\"/home/ada/My Apps/krnld\" \"serve\" \"--dir\" \"/tmp/k 1\"\n"), "{unit}");
        assert!(unit.contains("Environment=\"PATH=/home/ada/.local/bin:/usr/bin:$weird%%\"\n"), "{unit}");
        assert!(unit.contains("Restart=always\n") && unit.contains("WantedBy=default.target\n"), "{unit}");
    }

    #[test]
    fn the_launchd_agent_runs_it_at_login_and_keeps_it_running() {
        let plist = Service { program: "/Users/ada/a&b/krnld".into(), ..service() }.plist(Path::new("/tmp/k.log"));
        assert!(plist.contains("<string>studio.krnl.krnld</string>"), "{plist}");
        assert!(plist.contains("<string>/Users/ada/a&amp;b/krnld</string>\n    <string>serve</string>"), "{plist}");
        assert!(plist.contains("<key>RunAtLoad</key>\n  <true/>"), "{plist}");
        assert!(plist.contains("<key>KeepAlive</key>\n  <true/>"), "{plist}");
    }

    #[test]
    fn the_launchd_agent_names_the_app_that_macos_shows_the_person() {
        let app: serde_json::Value = serde_json::from_str(include_str!("../../krnl-desktop/tauri.conf.json")).unwrap();
        let named = format!("<string>{}</string>", app["identifier"].as_str().unwrap());
        assert!(APP_LINK.contains(&named), "{APP_LINK}");
        assert!(service().plist(Path::new("/tmp/k.log")).contains(APP_LINK));
    }

    #[test]
    fn an_agent_written_before_krnld_named_the_app_is_given_it_and_is_then_the_one_krnld_writes() {
        let dir = std::env::temp_dir().join(format!("krnld-link-{}", uuid::Uuid::now_v7().simple()));
        let (bin, agents) = (dir.join("bin"), dir.join("agents"));
        for folder in [&bin, &agents, &dir.join("other")] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let log = dir.join("krnld.log");
        let mine = Service { program: bin.join("krnld"), ..service() };
        let before = |s: &Service| s.plist(&log).replace(APP_LINK, "");
        let write = |name: &str, text: &str| {
            let file = agents.join(name);
            std::fs::write(&file, text).unwrap();
            file
        };
        let old = write("studio.krnl.krnld.plist", &before(&mine));
        let elsewhere = before(&Service { program: dir.join("other/krnld"), ..mine.clone() });
        let theirs = before(&mine).replace(MARK, "Written by hand");
        let left = [
            (write("studio.krnl.krnld-other.plist", &elsewhere), elsewhere.clone()),
            (write("studio.krnl.krnld-theirs.plist", &theirs), theirs.clone()),
            (write("com.example.sync.plist", &before(&mine)), before(&mine)),
        ];
        assert!(!mine.plist_matches(&old, &log).unwrap());
        for _ in 0..2 {
            link_agents(&agents, &bin).unwrap();
            assert_eq!(std::fs::read_to_string(&old).unwrap(), mine.plist(&log));
        }
        assert!(mine.plist_matches(&old, &log).unwrap());
        for (file, text) in left {
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "{} is left alone", file.display());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn dirs(root: &str) -> crate::paths::Dirs {
        crate::paths::Dirs::under(Path::new(root))
    }

    #[test]
    fn a_service_serves_the_folders_chosen_when_it_was_installed() {
        let s = Service::new("krnld-2", "/opt/krnld".into(), &dirs("/srv/k")).unwrap();
        assert_eq!(s.args, ["serve", "--name", "krnld-2", "--socket", "/srv/k/krnld.sock", "--state", "/srv/k/state"]);
        assert_eq!(s.label(), "studio.krnl.krnld-2");
    }

    #[test]
    fn a_runner_service_can_be_kept_to_one_home() {
        let s = Service::new("krnld-d", "/opt/krnld".into(), &dirs("/k")).unwrap();
        let all = s.clone().with_runner(None).unwrap();
        assert_eq!(all.args[all.args.len() - 1], "--runner");
        let one = s.clone().with_runner(Some("http://127.0.0.1:4001/")).unwrap();
        assert_eq!(one.args[one.args.len() - 3..], ["--runner", "--home", "http://127.0.0.1:4001"]);
        assert!(s.with_runner(Some("http://10.0.0.2:1")).is_err(), "a key in the clear");
    }

    #[test]
    fn only_krnlds_own_names_can_be_given() {
        let named = |name: &str| Service::new(name, "/opt/krnld".into(), &dirs("/k")).is_ok();
        assert!(named("krnld") && named("krnld-test-1_a"));
        for name in ["syncthing", "krnldx", "krnld-", "krnld-a.b", "krnld-a/b", "krnld-a b", ""] {
            assert!(!named(name), "{name}");
        }
    }

    #[test]
    fn a_path_a_definition_cannot_hold_is_refused() {
        assert!(Service::new("krnld", "/opt/krnld".into(), &dirs("/tmp/a\u{1}")).is_err());
        assert!(Service::new("krnld", "/opt/kr\nld".into(), &dirs("/k")).is_err());
    }

    #[test]
    fn the_terminal_path_comes_first_and_keeps_everything_this_process_had_once_each() {
        let path = merge_paths(Some("/nvm/bin:/usr/bin"), "/only/here:/usr/bin:/only/here:/bad\x07");
        assert_eq!(path, "/nvm/bin:/usr/bin:/only/here");
    }

    #[test]
    fn a_launchd_definition_changes_when_path_membership_or_the_program_changes() {
        let dir = std::env::temp_dir().join(format!("krnld-plist-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("krnld.plist");
        let log = dir.join("krnld.log");
        let mut s = Service { path_env: "/a&b:/usr/bin".into(), ..service() };
        std::fs::write(&file, s.plist(&log)).unwrap();
        s.path_env = "/a&b:/usr/bin:/new".into();
        assert!(!s.plist_matches(&file, &log).unwrap());
        s.path_env = "/usr/bin:/a&b".into();
        assert!(s.plist_matches(&file, &log).unwrap());
        s.program = "/another/krnld".into();
        assert!(!s.plist_matches(&file, &log).unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn what_a_definition_runs_is_read_back_as_it_was_written() {
        let s = Service { program: "/Users/a\"d$a%\\/k&<r>".into(), ..service() };
        let unit = s.unit();
        let exec = unit.lines().find_map(|l| l.strip_prefix("ExecStart=")).unwrap();
        let mut want = vec![s.program.display().to_string()];
        want.extend(s.args.clone());
        assert_eq!(systemd_words(exec), Some(want.clone()), "{exec}");
        assert_eq!(plist_words(&s.plist(Path::new("/tmp/k.log"))), Some(want));
        assert!(unit.contains(MARK) && s.plist(Path::new("/l")).contains(MARK));
        assert_eq!(systemd_words("\"a$b\""), None, "a word systemd would expand is not one krnld wrote");
    }

    #[test]
    fn a_new_definition_is_written_beside_the_old_one_and_never_through_a_link() {
        let dir = std::env::temp_dir().join(format!("krnld-unit-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("krnld.service");
        let other = dir.join("report");
        std::fs::write(&other, "keep").unwrap();
        std::os::unix::fs::symlink(&other, dir.join("krnld.krnld-tmp")).unwrap();
        write_definition(&file, "one", false).unwrap();
        write_definition(&file, "two", false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "keep");
        let mut left: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["krnld.krnld-tmp", "krnld.service", "report"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// What `launchctl print gui/501/com.apple.Finder` said on macOS 26.7.1 (6 Nov 2026), with the
    /// name of the ssh agent's socket masked: a loaded LaunchAgent that is running.
    const RUNNING: &str = include_str!("../tests/fixtures/launchctl-print-running.txt");

    #[test]
    fn launchd_gives_the_pid_of_a_running_job_from_its_own_fields() {
        assert_eq!(launchd_pid(RUNNING).unwrap(), Some(1322));
        // The coalitions' `state = active` and the `job state` line are not the job's state.
        let stopped = RUNNING.replace("\n\tstate = running\n", "\n\tstate = not running\n");
        assert_ne!(stopped, RUNNING);
        assert_eq!(launchd_pid(&stopped).unwrap(), None);
    }

    #[test]
    fn a_launchd_job_said_to_run_with_no_readable_pid_is_an_error() {
        let no_pid = RUNNING.replace("\n\tpid = 1322\n", "\n");
        let bad_pid = RUNNING.replace("\n\tpid = 1322\n", "\n\tpid = (unknown)\n");
        let no_state = RUNNING.replace("\n\tstate = running\n", "\n");
        for said in [no_pid.as_str(), bad_pid.as_str(), no_state.as_str(), "Bad request.\n", ""] {
            assert_ne!(said, RUNNING);
            assert!(launchd_pid(said).is_err(), "{said:.80}");
        }
    }
}
