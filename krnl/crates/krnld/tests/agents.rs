//! The agent list, read from this machine's real processes: a stand-in `claude` started inside a
//! krnld session is found, said to belong to that session, and called a leftover once the session
//! has ended and it is still running.
#![cfg(unix)]

mod common;

use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::{machine, shell};
use krnld::client::Client;
use krnld::protocol::Frame;
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};

const AGENT_DEADLINE: Duration = Duration::from_secs(120);

/// Writes a stand-in `claude` that ignores hangups and runs while its `keep` file is there, for a
/// few minutes at most. The guard removes the file when the test ends, pass or fail, so the stand-in
/// stops by itself within a second and no signal is ever sent to a process id that may be reused.
struct FakeClaude {
    path: PathBuf,
    keep: PathBuf,
}

impl FakeClaude {
    fn new(dir: &Path) -> FakeClaude {
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let path = bin.join("claude");
        let keep = dir.join("claude.keep");
        std::fs::write(&keep, "").unwrap();
        // macOS hides system binaries' environments from other processes. An executable of
        // our own lets the scanner see the session marker, as it can with the agent CLI.
        symlink(std::env::current_exe().unwrap(), &path).unwrap();
        FakeClaude { path, keep }
    }

    fn command(&self) -> String {
        let keep = self.keep.display();
        let claude = self.path.display();
        format!(
            "(trap '' HUP; export KRNL_TEST_CLAUDE_KEEP='{keep}'; exec '{claude}' --ignored --exact fake_claude_process) & \
             while [ -e '{keep}' ]; do sleep 1; done"
        )
    }
}

#[test]
#[ignore = "started as the fake Claude process by the agent-list tests"]
fn fake_claude_process() {
    let keep = PathBuf::from(std::env::var_os("KRNL_TEST_CLAUDE_KEEP").unwrap());
    // The discovery test can wait once for the session agent and again for the leftover.
    let stop = Instant::now() + AGENT_DEADLINE * 2 + Duration::from_secs(30);
    while keep.exists() && Instant::now() < stop {
        std::thread::sleep(Duration::from_secs(1));
    }
}

impl Drop for FakeClaude {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.keep);
    }
}

/// The agents that belong to `session`, asking again until `want` holds.
async fn agents_until(c: &Client, session: &str, want: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let ask = async {
        loop {
            let reply = c.request(json!({ "t": "agents" })).await.unwrap();
            let mine: Vec<Value> = reply["agents"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|a| a["belongsTo"]["session"] == session)
                .cloned()
                .collect();
            if want(&mine) {
                return mine;
            }
            sleep(Duration::from_millis(200)).await;
        }
    };
    timeout(AGENT_DEADLINE, ask).await.expect("the agent list showed what was expected in time")
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_in_a_session_is_krnlds_and_a_leftover_once_the_session_ends() {
    let m = machine();
    let fake = FakeClaude::new(&m.dir);
    let c = m.viewer("ada").await;
    let id = shell(&c, &fake.command()).await;

    let found = agents_until(&c, &id, |a| a.len() == 1).await;
    let a = &found[0];
    assert_eq!((a["kind"].clone(), a["origin"].clone()), (json!("claude"), json!("krnld")));
    assert!(a["processes"].as_u64().unwrap() >= 1 && a["memory"].as_u64().unwrap() > 0, "{a}");
    assert_eq!(a["belongsTo"]["run"], Value::Null);
    let pid = a["pid"].clone();

    c.request(json!({ "t": "end", "session": id })).await.unwrap();
    let found = agents_until(&c, &id, |a| a.len() == 1 && a[0]["origin"] == "leftover").await;
    assert_eq!(found[0]["pid"], pid, "the same process, still running after its session");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_viewer_watching_the_list_hears_when_an_agent_starts() {
    let m = machine();
    let fake = FakeClaude::new(&m.dir);
    let mut c = m.viewer("ada").await;
    c.request(json!({ "t": "agents", "watch": true })).await.unwrap();
    // A request can consume unsolicited frames while it waits for its reply. Start the agent from
    // another connection so the watcher sees the first event even if the spawn reply is delayed.
    let runner = m.viewer("ada").await;
    let id = shell(&runner, &fake.command()).await;
    let heard = async {
        loop {
            if let Frame::Json(v) = c.next().await.expect("the connection stayed open") {
                let listed = v["t"] == "agents"
                    && v["agents"].as_array().unwrap().iter().any(|a| a["belongsTo"]["session"] == id.as_str());
                if listed {
                    return;
                }
            }
        }
    };
    timeout(AGENT_DEADLINE, heard).await.expect("an agents event named the new agent");
    runner.request(json!({ "t": "end", "session": id })).await.unwrap();
}
