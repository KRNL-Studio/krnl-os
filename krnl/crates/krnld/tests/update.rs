//! krnld's self-update, against releases served from this machine and signed with a key made for
//! the test, as `tauri signer sign --app-version` signs them. Only a newer release, signed for its
//! own version, whose krnld runs here as that version, goes in; a krnld takes one only once no
//! session is running, and starts none while it goes in.
#![cfg(unix)]

mod common;

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use krnld::client::ClientError;
use krnld::protocol::Code;
use krnld::update::{self, Source};
use semver::Version;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Key(minisign::KeyPair);

impl Key {
    fn new() -> Key {
        Key(minisign::KeyPair::generate_unencrypted_keypair().unwrap())
    }

    fn public(&self) -> String {
        b64(self.0.pk.to_box().unwrap().to_string())
    }

    /// A `.sig` file's text for `data`, with `comment` as its trusted comment.
    fn sign_with(&self, data: &[u8], comment: &str) -> String {
        let data = std::io::Cursor::new(data);
        let sig =
            minisign::sign(Some(&self.0.pk), &self.0.sk, data, Some(comment), Some("signature from tauri secret key"));
        b64(sig.unwrap().to_string())
    }

    /// As `tauri signer sign --app-version VERSION` signs it.
    fn sign(&self, data: &[u8], version: &str) -> String {
        self.sign_with(data, &format!("timestamp:1762400000\tfile:krnld.tar.gz\tversion:{version}"))
    }
}

fn b64(s: String) -> String {
    base64::engine::general_purpose::STANDARD.encode(s)
}

/// A stand-in for a new krnld: it says it is krnld `says`.
fn says(version: &str) -> Vec<u8> {
    format!("#!/bin/sh\necho 'krnld {version}'\n").into_bytes()
}

fn archive(binary: &[u8]) -> Vec<u8> {
    let mut b = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
    let mut h = tar::Header::new_gnu();
    h.set_entry_type(tar::EntryType::Regular);
    h.set_size(binary.len() as u64);
    h.set_mode(0o755);
    b.append_data(&mut h, "krnld", binary).unwrap();
    b.into_inner().unwrap().finish().unwrap()
}

/// Files served over HTTP on this machine, as a release host serves a manifest and archives.
struct Server {
    base: String,
    files: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    /// How many times each path was asked for.
    asked: Arc<Mutex<BTreeMap<String, usize>>>,
}

impl Server {
    async fn start() -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let files: Arc<Mutex<BTreeMap<String, Vec<u8>>>> = Arc::default();
        let asked_for: Arc<Mutex<BTreeMap<String, usize>>> = Arc::default();
        let (served, counted) = (files.clone(), asked_for.clone());
        tokio::spawn(async move {
            while let Ok((mut conn, _)) = listener.accept().await {
                let (served, counted) = (served.clone(), counted.clone());
                let response = async move {
                    let mut asked = Vec::new();
                    let mut buf = vec![0u8; 4096];
                    while !asked.windows(4).any(|w| w == b"\r\n\r\n") {
                        match conn.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => asked.extend_from_slice(&buf[..n]),
                        }
                    }
                    let line = String::from_utf8_lossy(&asked).lines().next().unwrap_or("").to_string();
                    let path = line.split(' ').nth(1).unwrap_or("").to_string();
                    *counted.lock().unwrap().entry(path.clone()).or_default() += 1;
                    let body = served.lock().unwrap().get(&path).cloned();
                    let (status, body) = match body {
                        Some(b) => ("200 OK", b),
                        None => ("404 Not Found", b"none".to_vec()),
                    };
                    let head =
                        format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    let _ = conn.write_all(head.as_bytes()).await;
                    let _ = conn.write_all(&body).await;
                };
                let size = std::mem::size_of_val(&response);
                assert!(size < 4096, "serving a test update takes a {size}-byte future");
                tokio::spawn(response);
            }
        });
        Server { base, files, asked: asked_for }
    }

    fn asked(&self, path: &str) -> usize {
        self.asked.lock().unwrap().get(path).copied().unwrap_or(0)
    }

    /// Where krnld would look for releases here, with none announced yet.
    fn source(&self, key: &Key) -> Source {
        Source { manifest: format!("{}/krnld.json", self.base), key: key.public() }
    }

    fn put(&self, path: &str, body: Vec<u8>) {
        self.files.lock().unwrap().insert(path.into(), body);
    }

    /// Announces krnld `version` for this machine, with `archive` signed as `signature`, and
    /// returns where, with `key` as the key releases must be signed with.
    fn announce(&self, version: &str, archive: Vec<u8>, signature: String, key: &Key) -> Source {
        self.put("/krnld-new.tar.gz", archive);
        let manifest = json!({
            "version": version, "notes": "test", "pub_date": "2026-11-06T00:00:00Z",
            "platforms": { update::platform().unwrap(): {
                "url": format!("{}/krnld-new.tar.gz", self.base), "signature": signature,
            } },
        });
        self.put("/krnld.json", serde_json::to_vec(&manifest).unwrap());
        self.source(key)
    }

    /// A release of `binary` as krnld `version`, signed by `key` for that version.
    fn release(&self, version: &str, binary: &[u8], key: &Key) -> Source {
        let archive = archive(binary);
        let signature = key.sign(&archive, version);
        self.announce(version, archive, signature, key)
    }
}

/// A folder holding an old krnld, which an update replaces.
struct Installed {
    dir: PathBuf,
    exe: PathBuf,
}

impl Installed {
    fn new() -> Installed {
        let dir = common::temp_dir("update");
        std::fs::create_dir(&dir).unwrap();
        // Whatever the umask: krnld updates itself only in a folder no other account can change.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let exe = dir.join("krnld");
        std::fs::write(&exe, b"the old krnld").unwrap();
        Installed { dir, exe }
    }

    fn files(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn is_old(&self) -> bool {
        std::fs::read(&self.exe).unwrap() == b"the old krnld" && self.files() == ["krnld"]
    }
}

impl Drop for Installed {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn v(s: &str) -> Version {
    Version::parse(s).unwrap()
}

#[tokio::test]
async fn a_newer_release_signed_for_its_version_takes_the_place_of_krnld() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let release = update::check(&source, &update::running()).await.unwrap().expect("99.1.0 is newer");
    assert_eq!(release.version, v("99.1.0"));
    let binary = release.fetch(&source).await.unwrap();
    assert_eq!(binary, says("99.1.0"));
    update::put(&here.exe, &binary, &release.version).unwrap();
    assert_eq!(std::fs::read(&here.exe).unwrap(), says("99.1.0"));
    assert_eq!(std::fs::metadata(&here.exe).unwrap().permissions().mode() & 0o777, 0o755);
    assert_eq!(here.files(), ["krnld"], "nothing is left beside it");
}

#[tokio::test]
async fn a_release_that_is_not_newer_is_not_taken() {
    let (server, key) = (Server::start().await, Key::new());
    let running = update::running();
    for version in [running.to_string(), "0.0.1".into()] {
        let source = server.release(&version, &says(&version), &key);
        assert!(update::check(&source, &running).await.unwrap().is_none(), "{version}");
    }
}

#[tokio::test]
async fn a_release_not_signed_by_the_key_for_its_own_version_is_refused() {
    let (server, key, other) = (Server::start().await, Key::new(), Key::new());
    let new = archive(&says("99.1.0"));
    let cases = [
        ("another key", other.sign(&new, "99.1.0"), new.clone(), "not signed by KRNL's release key"),
        ("an older release announced as this one", key.sign(&new, "99.0.0"), new.clone(), "is for version 99.0.0"),
        ("no version", key.sign_with(&new, "timestamp:1762400000\tfile:krnld.tar.gz"), new.clone(), "does not say"),
        ("changed after signing", key.sign(&new, "99.1.0"), archive(&says("99.1.0 and more")), "not signed"),
        ("not a signature", b64("hello".into()), new.clone(), "not a minisign signature"),
    ];
    for (what, signature, served, says) in cases {
        let source = server.announce("99.1.0", served, signature, &key);
        let release = update::check(&source, &update::running()).await.unwrap().unwrap();
        let e = release.fetch(&source).await.expect_err(what);
        assert!(format!("{e:#}").contains(says), "{what}: {e:#}");
    }
}

#[tokio::test]
async fn a_new_krnld_that_does_not_run_here_as_its_version_changes_nothing() {
    let here = Installed::new();
    for binary in [says("1.0.0"), b"\x7fELF not really".to_vec(), b"#!/bin/sh\nexit 3\n".to_vec()] {
        let e = update::put(&here.exe, &binary, &v("99.1.0")).unwrap_err();
        assert!(format!("{e:#}").contains("does not run here") || format!("{e:#}").contains("could not run"), "{e:#}");
        assert!(here.is_old(), "{:?}", here.files());
    }
}

#[tokio::test]
async fn a_krnld_takes_a_release_once_no_session_is_running_and_starts_none_meanwhile() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let m = common::machine();
    let c = m.viewer("ada").await;
    let busy = common::shell(&c, "sleep 60").await;
    let taking = tokio::spawn({
        let (daemon, exe) = (m.daemon.clone(), here.exe.clone());
        async move { update::take(&daemon, &source, &exe).await }
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!taking.is_finished() && here.is_old(), "it waits while a session runs");
    c.request(json!({ "t": "end", "session": busy })).await.unwrap();
    let (version, held) =
        tokio::time::timeout(Duration::from_secs(30), taking).await.unwrap().unwrap().unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    assert_eq!(std::fs::read(&here.exe).unwrap(), says("99.1.0"));
    let refused = c.request(json!({ "t": "spawn", "kind": "shell", "args": ["-c", "true"], "cols": 80, "rows": 24 }));
    let e = refused.await.unwrap_err();
    assert!(
        matches!(&e, ClientError::Refused(p) if p.code == Code::Busy && p.message.contains("being replaced")),
        "{e}"
    );
    drop(held);
    common::shell(&c, "true").await;
}

#[tokio::test]
async fn a_krnld_replacing_itself_and_a_hold_from_outside_shut_each_other_out() {
    let m = common::machine();
    let retire = |force: bool| json!({ "t": "retire", "force": force });
    // A `krnld update` or `service install` holds it, so it does not replace itself meanwhile.
    let outside = m.viewer("krnld service").await;
    outside.request(retire(false)).await.unwrap();
    let e = m.daemon.hold_idle().err().expect("it does not replace itself while another holds it");
    assert!(e.message.contains("being replaced"), "{}", e.message);
    drop(outside);
    let held = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(held) = m.daemon.hold_idle() {
                return held;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("once that hold ends, it may");
    // While it replaces itself, nobody else holds it, not even with --force: it is about to exit.
    let c = m.viewer("krnld service").await;
    for force in [false, true] {
        let e = c.request(retire(force)).await.unwrap_err();
        assert!(
            matches!(&e, ClientError::Refused(p) if p.code == Code::Busy && p.message.contains("new release of itself")),
            "{e}"
        );
    }
    drop(held);
    c.request(retire(false)).await.unwrap();
}

#[tokio::test]
async fn a_run_still_being_reported_keeps_krnld_from_being_replaced() {
    let m = common::machine();
    // The runner holds a piece of work from claiming a run until its last report has gone.
    let work = m.daemon.work().unwrap();
    assert!(m.daemon.hold_idle().is_err(), "no release goes in while a run is being reported");
    let waiting = tokio::spawn({
        let daemon = m.daemon.clone();
        async move { daemon.hold_when_idle().await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!waiting.is_finished());
    drop(work);
    // It looks again as soon as the work ends, not at its next minute.
    let held = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
    let e = m.daemon.work().err().expect("no run is claimed while a release goes in");
    assert_eq!(e.code, Code::Busy);
    drop(held);
    drop(m.daemon.work().unwrap());
}

#[tokio::test]
async fn a_krnld_is_idle_only_once_its_last_sessions_end_is_saved() {
    let m = common::machine();
    let c = m.viewer("ada").await;
    let id = common::shell(&c, "exit 7").await;
    let held = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(held) = m.daemon.hold_idle() {
                return held;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap();
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(m.dir.join("sessions").join(&id).join("session.json")).unwrap()).unwrap();
    assert_eq!(saved["state"], "ended", "{saved}");
    assert_eq!(saved["exit"]["code"], 7, "{saved}");
    drop(held);
}

#[tokio::test]
async fn a_krnld_whose_last_sessions_end_could_not_be_saved_stays_busy_until_it_is() {
    // SAFETY: geteuid has no preconditions. Root writes in any folder, so nothing would fail.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let m = common::machine();
    let c = m.viewer("ada").await;
    let id = common::shell(&c, "sleep 2; exit 7").await;
    let dir = m.dir.join("sessions").join(&id);
    let mode = |m: u32| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    let session = m.daemon.session(&id).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(10), async {
        while serde_json::to_value(session.view()).unwrap()["state"] != "ended" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    let mut refused = 0;
    for _ in 0..5 {
        refused += m.daemon.hold_idle().is_err() as usize;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    mode(0o755);
    ended.unwrap();
    assert_eq!(refused, 5, "a krnld was taken as idle while its session's end was not saved");
    let held = m.daemon.hold_idle().unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join("session.json")).unwrap()).unwrap();
    assert_eq!(saved["state"], "ended", "{saved}");
    assert_eq!(saved["exit"]["code"], 7, "{saved}");
    drop(held);
}

// The krnld it runs reaches this test's server, so the server needs a thread of its own while the
// test waits for that krnld.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn krnld_update_checks_and_takes_only_releases_signed_by_krnls_key() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let krnld = |args: &[&str]| std::process::Command::new(&here.exe).args(args).output().unwrap();
    std::fs::copy(env!("CARGO_BIN_EXE_krnld"), &here.exe).unwrap();
    let before = std::fs::read(&here.exe).unwrap();
    let running = update::running().to_string();
    let current = server.release(&running, &says(&running), &key);
    let out = krnld(&["update", "--check", "--from", &current.manifest]);
    assert!(String::from_utf8_lossy(&out.stdout).contains("is up to date"), "{out:?}");
    let newer = server.release("99.1.0", &says("99.1.0"), &key);
    let out = krnld(&["update", "--check", "--from", &newer.manifest]);
    assert!(String::from_utf8_lossy(&out.stdout).contains("krnld 99.1.0 is out"), "{out:?}");
    let out = krnld(&["update", "--name", &common::service_name("update"), "--from", &newer.manifest]);
    assert!(!out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("not signed by KRNL's release key"), "{out:?}");
    assert!(std::fs::read(&here.exe).unwrap() == before && here.files() == ["krnld"], "it changed nothing");
}

#[test]
fn a_krnld_that_cannot_be_written_beside_is_left_as_it_was() {
    let here = Installed::new();
    std::fs::set_permissions(&here.dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let e = update::put(&here.exe, &says("99.1.0"), &v("99.1.0"));
    std::fs::set_permissions(&here.dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    // SAFETY: geteuid has no preconditions. Root writes anywhere, so there it proves nothing.
    if unsafe { libc::geteuid() } != 0 {
        assert!(format!("{:#}", e.unwrap_err()).contains("could not write beside"));
    }
    assert!(here.is_old());
}

/* KOB-246: turning the scheduled updates off, the Update button, and trying a failed update again
(TS: atlas-runner.mjs checkKit, retryKit, kitWhenIdle and updateRequested). */

/// A schedule that looks at once, then not again during the test, and tries a failed update
/// again after a moment.
fn soon() -> update::Schedule {
    update::Schedule {
        first: 0..0,
        every: Duration::from_secs(3600),
        retry_after: Duration::from_millis(600),
        retries: 3,
    }
}

/// Waits up to 20 s for `done`.
async fn eventually(what: &str, done: impl Fn() -> bool) {
    for _ in 0..2000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

#[tokio::test]
async fn with_automatic_updates_off_a_scheduled_check_only_says_a_release_is_out_and_update_takes_it() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let m = common::machine();
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    let keeping = tokio::spawn({
        let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &soon()).await }
    });
    eventually("the scheduled check looks", || server.asked("/krnld.json") == 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(here.is_old() && server.asked("/krnld-new.tar.gz") == 0, "it is not fetched, let alone taken");
    assert!(!keeping.is_finished());

    assert!(updates.requested(1762500000000.0));
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    assert_eq!(std::fs::read(&here.exe).unwrap(), says("99.1.0"));
    drop(held);
}

#[tokio::test]
async fn a_pending_update_press_is_recovered_across_a_restart() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let updates = update::Updates::new(&m.dir, true);
    assert!(!updates.requested(0.0), "no press");
    assert!(updates.requested(5.0));
    assert!(!updates.requested(5.0) && !updates.requested(4.0));
    let marker = m.dir.join("update-request");
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "-5");
    // krnld starts again, without another runner poll. The stored press starts the check.
    let updates = update::Updates::new(&m.dir, true);
    assert!(!updates.requested(5.0));
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let schedule = update::Schedule { first: 3600..3600, ..soon() };
    let (version, held) = tokio::time::timeout(
        Duration::from_secs(15),
        update::keep_current_on(&m.daemon, &source, &here.exe, &updates, &schedule),
    )
    .await
    .unwrap();
    assert_eq!(version, v("99.1.0"));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "5");
    assert!(!update::Updates::new(&m.dir, true).requested(5.0));
    drop(held);
}

#[tokio::test]
async fn an_update_press_waits_for_a_durable_request_then_retries_without_another_poll() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let marker = m.dir.join("update-request");
    std::fs::create_dir(&marker).unwrap();
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let schedule = update::Schedule { first: 3600..3600, ..soon() };
    let keeping = tokio::spawn({
        let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    assert!(!updates.requested(1.0));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(server.asked("/krnld.json"), 0);
    std::fs::remove_dir(&marker).unwrap();
    let (version, held) = tokio::time::timeout(Duration::from_secs(10), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "1");
    drop(held);
}

// TS: hub/tests/atlas-runner.test.ts, a failed Update acknowledgement (KOB-483).
#[tokio::test]
async fn an_update_acknowledgement_retries_without_another_press() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let marker = m.dir.join("update-request");
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    let source = server.release(&update::running().to_string(), &says("99.1.0"), &key);
    let schedule = update::Schedule { first: 3600..3600, ..soon() };
    assert!(updates.requested(1.0));
    std::fs::remove_file(&marker).unwrap();
    std::fs::create_dir(&marker).unwrap();
    let keeping = tokio::spawn({
        let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    eventually("the pressed check reached the server", || server.asked("/krnld.json") == 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::remove_dir(&marker).unwrap();
    eventually("the acknowledgement becomes durable", || std::fs::read_to_string(&marker).as_deref().ok() == Some("1"))
        .await;
    assert_eq!(server.asked("/krnld.json"), 1);
    keeping.abort();
    let _ = keeping.await;
}

// TS: hub/tests/atlas-runner.test.ts, a superseded in-flight download (KOB-483).
#[tokio::test]
async fn a_press_during_binary_validation_prevents_the_older_install() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    let version = "99.1.0";
    let ready = here.dir.join("validating");
    let go = here.dir.join("go");
    let binary = format!(
        r#"#!/bin/sh
touch '{}'
i=0
while [ ! -e '{}' ] && [ "$i" -lt 50 ]; do i=$((i+1)); sleep .1; done
echo 'krnld {version}'
"#,
        ready.display(),
        go.display(),
    );
    let source = server.release(version, binary.as_bytes(), &key);
    let schedule = update::Schedule { first: 3600..3600, ..soon() };
    let keeping = tokio::spawn({
        let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    assert!(updates.requested(1.0));
    eventually("the staged binary is validating", || ready.exists()).await;
    server.put("/krnld.json", b"release refresh unavailable".to_vec());
    assert!(updates.requested(2.0));
    std::fs::write(go, "").unwrap();
    eventually("the newer press refreshes the release", || server.asked("/krnld.json") >= 2).await;
    assert_eq!(std::fs::read(&here.exe).unwrap(), b"the old krnld");
    assert_eq!(std::fs::read_to_string(m.dir.join("update-request")).unwrap(), "-2");
    keeping.abort();
    let _ = keeping.await;
}

#[tokio::test]
async fn after_update_is_pressed_new_runs_wait_until_the_release_is_in() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let c = m.viewer("ada").await;
    let busy = common::shell(&c, "sleep 60").await;
    let updates = Arc::new(update::Updates::new(&m.dir, true));
    let keeping = tokio::spawn({
        let (daemon, exe, updates, source) = (m.daemon.clone(), here.exe.clone(), updates.clone(), server.source(&key));
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &soon()).await }
    });
    // Nothing is out at first; the press finds the release announced since.
    eventually("the scheduled check looks", || server.asked("/krnld.json") >= 1).await;
    server.release("99.1.0", &says("99.1.0"), &key);
    assert!(!updates.holds_runs());
    assert!(updates.requested(1762500000000.0));
    eventually("new runs wait", || updates.holds_runs()).await;
    assert!(here.is_old(), "it waits while a session runs");
    c.request(json!({ "t": "end", "session": busy })).await.unwrap();
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    assert_eq!(std::fs::read(&here.exe).unwrap(), says("99.1.0"));
    drop(held);
}

#[tokio::test]
async fn a_failed_update_is_tried_again_three_times_and_then_left_to_the_next_scheduled_check() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let updates = Arc::new(update::Updates::new(&m.dir, true));
    let keeping = tokio::spawn({
        let (daemon, exe, updates, source) = (m.daemon.clone(), here.exe.clone(), updates.clone(), server.source(&key));
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &soon()).await }
    });
    // The manifest is not there, so each check fails: the first, then three more.
    eventually("three tries more", || server.asked("/krnld.json") == 4).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(server.asked("/krnld.json"), 4, "then it gives up");
    assert!(here.is_old() && !keeping.is_finished());
    // A press starts again; one that fails is tried again too, and takes the release once it is out.
    assert!(updates.requested(1.0));
    eventually("the press looks", || server.asked("/krnld.json") >= 5).await;
    server.release("99.1.0", &says("99.1.0"), &key);
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    drop(held);
}

// TS: retryKit: a pressed update that failed is tried again, and a scheduled check with automatic
// updates off, which only says a release is out, does not call that off.
#[tokio::test]
async fn a_scheduled_check_does_not_call_off_a_pressed_update_waiting_to_be_tried_again() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    // The scheduled check comes a second in, and the pressed update is tried again after it.
    let schedule = update::Schedule { first: 1..1, retry_after: Duration::from_millis(2500), ..soon() };
    let keeping = tokio::spawn({
        let (daemon, exe, updates, source) = (m.daemon.clone(), here.exe.clone(), updates.clone(), server.source(&key));
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    // Pressed while nothing is announced: the check fails.
    assert!(updates.requested(1.0));
    eventually("the press looks", || server.asked("/krnld.json") >= 1).await;
    server.release("99.1.0", &says("99.1.0"), &key);
    eventually("the scheduled check looks", || server.asked("/krnld.json") >= 2).await;
    assert!(here.is_old(), "the scheduled check only says it is out");
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.1.0"));
    drop(held);
}

// TS: updateRequested while a kit waits for the running work: it checks again, and a newer
// release goes in in its place.
#[tokio::test]
async fn a_pressed_retry_checks_again_while_a_scheduled_release_waits_for_idle() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let m = common::machine();
    let c = m.viewer("ada").await;
    let busy = common::shell(&c, "sleep 60").await;
    let updates = Arc::new(update::Updates::new(&m.dir, true));
    let schedule = update::Schedule { first: 1..1, retry_after: Duration::from_millis(2500), ..soon() };
    let keeping = tokio::spawn({
        let (daemon, exe, updates, source) = (m.daemon.clone(), here.exe.clone(), updates.clone(), server.source(&key));
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    assert!(updates.requested(1.0));
    eventually("the press looks", || server.asked("/krnld.json") == 1).await;
    server.release("99.1.0", &says("99.1.0"), &key);
    eventually("the scheduled check fetches a release", || server.asked("/krnld-new.tar.gz") >= 1).await;
    server.release("99.2.0", &says("99.2.0"), &key);
    eventually("the pressed retry takes priority before the session ends", || updates.holds_runs()).await;
    assert!(here.is_old());
    c.request(json!({ "t": "end", "session": busy })).await.unwrap();
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.2.0"));
    drop(held);
}

#[tokio::test]
async fn a_second_press_while_a_release_waits_takes_a_newer_one() {
    let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
    let source = server.release("99.1.0", &says("99.1.0"), &key);
    let m = common::machine();
    let c = m.viewer("ada").await;
    let busy = common::shell(&c, "sleep 60").await;
    let updates = Arc::new(update::Updates::new(&m.dir, false));
    let schedule = update::Schedule { first: 3600..3600, ..soon() };
    let keeping = tokio::spawn({
        let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
        async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
    });
    assert!(updates.requested(1.0));
    eventually("new runs wait", || updates.holds_runs()).await;
    let before = server.asked("/krnld.json");
    server.release("99.2.0", &says("99.2.0"), &key);
    assert!(updates.requested(2.0));
    eventually("the second press looks", || server.asked("/krnld.json") > before).await;
    c.request(json!({ "t": "end", "session": busy })).await.unwrap();
    let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
    assert_eq!(version, v("99.2.0"));
    assert_eq!(std::fs::read(&here.exe).unwrap(), says("99.2.0"));
    drop(held);
}

#[tokio::test]
async fn becoming_idle_and_receiving_a_second_press_together_applies_the_newer_release() {
    for _ in 0..6 {
        let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
        let source = server.release("99.1.0", &says("99.1.0"), &key);
        let m = common::machine();
        let work = m.daemon.work().unwrap();
        let updates = Arc::new(update::Updates::new(&m.dir, false));
        let schedule = update::Schedule { first: 3600..3600, ..soon() };
        let keeping = tokio::spawn({
            let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
            async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
        });
        assert!(updates.requested(1.0));
        eventually("the first release waits for idle", || updates.holds_runs()).await;
        server.release("99.2.0", &says("99.2.0"), &key);
        drop(work);
        assert!(updates.requested(2.0));
        let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
        assert_eq!(version, v("99.2.0"));
        drop(held);
    }
}

#[tokio::test]
async fn a_failed_pressed_refresh_waits_for_retry_instead_of_installing_a_stale_release() {
    for failed_archive in [false, true] {
        let (server, key, here) = (Server::start().await, Key::new(), Installed::new());
        let source = server.release("99.1.0", &says("99.1.0"), &key);
        let m = common::machine();
        let work = m.daemon.work().unwrap();
        let updates = Arc::new(update::Updates::new(&m.dir, false));
        let schedule = update::Schedule { first: 3600..3600, retry_after: Duration::from_millis(600), ..soon() };
        let keeping = tokio::spawn({
            let (daemon, exe, updates) = (m.daemon.clone(), here.exe.clone(), updates.clone());
            async move { update::keep_current_on(&daemon, &source, &exe, &updates, &schedule).await }
        });
        assert!(updates.requested(1.0));
        eventually("the first release waits for idle", || updates.holds_runs()).await;
        let failed_path = if failed_archive {
            server.release("99.2.0", &says("99.2.0"), &key);
            "/krnld-new.tar.gz"
        } else {
            "/krnld.json"
        };
        server.put(failed_path, b"unavailable".to_vec());
        let before = server.asked(failed_path);
        assert!(updates.requested(2.0));
        eventually("the newer release is requested", || server.asked(failed_path) > before).await;
        drop(work);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(here.is_old());
        assert_eq!(std::fs::read_to_string(m.dir.join("update-request")).unwrap(), "-2");
        server.release("99.2.0", &says("99.2.0"), &key);
        let (version, held) = tokio::time::timeout(Duration::from_secs(30), keeping).await.unwrap().unwrap();
        assert_eq!(version, v("99.2.0"));
        assert_eq!(std::fs::read_to_string(m.dir.join("update-request")).unwrap(), "2");
        drop(held);
    }
}
