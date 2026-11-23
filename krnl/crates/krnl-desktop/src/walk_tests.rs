//! Headless tests of the desktop boot and authenticated loopback API.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use serde_json::{json, Value};

use super::*;

struct Fixture {
    walk: WalkShell,
    _active: walk_profile::Active,
    key: u8,
}

impl Fixture {
    fn new(home: &Path, name: &str, key: u8) -> Self {
        let profile = WalkProfile::parse(name).unwrap();
        let active = walk_profile::acquire(home, &profile).unwrap();
        Self {
            walk: WalkShell {
                profile,
                data: active.data.clone(),
                options: walk_profile::Options { sync: true, tunnel: false },
            },
            _active: active,
            key,
        }
    }

    fn db(&self) -> PathBuf {
        self.walk.data.join("krnl.db")
    }

    fn start(&self) -> Running {
        let check = |source: &KeySource| {
            assert!(matches!(source, KeySource::Keychain { profile } if profile == self.walk.profile.name()));
        };
        let (opened, _) = open_profile_database(
            Some(&self.walk),
            || panic!("walk opened standard desktop paths"),
            Instant::now(),
            |source, db| {
                check(source);
                assert_eq!(db, self.db());
                krnl_keys::database_key_for(&KeySource::Hex(format!("{:02x}", self.key).repeat(32)), db)
            },
        )
        .unwrap();
        start_core(
            opened.store,
            None,
            Instant::now(),
            SyncProfile::Walk(&self.walk),
            |source, dir| {
                check(&source);
                assert_eq!(dir, sync_control::profile_dir(&self.db()));
                Ok(KeySource::Hex(format!("{:02x}", self.key + 32).repeat(32)))
            },
            |_, _| {},
            |_, _| Ok(()),
        )
        .unwrap()
    }
}

fn post(core: &Running, path: &str, body: &Value, authenticated: bool) -> (u16, Value) {
    let address = core.origin.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(address).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let body = body.to_string();
    write!(stream, "POST {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n").unwrap();
    if authenticated {
        write!(stream, "Authorization: Bearer {}\r\n", core.app.token).unwrap();
    }
    write!(stream, "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();

    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    // Keep pairing material and recovery words out of test output, including assertion failures.
    let body = serde_json::from_str(body).unwrap_or(Value::Null);
    (status, body)
}

fn control(core: &Running, action: &str, mut args: Value) -> Value {
    args["action"] = action.into();
    let (status, value) = post(core, "/api/sync", &args, true);
    assert_eq!(status, 200, "sync action {action}");
    value
}

fn status(core: &Running) -> Value {
    control(core, "status", json!({}))["status"].clone()
}

fn rpc(core: &Running, kind: &str, path: &str, args: Value) -> Option<Value> {
    let request = json!({"calls": [{"kind": kind, "path": path, "args": args}]});
    let (status, response) = post(core, "/api/rpc", &request, true);
    let result = &response["results"][0];
    (status == 200 && result["status"] == "success").then(|| result["value"].clone())
}

fn wait(description: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {description}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn pair(a: &Running, b: &Running) {
    let offer = control(a, "pair_offer", json!({}));
    let request = control(b, "pair_request", json!({"offer": offer["offer"], "deviceName": "Walk B"}));
    let challenge = control(a, "pair_challenge", json!({"request": request["request"]}));
    let answer = control(b, "pair_answer", json!({"challenge": challenge["challenge"]}));
    let comparison = control(a, "pair_compare", json!({"answer": answer["answer"]}));
    assert!(answer["code"].is_string() && answer["code"] == comparison["code"], "pairing codes differ");
    let approval = control(a, "pair_approve", json!({"code": comparison["code"]}));
    control(b, "pair_accept", json!({"approval": approval["approval"]}));
}

#[test]
fn two_headless_walk_profiles_pair_and_exchange_an_issue_over_loopback() {
    let home = tests::Scratch::new("two-walk-sync");
    let a_profile = Fixture::new(home.path(), "walk-sync-a", 12);
    let b_profile = Fixture::new(home.path(), "walk-sync-b", 13);
    let a = a_profile.start();
    let b = b_profile.start();

    for (core, profile) in [(&a, &a_profile), (&b, &b_profile)] {
        let sync = status(core);
        assert_eq!(sync["rolloutEnabled"], true);
        assert_eq!(sync["optedIn"], false);
        assert!(sync["address"].is_null());
        assert!(!sync_control::profile_dir(&profile.db()).exists());
        assert_eq!(
            std::fs::read_to_string(profile.db().with_extension("db.port")).unwrap(),
            core.origin.rsplit(':').next().unwrap()
        );
        assert!(profile.db().with_extension("db.krnl-lock").exists());
        assert!(walk_profile::acquire(home.path(), &profile.walk.profile).is_err());
    }
    assert_ne!(a.origin, b.origin);
    rpc(&a, "mutation", "users:ensure", json!({})).expect("sign in locally");
    let workspace = rpc(&a, "mutation", "workspaces:create", json!({"name": "Walk Sync"})).expect("create workspace");
    let project = rpc(&a, "mutation", "projects:create", json!({"workspaceId": workspace, "name": "Walk Checks"}))
        .expect("create project");

    let opted_in = control(&a, "opt_in", json!({}));
    assert_eq!(opted_in["status"]["restartRequired"], true);
    assert_eq!(status(&b)["optedIn"], false);
    drop(a);
    let a = a_profile.start();
    let created = control(&a, "create", json!({"workspaceId": workspace, "deviceName": "Walk A"}));
    assert!(created["recoveryWords"].as_str().is_some_and(|words| words.split_whitespace().count() == 24));
    assert_eq!(post(&a, "/api/sync", &json!({"action": "read_pending_words"}), false).0, 401);
    assert!(control(&a, "read_pending_words", json!({}))["recoveryWords"] == created["recoveryWords"]);
    assert!(status(&b)["address"].is_null());
    control(&a, "acknowledge_words", json!({}));
    assert!(control(&a, "read_pending_words", json!({}))["recoveryWords"].is_null());

    control(&b, "opt_in", json!({}));
    drop(b);
    let b = b_profile.start();
    assert!(control(&b, "read_pending_words", json!({}))["recoveryWords"].is_null());
    wait("source endpoint", || status(&a)["state"] == "up_to_date");
    pair(&a, &b);
    wait("replica endpoint", || !status(&b)["address"].is_null());

    let a_control = a.core.sync.as_ref().unwrap();
    let b_control = b.core.sync.as_ref().unwrap();
    let a_address = a_control.status().address.unwrap();
    let b_address = b_control.status().address.unwrap();
    assert_ne!(a_address.id, b_address.id);
    for address in [&a_address, &b_address] {
        assert_eq!(address.relay_urls().count(), 0);
        assert!(address.ip_addrs().next().is_some());
        assert!(address.ip_addrs().all(|ip| ip.ip().is_loopback()));
    }
    assert!(a_address.ip_addrs().all(|first| b_address.ip_addrs().all(|second| first != second)));
    let mut unrelated = json!(b_address);
    unrelated["addrs"] = json!([{"Ip": "192.0.2.1:9000"}]);
    let (status_code, _) = post(&a, "/api/sync", &json!({"action": "peer", "address": unrelated}), true);
    assert_eq!(status_code, 409);
    control(&a, "peer", json!({"address": b_address}));
    control(&b, "peer", json!({"address": a_address}));
    wait("both profiles to catch up", || status(&a)["state"] == "up_to_date" && status(&b)["state"] == "up_to_date");

    let title = "Issue sent from Walk A";
    let issue =
        rpc(&a, "mutation", "issues:create", json!({"projectId": project, "title": title})).expect("write issue");
    wait("replicated issue", || {
        rpc(&b, "query", "issues:get", json!({"issueId": issue["id"]}))
            .is_some_and(|reply| reply["issue"]["title"] == title)
    });
    for profile in [&a_profile, &b_profile] {
        for db in [profile.db(), sync_control::profile_dir(&profile.db()).join("sync.db")] {
            let mut header = [0; 16];
            std::fs::File::open(db).unwrap().read_exact(&mut header).unwrap();
            assert!(&header != b"SQLite format 3\0", "walk database is unencrypted");
        }
    }
}

#[test]
fn walk_rollout_and_tunnel_never_resolve_standard_configuration() {
    let home = tests::Scratch::short_for_socket();
    let mut fixture = Fixture::new(home.path(), "walk-p", 17);
    fixture.walk.options.sync = false;
    let walk = &fixture.walk;
    let (network, rollout) = SyncProfile::Walk(walk).network(|| panic!("walk read standard rollout"));
    assert!(matches!(network.relays, krnl_sync::net::Relays::Loopback));
    assert!(!rollout);
    assert!(SyncProfile::Walk(walk).root_keys(&home.path().join("standard.db.sync")).is_err());
    assert_eq!(publication_for(Some(walk), || panic!("walk read standard ingress")).unwrap(), None);
    let config = walk.data.join("public-ingress.json");
    assert!(!config.exists());
    assert!(!walk.data.join("ingress").exists());
    let running = fixture.start();
    assert_eq!(post(&running, "/api/sync", &json!({"action": "opt_in"}), true).0, 403);

    fixture.walk.options.sync = true;
    fixture.walk.options.tunnel = true;
    let walk = &fixture.walk;
    assert!(SyncProfile::Walk(walk).network(|| panic!("walk read standard rollout")).1);
    assert!(publication_for(Some(walk), || panic!("walk read standard ingress")).is_err());
    let standard = home.path().join("standard-ingress");
    std::fs::create_dir(&standard).unwrap();
    std::fs::write(
        &config,
        json!({"directory": standard, "hostname": "walk.example.test", "workspace": "ignored"}).to_string(),
    )
    .unwrap();
    let directory = walk.data.join("ingress");
    assert_eq!(
        publication_for(Some(walk), || panic!("walk read standard ingress")).unwrap(),
        Some(Publication::Walk { config: config.clone(), directory: directory.clone() }),
    );
    let control = running.core.sync.as_ref().unwrap().clone();
    let result =
        running.core.block_on(krnl_api::public_ingress::DesktopPublication::start_walk(&config, &directory, control));
    assert!(result.err().unwrap().to_string().contains("Set only hostname and workspace"));
    assert!(!standard.join("public.sock").exists());
    assert!(!directory.join("public.sock").exists());

    rpc(&running, "mutation", "users:ensure", json!({})).expect("sign in locally");
    let workspace = rpc(&running, "mutation", "workspaces:create", json!({"name": "Walk Tunnel"}))
        .expect("create scratch workspace");
    std::fs::write(&config, json!({"hostname": "walk.example.test", "workspace": workspace}).to_string()).unwrap();
    let _publication = running
        .core
        .block_on(krnl_api::public_ingress::DesktopPublication::start_walk(
            &config,
            &directory,
            running.core.sync.as_ref().unwrap().clone(),
        ))
        .unwrap();
    use std::os::unix::fs::FileTypeExt;
    assert!(directory.join("public.sock").symlink_metadata().unwrap().file_type().is_socket());
    assert!(!standard.join("public.sock").exists());
}
