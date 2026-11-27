#![deny(clippy::large_futures)]

//! The `krnld` command: the daemon itself, the bridge SSH runs, and a small terminal client.
//!
//! ```text
//! krnld [serve] [--runner --config FILE]   run the daemon (a service manager starts it)
//! krnld pipe                          join stdin and stdout to the local daemon (for SSH)
//! krnld ls                            list sessions
//! krnld new <claude|codex|shell> [--cwd D] [--title T] [-- ARGS...]
//! krnld attach <session> [--watch] [--from screen|start|N]    Ctrl-] detaches
//! krnld end <session>
//! krnld service install|uninstall|status [--name krnld-N] [--force]
//! krnld install --ssh HOST [--trust FINGERPRINT] [--binary FILE] [--force]
//! krnld update [--check] [--name krnld-N] [--force] [--from URL]
//! krnld version
//! ```
//! `service install` makes this krnld the person's own service (systemd --user on Linux, launchd
//! on macOS), started at login and again whenever it stops; `install --ssh` puts it on another
//! machine and does the same there. They and `service uninstall` refuse to replace or stop a
//! krnld that is running sessions, since they would end, unless given `--force`, and the krnld
//! starts no new session meanwhile. `--name` runs a second service beside the first.
//! `update` puts KRNL's newest signed release in place of this krnld and restarts the service
//! that runs it, if one does; `--check` only says whether there is one, and `--from` reads the
//! release manifest at another address, still taking only releases signed by KRNL's key. A
//! service's krnld also updates itself: it looks every 6 hours, and takes a release once no
//! session is running.
//! `serve --runner --config FILE` also runs the device runner: it claims KRNL OS runs addressed to
//! the agents in FILE and runs each in a terminal of this krnld. Only with both: the runner never
//! starts from `~/.atlas/agent.json` on its own, which the atlas-runner already on a device reads,
//! and two runners on one config would claim the same runs. A TERM or Ctrl-C stops its runs and
//! waits for their last reports before krnld exits.
//! Every command takes `--dir D` to use one folder for the socket and state instead of the
//! platform's defaults. `ls`, `new`, `attach` and `end` take `--ssh HOST` to reach the krnld on
//! another machine instead, as `ssh HOST` would reach it; a host never seen before is refused with
//! its key's fingerprint, and `--trust FINGERPRINT` trusts it once that has been checked.

use std::path::PathBuf;

use anyhow::{bail, Context};
use krnld::paths::Dirs;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == "--runner-exec") {
        let code = krnld::runner::exec_target(&args[1..]).unwrap_or_else(|e| {
            eprintln!("krnld: {e:#}");
            127
        });
        std::process::exit(code);
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("KRNLD_LOG").unwrap_or_else(|_| "krnld=info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("a tokio runtime");
    if let Err(e) = runtime.block_on(run(args)) {
        eprintln!("krnld: {e:#}");
        std::process::exit(1);
    }
}

struct Args {
    words: Vec<String>,
    dir: Option<PathBuf>,
    flags: Vec<(String, Option<String>)>,
    rest: Vec<String>,
}

impl Args {
    fn parse(raw: Vec<String>) -> anyhow::Result<Args> {
        let mut a = Args { words: Vec::new(), dir: None, flags: Vec::new(), rest: Vec::new() };
        let mut it = raw.into_iter();
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--" => {
                    a.rest = it.collect();
                    break;
                }
                "--dir" => a.dir = Some(it.next().context("--dir needs a folder")?.into()),
                "--watch" | "--force" | "--check" | "--runner" => a.flags.push((arg, None)),
                f if f.starts_with("--") => {
                    let value = it.next().with_context(|| format!("{f} needs a value"))?;
                    a.flags.push((arg, Some(value)));
                }
                _ => a.words.push(arg),
            }
        }
        Ok(a)
    }

    fn flag(&self, name: &str) -> Option<&str> {
        self.flags.iter().find(|(n, _)| n == name).and_then(|(_, v)| v.as_deref())
    }

    fn has(&self, name: &str) -> bool {
        self.flags.iter().any(|(n, _)| n == name)
    }

    /// `--dir`'s folders, or the platform's; `--socket` and `--state`, which a service's
    /// definition gives, name each one instead.
    fn dirs(&self) -> anyhow::Result<Dirs> {
        let (socket, state) = (self.flag("--socket"), self.flag("--state"));
        let mut dirs = match (&self.dir, socket, state) {
            (Some(d), _, _) => Dirs::under(d),
            (None, Some(socket), Some(state)) => Dirs { socket: socket.into(), state: state.into() },
            _ => Dirs::for_user()?,
        };
        if let Some(socket) = socket {
            dirs.socket = socket.into();
        }
        if let Some(state) = state {
            dirs.state = state.into();
        }
        Ok(dirs)
    }
}

async fn run(raw: Vec<String>) -> anyhow::Result<()> {
    let a = Args::parse(raw)?;
    let word = a.words.first().map(String::as_str).unwrap_or("serve");
    match word {
        "version" => {
            println!("krnld {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        #[cfg(unix)]
        _ => unix::run(word, &a).await,
        #[cfg(not(unix))]
        _ => bail!("krnld does not run on this platform yet"),
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use krnld::client::Client;
    use krnld::protocol::{Frame, Viewer};
    use serde_json::{json, Value};
    use std::path::Path;
    use tokio::io::AsyncWriteExt;

    pub async fn run(word: &str, a: &Args) -> anyhow::Result<()> {
        let dirs = a.dirs()?;
        match word {
            "serve" => {
                let daemon = krnld::daemon::Daemon::open(&dirs.state)?;
                let runner = runner(a, &daemon)?;
                // A service's krnld keeps itself current (its definition names the service); one
                // started by hand or by a test does not.
                let exe = this_krnld();
                // Its runner's config can turn the scheduled updates off (`"autoUpdate": false`),
                // and an Update press the runner hears of goes to them (KOB-246).
                let kept = match (a.flag("--name"), &exe) {
                    (Some(_), Ok(exe)) => {
                        let auto = runner.as_ref().is_none_or(|r| r.hub.cfg.auto_update);
                        let kept = std::sync::Arc::new(krnld::update::Updates::new(&dirs.state, auto));
                        if let Some(r) = &runner {
                            r.set_updates(kept.clone());
                        }
                        Some((exe, kept))
                    }
                    _ => None,
                };
                let updates = async {
                    match &kept {
                        Some((exe, kept)) => {
                            krnld::update::keep_current(&daemon, &krnld::update::Source::krnl(), exe, kept).await
                        }
                        None => std::future::pending().await,
                    }
                };
                // Caught before the runner starts anything, so no signal can end krnld without
                // stopping its runs.
                let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
                let mut int = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
                // The runner's loop is a task of its own, so a signal never drops it in the
                // middle of a claim: the claim is answered and counted while the shutdown below
                // waits, and a run it won is reported as stopped rather than left claimed.
                if let Some(r) = runner.clone() {
                    tokio::spawn(async move {
                        if let Err(e) = r.run_loop().await {
                            // A key the hub rejects stops the runner and its runs (TS: the runner
                            // exits), not the terminals.
                            tracing::error!("the runner stopped: {e:#}");
                            r.shutdown().await;
                        }
                    });
                }
                let stopped = tokio::select! {
                    r = krnld::daemon::listen(daemon.clone(), &dirs.socket) => r,
                    (version, _held) = updates => {
                        // No run is going: the update waited for every session to end, and the
                        // runner claims nothing while krnld is being replaced.
                        if let Some(r) = &runner {
                            r.shutdown().await;
                        }
                        tracing::info!("krnld {version} is in place; stopping so the service starts it");
                        std::process::exit(RESTART)
                    }
                    _ = int.recv() => Ok(()),
                    _ = term.recv() => Ok(()),
                };
                // krnld is about to exit: a connection still open starts no terminal while the
                // runner's runs end, and the runs start nothing more either.
                if let Some(r) = &runner {
                    r.stop();
                }
                daemon.stop_sessions_starting();
                if let Some(r) = &runner {
                    r.shutdown().await;
                }
                stopped
            }
            "pipe" => {
                let mut socket = krnld::client::connect_local(&dirs.socket).await?;
                let mut stdio = tokio::io::join(tokio::io::stdin(), tokio::io::stdout());
                tokio::io::copy_bidirectional(&mut stdio, &mut socket).await?;
                Ok(())
            }
            "ls" => {
                let c = connect(a, &dirs).await?;
                let reply = c.request(json!({ "t": "sessions" })).await?;
                for s in reply["sessions"].as_array().into_iter().flatten() {
                    println!(
                        "{}  {:<7}  {:<6}  {:>3} watching  {}",
                        s["id"].as_str().unwrap_or("?"),
                        s["state"].as_str().unwrap_or("?"),
                        s["kind"].as_str().unwrap_or("?"),
                        s["viewers"],
                        s["title"].as_str().unwrap_or(""),
                    );
                }
                Ok(())
            }
            "new" => {
                let kind = a.words.get(1).context("new needs a kind: claude, codex or shell")?;
                let (cols, rows) = terminal_size().unwrap_or((120, 40));
                let c = connect(a, &dirs).await?;
                let reply = c
                    .request(json!({
                        "t": "spawn", "kind": kind, "cwd": a.flag("--cwd"), "title": a.flag("--title"),
                        "args": a.rest, "cols": cols, "rows": rows,
                    }))
                    .await?;
                println!("{}", reply["session"]["id"].as_str().unwrap_or("?"));
                Ok(())
            }
            "end" => {
                let id = a.words.get(1).context("end needs a session")?;
                connect(a, &dirs).await?.request(json!({ "t": "end", "session": id })).await?;
                Ok(())
            }
            "attach" => {
                let id = a.words.get(1).context("attach needs a session")?;
                let c = connect(a, &dirs).await?;
                attach(c, id, a.has("--watch"), a.flag("--from").unwrap_or("screen")).await
            }
            "service" => service(a, &dirs).await,
            "update" => update(a).await,
            "install" => {
                let machine = a.flag("--ssh").context("install needs --ssh HOST: the machine to install krnld on")?;
                let o = krnld::install::Install {
                    ssh: krnld::ssh::Options { trust: a.flag("--trust").map(String::from), ..Default::default() },
                    binary: a.flag("--binary").map(PathBuf::from),
                    bin_dir: None,
                    service_args: Vec::new(),
                    force: a.has("--force"),
                };
                let done = krnld::install::over_ssh(machine, &o, |step| eprintln!("krnld: {step}")).await;
                let done = match done {
                    Err(e) => match e.downcast_ref::<krnld::ssh::SshError>() {
                        Some(krnld::ssh::SshError::UnknownHost { fingerprint, .. }) => {
                            bail!("{e}. Once it is, add --trust {fingerprint}")
                        }
                        _ => return Err(e),
                    },
                    Ok(done) => done,
                };
                if !done.said.is_empty() {
                    println!("{}", done.said);
                }
                println!("{} is on {} and answering.", done.version, done.host);
                Ok(())
            }
            other => bail!("unknown command {other}"),
        }
    }

    /// The device runner `serve` runs beside the terminals, with `--runner` and `--config FILE`
    /// only (see the module's notes).
    fn runner(
        a: &Args,
        daemon: &std::sync::Arc<krnld::daemon::Daemon>,
    ) -> anyhow::Result<Option<std::sync::Arc<krnld::runner::Runner>>> {
        use krnld::runner::{load_config, scopes_work, PtyLauncher, Runner};
        let config = a.flag("--config");
        if !a.has("--runner") {
            if config.is_some() {
                bail!("--config is the runner's config; give --runner too to run it");
            }
            return Ok(None);
        }
        let Some(config) = config.filter(|c| !c.is_empty()) else {
            bail!(
                "--runner needs --config FILE: the runner's config, named here, never ~/.atlas/agent.json by default"
            );
        };
        // Resolved as the TS runner resolves --config.
        let path = krnld::runner::config_path(Some(config));
        let cfg = load_config(&path)?;
        let home = std::env::var_os("HOME").map(PathBuf::from).context("HOME is not set")?;
        let launcher =
            std::sync::Arc::new(PtyLauncher::new(daemon.clone(), home, scopes_work(), std::env::current_exe()?));
        let runner = Runner::new(cfg, launcher)?;
        tracing::info!("the runner claims runs for {} as {}", path.display(), runner.hub.speaker);
        Ok(Some(std::sync::Arc::new(runner)))
    }

    /// How a service's krnld exits once a new krnld is in place, for its service manager to start
    /// that one: the runner's restart code.
    const RESTART: i32 = 75;

    /// Where this krnld's own binary is.
    fn this_krnld() -> anyhow::Result<PathBuf> {
        let program = std::env::current_exe().context("could not tell where this krnld is")?;
        Ok(program.canonicalize().unwrap_or(program))
    }

    /// `krnld update`: KRNL's newest release in place of this krnld, then the service that runs
    /// this krnld, if one does, restarted on it.
    /// Like `service install`, it refuses to replace a krnld running sessions unless `--force`,
    /// and that krnld starts none meanwhile. Nothing changes until the release is checked.
    async fn update(a: &Args) -> anyhow::Result<()> {
        use krnld::update::{Source, MANIFEST_URL, PUBLIC_KEY};
        let source = Source { manifest: a.flag("--from").unwrap_or(MANIFEST_URL).into(), key: PUBLIC_KEY.into() };
        let running = krnld::update::running();
        let Some(release) = krnld::update::check(&source, &running).await? else {
            println!("krnld {running} is up to date.");
            return Ok(());
        };
        if a.has("--check") {
            println!("krnld {} is out; this is {running}. krnld update puts it in.", release.version);
            return Ok(());
        }
        let exe = this_krnld()?;
        let name = a.flag("--name").unwrap_or("krnld");
        let _one = cfg!(target_os = "macos").then(lock_service).transpose()?;
        let service = krnld::service::Service::new(name, exe.clone(), &Dirs::for_user()?)?;
        let installed = service.installed()?;
        let force = a.has("--force");
        // The service runs this krnld when its definition names this file, through a link or not.
        let ours = installed.as_ref().filter(|d| std::fs::canonicalize(&d.program).is_ok_and(|p| p == exe));
        let restart = match ours {
            Some(d) => {
                let what = |flag: &str| {
                    d.arg(flag).map(String::from).with_context(|| format!("the {name} service names no {flag}"))
                };
                Some((what("--socket")?, what("--state")?))
            }
            None => None,
        };
        // Hold the service's krnld and check it is the one the service manager runs before
        // fetching the binary.
        let _held = match &restart {
            Some((socket, _)) => {
                let held = hold(&[PathBuf::from(socket)], force).await?;
                if !force {
                    runs_at(&service, name, Path::new(socket)).await?;
                }
                held
            }
            None => Vec::new(),
        };
        let binary = release.fetch(&source).await?;
        let (to, version) = (exe.clone(), release.version.clone());
        tokio::task::spawn_blocking(move || krnld::update::put(&to, &binary, &version)).await??;
        println!("krnld {} is at {}.", release.version, exe.display());
        match (restart, installed) {
            (Some((socket, _)), _) if cfg!(target_os = "macos") => {
                let (previous, note) = service.restart_launchd().with_context(|| {
                    format!("could not restart the {name} service; run krnld service install --name {name} --force")
                })?;
                print_notes(note);
                wait_for_service(&service, Path::new(&socket), previous).await?;
            }
            (Some((socket, state)), _) => {
                let mut args = vec!["service", "install", "--name", name, "--socket", &socket, "--state", &state];
                if force {
                    args.push("--force");
                }
                let done = tokio::process::Command::new(&exe).args(&args).status().await?;
                if !done.success() {
                    bail!("the {name} service did not restart on it; run krnld service install --name {name}");
                }
            }
            (None, Some(d)) => {
                println!("The {name} service runs {}, not this krnld, so it is as it was.", d.program.display())
            }
            (None, None) => {}
        }
        Ok(())
    }

    async fn service(a: &Args, dirs: &Dirs) -> anyhow::Result<()> {
        let name = a.flag("--name").unwrap_or("krnld");
        let program = this_krnld()?;
        let dirs = Dirs { socket: std::path::absolute(&dirs.socket)?, state: std::path::absolute(&dirs.state)? };
        let dirs = &dirs;
        let s = krnld::service::Service::new(name, program, dirs)?;
        let force = a.has("--force");
        // One install or uninstall of a service at a time, so one cannot replace the krnld another
        // has just checked and started.
        let _one = match a.words.get(1).map(String::as_str) {
            Some("install" | "uninstall") => Some(lock_service()?),
            _ => None,
        };
        match a.words.get(1).map(String::as_str) {
            Some("install") => {
                krnld::service::manager().context("this machine's service manager does not answer")?;
                // A Unix socket's path has room for 103 bytes on macOS and 107 on Linux; a krnld
                // given a longer one could never start.
                let room = if cfg!(target_os = "macos") { 103 } else { 107 };
                if dirs.socket.as_os_str().len() > room {
                    bail!(
                        "krnld's socket would be {}, which is longer than the {room} bytes a socket's path can be; \
                         use a shorter --dir",
                        dirs.socket.display()
                    );
                }
                // Older updaters hand off to the new binary with both paths from the plist.
                // Keep that definition and restart even on the first update to this version.
                let update_handoff = !force
                    && cfg!(target_os = "macos")
                    && a.flag("--socket").is_some()
                    && a.flag("--state").is_some()
                    && s.installed()?.is_some_and(|d| d.program == s.program && d.args == s.args);
                let s = if update_handoff { s } else { s.with_terminal_path() };
                let unchanged =
                    !force && cfg!(target_os = "macos") && (update_handoff || s.launchd_install_is_noop()?);
                // The SSH installer also puts a binary at the stable program path.
                let restart = update_handoff || std::env::var("KRNLD_RESTART_SERVICE").as_deref() == Ok("1");
                if unchanged && !restart {
                    return wait_for_service(&s, &dirs.socket, None).await;
                }
                // The krnld the service runs now, and any at the new folder, stop starting
                // sessions until this ends: it has replaced them, or failed and left them be.
                let mut sockets = vec![dirs.socket.clone()];
                let serves = serving(&s)?;
                sockets.extend(serves.clone());
                let _held = hold(&sockets, force).await?;
                if let (Some(socket), false) = (&serves, force) {
                    runs_at(&s, name, socket).await?;
                }
                let previous = if unchanged {
                    let (previous, note) = s.restart_launchd()?;
                    print_notes(note);
                    previous
                } else {
                    print_notes(s.install(force)?);
                    None
                };
                wait_for_service(&s, &dirs.socket, previous).await
            }
            Some("uninstall") => {
                let _held = hold(&serving(&s)?.into_iter().collect::<Vec<_>>(), force).await?;
                s.uninstall()?;
                println!("krnld is no longer a service here.");
                Ok(())
            }
            Some("status") => {
                let st = s.status()?;
                match (st.installed, st.pid) {
                    (false, _) => println!("not installed ({} does not exist)", st.file.display()),
                    (true, Some(pid)) => println!("running, pid {pid} ({})", st.file.display()),
                    (true, None) => println!("installed but not running ({})", st.file.display()),
                }
                if st.linger == Some(false) {
                    println!("it runs only while you are logged in (loginctl enable-linger is off)");
                }
                Ok(())
            }
            _ => bail!("service takes install, uninstall or status"),
        }
    }

    fn print_notes(notes: impl IntoIterator<Item = String>) {
        for note in notes {
            eprintln!("krnld: {note}");
        }
    }

    async fn wait_for_service(s: &krnld::service::Service, socket: &Path, previous: Option<u32>) -> anyhow::Result<()> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            if let Some(pid) = s.status()?.pid.filter(|&pid| Some(pid) != previous) {
                if krnld::client::connect_local(socket).await.is_ok() {
                    println!("krnld is running as a service ({}), pid {pid}.", s.file()?.display());
                    return Ok(());
                }
            }
            if std::time::Instant::now() > deadline {
                let name = &s.name;
                let log = if cfg!(target_os = "macos") {
                    format!("~/Library/Logs/KRNL/{name}.log")
                } else {
                    format!("journalctl --user -u {name}")
                };
                bail!("krnld is not answering at {}; see {log}", socket.display());
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }

    /// The socket of the krnld the installed service runs, if one is installed, as its definition
    /// names it (`--socket`), whatever this process's environment would choose.
    fn serving(s: &krnld::service::Service) -> anyhow::Result<Option<PathBuf>> {
        let Some(d) = s.installed()? else { return Ok(None) };
        match d.arg("--socket") {
            Some(socket) => Ok(Some(socket.into())),
            None => bail!("could not tell which socket {} serves", s.file()?.display()),
        }
    }

    /// Holds this user's lock for installing or uninstalling a service, beside their own socket.
    fn lock_service() -> anyhow::Result<std::fs::File> {
        let mine = Dirs::for_user()?;
        let dir = mine.socket.parent().context("no folder for krnld's socket")?;
        krnld::paths::private_dir(dir)?;
        let file = dir.join("service.lock");
        krnld::paths::lock(&file).with_context(|| format!("could not lock {}", file.display()))
    }

    /// Checks that the krnld the service manager runs for `s` is the one at `socket`, its
    /// definition's: the definition on disk may not be the one loaded (a drop-in, or a change not
    /// reloaded yet), and restarting the service would then end the sessions of a krnld nobody
    /// has held.
    async fn runs_at(s: &krnld::service::Service, name: &str, socket: &Path) -> anyhow::Result<()> {
        let Some(main) = s.main_pid().context("could not ask the service manager which krnld it runs")? else {
            return Ok(());
        };
        let at = pid_at(socket).await;
        if at != Some(main) {
            let at = at.map_or("no krnld".to_string(), |p| format!("pid {p}"));
            bail!(
                "the {name} service runs pid {main}, but at {} there is {at}, so its definition on disk is not \
                 the one it runs. Nothing has changed; run systemctl --user daemon-reload, or remove what overrides \
                 it, and try again",
                socket.display()
            );
        }
        Ok(())
    }

    /// The process listening at `socket`, if one is.
    async fn pid_at(socket: &Path) -> Option<u32> {
        let stream = tokio::net::UnixStream::connect(socket).await.ok()?;
        stream.peer_cred().ok()?.pid().and_then(|p| u32::try_from(p).ok())
    }

    /// Asks the krnld at each socket to retire: to start no sessions while the returned clients
    /// stay open. Refuses, unless `force`, when one is running sessions, which would end, or
    /// answers there but cannot be asked. A socket nothing answers at needs nothing.
    async fn hold(sockets: &[PathBuf], force: bool) -> anyhow::Result<Vec<Client>> {
        let again = "Run again with --force to replace it anyway";
        let mut held = Vec::new();
        for (i, socket) in sockets.iter().enumerate() {
            if sockets[..i].contains(socket) {
                continue;
            }
            match std::os::unix::net::UnixStream::connect(socket) {
                Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {
                    continue
                }
                _ => {}
            }
            let viewer = Viewer { name: "krnld service".into(), device: host() };
            let asked = match Client::connect(socket, viewer, "krnld-service").await {
                Ok(c) => c.request(json!({ "t": "retire", "force": force })).await.map(|_| c).map_err(Into::into),
                Err(e) => Err(e),
            };
            // A krnld putting a new release of itself in place is about to exit; holding it, or
            // going on without holding it, would be holding nothing.
            let itself = |e: &anyhow::Error| {
                matches!(e.downcast_ref::<krnld::client::ClientError>(),
                    Some(krnld::client::ClientError::Refused(p)) if p.message.contains("new release of itself"))
            };
            match asked {
                Ok(c) => held.push(c),
                Err(e) if itself(&e) => bail!("{e:#} Run this again once it has restarted."),
                Err(_) if force => {}
                Err(e) => match e.downcast_ref::<krnld::client::ClientError>() {
                    Some(krnld::client::ClientError::Refused(p)) if p.code == krnld::protocol::Code::Busy => {
                        bail!("{} {again}", p.message)
                    }
                    _ => {
                        bail!("a krnld answers at {} but could not be asked to stop ({e:#}). {again}", socket.display())
                    }
                },
            }
        }
        Ok(held)
    }

    async fn connect(a: &Args, dirs: &Dirs) -> anyhow::Result<Client> {
        let viewer = Viewer { name: std::env::var("USER").unwrap_or_else(|_| "someone".into()), device: host() };
        let client = concat!("krnld-cli/", env!("CARGO_PKG_VERSION"));
        match a.flag("--ssh") {
            Some(machine) => {
                let o = krnld::ssh::Options { trust: a.flag("--trust").map(String::from), ..Default::default() };
                match krnld::ssh::connect(machine, viewer, client, &o).await {
                    Ok(c) => Ok(c),
                    Err(e @ krnld::ssh::SshError::UnknownHost { .. }) => {
                        let krnld::ssh::SshError::UnknownHost { fingerprint, .. } = &e else { unreachable!() };
                        bail!("{e}. Once it is, add --trust {fingerprint}")
                    }
                    Err(e) => Err(e.into()),
                }
            }
            None => Client::connect(&dirs.socket, viewer, client).await,
        }
    }

    fn host() -> String {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname(2) writes at most `buf.len()` bytes into `buf`.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
            return String::new();
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    }

    fn terminal_size() -> Option<(u16, u16)> {
        // SAFETY: TIOCGWINSZ fills a winsize struct we own.
        unsafe {
            let mut ws: libc::winsize = std::mem::zeroed();
            (libc::ioctl(1, libc::TIOCGWINSZ, &mut ws) == 0 && ws.ws_col > 0).then_some((ws.ws_col, ws.ws_row))
        }
    }

    /// Puts the local terminal in raw mode until dropped.
    struct Raw(Option<libc::termios>);

    impl Raw {
        fn enter() -> Raw {
            // SAFETY: tcgetattr and tcsetattr read and write a termios struct we own, on stdin.
            unsafe {
                let mut t: libc::termios = std::mem::zeroed();
                if libc::tcgetattr(0, &mut t) != 0 {
                    return Raw(None);
                }
                let saved = t;
                libc::cfmakeraw(&mut t);
                libc::tcsetattr(0, libc::TCSANOW, &t);
                Raw(Some(saved))
            }
        }
    }

    impl Drop for Raw {
        fn drop(&mut self) {
            if let Some(t) = self.0 {
                // SAFETY: as in `enter`.
                unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) };
            }
        }
    }

    const DETACH: u8 = 0x1d;

    async fn attach(mut c: Client, id: &str, watch: bool, from: &str) -> anyhow::Result<()> {
        let from: Value = match from {
            "screen" | "start" => json!(from),
            n => json!({ "offset": n.parse::<u64>().context("--from takes screen, start or an offset")? }),
        };
        let mode = if watch { "watch" } else { "control" };
        let reply = c.request(json!({ "t": "attach", "session": id, "mode": mode, "from": from })).await?;
        let stream = reply["stream"].as_u64().context("no stream in the reply")? as u32;
        let raw = Raw::enter();
        if !watch {
            if let Some((cols, rows)) = terminal_size() {
                c.send(json!({ "t": "resize", "stream": stream, "cols": cols, "rows": rows })).await?;
            }
        }
        let (keys_tx, mut keys) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
        std::thread::spawn(move || {
            use std::io::Read;
            let mut buf = [0u8; 4096];
            let mut stdin = std::io::stdin();
            while let Ok(n) = stdin.read(&mut buf) {
                if n == 0 || keys_tx.blocking_send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        let mut winch = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::window_change())?;
        let mut stdout = tokio::io::stdout();
        let why = loop {
            tokio::select! {
                frame = c.next() => match frame {
                    Some(Frame::Output { data, .. }) | Some(Frame::Screen { data, .. }) => {
                        stdout.write_all(&data).await?;
                        stdout.flush().await?;
                    }
                    Some(Frame::Json(v)) if v["t"] == "exited" => break "the session ended",
                    Some(_) => {}
                    None => break "krnld closed the connection",
                },
                Some(data) = keys.recv() => {
                    if data.contains(&DETACH) {
                        break "detached";
                    }
                    if !watch {
                        c.input(stream, data).await?;
                    }
                }
                _ = winch.recv(), if !watch => {
                    if let Some((cols, rows)) = terminal_size() {
                        c.send(json!({ "t": "resize", "stream": stream, "cols": cols, "rows": rows })).await?;
                    }
                }
            }
        };
        drop(raw);
        eprintln!("\r\n[krnld: {why}]");
        std::process::exit(0);
    }
}
