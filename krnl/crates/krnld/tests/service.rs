//! krnld as a real service on this machine's own service manager (systemd --user on Linux,
//! launchd on macOS), installed by `krnld service install` under a name and a folder of its own,
//! so the machine's own krnld, if it has one, is never touched; and uninstalled when the test
//! ends, pass or fail. It runs where the service manager takes a service from this user and says
//! why it does not elsewhere, except on a CI Mac, which has to prove the launchd service.
#![cfg(unix)]

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, Instant};

use common::{remove_soon, service_manager_here, shell, temp_dir, Uninstall};
use krnld::client::Client;
use krnld::protocol::Viewer;

fn krnld(program: &Path, args: &[&str]) -> Output {
    Command::new(program).args(args).output().expect("krnld ran")
}

/// A service a test installed, uninstalled when the test ends, and its folder.
struct Installed {
    name: String,
    dir: PathBuf,
    _service: Uninstall,
}

impl Drop for Installed {
    fn drop(&mut self) {
        remove_soon(&self.dir);
    }
}

fn said(out: &Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
}

/// The pid `krnld service status` gives, if it says it is running.
fn pid(name: &str) -> Option<u32> {
    let out = krnld(Path::new(env!("CARGO_BIN_EXE_krnld")), &["service", "status", "--name", name]);
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.strip_prefix("running, pid ")?.split_whitespace().next()?.parse().ok()
}

async fn answers(socket: &Path) -> bool {
    krnld::client::connect_local(socket).await.is_ok()
}

#[tokio::test(flavor = "multi_thread")]
async fn krnld_runs_as_a_service_that_comes_back_when_killed_and_goes_when_uninstalled() {
    if !service_manager_here() {
        return;
    }
    let exe = Path::new(env!("CARGO_BIN_EXE_krnld"));
    let name = format!("krnld-test-{}", std::process::id());
    let installed = Installed { name: name.clone(), dir: temp_dir("service"), _service: Uninstall(name) };
    let (name, dir) = (installed.name.as_str(), installed.dir.display().to_string());
    let socket = installed.dir.join("krnld.sock");

    let out = krnld(exe, &["service", "install", "--name", name, "--dir", &dir]);
    assert!(out.status.success(), "service install: {}", said(&out));
    let first = pid(name).expect("the service is running");
    assert!(answers(&socket).await, "and krnld answers on its socket");

    let viewer = Viewer { name: "ada".into(), device: "test".into() };
    let c = Client::connect(&socket, viewer, "krnld-tests").await.unwrap();
    let id = shell(&c, "sleep 60").await;
    let again = krnld(exe, &["service", "install", "--name", name, "--dir", &dir]);
    assert!(!again.status.success(), "a krnld running a session is not replaced: {}", said(&again));
    assert!(said(&again).contains("running 1 session"), "{}", said(&again));
    assert_eq!(pid(name), Some(first), "and it was left running");
    c.request(serde_json::json!({ "t": "end", "session": id })).await.unwrap();
    drop(c);

    // SAFETY: kill(2) on the pid the service manager gave for this test's own service.
    assert_eq!(unsafe { libc::kill(first as i32, libc::SIGKILL) }, 0);
    let deadline = Instant::now() + Duration::from_secs(40);
    let second = loop {
        if let Some(p) = pid(name).filter(|&p| p != first) {
            if answers(&socket).await {
                break p;
            }
        }
        assert!(Instant::now() < deadline, "the service came back after krnld was killed");
        tokio::time::sleep(Duration::from_millis(250)).await;
    };

    let out = krnld(exe, &["service", "uninstall", "--name", name]);
    assert!(out.status.success(), "service uninstall: {}", said(&out));
    let status = krnld(exe, &["service", "status", "--name", name]);
    assert!(String::from_utf8_lossy(&status.stdout).starts_with("not installed"), "{}", said(&status));
    let deadline = Instant::now() + Duration::from_secs(10);
    // SAFETY: kill(2) with signal 0 only asks whether the process is there.
    while unsafe { libc::kill(second as i32, 0) } == 0 || answers(&socket).await {
        assert!(Instant::now() < deadline, "krnld stopped when the service was uninstalled");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
