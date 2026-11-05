//! krnld as the person's own always-on service: a systemd user unit on Linux, a launchd agent on
//! macOS. It starts when they log in (on Linux also when the machine boots, where their services
//! may linger), and starts again whenever it stops. It runs as them, with the PATH their own
//! terminal has, so the agents it starts find the same `claude`, `codex` and node.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context};

/// One krnld run by the service manager.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Service {
    /// The systemd unit `<name>.service`, the launchd label `studio.krnl.<name>`. `krnld` for the
    /// person's own; tests and a second krnld beside the first use another.
    pub name: String,
    /// The krnld binary it runs, and the arguments after it.
    pub program: PathBuf,
    pub args: Vec<String>,
    pub path_env: String,
}

/// What the service manager says of a service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub file: PathBuf,
    pub installed: bool,
    pub pid: Option<u32>,
    /// Linux only: whether the person's services run while they are not logged in.
    pub linger: Option<bool>,
}

impl Service {
    /// The service running `program serve`, with `--dir dir` when given, and this process's
    /// PATH (see `with_terminal_path`).
    pub fn new(name: &str, program: PathBuf, dir: Option<&Path>) -> Service {
        let mut args = vec!["serve".to_string()];
        if let Some(dir) = dir {
            args.extend(["--dir".into(), dir.display().to_string()]);
        }
        let path_env = std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into());
        Service { name: name.to_string(), program, args, path_env }
    }

    /// The same service with the PATH the person's own terminal has: their login shell's, run as
    /// an interactive login shell so their profile and rc files add what they add (Homebrew, nvm,
    /// `~/.local/bin`), followed by anything else on this process's PATH. A shell over SSH or a
    /// service manager's own PATH has far less. `KRNLD_RESOLVING_ENVIRONMENT=1` is set while the
    /// shell runs, so a profile can skip what it should not do then.
    pub fn with_terminal_path(self) -> Service {
        let path_env = terminal_path(&self.path_env);
        Service { path_env, ..self }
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
            "[Unit]\nDescription=KRNL helper (krnld)\n\n[Service]\nExecStart={}\nEnvironment={}\n\
             Restart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n",
            exec.join(" "),
            systemd_quote(&format!("PATH={}", self.path_env))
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
             <plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{label}</string>\n\
             \x20 <key>ProgramArguments</key>\n  <array>\n{args}  </array>\n\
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

    /// Writes the definition and (re)starts the service with it, so it ends running this
    /// definition and this binary however often it is run. Returns notes for the person.
    pub fn install(&self) -> anyhow::Result<Vec<String>> {
        let file = self.file()?;
        std::fs::create_dir_all(file.parent().context("no folder for the service file")?)?;
        let mut notes = Vec::new();
        if cfg!(target_os = "macos") {
            let logs = home()?.join("Library/Logs/KRNL");
            std::fs::create_dir_all(&logs)?;
            write_if_changed(&file, &self.plist(&logs.join(format!("{}.log", self.name))))?;
            // Bootstrapping a label that is loaded fails, so the old one is taken out first.
            self.boot_out();
            let [gui, user] = launchd_domains();
            let plist = file.display().to_string();
            if let Err(in_gui) = run("launchctl", &["bootstrap", &gui, &plist]) {
                // Over SSH, or with no one at the desktop, the desktop's domain may refuse it.
                run("launchctl", &["bootstrap", &user, &plist])
                    .with_context(|| format!("launchd would not load it into {gui} either: {in_gui:#}"))?;
                notes.push(format!(
                    "launchd took krnld in the background ({user}), not the desktop session ({gui}); it moves to the \
                     desktop session at the next login."
                ));
            }
        } else {
            write_if_changed(&file, &self.unit())?;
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

    /// Stops the service and removes its definition. Safe when it is not installed.
    pub fn uninstall(&self) -> anyhow::Result<()> {
        let file = self.file()?;
        if cfg!(target_os = "macos") {
            self.boot_out();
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
            (said.contains("state = running").then(|| launchd_value(&said, "pid")).flatten(), None)
        } else {
            let said = run("systemctl", &["--user", "show", "-p", "MainPID", "--value", &self.unit_name()]);
            (said.ok().and_then(|s| s.trim().parse().ok()).filter(|&p| p != 0), linger())
        };
        Ok(Status { file, installed, pid, linger })
    }

    /// The launchd domain the job is loaded in, and what `launchctl print` says of it.
    fn loaded(&self) -> Option<(String, String)> {
        launchd_domains().into_iter().find_map(|domain| {
            let said = run("launchctl", &["print", &format!("{domain}/{}", self.label())]).ok()?;
            Some((domain, said))
        })
    }

    /// Takes the launchd job out of whichever domain has it and waits until launchd has let it
    /// go, so it can be loaded again.
    fn boot_out(&self) {
        let Some((domain, _)) = self.loaded() else { return };
        let target = format!("{domain}/{}", self.label());
        if run("launchctl", &["bootout", &target]).is_err() {
            return;
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while run("launchctl", &["print", &target]).is_ok() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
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

/// A `key = value` line of `launchctl print`.
fn launchd_value<T: std::str::FromStr>(said: &str, key: &str) -> Option<T> {
    said.lines().find_map(|l| l.trim().strip_prefix(key)?.trim().strip_prefix('=')?.trim().parse().ok())
}

/// Linux: whether systemd keeps this user's services running while they are logged out.
fn linger() -> Option<bool> {
    let said = run("loginctl", &["show-user", &crate::paths::uid().to_string(), "-p", "Linger", "--value"]).ok()?;
    Some(said.trim() == "yes")
}

/// The login shell's PATH followed by the rest of `mine` (see `Service::with_terminal_path`).
fn terminal_path(mine: &str) -> String {
    let theirs = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).and_then(|shell| {
        const MARK: &str = "KRNLD_PATH=";
        let child = Command::new(shell)
            .args(["-i", "-l", "-c", &format!("printf '\\n{MARK}%s\\n' \"$PATH\"")])
            .env("KRNLD_RESOLVING_ENVIRONMENT", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let out = wait_for(child, Duration::from_secs(10))?;
        out.lines().rev().find_map(|l| l.strip_prefix(MARK)).map(str::to_string)
    });
    let mut seen = Vec::new();
    for dir in theirs.iter().flat_map(|p| p.split(':')).chain(mine.split(':')) {
        if !dir.is_empty() && !seen.contains(&dir) {
            seen.push(dir);
        }
    }
    seen.join(":")
}

/// What a child printed, if it finished in time; it is killed if not.
fn wait_for(mut child: std::process::Child, limit: Duration) -> Option<String> {
    use std::io::Read;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        out
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok().map(|out| String::from_utf8_lossy(&out).into_owned())
}

fn home() -> anyhow::Result<PathBuf> {
    Ok(PathBuf::from(std::env::var_os("HOME").filter(|h| !h.is_empty()).context("HOME is not set")?))
}

fn write_if_changed(file: &Path, text: &str) -> anyhow::Result<()> {
    if std::fs::read_to_string(file).ok().as_deref() != Some(text) {
        let tmp = file.with_extension("krnld-tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, file)?;
    }
    Ok(())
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

/// A value systemd reads as one word whatever it holds: double-quoted, with `\` and `"` escaped,
/// and `$` and `%` doubled, since systemd would expand them.
fn systemd_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' => out.push_str("$$"),
            '%' => out.push_str("%%"),
            '\n' => out.push_str("\\n"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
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
        assert!(unit.contains("Environment=\"PATH=/home/ada/.local/bin:/usr/bin:$$weird%%\"\n"), "{unit}");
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
    fn a_service_for_another_folder_serves_that_folder() {
        let s = Service::new("krnld-2", "/opt/krnld".into(), Some(Path::new("/srv/k")));
        assert_eq!(s.args, ["serve", "--dir", "/srv/k"]);
        assert_eq!(s.label(), "studio.krnl.krnld-2");
    }

    #[test]
    fn the_terminal_path_keeps_everything_this_process_had_once_each() {
        let path = terminal_path("/only/here:/usr/bin:/only/here");
        let dirs: Vec<&str> = path.split(':').collect();
        assert!(dirs.contains(&"/only/here") && dirs.contains(&"/usr/bin"), "{path}");
        assert_eq!(dirs.iter().filter(|d| **d == "/only/here").count(), 1, "{path}");
    }

    #[test]
    fn launchctl_print_is_read_for_its_values() {
        let said = "gui/501/studio.krnl.krnld = {\n\tstate = running\n\tpid = 4242\n\tprogram = /x\n}\n";
        assert_eq!(launchd_value::<u32>(said, "pid"), Some(4242));
        assert_eq!(launchd_value::<String>(said, "state").as_deref(), Some("running"));
        assert_eq!(launchd_value::<u32>(said, "missing"), None);
    }
}
