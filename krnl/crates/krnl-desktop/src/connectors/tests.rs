use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::tests::Scratch;

/// Dummy keys only: none of these reach a real provider.
const PAT: &str = "github_pat_dummy_for_tests_0000000001";
const STRIPE: &str = "rk_test_dummyForTests000000000001";
const WORKSPACE_KEY: &str = "wk_dummy_workspace_key_000000000001";

/// The keychain, in memory.
#[derive(Default)]
struct Memory {
    record: Mutex<Option<String>>,
    locked: AtomicBool,
}

impl Keychain for Memory {
    fn load(&self) -> Result<Option<String>, KeychainEntryError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(KeychainEntryError::Refused);
        }
        Ok(self.record.lock().unwrap().clone())
    }

    fn save(&self, record: &str) -> Result<(), KeychainEntryError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(KeychainEntryError::Refused);
        }
        *self.record.lock().unwrap() = Some(record.to_owned());
        Ok(())
    }
}

impl Memory {
    fn record(&self) -> Value {
        serde_json::from_str(self.record.lock().unwrap().as_deref().unwrap()).unwrap()
    }
}

fn quick() -> Backoff {
    Backoff {
        first: Duration::from_millis(20),
        max: Duration::from_millis(80),
        healthy_after: Duration::from_secs(60),
        grace: Duration::from_secs(2),
    }
}

/// Where no Node is ever downloaded from: no release pinned.
fn no_download() -> node_download::Source {
    node_download::Source { base: "http://127.0.0.1:9".into(), release: None }
}

fn host(keychain: Arc<Memory>, dir: &Path, node: node::Found, runtime: Option<PathBuf>) -> Arc<Host> {
    Host::new(
        keychain,
        &tokio::runtime::Handle::current(),
        "http://127.0.0.1:9".into(),
        dir.join("krnl.db.connectors"),
        runtime,
        Arc::new(move || node.clone()),
        no_download(),
        quick(),
    )
}

fn setup(connector: &str, config: Value, secrets: &[(&str, &str)], credential: bool) -> Setup {
    Setup {
        workspace_id: "ws_1".into(),
        project_id: "pr_1".into(),
        project_name: "Finance".into(),
        connector: connector.into(),
        enabled: true,
        config,
        secrets: secrets.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        credential: credential.then(|| Credential {
            key_id: "key_1".into(),
            key: WORKSPACE_KEY.into(),
            expires_at: 1.0e13,
        }),
    }
}

async fn save(h: &Host, s: Setup) -> Result<Value, HostError> {
    h.handle(HostRequest::Save(s)).await.map(|r| r.value)
}

fn github() -> Value {
    json!({ "owner": "acme", "ownerType": "org", "usdToInrRate": 84 })
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_go_to_the_keychain_and_never_back_to_the_page() {
    let dir = Scratch::new("connectors-keys");
    let keychain = Arc::new(Memory::default());
    let h = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    let reply = save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();

    let record = keychain.record();
    assert_eq!(record["connectors"]["github"]["secrets"]["pat"], PAT);
    assert_eq!(record["workspace"]["key"], WORKSPACE_KEY);
    let master = record["masterKey"].as_str().unwrap();
    assert!(master.len() == 64 && master.bytes().all(|c| c.is_ascii_hexdigit()));

    let text = reply.to_string();
    for secret in [PAT, WORKSPACE_KEY, master] {
        assert!(!text.contains(secret), "the page was given a secret");
    }
    let shown = reply["connectors"].as_array().unwrap().iter().find(|c| c["id"] == "github").unwrap();
    assert_eq!(shown["secrets"], json!({ "pat": true }));
    assert_eq!(shown["config"], github());
    assert_eq!(
        reply["workspace"],
        json!({ "id": "ws_1", "projectId": "pr_1", "projectName": "Finance", "keyEndsAt": 1.0e13 })
    );

    // Saved again with the key left blank: the one kept stays, and so does the master key.
    let mut changed = github();
    changed["usdToInrRate"] = json!(85.5);
    save(&h, setup("github", changed, &[("pat", "")], false)).await.unwrap();
    let record = keychain.record();
    assert_eq!(record["connectors"]["github"]["secrets"]["pat"], PAT);
    assert_eq!(record["connectors"]["github"]["config"]["usdToInrRate"], 85.5);
    assert_eq!(record["masterKey"], master);

    // A host started later (the app opened again) reads the same record.
    let again = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    let status = again.handle(HostRequest::Status).await.unwrap().value;
    assert_eq!(status["connectors"][0]["configured"], true);
    assert_eq!(
        again.held().await.unwrap(),
        Some(Held { workspace_id: "ws_1".into(), project_id: "pr_1".into(), key_id: "key_1".into() })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn setups_are_checked_with_plain_messages_that_never_repeat_a_key() {
    let dir = Scratch::new("connectors-checks");
    let keychain = Arc::new(Memory::default());
    let h = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    let message = |r: Result<Value, HostError>| r.expect_err("refused").message;

    let no_rate = message(save(&h, setup("github", json!({ "owner": "acme" }), &[("pat", PAT)], true)).await);
    assert!(no_rate.contains("how many rupees one US dollar costs"), "{no_rate}");
    let no_key = message(save(&h, setup("github", github(), &[], true)).await);
    assert!(no_key.contains("personal access token"), "{no_key}");
    let bad_owner =
        message(save(&h, setup("github", json!({ "owner": "-x", "usdToInrRate": 84 }), &[("pat", PAT)], true)).await);
    assert!(bad_owner.contains("GitHub user or organisation"), "{bad_owner}");
    let secret_key = "sk_live_dummySecretKey000000001";
    let sk = message(save(&h, setup("stripe", json!({}), &[("api_key", secret_key)], true)).await);
    assert!(sk.contains("restricted Stripe key") && !sk.contains(secret_key), "{sk}");
    let webhooks = message(save(&h, setup("webhooks", json!({}), &[], true)).await);
    assert!(webhooks.contains("public URL"), "{webhooks}");
    let extra =
        save(&h, setup("github", json!({ "owner": "acme", "usdToInrRate": 84, "token": PAT }), &[("pat", PAT)], true));
    assert_eq!(extra.await.err().unwrap().code, "bad_request");
    // Nothing refused reached the keychain.
    assert!(keychain.record.lock().unwrap().is_none());

    save(&h, setup("stripe", json!({ "account": "acme", "usdToInrRate": 84 }), &[("api_key", STRIPE)], true))
        .await
        .unwrap();
    assert_eq!(keychain.record()["connectors"]["stripe"]["config"], json!({ "account": "acme", "usdToInrRate": 84 }));

    keychain.locked.store(true, Ordering::SeqCst);
    let fresh = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    let locked = fresh.handle(HostRequest::Status).await.err().unwrap();
    assert_eq!(locked.code, "connectors_keychain_locked");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_node_nothing_runs_and_the_page_is_told() {
    let dir = Scratch::new("connectors-no-node");
    let keychain = Arc::new(Memory::default());
    let old = node::Found::TooOld { path: "/usr/bin/node".into(), version: node::Version(20, 11, 0) };
    let h = host(keychain, dir.path(), old, Some(dir.path().join("bin.js")));
    let status = save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    assert_eq!(status["runtime"]["node"], json!({ "state": "old", "version": "20.11.0" }));
    assert_eq!(status["runtime"]["minimumNode"], "22.13.0");
    assert_eq!(status["sidecar"]["state"], "stopped");
    let refused = h.handle(HostRequest::Sync { connector: None }).await.err().unwrap();
    assert_eq!(refused.code, "connectors_not_running");
}

/// The sidecar's encrypted copy of the keys, as a run of it leaves it.
fn leave_vault(dir: &Path) -> PathBuf {
    let vault = dir.join("krnl.db.connectors/connectors/ws_1/vault.json");
    std::fs::create_dir_all(vault.parent().unwrap()).unwrap();
    std::fs::write(&vault, "{}").unwrap();
    vault
}

/// A Node that starts and waits, never ready: enough for the sidecar to count as running.
#[cfg(unix)]
fn idle_node(dir: &Path) -> node::Found {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("idle-node");
    std::fs::write(&path, "#!/bin/sh\ncat > /dev/null\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    node::Found::Ready { path, version: node::Version(22, 14, 0) }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn removing_a_connector_deletes_its_keys_even_when_the_one_left_is_off() {
    let dir = Scratch::new("connectors-remove-off");
    let keychain = Arc::new(Memory::default());
    let h = host(keychain.clone(), dir.path(), idle_node(dir.path()), Some(dir.path().join("bin.js")));
    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    save(&h, setup("stripe", json!({}), &[("api_key", STRIPE)], false)).await.unwrap();
    let vault = leave_vault(dir.path());

    // Stripe removed, GitHub still on: the sidecar starts again and drops Stripe's keys (host.ts).
    h.handle(HostRequest::Remove { connector: "stripe".into() }).await.unwrap();
    assert!(vault.is_file());

    // Stripe again, but off, and GitHub removed: nothing runs to drop GitHub's keys, so the vault goes.
    let mut off = setup("stripe", json!({}), &[("api_key", STRIPE)], false);
    off.enabled = false;
    save(&h, off).await.unwrap();
    let vault = leave_vault(dir.path());
    let reply = h.handle(HostRequest::Remove { connector: "github".into() }).await.unwrap();
    assert_eq!(reply.release, None, "Stripe still holds the workspace key");
    assert_eq!(h.supervisor.state(), State::Stopped);
    assert!(!vault.exists(), "the GitHub token was left in the vault");
    assert!(!keychain.record().to_string().contains(PAT));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_the_last_connector_deletes_its_keys_everywhere() {
    let dir = Scratch::new("connectors-remove");
    let keychain = Arc::new(Memory::default());
    let h = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    save(&h, setup("stripe", json!({}), &[("api_key", STRIPE)], false)).await.unwrap();
    let vault = leave_vault(dir.path());

    // One left, but nothing can run it here (no Node): the vault goes, and the keychain keeps its keys.
    let reply = h.handle(HostRequest::Remove { connector: "stripe".into() }).await.unwrap();
    assert_eq!(reply.release, None);
    assert!(keychain.record()["connectors"].get("stripe").is_none());
    assert_eq!(keychain.record()["connectors"]["github"]["secrets"]["pat"], PAT);
    assert!(!vault.exists());
    let vault = leave_vault(dir.path());

    // None left: the workspace key is given back to be revoked, and the vault goes.
    let reply = h.handle(HostRequest::Remove { connector: "github".into() }).await.unwrap();
    assert_eq!(reply.release.as_deref(), Some("key_1"));
    let record = keychain.record();
    assert_eq!(record["connectors"], json!({}));
    assert!(record["workspace"].is_null());
    assert!(!record.to_string().contains(PAT) && !record.to_string().contains(STRIPE));
    assert!(!vault.exists());
}

/// A stand-in for the sidecar's admin API on loopback: status, and Sync now with its token.
#[cfg(unix)]
async fn stub_admin(token: String, synced: Arc<AtomicBool>) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let (token, synced) = (token.clone(), synced.clone());
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = if request.starts_with("GET /admin/status") {
                    let body = json!({
                        "running": [],
                        "connectors": [{
                            "id": "github", "loaded": true, "error": null,
                            "streams": [{ "stream": "usage", "lastSuccessAt": "2026-12-04T10:00:00.000Z", "consecutiveFailures": 0, "lastError": null }],
                        }],
                    });
                    ("200 OK", body.to_string())
                } else if request.starts_with("POST /admin/sync?connector=github")
                    && request.to_lowercase().contains(&format!("authorization: bearer {}", token.to_lowercase()))
                {
                    synced.store(true, Ordering::SeqCst);
                    ("202 Accepted", "{\"started\":1}".to_owned())
                } else {
                    ("401 Unauthorized", "{}".to_owned())
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            });
        }
    });
    port
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_set_up_connector_runs_the_sidecar_with_its_settings_on_stdin() {
    use std::os::unix::fs::PermissionsExt;
    let dir = Scratch::new("connectors-run");
    let keychain = Arc::new(Memory::default());
    let synced = Arc::new(AtomicBool::new(false));
    // The stub needs the host's admin token, so the host is made first. The fake Node reads the
    // stub's port from a file written before anything starts it.
    let fake_node = dir.path().join("node");
    let boot = dir.path().join("boot.json");
    let env = dir.path().join("env.txt");
    let port_file = dir.path().join("port");
    std::fs::write(
        &fake_node,
        format!(
            "#!/bin/sh\nread line\nprintf '%s' \"$line\" > '{boot}'\nprintf '%s\\n' \"$*\" >> '{boot}.args'\nenv > '{env}'\necho \"{{\\\"ready\\\":true,\\\"admin\\\":$(cat '{port}')}}\"\ncat > /dev/null\n",
            boot = boot.display(),
            env = env.display(),
            port = port_file.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_node, std::fs::Permissions::from_mode(0o755)).unwrap();
    let script = dir.path().join("bin.js");
    let ready = node::Found::Ready { path: fake_node, version: node::Version(22, 14, 0) };
    let h = host(keychain, dir.path(), ready, Some(script.clone()));
    let port = stub_admin(h.admin_token.clone(), synced.clone()).await;
    std::fs::write(&port_file, port.to_string()).unwrap();

    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let mut state = h.supervisor.watch();
    tokio::time::timeout(Duration::from_secs(20), state.wait_for(|s| matches!(s, State::Running { .. })))
        .await
        .expect("the sidecar never said it was ready")
        .unwrap();

    let given: Value = serde_json::from_str(&std::fs::read_to_string(&boot).unwrap()).unwrap();
    assert_eq!(given["secrets"]["github"]["pat"], PAT);
    assert_eq!(given["workspaceKey"], WORKSPACE_KEY);
    assert_eq!(given["krnlUrl"], "http://127.0.0.1:9");
    assert_eq!(given["project"], "pr_1");
    assert_eq!(given["connectors"]["github"]["config"], github());
    let args = std::fs::read_to_string(boot.with_extension("json.args")).unwrap();
    assert!(args.starts_with(&format!("{} host --data-dir ", script.display())), "{args}");
    assert!(!args.contains(PAT));
    // Only the few variables it needs: none of the test's (CARGO_*) or a NODE_OPTIONS reach it.
    let env = std::fs::read_to_string(&env).unwrap();
    assert!(!env.contains("CARGO") && !env.contains("NODE_OPTIONS"), "{env}");

    let status = h.handle(HostRequest::Status).await.unwrap().value;
    assert_eq!(status["sidecar"]["state"], "running");
    let shown = &status["connectors"][0];
    assert_eq!(
        (shown["loaded"].clone(), shown["lastSuccessAt"].clone()),
        (json!(true), json!("2026-12-04T10:00:00.000Z"))
    );

    h.handle(HostRequest::Sync { connector: Some("github".into()) }).await.unwrap();
    assert!(synced.load(Ordering::SeqCst));

    // Turned off: nothing is enabled, so the sidecar stops.
    h.handle(HostRequest::Enable { connector: "github".into(), enabled: false }).await.unwrap();
    tokio::time::timeout(Duration::from_secs(20), state.wait_for(|s| *s == State::Stopped)).await.unwrap().unwrap();

    // Removed: the workspace key is handed back to be revoked.
    let reply = h.handle(HostRequest::Remove { connector: "github".into() }).await.unwrap();
    assert_eq!(reply.release.as_deref(), Some("key_1"));
    assert_eq!(reply.value["workspace"], Value::Null);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewed_key_replaces_the_old_in_the_keychain() {
    let dir = Scratch::new("connectors-renew");
    let keychain = Arc::new(Memory::default());
    let h = host(keychain.clone(), dir.path(), node::Found::Missing, None);
    let renew = || {
        HostRequest::Renew(Credential {
            key_id: "key_2".into(),
            key: "wk_dummy_renewed_key_00000002".into(),
            expires_at: 2.0e13,
        })
    };
    // Nothing set up: nothing to renew.
    assert_eq!(h.handle(renew()).await.err().unwrap().code, "not_found");

    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let reply = h.handle(renew()).await.unwrap();
    assert_eq!(reply.release.as_deref(), Some("key_1"));
    assert!(!reply.value.to_string().contains("wk_dummy"));
    let record = keychain.record();
    assert_eq!(record["workspace"]["key"], "wk_dummy_renewed_key_00000002");
    assert_eq!(record["workspace"]["keyId"], "key_2");
    assert_eq!(record["workspace"]["expiresAt"], 2.0e13);
    assert_eq!(record["connectors"]["github"]["secrets"]["pat"], PAT);
    assert_eq!(h.held().await.unwrap().unwrap().key_id, "key_2");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_node_that_has_gone_is_looked_for_again() {
    let dir = Scratch::new("connectors-node-gone");
    let first = idle_node(dir.path());
    let looks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = looks.clone();
    let h = Host::new(
        Arc::new(Memory::default()),
        &tokio::runtime::Handle::current(),
        "http://127.0.0.1:9".into(),
        dir.path().join("krnl.db.connectors"),
        None,
        Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
            first.clone()
        }),
        no_download(),
        quick(),
    );
    h.node(false).await;
    h.node(false).await;
    assert_eq!(looks.load(Ordering::SeqCst), 1, "a Node that is still there is kept");
    std::fs::remove_file(dir.path().join("idle-node")).unwrap();
    h.node(false).await;
    assert_eq!(looks.load(Ordering::SeqCst), 2, "a Node that has gone is looked for again");
}

#[test]
fn the_runtime_is_found_beside_the_resources_only_when_it_is_built() {
    let dir = Scratch::new("connectors-runtime");
    let dist = dir.path().join("connectors/dist");
    std::fs::create_dir_all(&dist).unwrap();
    std::fs::write(dist.join("bin.js"), "").unwrap();
    // bin.js alone is an older build, without `host`.
    let found = find_runtime(Some(dir.path().into()));
    assert_ne!(found, Some(dist.join("bin.js")));
    std::fs::write(dist.join("host.js"), "").unwrap();
    assert_eq!(find_runtime(Some(dir.path().into())), Some(dist.join("bin.js")));
}

#[test]
fn the_data_folder_sits_beside_the_database() {
    assert_eq!(data_dir(Path::new("/data/krnl.db")), PathBuf::from("/data/krnl.db.connectors"));
}

/// A Node release as the stand-in nodejs.org serves it: its program answers `-p` as Node does, with
/// its version and its own path, and otherwise waits.
#[cfg(unix)]
fn fake_release() -> (Vec<u8>, node_download::Release) {
    let program = b"#!/bin/sh\nif [ \"$1\" = -p ]; then echo \"v22.99.0 $0\"; exit 0; fi\ncat > /dev/null\n";
    let body = node_download::tests::archive("node-v22.99.0-linux-x64", program);
    let release = node_download::tests::release_of("node-v22.99.0-linux-x64.tar.gz", &body, node_download::Kind::TarGz);
    (body, release)
}

/// A host whose only Node is the one it downloads, from `base`.
#[cfg(unix)]
fn downloading_host(dir: &Path, base: String, release: node_download::Release) -> Arc<Host> {
    let data = dir.join("krnl.db.connectors");
    let own = node_download::program(&data.join("node"), release.version);
    Host::new(
        Arc::new(Memory::default()),
        &tokio::runtime::Handle::current(),
        "http://127.0.0.1:9".into(),
        data,
        Some(dir.join("bin.js")),
        Arc::new(move || node::choose(std::slice::from_ref(&own), node::version_of)),
        node_download::Source { base, release: Some(release) },
        quick(),
    )
}

/// Asks for the status until the download is no longer running, and answers that status.
#[cfg(unix)]
async fn settled(h: &Host) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let status = h.handle(HostRequest::Status).await.unwrap().value;
            if status["runtime"]["download"]["state"] != "downloading" {
                return status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the download never finished")
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn turning_a_connector_on_without_node_downloads_it_and_starts_the_sidecar() {
    let dir = Scratch::new("connectors-node-download");
    let (body, release) = fake_release();
    let (base, asked) = node_download::tests::serve(200, body).await;
    let h = downloading_host(dir.path(), base, release);
    let before = h.handle(HostRequest::Status).await.unwrap().value;
    assert_eq!(before["runtime"]["node"]["state"], "missing");
    assert_eq!(before["runtime"]["download"], Value::Null, "nothing is downloaded before a connector is on");
    assert_eq!(asked.load(Ordering::SeqCst), 0);

    let mut state = h.supervisor.watch();
    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let status = settled(&h).await;
    assert_eq!(status["runtime"]["download"], Value::Null);
    assert_eq!(status["runtime"]["node"], json!({ "state": "ready", "version": "22.99.0" }));
    tokio::time::timeout(Duration::from_secs(20), state.wait_for(|s| !matches!(s, State::Stopped)))
        .await
        .expect("the sidecar was never started with the downloaded Node")
        .unwrap();
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    h.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_download_is_shown_and_tried_again_only_when_asked() {
    let dir = Scratch::new("connectors-node-failed");
    let (_, release) = fake_release();
    // The stand-in sends something else: it does not match the pinned checksum.
    let (base, asked) = node_download::tests::serve(200, b"not node".to_vec()).await;
    let h = downloading_host(dir.path(), base, release);
    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let status = settled(&h).await;
    assert_eq!(status["runtime"]["download"], json!({ "state": "failed", "message": node_download::MISMATCH }));
    assert_eq!(status["runtime"]["node"]["state"], "missing");
    assert_eq!(status["runtime"]["downloadVersion"], "22.99.0");

    // Asking for the status, or turning the connector off and on, does not try again by itself.
    h.handle(HostRequest::Enable { connector: "github".into(), enabled: false }).await.unwrap();
    h.handle(HostRequest::Enable { connector: "github".into(), enabled: true }).await.unwrap();
    assert_eq!(settled(&h).await["runtime"]["download"]["state"], "failed");
    assert_eq!(asked.load(Ordering::SeqCst), 1);

    // Try again does.
    h.handle(HostRequest::InstallNode).await.unwrap();
    assert_eq!(settled(&h).await["runtime"]["download"]["state"], "failed");
    assert_eq!(asked.load(Ordering::SeqCst), 2);
    assert!(!node_download::program(&dir.path().join("krnl.db.connectors/node"), "22.99.0").exists());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_downloaded_node_that_will_not_start_is_removed_so_try_again_downloads_it_afresh() {
    use std::os::unix::fs::PermissionsExt;
    let dir = Scratch::new("connectors-node-damaged");
    let (body, release) = fake_release();
    let (base, asked) = node_download::tests::serve(200, body).await;
    // What a power cut part way through the first download can leave: the program there, empty.
    let damaged = node_download::program(&dir.path().join("krnl.db.connectors/node"), release.version);
    std::fs::create_dir_all(damaged.parent().unwrap()).unwrap();
    std::fs::write(&damaged, b"").unwrap();
    std::fs::set_permissions(&damaged, std::fs::Permissions::from_mode(0o755)).unwrap();
    let h = downloading_host(dir.path(), base, release);

    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let status = settled(&h).await;
    assert_eq!(status["runtime"]["download"]["state"], "failed");
    assert!(status["runtime"]["download"]["message"].as_str().unwrap().contains("would not start"), "{status}");
    assert_eq!(asked.load(Ordering::SeqCst), 0, "the program in place was taken as it was");
    assert!(!damaged.exists(), "the program that would not start is gone");

    // So Try again downloads it, and this time it starts.
    h.handle(HostRequest::InstallNode).await.unwrap();
    let status = settled(&h).await;
    assert_eq!(status["runtime"]["download"], Value::Null);
    assert_eq!(status["runtime"]["node"], json!({ "state": "ready", "version": "22.99.0" }));
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    h.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_node_just_downloaded_that_will_not_start_is_kept() {
    let dir = Scratch::new("connectors-node-slow");
    // It matches its checksum but does not answer: as a fresh program a virus scan holds up might not.
    let body = node_download::tests::archive("node-v22.99.0-linux-x64", b"#!/bin/sh\nexit 1\n");
    let release = node_download::tests::release_of("node-v22.99.0-linux-x64.tar.gz", &body, node_download::Kind::TarGz);
    let (base, asked) = node_download::tests::serve(200, body).await;
    let h = downloading_host(dir.path(), base, release);
    save(&h, setup("github", github(), &[("pat", PAT)], true)).await.unwrap();
    let status = settled(&h).await;
    let message = status["runtime"]["download"]["message"].as_str().unwrap();
    assert!(message.contains("would not start") && !message.contains("removed"), "{message}");
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    // Checked and in place, so it stays: downloading it again would not help it start.
    assert!(node_download::program(&dir.path().join("krnl.db.connectors/node"), "22.99.0").is_file());
    h.shutdown().await;
}
