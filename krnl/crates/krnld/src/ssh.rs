//! Reaching another machine's krnld over SSH. Nothing listens on the network: krnld opens an SSH
//! connection (russh) to the machine and runs `krnld pipe` there, which joins the channel to that
//! machine's local socket. The terminal protocol then runs over the channel exactly as over the
//! socket, so a `Client` over SSH is the same `Client`.
//!
//! The connection is set up the way the person's own `ssh` would set it up: `ssh -G` reads their
//! `~/.ssh/config` (host name, user, port, keys, jump hosts), the host's key is checked against
//! their known_hosts files, and they sign in with their ssh agent or a key file with no passphrase.
//! krnld never asks for a password or a passphrase. A host it has never seen is refused with the
//! key's fingerprint, to be trusted only by a person who has checked it; a host whose key changed
//! is refused outright.

use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::agent::client::AgentClient;
use russh::keys::{
    load_secret_key, Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
};
use russh::ChannelMsg;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::process::{Child, ChildStdin, ChildStdout};

use crate::client::{Client, ClientError};
use crate::known_hosts::{self, Verdict};
use crate::protocol::Viewer;

/// What runs on the other machine: its krnld's `pipe`, from where an install puts it or from
/// PATH. It exits 127 when there is none, which `connect` reports as `NoHelper`.
pub const PIPE: &str = r#"sh -c 'k="$HOME/.local/bin/krnld"; [ -x "$k" ] || k=$(command -v krnld) || { echo "krnld is not installed" >&2; exit 127; }; exec "$k" pipe'"#;

/// How long `connect` waits for the other machine before giving up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("{0}")]
    Config(String),
    #[error("could not reach {host}: {why}")]
    Unreachable { host: String, why: String },
    #[error("the host key of {host} is not known yet: {fingerprint}. Check it is the machine's key, then trust it")]
    UnknownHost { host: String, fingerprint: String },
    #[error(
        "the host key of {host} has changed: it is now {fingerprint}, and {file} line {line} has another. \
         Nothing was sent. If the machine was set up again, remove that line; otherwise someone may be in the way"
    )]
    ChangedHost { host: String, fingerprint: String, file: String, line: usize },
    #[error("the host key of {host} is revoked ({file} line {line}). Nothing was sent")]
    RevokedHost { host: String, file: String, line: usize },
    #[error("{0}")]
    Refused(String),
    #[error("krnld is not installed on {host}")]
    NoHelper { host: String },
    #[error("krnld on {host} did not answer: {why}")]
    NoAnswer { host: String, why: String },
}

/// How to reach a machine, as the person's own `ssh` would.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identities: Vec<PathBuf>,
    pub identities_only: bool,
    /// The person's own files first: a host they trust is added to the first.
    pub known_hosts: Vec<PathBuf>,
    pub hash_known_hosts: bool,
    pub host_key_alias: Option<String>,
    /// OpenSSH's `RevokedHostKeys`: files of keys no host may use.
    pub revoked: Vec<PathBuf>,
    pub agent: Option<PathBuf>,
    /// A command whose standard input and output carry the connection (ProxyCommand, or
    /// ProxyJump made into one), run without a shell unless the config asked for one.
    pub proxy: Option<Vec<String>>,
}

/// Settings for `connect` beyond the machine's name.
#[derive(Debug, Clone)]
pub struct Options {
    /// An ssh config file instead of the person's own (`ssh -F`).
    pub config: Option<PathBuf>,
    /// The fingerprint a person has checked and trusts, for a host not known yet.
    pub trust: Option<String>,
    /// What to run there instead of `PIPE`.
    pub command: String,
}

impl Default for Options {
    fn default() -> Self {
        Options { config: None, trust: None, command: PIPE.to_string() }
    }
}

/// Connects to the krnld on `alias` (a host, `user@host`, or a name from the ssh config) and says
/// hello as `viewer`. The client keeps the SSH connection open for as long as it lives.
pub async fn connect(alias: &str, viewer: Viewer, client: &str, o: &Options) -> Result<Client, SshError> {
    Machine::open(alias, o).await?.krnld(&o.command, viewer, client).await
}

/// A machine reached over SSH and signed in to, to run commands on and to reach its krnld.
pub struct Machine {
    target: Target,
    session: Arc<Handle<Checker>>,
}

/// How a command run on a machine ended.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ran {
    /// None when it was ended by a signal or the channel closed without saying.
    pub code: Option<u32>,
    pub out: Vec<u8>,
    pub err: Vec<u8>,
}

impl Ran {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }

    /// What it printed to standard error, or how it ended if nothing.
    pub fn why(&self) -> String {
        let said = String::from_utf8_lossy(&self.err).trim().to_string();
        match (said.is_empty(), self.code) {
            (false, _) => said,
            (true, Some(code)) => format!("it exited with {code}"),
            (true, None) => "it was stopped".into(),
        }
    }
}

/// How much of a command's output `Machine::run` keeps.
const OUTPUT_KEPT: usize = 1024 * 1024;

impl Machine {
    pub async fn open(alias: &str, o: &Options) -> Result<Machine, SshError> {
        let target = Target::resolve(alias, o.config.as_deref()).await?;
        let session = Arc::new(open(&target, o).await?);
        Ok(Machine { target, session })
    }

    /// The machine's host name, as the ssh config gives it.
    pub fn host(&self) -> &str {
        &self.target.host
    }

    /// Runs `command` there, through the person's login shell as `ssh HOST command` would, with
    /// `input` as its standard input, and waits for it to end. Up to 1 MiB of what it prints is
    /// kept. If it ends before taking all of `input`, the rest is not sent.
    pub async fn run(
        &self,
        command: &str,
        input: Option<&mut (dyn AsyncRead + Unpin + Send)>,
    ) -> Result<Ran, SshError> {
        let failed = |e: russh::Error| SshError::Unreachable { host: self.target.host.clone(), why: e.to_string() };
        let channel = self.session.channel_open_session().await.map_err(failed)?;
        channel.exec(true, command).await.map_err(failed)?;
        let (mut read, write) = channel.split();
        let reading = async move {
            let mut ran = Ran::default();
            while let Some(msg) = read.wait().await {
                match msg {
                    ChannelMsg::Data { data } => keep(&mut ran.out, &data),
                    ChannelMsg::ExtendedData { data, ext: 1 } => keep(&mut ran.err, &data),
                    ChannelMsg::ExitStatus { exit_status } => ran.code = Some(exit_status),
                    // The server would not run it, and need not close the channel.
                    ChannelMsg::Failure => break,
                    _ => {}
                }
            }
            ran
        };
        let sending = async move {
            let sent = match input {
                Some(input) => write.data(input).await,
                None => Ok(()),
            };
            // The input ends even when it could not all be read, so the command is not left
            // waiting for more.
            let ended = write.eof().await;
            sent.and(ended)
        };
        tokio::pin!(reading);
        tokio::select! {
            sent = sending => {
                let ran = reading.await;
                sent.map_err(failed)?;
                Ok(ran)
            }
            ran = &mut reading => Ok(ran),
        }
    }

    /// Runs krnld's `pipe` there (`command`, `PIPE` unless a test says otherwise) and says hello
    /// over it as `viewer`. The client keeps the SSH connection open for as long as it lives.
    pub async fn krnld(&self, command: &str, viewer: Viewer, client: &str) -> Result<Client, SshError> {
        let host = &self.target.host;
        let unanswered = |e: russh::Error| SshError::NoAnswer { host: host.clone(), why: e.to_string() };
        let channel = self.session.channel_open_session().await.map_err(unanswered)?;
        channel.exec(true, command).await.map_err(unanswered)?;
        let (io, ending) = Ending::watch(channel);
        match Client::over(io, viewer, client).await {
            Ok(c) => Ok(c.keeping(self.session.clone())),
            Err(e) => Err(ending.why(host, e).await),
        }
    }
}

fn keep(into: &mut Vec<u8>, data: &[u8]) {
    let room = OUTPUT_KEPT.saturating_sub(into.len());
    into.extend_from_slice(&data[..data.len().min(room)]);
}

/// How the command on the other machine ended, read from its own channel: its exit status and
/// what it printed to standard error. The command runs once, so a failed hello is explained
/// without running it again.
struct Ending {
    said: Arc<Mutex<(Option<u32>, Vec<u8>)>>,
    done: tokio::task::JoinHandle<()>,
}

/// How much of the command's standard error is kept to explain a failure.
const STDERR_KEPT: usize = 16 * 1024;

impl Ending {
    /// The channel's standard input and output as one stream, and what will say how it ended.
    fn watch(channel: russh::Channel<client::Msg>) -> (tokio::io::DuplexStream, Ending) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut read, write) = channel.split();
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let (mut from_us, mut to_us) = tokio::io::split(theirs);
        tokio::spawn(async move {
            let mut buf = vec![0u8; 32 * 1024];
            while let Ok(n @ 1..) = from_us.read(&mut buf).await {
                if write.data(&buf[..n]).await.is_err() {
                    break;
                }
            }
            let _ = write.eof().await;
        });
        let said = Arc::new(Mutex::new((None, Vec::new())));
        let keep = said.clone();
        let done = tokio::spawn(async move {
            while let Some(msg) = read.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        if to_us.write_all(&data).await.is_err() {
                            break;
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        let mut s = lock(&keep);
                        let room = STDERR_KEPT.saturating_sub(s.1.len());
                        s.1.extend_from_slice(&data[..data.len().min(room)]);
                    }
                    ChannelMsg::ExitStatus { exit_status } => lock(&keep).0 = Some(exit_status),
                    ChannelMsg::Eof => {
                        let _ = to_us.shutdown().await;
                    }
                    _ => {}
                }
            }
            // A channel can close without an EOF first; the client hears the end either way.
            let _ = to_us.shutdown().await;
        });
        (ours, Ending { said, done })
    }

    async fn why(self, host: &str, e: ClientError) -> SshError {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.done).await;
        let (code, err) = lock(&self.said).clone();
        let said = String::from_utf8_lossy(&err).trim().to_string();
        let host = host.to_string();
        match code {
            Some(127) => SshError::NoHelper { host },
            _ if !said.is_empty() => SshError::NoAnswer { host, why: said },
            _ => SshError::NoAnswer { host, why: e.to_string() },
        }
    }
}

/// Whether `s` can go into a shell command or an ssh destination as it is: letters, digits and
/// `._-@:`, and not starting with `-`.
fn plain(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-@:".contains(c))
}

impl Target {
    /// Asks the system's `ssh -G` how it would reach `alias`, so ~/.ssh/config (with its Host and
    /// Match blocks, includes and defaults) means what it means to `ssh`.
    pub async fn resolve(alias: &str, config: Option<&Path>) -> Result<Target, SshError> {
        if !plain(alias) {
            return Err(SshError::Config(format!(
                "{alias:?} is not a machine name krnld takes: use letters, digits and . _ - @ : only"
            )));
        }
        let mut cmd = tokio::process::Command::new("ssh");
        cmd.arg("-G");
        if let Some(file) = config {
            cmd.arg("-F").arg(file);
        }
        let out = cmd.arg("--").arg(alias).output().await.map_err(|e| {
            SshError::Config(format!("could not run ssh to read the ssh config (is OpenSSH installed?): {e}"))
        })?;
        if !out.status.success() {
            let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(SshError::Config(format!("ssh could not read the config for {alias}: {why}")));
        }
        Target::parse(alias, &String::from_utf8_lossy(&out.stdout), config)
    }

    /// Reads `ssh -G`'s output for `alias`: one lower-case option and its value a line. Settings
    /// that change which host keys are trusted and that krnld cannot follow are refused rather
    /// than ignored.
    pub fn parse(alias: &str, text: &str, config: Option<&Path>) -> Result<Target, SshError> {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        let mut t = Target {
            host: String::new(),
            port: 22,
            user: String::new(),
            identities: Vec::new(),
            identities_only: false,
            known_hosts: Vec::new(),
            hash_known_hosts: false,
            host_key_alias: None,
            revoked: Vec::new(),
            agent: std::env::var_os("SSH_AUTH_SOCK").filter(|s| !s.is_empty()).map(PathBuf::from),
            proxy: None,
        };
        let (mut host_files, mut identity_files) = (Vec::new(), Vec::new());
        let (mut proxy_command, mut proxy_jump) = (None, None);
        for line in text.lines() {
            let Some((option, value)) = line.split_once(' ') else { continue };
            let value = value.trim();
            match option {
                "hostname" => t.host = value.to_string(),
                "port" => t.port = value.parse().map_err(|_| SshError::Config(format!("port {value:?}")))?,
                "user" => t.user = value.to_string(),
                "identityfile" => identity_files.push(value.to_string()),
                "identitiesonly" => t.identities_only = value == "yes",
                "userknownhostsfile" | "globalknownhostsfile" | "revokedhostkeys" => {
                    host_files.push((option.to_string(), value.to_string()))
                }
                "knownhostscommand" if value != "none" => {
                    return Err(SshError::Config(format!(
                        "the ssh config for {alias} gets host keys from a KnownHostsCommand, which krnld does not run yet"
                    )));
                }
                "hashknownhosts" => t.hash_known_hosts = value == "yes",
                "hostkeyalias" => t.host_key_alias = Some(value.to_string()),
                "identityagent" => {
                    t.agent = match value {
                        "none" => None,
                        "SSH_AUTH_SOCK" => t.agent.take(),
                        v => match v.strip_prefix('$') {
                            Some(var) => std::env::var_os(var).filter(|s| !s.is_empty()).map(PathBuf::from),
                            None => Some(tilde(v, &home)),
                        },
                    }
                }
                "proxycommand" if value != "none" => proxy_command = Some(value.to_string()),
                "proxyjump" if value != "none" => proxy_jump = Some(value.to_string()),
                _ => {}
            }
        }
        if t.host.is_empty() || t.user.is_empty() {
            return Err(SshError::Config("ssh gave no host name or user".into()));
        }
        // The name as given, without a user: what OpenSSH's %n is.
        let given = alias.rsplit_once('@').map_or(alias, |(_, host)| host);
        let tokens = Tokens { host: &t.host, port: t.port, user: &t.user, given, home: &home };
        t.identities = identity_files.iter().map(|f| tokens.path(f)).collect();
        let (mut user_files, mut global_files) = (Vec::new(), Vec::new());
        for (option, value) in &host_files {
            let files = full_paths(option, value, &home)?;
            match option.as_str() {
                "userknownhostsfile" => user_files = files,
                "globalknownhostsfile" => global_files = files,
                _ => t.revoked = files,
            }
        }
        t.known_hosts = user_files.into_iter().chain(global_files).collect();
        t.proxy = match (proxy_command, proxy_jump) {
            (Some(command), _) => Some(vec!["sh".into(), "-c".into(), format!("exec {}", tokens.command(&command)?)]),
            (None, Some(jumps)) => {
                let mut hops: Vec<&str> = jumps.split(',').collect();
                let last = hops.pop().unwrap_or_default();
                let mut argv: Vec<String> = vec!["ssh".into()];
                if let Some(file) = config {
                    argv.extend(["-F".into(), file.display().to_string()]);
                }
                if !hops.is_empty() {
                    argv.extend(["-J".into(), hops.join(",")]);
                }
                // A destination with a port has to be a URI: `ssh host:2200` reads the port as
                // part of the name.
                let last = match last.rsplit_once(':') {
                    Some((_, port)) if port.parse::<u16>().is_ok() && !last.contains("://") => format!("ssh://{last}"),
                    _ => last.to_string(),
                };
                argv.extend(["-W".into(), format!("[{}]:{}", t.host, t.port), "--".into(), last]);
                Some(argv)
            }
            (None, None) => None,
        };
        Ok(t)
    }
}

fn tilde(path: &str, home: &Path) -> PathBuf {
    match path.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(path),
    }
}

/// The files a known_hosts or revoked keys setting names, as `ssh -G` prints them: with `~` and
/// tokens already filled in, so nothing is filled in again. `none` names none. Every file has to
/// be a full path, so none is read relative to wherever krnld happens to run. `ssh -G` prints the
/// files on one line without quotes, so a name with a space in it reads as two; what keeps that
/// from trusting a file the person did not name is that krnld reads only files that are theirs
/// (`paths::trusted_file`).
fn full_paths(option: &str, value: &str, home: &Path) -> Result<Vec<PathBuf>, SshError> {
    if value == "none" {
        return Ok(Vec::new());
    }
    value
        .split_whitespace()
        .map(|f| match tilde(f, home) {
            p if p.is_absolute() => Ok(p),
            _ => Err(SshError::Config(format!(
                "krnld cannot tell which files {option} {value:?} names: each has to be a full path with no spaces"
            ))),
        })
        .collect()
}

/// The values OpenSSH fills in for `%` tokens, each filled in once, in one pass.
struct Tokens<'a> {
    host: &'a str,
    port: u16,
    user: &'a str,
    /// The name krnld was given, without a user (`%n`).
    given: &'a str,
    home: &'a Path,
}

impl Tokens<'_> {
    /// `text` with the tokens in `allowed` filled in by `value`. Any other token is refused.
    fn fill(
        &self,
        text: &str,
        allowed: &str,
        value: &dyn Fn(&str) -> Result<String, SshError>,
    ) -> Result<String, SshError> {
        let mut out = String::new();
        let mut chars = text.chars();
        while let Some(c) = chars.next() {
            if c != '%' {
                out.push(c);
                continue;
            }
            let token = chars.next().unwrap_or('%');
            if token != '%' && !allowed.contains(token) {
                return Err(SshError::Config(format!("%{token} cannot be used in {text:?}")));
            }
            match token {
                '%' => out.push('%'),
                'h' => out.push_str(&value(self.host)?),
                'p' => out.push_str(&self.port.to_string()),
                'r' => out.push_str(&value(self.user)?),
                'n' => out.push_str(&value(self.given)?),
                'd' => out.push_str(&value(&self.home.display().to_string())?),
                'u' => out.push_str(&value(&local_user())?),
                _ => out.push_str(&value(&crate::paths::uid().to_string())?),
            }
        }
        Ok(out)
    }

    /// A proxy command with its tokens filled in: the ones OpenSSH allows there. It runs in a
    /// shell, so a host, user or name that is not plain (they can come from the name krnld was
    /// given) is refused rather than put in it.
    fn command(&self, command: &str) -> Result<String, SshError> {
        self.fill(command, "hnpr", &|v| match plain(v) {
            true => Ok(v.to_string()),
            false => Err(SshError::Config(format!("krnld will not put {v:?} into a proxy command"))),
        })
    }

    /// A key file's name, with `~` and its tokens filled in. A name with a token krnld does not
    /// know is kept as it is, so it names no file.
    fn path(&self, path: &str) -> PathBuf {
        let path = tilde(path, self.home).display().to_string();
        PathBuf::from(self.fill(&path, "dhinpru", &|v: &str| Ok(v.to_string())).unwrap_or(path))
    }
}

/// This user's login name, from the password database rather than `USER`.
fn local_user() -> String {
    let mut buf = vec![0 as libc::c_char; 4096];
    // SAFETY: getpwuid_r(3) writes the entry into `pw` and its strings into `buf`, both ours and
    // both outliving the read of `pw_name` below.
    unsafe {
        let mut pw: libc::passwd = std::mem::zeroed();
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        let r = libc::getpwuid_r(crate::paths::uid(), &mut pw, buf.as_mut_ptr(), buf.len(), &mut found);
        if r != 0 || found.is_null() || pw.pw_name.is_null() {
            return String::new();
        }
        std::ffi::CStr::from_ptr(pw.pw_name).to_string_lossy().into_owned()
    }
}

/// The SSH connection, signed in.
async fn open(t: &Target, o: &Options) -> Result<Handle<Checker>, SshError> {
    let refusal = Arc::new(Mutex::new(None));
    let name = t.host_key_alias.clone().unwrap_or_else(|| known_hosts::name_for(&t.host, t.port));
    let preferred =
        russh::Preferred { key: known_first(&known_hosts::kinds(&t.known_hosts, &name)), ..Default::default() };
    let checker = Checker {
        host: t.host.clone(),
        name,
        files: t.known_hosts.clone(),
        revoked: t.revoked.clone(),
        lock: trust_lock(),
        hashed: t.hash_known_hosts,
        trust: o.trust.clone(),
        refusal: refusal.clone(),
    };
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        preferred,
        ..Default::default()
    });
    let unreachable = |why: String| SshError::Unreachable { host: t.host.clone(), why };
    let connecting = async {
        match &t.proxy {
            Some(argv) => {
                let proxy = Proxy::spawn(argv).map_err(|e| unreachable(format!("could not run {}: {e}", argv[0])))?;
                client::connect_stream(config, proxy, checker).await.map_err(|e| unreachable(e.to_string()))
            }
            None => client::connect(config, (t.host.as_str(), t.port), checker)
                .await
                .map_err(|e| unreachable(e.to_string())),
        }
    };
    let connected = tokio::time::timeout(CONNECT_TIMEOUT, connecting)
        .await
        .unwrap_or_else(|_| Err(unreachable(format!("no answer in {} s", CONNECT_TIMEOUT.as_secs()))));
    let mut handle = match connected {
        Ok(h) => h,
        // A host key that was refused says why better than the connection's own error.
        Err(e) => return Err(lock(&refusal).take().unwrap_or(e)),
    };
    sign_in(&mut handle, t).await?;
    Ok(handle)
}

/// The file every krnld of this user locks while it adds a host to known_hosts: beside its socket,
/// in a folder that is this user's alone.
fn trust_lock() -> Result<PathBuf, String> {
    let dirs = crate::paths::Dirs::for_user().map_err(|e| e.to_string())?;
    let dir = dirs.socket.parent().ok_or("krnld's socket has no folder")?;
    crate::paths::private_dir(dir).map_err(|e| e.to_string())?;
    Ok(dir.join("known_hosts.lock"))
}

/// russh's host key kinds, with the kinds already filed for the host first, as `ssh` orders them:
/// a host known by one kind of key is asked for that kind, so a second key it has is not taken for
/// a changed one.
fn known_first(kinds: &[Algorithm]) -> std::borrow::Cow<'static, [Algorithm]> {
    let filed = |a: &Algorithm| {
        kinds.iter().any(|k| k == a || matches!((k, a), (Algorithm::Rsa { .. }, Algorithm::Rsa { .. })))
    };
    let all = russh::Preferred::DEFAULT.key;
    let (mut first, rest): (Vec<_>, Vec<_>) = all.iter().cloned().partition(|a| filed(a));
    first.extend(rest);
    first.into()
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Checks the host's key against the known_hosts files, and says why when it refuses one.
struct Checker {
    host: String,
    name: String,
    files: Vec<PathBuf>,
    revoked: Vec<PathBuf>,
    hashed: bool,
    lock: Result<PathBuf, String>,
    trust: Option<String>,
    refusal: Arc<Mutex<Option<SshError>>>,
}

impl client::Handler for Checker {
    type Error = russh::Error;

    async fn check_server_key(&mut self, offered: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = offered else {
            let why = format!("{} offered a host certificate, which krnld does not check yet", self.host);
            *lock(&self.refusal) = Some(SshError::Refused(why));
            return Ok(false);
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let host = self.host.clone();
        let mut verdict = match known_hosts::revoked(&self.revoked, key) {
            Verdict::Unknown => known_hosts::check(&self.files, &self.name, key),
            v => v,
        };
        // Only a host never seen can be trusted this way; a changed key never can. The files are
        // checked again under a lock as the key is added.
        if verdict == Verdict::Unknown && self.trust.as_deref() == Some(fingerprint.as_str()) {
            let trusted = match &self.lock {
                Ok(lock) => known_hosts::trust(&self.files, &self.name, key, self.hashed, lock),
                Err(why) => Err(io::Error::other(why.clone())),
            };
            verdict = match trusted {
                Ok(Verdict::Unknown) => Verdict::Known,
                Ok(v) => v,
                Err(e) => {
                    let why = format!("could not add {} to known_hosts: {e}", self.name);
                    *lock(&self.refusal) = Some(SshError::Refused(why));
                    return Ok(false);
                }
            };
        }
        let refusal = match verdict {
            Verdict::Known => return Ok(true),
            Verdict::Unknown => SshError::UnknownHost { host, fingerprint },
            Verdict::Changed { file, line } => {
                SshError::ChangedHost { host, fingerprint, file: file.display().to_string(), line }
            }
            Verdict::Revoked { file, line } => SshError::RevokedHost { host, file: file.display().to_string(), line },
            Verdict::Unreadable { file, why } => {
                SshError::Refused(format!("could not check the host key of {host}: {} {why}", file.display()))
            }
        };
        *lock(&self.refusal) = Some(refusal);
        Ok(false)
    }
}

/// Signs in as `ssh` does: each IdentityFile in the config's order, through the ssh agent when it
/// holds that key and from the file when it has no passphrase; then, unless IdentitiesOnly, the
/// agent's other keys in its own order. So a key the config names is always offered before one it
/// does not, and the server's rules for that key (a forced command, say) are the ones that apply.
async fn sign_in(h: &mut Handle<Checker>, t: &Target) -> Result<(), SshError> {
    let rsa = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    let mut agent = match &t.agent {
        Some(socket) => AgentClient::connect_uds(socket).await.ok(),
        None => None,
    };
    let mut held = match agent.as_mut() {
        Some(a) => a
            .request_identities()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|id| id.public_key().into_owned())
            .collect(),
        None => Vec::new(),
    };
    let (mut tried, mut locked) = (Vec::new(), Vec::new());
    for path in &t.identities {
        let public = public_key_of(path);
        let in_agent = public.as_ref().and_then(|p| held.iter().position(|k| k.key_data() == p.key_data()));
        if let (Some(i), Some(a)) = (in_agent, agent.as_mut()) {
            let key = held.remove(i);
            tried.push(format!("the ssh agent's {} ({})", key.fingerprint(HashAlg::Sha256), path.display()));
            if h.authenticate_publickey_with(&t.user, key, rsa, a).await.is_ok_and(|r| r.success()) {
                return Ok(());
            }
            continue;
        }
        // A public key names a private key the agent holds; there is no private key to load.
        if !path.is_file() || PublicKey::read_openssh_file(path).is_ok() {
            continue;
        }
        let Ok(key) = load_secret_key(path, None) else {
            locked.push(path.display().to_string());
            continue;
        };
        tried.push(path.display().to_string());
        let signed = h
            .authenticate_publickey(&t.user, PrivateKeyWithHashAlg::new(Arc::new(key), rsa))
            .await
            .map_err(|e| SshError::Unreachable { host: t.host.clone(), why: e.to_string() })?;
        if signed.success() {
            return Ok(());
        }
    }
    if let (Some(a), false) = (agent.as_mut(), t.identities_only) {
        for key in held {
            tried.push(format!("the ssh agent's {}", key.fingerprint(HashAlg::Sha256)));
            if h.authenticate_publickey_with(&t.user, key, rsa, a).await.is_ok_and(|r| r.success()) {
                return Ok(());
            }
        }
    }
    let mut why = format!("{} did not let {} in", t.host, t.user);
    if tried.is_empty() {
        why.push_str(": there was no key to offer");
    } else {
        why.push_str(&format!(" with {}", tried.join(", ")));
    }
    if !locked.is_empty() {
        why.push_str(&format!(". {} need a passphrase: add them to your ssh agent", locked.join(", ")));
    }
    Err(SshError::Refused(why))
}

/// The public key an IdentityFile names, as OpenSSH reads it: the file itself when it is a public
/// key, else the `.pub` beside it, else the public half every OpenSSH private key file carries
/// unencrypted, passphrase or not.
fn public_key_of(path: &Path) -> Option<PublicKey> {
    PublicKey::read_openssh_file(path)
        .or_else(|_| PublicKey::read_openssh_file(format!("{}.pub", path.display())))
        .ok()
        .or_else(|| PrivateKey::read_openssh_file(path).ok().map(|k| k.public_key().clone()))
}

/// The standard input and output of a proxy command, as one stream. The command is killed when
/// the stream is dropped.
struct Proxy {
    _child: Child,
    io: tokio::io::Join<ChildStdout, ChildStdin>,
}

impl Proxy {
    fn spawn(argv: &[String]) -> io::Result<Proxy> {
        let mut child = tokio::process::Command::new(&argv[0])
            .args(&argv[1..])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let (out, inp) = (child.stdout.take(), child.stdin.take());
        let (Some(out), Some(inp)) = (out, inp) else { return Err(io::Error::other("no pipes to the proxy")) };
        Ok(Proxy { _child: child, io: tokio::io::join(out, inp) })
    }
}

impl AsyncRead for Proxy {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_read(cx, buf)
    }
}

impl AsyncWrite for Proxy {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().io).poll_write(cx, data)
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const G: &str =
        "user ada\nhostname box.lan\nport 2222\nidentityfile ~/.ssh/id_ed25519\nidentityfile %d/.ssh/work\n\
        identitiesonly yes\nuserknownhostsfile /home/ada/.ssh/known_hosts /home/ada/.ssh/known_hosts2\n\
        globalknownhostsfile /etc/ssh/ssh_known_hosts\nhashknownhosts yes\nidentityagent none\n";

    #[test]
    fn ssh_g_says_where_the_machine_is_and_how_to_trust_and_sign_in() {
        let t = Target::parse("box", &format!("{G}identityfile ~/.ssh/%h-%r\n"), None).unwrap();
        let home = PathBuf::from(std::env::var("HOME").unwrap());
        assert_eq!((t.host.as_str(), t.port, t.user.as_str()), ("box.lan", 2222, "ada"));
        let keys = [home.join(".ssh/id_ed25519"), home.join(".ssh/work"), home.join(".ssh/box.lan-ada")];
        assert_eq!(t.identities, keys);
        assert!(t.identities_only && t.hash_known_hosts);
        let files: Vec<&str> = t.known_hosts.iter().map(|p| p.to_str().unwrap()).collect();
        assert_eq!(files, ["/home/ada/.ssh/known_hosts", "/home/ada/.ssh/known_hosts2", "/etc/ssh/ssh_known_hosts"]);
        assert_eq!((t.agent, t.proxy), (None, None));
        assert!(t.revoked.is_empty());
    }

    #[test]
    fn known_hosts_settings_krnld_cannot_follow_exactly_are_refused() {
        let none = Target::parse("box", &format!("{G}userknownhostsfile none\nglobalknownhostsfile none\n"), None);
        assert_eq!(none.unwrap().known_hosts, Vec::<PathBuf>::new(), "none names no file, not one called none");
        let revoked = Target::parse("box", &format!("{G}revokedhostkeys /etc/ssh/revoked /etc/ssh/more\n"), None);
        assert_eq!(revoked.unwrap().revoked, ["/etc/ssh/revoked", "/etc/ssh/more"].map(PathBuf::from));
        let literal = Target::parse("box", &format!("{G}userknownhostsfile /home/ada/.ssh/%h\n"), None).unwrap();
        assert_eq!(literal.known_hosts[0], PathBuf::from("/home/ada/.ssh/%h"), "ssh -G has already filled tokens in");
        for bad in [
            "userknownhostsfile /home/ada/SSH Files/known_hosts",
            "globalknownhostsfile known_hosts",
            "revokedhostkeys revoked",
            "knownhostscommand /usr/bin/fetch-keys %H",
        ] {
            let refused = Target::parse("box", &format!("{G}{bad}\n"), None);
            assert!(matches!(refused, Err(SshError::Config(_))), "{bad}: {refused:?}");
        }
    }

    #[test]
    fn a_jump_host_becomes_ssh_dash_w_and_a_proxy_command_has_its_tokens_filled_once() {
        let jumped = Target::parse("box", &format!("{G}proxyjump me@j1,me@j2:2200\n"), Some(Path::new("/c"))).unwrap();
        let argv = ["ssh", "-F", "/c", "-J", "me@j1", "-W", "[box.lan]:2222", "--", "ssh://me@j2:2200"];
        assert_eq!(jumped.proxy.unwrap(), argv.map(String::from));
        let one = Target::parse("box", &format!("{G}proxyjump j1\n"), None).unwrap();
        assert_eq!(one.proxy.unwrap(), ["ssh", "-W", "[box.lan]:2222", "--", "j1"].map(String::from));
        let command = Target::parse("ada@box", &format!("{G}proxycommand nc -X 5 %h %p %n # 100%%p\n"), None).unwrap();
        assert_eq!(
            command.proxy.unwrap()[2],
            "exec nc -X 5 box.lan 2222 box # 100%p",
            "%n is the name without its user"
        );
    }

    #[test]
    fn a_value_that_could_change_a_proxy_command_is_refused() {
        let hostile =
            "user a$IFS-oProxyCommand=/usr/bin/id\nhostname box.lan\nproxycommand ssh -l %r -W %h:%p bastion\n";
        assert!(matches!(Target::parse("box", hostile, None), Err(SshError::Config(_))));
        let host = "user ada\nhostname box;id\nproxycommand nc %h %p\n";
        assert!(matches!(Target::parse("box", host, None), Err(SshError::Config(_))));
        for token in ["%u", "%d", "%i", "%C", "%k"] {
            let other = format!("user ada\nhostname box.lan\nproxycommand echo {token}\n");
            assert!(matches!(Target::parse("box", &other, None), Err(SshError::Config(_))), "{token}");
        }
    }

    #[test]
    fn the_kinds_of_key_known_for_a_host_are_asked_for_first() {
        assert_eq!(known_first(&[]), russh::Preferred::DEFAULT.key);
        let ecdsa = Algorithm::Ecdsa { curve: russh::keys::EcdsaCurve::NistP256 };
        assert_eq!(known_first(std::slice::from_ref(&ecdsa))[0], ecdsa);
        let rsa = known_first(&[Algorithm::Rsa { hash: None }]);
        assert!(rsa[..3].iter().all(|a| matches!(a, Algorithm::Rsa { .. })), "{rsa:?}");
        assert_eq!(rsa.len(), russh::Preferred::DEFAULT.key.len());
    }

    #[tokio::test]
    async fn a_name_that_could_be_an_option_or_a_command_is_refused_before_ssh_runs() {
        for bad in ["-oProxyCommand=evil", "", "two words", "line\nbreak", "a$IFS-oProxyCommand=/usr/bin/id@host", "*"]
        {
            assert!(matches!(Target::resolve(bad, None).await, Err(SshError::Config(_))), "{bad:?}");
        }
    }
}
