//! What every krnld integration test needs: a daemon in a temporary folder, served to viewers
//! over in-memory pipes.
#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::Arc;

use krnld::client::Client;
use krnld::daemon::{serve_connection, Daemon};
use krnld::protocol::Viewer;
use serde_json::{json, Value};

pub struct Machine {
    pub daemon: Arc<Daemon>,
    pub dir: PathBuf,
}

impl Drop for Machine {
    fn drop(&mut self) {
        remove_soon(&self.dir);
    }
}

/// Removes `dir`, trying again for a moment: a session's own threads may still be saving its
/// state into it while the test that made it ends.
pub fn remove_soon(dir: &std::path::Path) {
    for _ in 0..50 {
        if std::fs::remove_dir_all(dir).is_ok() || !dir.exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// Whether this machine's service manager takes a service from this user, so the service tests
/// can run, saying why not when it does not. A CI Mac has to: it is where launchd is proven.
pub fn service_manager_here() -> bool {
    match krnld::service::manager() {
        Ok(()) => true,
        Err(e) => {
            let must = cfg!(target_os = "macos") && std::env::var_os("CI").is_some();
            assert!(!must, "the Mac runner has to prove the launchd service, but launchd does not answer: {e:#}");
            eprintln!("this machine's service manager does not answer, so the service tests do not run: {e:#}");
            false
        }
    }
}

/// Uninstalls the service named `.0` when the test ends, pass or fail.
pub struct Uninstall(pub String);

impl Drop for Uninstall {
    fn drop(&mut self) {
        let _ = std::process::Command::new(env!("CARGO_BIN_EXE_krnld"))
            .args(["service", "uninstall", "--name", &self.0])
            .output();
    }
}

/// A service name of a test's own, which no service already on the machine has.
pub fn service_name(what: &str) -> String {
    format!("krnld-test-{what}-{}-{:x}", std::process::id(), rand_u64() & 0xffff_ffff)
}

/// A new folder name under the system's temporary folder.
pub fn temp_dir(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("krnld-{name}-{}-{:x}", std::process::id(), rand_u64()))
}

pub fn machine() -> Machine {
    let dir = temp_dir("test");
    Machine { daemon: Daemon::open(&dir).unwrap(), dir }
}

fn rand_u64() -> u64 {
    use std::hash::{BuildHasher, RandomState};
    RandomState::new().hash_one(std::time::Instant::now())
}

impl Machine {
    pub async fn viewer(&self, name: &str) -> Client {
        let (here, there) = tokio::io::duplex(1 << 16);
        tokio::spawn(serve_connection(self.daemon.clone(), there));
        Client::over(here, Viewer { name: name.into(), device: "test".into() }, "krnld-tests").await.unwrap()
    }
}

/// Starts `script` in `sh -c` and returns the session id.
pub async fn shell(c: &Client, script: &str) -> String {
    let reply = c
        .request(json!({
            "t": "spawn", "kind": "shell", "args": ["-c", script], "cols": 80, "rows": 24,
        }))
        .await
        .unwrap();
    reply["session"]["id"].as_str().unwrap().to_string()
}

pub async fn attach(c: &Client, session: &str, mode: &str, from: Value) -> (u32, Value) {
    let reply = c.request(json!({ "t": "attach", "session": session, "mode": mode, "from": from })).await.unwrap();
    (reply["stream"].as_u64().unwrap() as u32, reply)
}
