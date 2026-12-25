//! krnld reached over SSH, against a real OpenSSH server: a throwaway `sshd` this test starts as
//! the same user, on a free port on 127.0.0.1, with its own host key and the one key it lets in.
//! Nothing on the machine's own SSH setup is read or changed: each test has its own ssh config,
//! known_hosts file and keys in a temporary folder, and stops its sshd and krnld when it ends.
#![cfg(unix)]

mod common;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use common::{attach, remove_soon, service_manager_here, shell, temp_dir, Uninstall};
use krnld::client::Client;
use krnld::install::{over_ssh, Install};
use krnld::protocol::{Frame, Viewer};
use krnld::ssh::{connect, Options, SshError};
use serde_json::json;
use tokio::time::timeout;

const SSHD: &str = "/usr/sbin/sshd";

/// A process killed when the test ends, pass or fail.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A machine to reach: an sshd that lets in one key, and a krnld serving on its own folder.
/// Where there is no sshd the tests say so and pass, except on CI, which has to run them.
struct Machine {
    dir: PathBuf,
    port: u16,
    _sshd: Running,
    _krnld: Running,
}

impl Drop for Machine {
    fn drop(&mut self) {
        remove_soon(&self.dir);
    }
}

fn keygen(path: &Path, kind: &str) {
    let made = Command::new("ssh-keygen").args(["-q", "-t", kind, "-N", "", "-C", "", "-f"]).arg(path).status();
    assert!(made.unwrap().success(), "ssh-keygen made {}", path.display());
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// An sshd that listens, and its port: `port`, or another if that is taken. A free port can go to another
/// test before sshd has it. sshd then ends, and has not written the pid file it writes once it listens.
/// That a connection opens proves nothing, as it may be to the other test's sshd.
async fn listening(dir: &Path, mut port: u16) -> (Running, u16) {
    for _ in 0..10 {
        let at = port.to_string();
        let mut sshd = Command::new(SSHD);
        sshd.args(["-D", "-e", "-p", &at, "-f"]).arg(dir.join("sshd_config"));
        let mut sshd = Running(sshd.spawn().unwrap());
        while sshd.0.try_wait().unwrap().is_none() {
            if dir.join("sshd.pid").exists() {
                return (sshd, port);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        port = free_port();
    }
    panic!("sshd ended on ten ports, and says why above");
}

impl Machine {
    /// None, saying so, where this system has no sshd to test against.
    async fn start() -> Option<Machine> {
        Machine::start_with("ed25519", free_port()).await
    }

    /// As `start`, with host and user keys of `kind` (an `ssh-keygen -t` type), on `port` if it is free.
    async fn start_with(kind: &str, port: u16) -> Option<Machine> {
        if !Path::new(SSHD).exists() {
            assert!(std::env::var_os("CI").is_none(), "CI has to run the SSH tests, but there is no {SSHD}");
            eprintln!("no {SSHD} here, so the SSH tests do not run");
            return None;
        }
        let dir = temp_dir("ssh");
        std::fs::create_dir_all(&dir).unwrap();
        keygen(&dir.join("host"), kind);
        keygen(&dir.join("user"), kind);
        keygen(&dir.join("stranger"), kind);
        std::fs::copy(dir.join("user.pub"), dir.join("authorized_keys")).unwrap();
        let d = dir.display();
        let config = format!(
            "ListenAddress 127.0.0.1\nHostKey {d}/host\nAuthorizedKeysFile {d}/authorized_keys\n\
             PidFile {d}/sshd.pid\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n\
             PubkeyAuthentication yes\nUsePAM no\nStrictModes no\nLogLevel ERROR\n"
        );
        // Without PAM nothing tells a session where the user's runtime folder is, which
        // `systemctl --user` needs; a login over the system's sshd has it.
        let config = match std::env::var("XDG_RUNTIME_DIR") {
            Ok(dir) if !dir.is_empty() => format!("{config}SetEnv XDG_RUNTIME_DIR={dir}\n"),
            _ => config,
        };
        std::fs::write(dir.join("sshd_config"), config).unwrap();
        let krnld = Running(
            Command::new(env!("CARGO_BIN_EXE_krnld"))
                .arg("serve")
                .arg("--dir")
                .arg(dir.join("krnld"))
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let ready = async {
            let sshd = listening(&dir, port).await;
            while !dir.join("krnld/krnld.sock").exists() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            sshd
        };
        let (sshd, port) = timeout(Duration::from_secs(20), ready).await.expect("sshd and krnld came up");
        let m = Machine { dir, port, _sshd: sshd, _krnld: krnld };
        m.config("box", "user");
        Some(m)
    }

    /// An ssh config naming this machine `host`, signing in with key `key`.
    fn config(&self, host: &str, key: &str) -> PathBuf {
        let d = self.dir.display();
        let me = std::env::var("USER").unwrap_or_else(|_| "nobody".into());
        let text = format!(
            "Host {host}\n  HostName 127.0.0.1\n  Port {}\n  User {me}\n  IdentityFile {d}/{key}\n  IdentitiesOnly yes\n\
             \x20 IdentityAgent none\n  UserKnownHostsFile {d}/known_hosts\n  GlobalKnownHostsFile /dev/null\n\
             \x20 HashKnownHosts no\n",
            self.port
        );
        let path = self.dir.join(format!("ssh_config_{key}"));
        std::fs::write(&path, text).unwrap();
        path
    }

    fn options(&self, trust: Option<&str>) -> Options {
        Options {
            config: Some(self.dir.join("ssh_config_user")),
            trust: trust.map(String::from),
            command: format!("{} pipe --dir {}", env!("CARGO_BIN_EXE_krnld"), self.dir.join("krnld").display()),
        }
    }

    /// The host key's fingerprint, as `ssh-keygen -l` gives it.
    fn fingerprint(&self) -> String {
        let out = Command::new("ssh-keygen").args(["-l", "-E", "sha256", "-f"]).arg(self.dir.join("host.pub")).output();
        String::from_utf8(out.unwrap().stdout).unwrap().split_whitespace().nth(1).unwrap().to_string()
    }

    fn known_hosts(&self) -> String {
        std::fs::read_to_string(self.dir.join("known_hosts")).unwrap_or_default()
    }
}

fn viewer() -> Viewer {
    Viewer { name: "ada".into(), device: "laptop".into() }
}

async fn reach(o: &Options) -> Result<Client, SshError> {
    timeout(Duration::from_secs(30), connect("box", viewer(), "krnld-tests", o)).await.expect("connect answered")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_is_reached_over_ssh_once_its_host_key_is_trusted() {
    let Some(m) = Machine::start().await else { return };
    let fingerprint = m.fingerprint();

    let first = reach(&m.options(None)).await;
    assert!(
        matches!(&first, Err(SshError::UnknownHost { fingerprint: f, .. }) if *f == fingerprint),
        "an unknown host is refused with its fingerprint: {first:?}"
    );
    let wrong = reach(&m.options(Some("SHA256:not-the-key"))).await;
    assert!(matches!(wrong, Err(SshError::UnknownHost { .. })), "trusting another fingerprint trusts nothing");
    assert_eq!(m.known_hosts(), "", "nothing was learnt");

    let mut c = reach(&m.options(Some(&fingerprint))).await.expect("the trusted host lets us in");
    assert!(m.known_hosts().starts_with(&format!("[127.0.0.1]:{} ssh-ed25519 ", m.port)), "{}", m.known_hosts());
    let id = shell(&c, "echo over-ssh; sleep 30").await;
    let (stream, _) = attach(&c, &id, "watch", json!("start")).await;
    let seen = timeout(Duration::from_secs(20), async {
        let mut bytes = Vec::new();
        while !String::from_utf8_lossy(&bytes).contains("over-ssh") {
            if let Some(Frame::Output { stream: s, data, .. }) = c.next().await {
                if s == stream {
                    bytes.extend_from_slice(&data);
                }
            }
        }
    })
    .await;
    assert!(seen.is_ok(), "the session's output came back over SSH");
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
    drop(c);

    let again = reach(&m.options(None)).await;
    assert!(again.is_ok(), "a host trusted once is known afterwards: {:?}", again.err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_whose_port_was_just_taken_starts_on_another() {
    let Some(first) = Machine::start().await else { return };
    let second = Machine::start_with("ed25519", first.port).await.unwrap();
    assert_ne!(second.port, first.port);
    let c = reach(&second.options(Some(&second.fingerprint()))).await;
    assert!(c.is_ok(), "the second machine answers with its own key: {:?}", c.err());
}

/// RSA keys go through russh's own `rsa` crate: the host's signature is checked with it, and the
/// user's key signs with it. It was taken at 0.10.0 final for RUSTSEC-2023-0071, so pin both here.
#[tokio::test(flavor = "multi_thread")]
async fn a_machine_is_reached_with_an_rsa_host_key_and_an_rsa_user_key() {
    let Some(m) = Machine::start_with("rsa", free_port()).await else { return };
    let c = reach(&m.options(Some(&m.fingerprint()))).await.expect("the RSA key lets us in to the RSA host");
    assert!(m.known_hosts().starts_with(&format!("[127.0.0.1]:{} ssh-rsa ", m.port)), "{}", m.known_hosts());
    let id = shell(&c, "sleep 30").await;
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
    drop(c);
    let again = reach(&m.options(None)).await;
    assert!(again.is_ok(), "the RSA host trusted once is known afterwards: {:?}", again.err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_host_key_is_refused_and_cannot_be_trusted_away() {
    let Some(m) = Machine::start().await else { return };
    let other = std::fs::read_to_string(m.dir.join("stranger.pub")).unwrap();
    let line = format!("[127.0.0.1]:{} {}", m.port, other.trim());
    std::fs::write(m.dir.join("known_hosts"), format!("{line}\n")).unwrap();
    let refused = reach(&m.options(Some(&m.fingerprint()))).await;
    assert!(
        matches!(&refused, Err(SshError::ChangedHost { line: 1, fingerprint, .. }) if *fingerprint == m.fingerprint()),
        "{refused:?}"
    );
    assert_eq!(m.known_hosts(), format!("{line}\n"), "known_hosts is left as it was");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_the_machine_does_not_let_in_is_refused_by_name() {
    let Some(m) = Machine::start().await else { return };
    let mut o = m.options(Some(&m.fingerprint()));
    o.config = Some(m.config("box", "stranger"));
    let refused = reach(&o).await;
    let stranger = m.dir.join("stranger").display().to_string();
    assert!(matches!(&refused, Err(SshError::Refused(why)) if why.contains(&stranger)), "{refused:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_without_krnld_is_told_apart_from_one_whose_krnld_is_not_running() {
    let Some(m) = Machine::start().await else { return };
    let trusted = m.options(Some(&m.fingerprint()));
    let missing = Options { command: "echo 'krnld is not installed' >&2; exit 127".into(), ..trusted.clone() };
    let refused = reach(&missing).await;
    assert!(matches!(refused, Err(SshError::NoHelper { .. })), "{refused:?}");

    let ran = m.dir.join("ran");
    let failing = format!("echo ran >> {}; echo 'no krnld here' >&2; exit 3", ran.display());
    let refused = reach(&Options { command: failing, ..trusted.clone() }).await;
    assert!(matches!(&refused, Err(SshError::NoAnswer { why, .. }) if why == "no krnld here"), "{refused:?}");
    assert_eq!(std::fs::read_to_string(&ran).unwrap(), "ran\n", "a failed hello runs the command once, not twice");

    let stopped = m.dir.join("nobody-serves-here");
    let quiet =
        Options { command: format!("{} pipe --dir {}", env!("CARGO_BIN_EXE_krnld"), stopped.display()), ..trusted };
    let refused = reach(&quiet).await;
    assert!(
        matches!(&refused, Err(SshError::NoAnswer { why, .. }) if why.contains("could not reach krnld")),
        "{refused:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_key_the_config_names_is_offered_before_the_agents_other_keys() {
    let Some(m) = Machine::start().await else { return };
    let d = m.dir.display();
    // The machine lets the stranger's key in only to run something else, as a forced command does.
    let user = std::fs::read_to_string(m.dir.join("user.pub")).unwrap();
    let stranger = std::fs::read_to_string(m.dir.join("stranger.pub")).unwrap();
    let keys = format!("{}command=\"echo wrong-key; exit 9\" {}", user, stranger);
    std::fs::write(m.dir.join("authorized_keys"), keys).unwrap();
    // The config names the user's key by its public half alone, and the agent holds both, the
    // stranger's first.
    std::fs::copy(m.dir.join("user.pub"), m.dir.join("selector")).unwrap();
    let socket = m.dir.join("agent.sock");
    let _agent =
        Running(Command::new("ssh-agent").arg("-D").arg("-a").arg(&socket).stdout(Stdio::null()).spawn().unwrap());
    timeout(Duration::from_secs(10), async {
        while !socket.exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("ssh-agent came up");
    for key in ["stranger", "user"] {
        let added = Command::new("ssh-add").arg("-q").arg(m.dir.join(key)).env("SSH_AUTH_SOCK", &socket).status();
        assert!(added.unwrap().success(), "ssh-add {key}");
    }
    let me = std::env::var("USER").unwrap_or_else(|_| "nobody".into());
    let config = format!(
        "Host box\n  HostName 127.0.0.1\n  Port {}\n  User {me}\n  IdentityFile {d}/selector\n  IdentitiesOnly no\n\
         \x20 IdentityAgent {d}/agent.sock\n  UserKnownHostsFile {d}/known_hosts\n  GlobalKnownHostsFile /dev/null\n",
        m.port
    );
    std::fs::write(m.dir.join("ssh_config_agent"), config).unwrap();
    let o = Options { config: Some(m.dir.join("ssh_config_agent")), ..m.options(Some(&m.fingerprint())) };
    let c = reach(&o).await;
    assert!(c.is_ok(), "signed in with the key the config names, not the stranger's: {:?}", c.err());
}

#[tokio::test(flavor = "multi_thread")]
async fn krnld_is_installed_over_ssh_and_runs_there_as_a_service() {
    use std::os::unix::fs::PermissionsExt;
    if !service_manager_here() {
        return;
    }
    let Some(m) = Machine::start().await else { return };
    let name = common::service_name("ssh");
    let _service = Uninstall(name.clone());
    let (bin, served) = (m.dir.join("bin"), m.dir.join("served"));
    let o = Install {
        ssh: Options {
            command: format!("{} pipe --dir {}", bin.join("krnld").display(), served.display()),
            ..m.options(Some(&m.fingerprint()))
        },
        binary: Some(PathBuf::from(env!("CARGO_BIN_EXE_krnld"))),
        bin_dir: Some(bin.clone()),
        service_args: vec!["--name".into(), name.clone(), "--dir".into(), served.display().to_string()],
        force: false,
    };
    let install = |o: Install| async move { timeout(Duration::from_secs(120), over_ssh("box", &o, |_| {})).await };

    let done = install(o.clone()).await.expect("the install finished").expect("krnld was installed");
    assert!(done.version.starts_with("krnld "), "{done:?}");
    let sent = std::fs::metadata(bin.join("krnld")).unwrap();
    assert_eq!(sent.len(), std::fs::metadata(env!("CARGO_BIN_EXE_krnld")).unwrap().len(), "every byte arrived");
    assert_eq!(sent.permissions().mode() & 0o777, 0o755);
    let names: Vec<_> = std::fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, ["krnld"], "nothing else was left beside it");

    let c = reach(&o.ssh).await.expect("the installed krnld answers over SSH");
    let id = shell(&c, "sleep 60").await;
    let again = install(o.clone()).await.expect("the second install finished");
    assert!(matches!(&again, Err(e) if e.to_string().contains("running 1 session")), "{again:?}");
    let alive = c.request(json!({ "t": "sessions" })).await.unwrap();
    assert_eq!(alive["sessions"][0]["id"], json!(id), "the session it refused to end is still there");
    let forced = install(Install { force: true, ..o.clone() }).await.expect("the forced install finished");
    assert!(forced.is_ok(), "--force replaces it: {forced:?}");
}
