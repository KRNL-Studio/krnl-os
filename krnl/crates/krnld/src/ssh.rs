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
use russh::keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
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
    let target = Target::resolve(alias, o.config.as_deref()).await?;
    let session = open(&target, o).await?;
    let unanswered = |e: russh::Error| SshError::NoAnswer { host: target.host.clone(), why: e.to_string() };
    let channel = session.channel_open_session().await.map_err(unanswered)?;
    channel.exec(true, o.command.as_str()).await.map_err(unanswered)?;
    match Client::over(channel.into_stream(), viewer, client).await {
        Ok(c) => Ok(c.keeping(session)),
        Err(e) => Err(diagnose(&session, &target, &o.command, e).await),
    }
}

impl Target {
    /// Asks the system's `ssh -G` how it would reach `alias`, so ~/.ssh/config (with its Host and
    /// Match blocks, includes and defaults) means what it means to `ssh`.
    pub async fn resolve(alias: &str, config: Option<&Path>) -> Result<Target, SshError> {
        if alias.is_empty() || alias.starts_with('-') || alias.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(SshError::Config(format!("{alias:?} is not a machine name")));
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
        Target::parse(&String::from_utf8_lossy(&out.stdout), config)
    }

    /// Reads `ssh -G`'s output: one lower-case option and its value a line.
    pub fn parse(text: &str, config: Option<&Path>) -> Result<Target, SshError> {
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
            agent: std::env::var_os("SSH_AUTH_SOCK").filter(|s| !s.is_empty()).map(PathBuf::from),
            proxy: None,
        };
        let (mut user_files, mut global_files) = (Vec::new(), Vec::new());
        let (mut proxy_command, mut proxy_jump) = (None, None);
        for line in text.lines() {
            let Some((option, value)) = line.split_once(' ') else { continue };
            let value = value.trim();
            match option {
                "hostname" => t.host = value.to_string(),
                "port" => t.port = value.parse().map_err(|_| SshError::Config(format!("port {value:?}")))?,
                "user" => t.user = value.to_string(),
                "identityfile" => t.identities.push(expand(value, &home)),
                "identitiesonly" => t.identities_only = value == "yes",
                "userknownhostsfile" => user_files.extend(value.split_whitespace().map(|f| expand(f, &home))),
                "globalknownhostsfile" => global_files.extend(value.split_whitespace().map(|f| expand(f, &home))),
                "hashknownhosts" => t.hash_known_hosts = value == "yes",
                "hostkeyalias" => t.host_key_alias = Some(value.to_string()),
                "identityagent" => {
                    t.agent = match value {
                        "none" => None,
                        "SSH_AUTH_SOCK" => t.agent.take(),
                        v => match v.strip_prefix('$') {
                            Some(var) => std::env::var_os(var).filter(|s| !s.is_empty()).map(PathBuf::from),
                            None => Some(expand(v, &home)),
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
        t.known_hosts = user_files.into_iter().chain(global_files).collect();
        t.proxy = match (proxy_command, proxy_jump) {
            (Some(command), _) => {
                let expanded = command
                    .replace("%%", "\0")
                    .replace("%h", &t.host)
                    .replace("%p", &t.port.to_string())
                    .replace("%r", &t.user)
                    .replace('\0', "%");
                Some(vec!["sh".into(), "-c".into(), format!("exec {expanded}")])
            }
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
                argv.extend(["-W".into(), format!("[{}]:{}", t.host, t.port), "--".into(), last.into()]);
                Some(argv)
            }
            (None, None) => None,
        };
        Ok(t)
    }
}

/// `~` and the tokens OpenSSH allows in a key file's name.
fn expand(path: &str, home: &Path) -> PathBuf {
    let path = match path.strip_prefix("~/") {
        Some(rest) => return home.join(rest),
        None => path,
    };
    PathBuf::from(path.replace("%d", &home.to_string_lossy()))
}

/// The SSH connection, signed in.
async fn open(t: &Target, o: &Options) -> Result<Handle<Checker>, SshError> {
    let refusal = Arc::new(Mutex::new(None));
    let checker = Checker {
        host: t.host.clone(),
        name: t.host_key_alias.clone().unwrap_or_else(|| known_hosts::name_for(&t.host, t.port)),
        files: t.known_hosts.clone(),
        hashed: t.hash_known_hosts,
        trust: o.trust.clone(),
        refusal: refusal.clone(),
    };
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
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

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Checks the host's key against the known_hosts files, and says why when it refuses one.
struct Checker {
    host: String,
    name: String,
    files: Vec<PathBuf>,
    hashed: bool,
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
        let refusal = match known_hosts::check(&self.files, &self.name, key) {
            Verdict::Known => return Ok(true),
            // Only a host never seen can be trusted this way; a changed key never can.
            Verdict::Unknown if self.trust.as_deref() == Some(fingerprint.as_str()) => {
                if let Some(file) = self.files.first() {
                    if let Err(e) = known_hosts::add(file, &self.name, key, self.hashed) {
                        tracing::warn!("could not add {} to {}: {e}", self.name, file.display());
                    }
                }
                return Ok(true);
            }
            Verdict::Unknown => SshError::UnknownHost { host, fingerprint },
            Verdict::Changed { file, line } => {
                SshError::ChangedHost { host, fingerprint, file: file.display().to_string(), line }
            }
            Verdict::Revoked { file, line } => SshError::RevokedHost { host, file: file.display().to_string(), line },
        };
        *lock(&self.refusal) = Some(refusal);
        Ok(false)
    }
}

/// Signs in with the ssh agent's keys, then with each key file that has no passphrase.
async fn sign_in(h: &mut Handle<Checker>, t: &Target) -> Result<(), SshError> {
    let rsa = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    let wanted: Vec<PublicKey> = t
        .identities
        .iter()
        .filter_map(|p| PublicKey::read_openssh_file(PathBuf::from(format!("{}.pub", p.display()))).ok())
        .collect();
    let mut tried = Vec::new();
    if let Some(socket) = &t.agent {
        if let Ok(mut agent) = AgentClient::connect_uds(socket).await {
            for id in agent.request_identities().await.unwrap_or_default() {
                let key = id.public_key().into_owned();
                if t.identities_only && !wanted.iter().any(|w| w.key_data() == key.key_data()) {
                    continue;
                }
                tried.push(format!("the ssh agent's {}", key.fingerprint(HashAlg::Sha256)));
                if let Ok(r) = h.authenticate_publickey_with(&t.user, key, rsa, &mut agent).await {
                    if r.success() {
                        return Ok(());
                    }
                }
            }
        }
    }
    let mut locked = Vec::new();
    for path in t.identities.iter().filter(|p| p.is_file()) {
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

/// Why the krnld there did not say hello: runs the command once more and reads its exit status
/// and what it printed to standard error.
async fn diagnose(h: &Handle<Checker>, t: &Target, command: &str, e: ClientError) -> SshError {
    let probe = async {
        let mut channel = h.channel_open_session().await.ok()?;
        channel.exec(true, command).await.ok()?;
        channel.eof().await.ok()?;
        let (mut code, mut err) = (None, Vec::new());
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::ExtendedData { data, ext: 1 } => err.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                _ => {}
            }
        }
        Some((code, String::from_utf8_lossy(&err).trim().to_string()))
    };
    let host = t.host.clone();
    match tokio::time::timeout(Duration::from_secs(5), probe).await {
        Ok(Some((Some(127), _))) => SshError::NoHelper { host },
        Ok(Some((_, why))) if !why.is_empty() => SshError::NoAnswer { host, why },
        _ => SshError::NoAnswer { host, why: e.to_string() },
    }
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
        let t = Target::parse(G, None).unwrap();
        let home = PathBuf::from(std::env::var("HOME").unwrap());
        assert_eq!((t.host.as_str(), t.port, t.user.as_str()), ("box.lan", 2222, "ada"));
        assert_eq!(t.identities, vec![home.join(".ssh/id_ed25519"), home.join(".ssh/work")]);
        assert!(t.identities_only && t.hash_known_hosts);
        let files: Vec<&str> = t.known_hosts.iter().map(|p| p.to_str().unwrap()).collect();
        assert_eq!(files, ["/home/ada/.ssh/known_hosts", "/home/ada/.ssh/known_hosts2", "/etc/ssh/ssh_known_hosts"]);
        assert_eq!((t.agent, t.proxy), (None, None));
    }

    #[test]
    fn a_jump_host_becomes_ssh_dash_w_and_a_proxy_command_has_its_tokens_filled() {
        let jumped = Target::parse(&format!("{G}proxyjump me@j1,j2:2200\n"), Some(Path::new("/c"))).unwrap();
        let argv = ["ssh", "-F", "/c", "-J", "me@j1", "-W", "[box.lan]:2222", "--", "j2:2200"];
        assert_eq!(jumped.proxy.unwrap(), argv.map(String::from));
        let one = Target::parse(&format!("{G}proxyjump j1\n"), None).unwrap();
        assert_eq!(one.proxy.unwrap(), ["ssh", "-W", "[box.lan]:2222", "--", "j1"].map(String::from));
        let command = Target::parse(&format!("{G}proxycommand nc -X 5 %h %p # 100%%\n"), None).unwrap();
        assert_eq!(command.proxy.unwrap()[2], "exec nc -X 5 box.lan 2222 # 100%");
    }

    #[tokio::test]
    async fn a_name_that_could_be_an_option_is_refused_before_ssh_runs() {
        for bad in ["-oProxyCommand=evil", "", "two words", "line\nbreak"] {
            assert!(matches!(Target::resolve(bad, None).await, Err(SshError::Config(_))), "{bad:?}");
        }
    }
}
