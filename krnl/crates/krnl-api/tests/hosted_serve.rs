//! `krnl-serve` started as a hosted core is on Fly.io: settings from the environment only, as fly.toml and
//! the platform's secrets give them. What the cutover needs of it (docs/cutover.md):
//! - Remote MCP is served with no ATLAS_PUBLIC_URL, at the public origin (it answered 503 before).
//! - The device kit the image signed at build time (krnl/Dockerfile.serve, hub/scripts/kit-sign.mjs) is
//!   served as it is, so a device's kit check passes; an image built without the key serves no kit.json.
//! - It listens before it opens its workspace, so a caller who comes while it starts waits for an answer.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use krnl_store::test_support::{test_dir, TempDir};

const ORIGIN: &str = "https://os.example.test";
const HOST: &str = "os.example.test";
const KIT_JSON: &str = "{\n  \"version\": \"0123456789ab\",\n  \"files\": {}\n}\n";
const KIT_SIG: &str = "c2lnbmF0dXJl\n";

/// A UI folder with a kit, signed (kit.json and kit.sig, as kit-sign.mjs leaves them) or not.
fn ui(signed: bool) -> TempDir {
    let dir = test_dir("krnl-hosted-serve-ui-");
    let agent = dir.path().join("agent");
    std::fs::create_dir_all(&agent).unwrap();
    std::fs::write(dir.path().join("index.html"), "App shell").unwrap();
    std::fs::write(agent.join("setup.sh"), "echo hi\n").unwrap();
    if signed {
        std::fs::write(agent.join("kit.json"), KIT_JSON).unwrap();
        std::fs::write(agent.join("kit.sig"), KIT_SIG).unwrap();
    }
    dir
}

fn start(data: &Path, ui: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_krnl-serve"));
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("KRNL_DB", data.join("krnl.db"))
        .env("KRNL_DB_KEY_HEX", "42".repeat(32))
        .env("KRNL_INIT", "1")
        .env("KRNL_AUTH_MODE", "token")
        .env("KRNL_AUTH_TOKENS", format!(r#"[{{"token":"{}","id":"me","name":"Me","admin":true}}]"#, "t".repeat(40)))
        .env("KRNL_LISTEN", "127.0.0.1:0")
        .env("KRNL_PUBLIC_ORIGIN", ORIGIN)
        .env("KRNL_ALLOWED_HOSTS", HOST)
        .env("KRNL_UI_DIR", ui)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// Kills the server when the test ends, however it ends.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

/// The address the server printed once it listened.
fn listening(child: &mut Child) -> String {
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
    if line.is_empty() {
        let mut err = String::new();
        child.stderr.as_mut().unwrap().read_to_string(&mut err).ok();
        panic!("krnl-serve exited before it listened:\n{err}");
    }
    let said: serde_json::Value = serde_json::from_str(&line).unwrap();
    said["listen"].as_str().unwrap().to_owned()
}

/// One GET to the server by its public name: the status and the body.
fn get(addr: &str, path: &str) -> (u16, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n\r\n").unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    let mut body = raw[split + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        body = dechunk(&body);
    }
    (status, body)
}

fn dechunk(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let end = body.windows(2).position(|w| w == b"\r\n").unwrap();
        let size = usize::from_str_radix(std::str::from_utf8(&body[..end]).unwrap().trim(), 16).unwrap();
        if size == 0 {
            return out;
        }
        out.extend_from_slice(&body[end + 2..end + 2 + size]);
        body = &body[end + 2 + size + 2..];
    }
}

#[test]
fn a_hosted_core_serves_remote_mcp_at_its_origin_and_the_kit_its_image_signed() {
    let ui = ui(true);
    let data = test_dir("krnl-hosted-serve-");
    let mut server = Running(start(data.path(), ui.path()).spawn().unwrap());
    let addr = listening(&mut server.0);

    // Remote MCP names the public origin, with no ATLAS_PUBLIC_URL set.
    let (status, body) = get(&addr, "/.well-known/oauth-protected-resource/api/mcp");
    let body = String::from_utf8(body).unwrap();
    assert_eq!(status, 200, "{body}");
    let metadata: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(metadata["resource"], format!("{ORIGIN}/api/mcp"), "{body}");

    // The signed manifest and its signature, byte for byte: a device verifies the exact bytes.
    assert_eq!(get(&addr, "/agent/kit.json"), (200, KIT_JSON.as_bytes().to_vec()));
    assert_eq!(get(&addr, "/agent/kit.sig"), (200, KIT_SIG.as_bytes().to_vec()));
    assert_eq!(get(&addr, "/agent/setup.sh"), (200, b"echo hi\n".to_vec()));
}

/// With its address taken, the core stops before it makes a workspace: so it listens first, and whoever
/// calls while a workspace opens is held, not refused.
#[test]
fn a_hosted_core_listens_before_it_opens_its_workspace() {
    let ui = ui(false);
    let data = test_dir("krnl-hosted-serve-taken-");
    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let out =
        start(data.path(), ui.path()).env("KRNL_LISTEN", taken.local_addr().unwrap().to_string()).output().unwrap();
    assert!(!out.status.success(), "it served at an address that was taken");
    assert!(!data.path().join("krnl.db").exists(), "it opened its workspace before it listened");
}

#[test]
fn a_hosted_core_whose_image_was_not_signed_serves_no_kit_json() {
    let ui = ui(false);
    let data = test_dir("krnl-hosted-serve-unsigned-");
    let mut server = Running(start(data.path(), ui.path()).spawn().unwrap());
    let addr = listening(&mut server.0);
    assert_eq!(get(&addr, "/agent/kit.json").0, 404);
    assert_eq!(get(&addr, "/agent/kit.sig").0, 404);
}

#[test]
fn bring_in_retries_only_its_own_restore_and_restarts_fenced() {
    use krnl_api::hosted::provisioning;
    use krnl_store::{DbLock, Store};
    let ui = ui(false);
    let data = test_dir("krnl-hosted-bring-in-");
    let db = data.path().join("krnl.db");
    let workspace = uuid::Uuid::from_u128(1);
    let seed = uuid::Uuid::from_u128(2);
    let store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &[0x42; 32], true).unwrap();
    provisioning::bind_workspace(&store, Some(workspace), true).unwrap();
    store
        .write(|w| {
            w.conn()
                .execute("INSERT INTO meta(key, value) VALUES (?1, ?2)", [provisioning::SEED, &seed.to_string()])?;
            Ok(())
        })
        .unwrap();
    drop(store);
    let regular = || {
        let mut command = start(data.path(), ui.path());
        command.env_remove("KRNL_INIT").env(provisioning::WORKSPACE_ID_ENV, workspace.to_string());
        command
    };
    let restore = |id: uuid::Uuid| {
        let mut command = regular();
        command
            .env(provisioning::SEED_ENV, id.to_string())
            .env("KRNL_BACKUP_KEY", "workspaces/test/backups/example")
            .env("KRNL_BLOB_BACKEND", "s3")
            .env("KRNL_S3_ENDPOINT", "http://127.0.0.1:1")
            .env("KRNL_S3_BUCKET", "test")
            .env("KRNL_S3_ACCESS_KEY_ID", "test")
            .env("KRNL_S3_SECRET_ACCESS_KEY", "test");
        command
    };
    for arg in ["--key-hex", "--key-hex=forbidden"] {
        let refused = regular().args(["backup", "fenced", arg, "not-a-key"]).output().unwrap();
        assert!(!refused.status.success());
        assert!(String::from_utf8_lossy(&refused.stderr).contains("backup fenced requires"));
    }
    let refused = regular().args(["backup", "fenced"]).output().unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("fence the source"));
    assert!(!restore(workspace).output().unwrap().status.success());
    // Simulate installation followed by a crash before the old boot wrote a fence.
    assert!(krnl_api::hosted::fence_path(&db).is_file());
    std::fs::remove_file(krnl_api::hosted::fence_path(&db)).unwrap();
    for mut command in [regular(), restore(seed), regular()] {
        let mut server = Running(command.spawn().unwrap());
        let address = listening(&mut server.0);
        let (status, body) = get(&address, "/healthz");
        assert_eq!(status, 200);
        let health: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(health["ready"], true);
        assert_eq!(health["readOnly"], true);
    }
}
