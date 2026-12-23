//! A keyring on a slow disk is waited for. GNOME Keyring answers a save only once the key is on the
//! disk, which can take seconds just after a large download, and a first launch must not give up on it.
//! This is keyring's own client against a stand-in Secret Service on a private bus, so it covers the
//! limit the client sets (vendor/dbus-secret-service). It is the one test here, since it sets the
//! session bus for the whole process.
#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use dbus::arg::{PropMap, Variant};
use dbus::channel::{Channel, Sender};
use dbus::{blocking::Connection, MessageType, Path};
use krnl_keys::{database_key, KeySource};

/// How long the stand-in's disk takes to hold a key. The published client gives up after 2 seconds.
/// This is the slow disk itself, not a wait for something else to happen.
const SLOW_DISK: Duration = Duration::from_secs(3);

/// A secret as the Secret Service passes it: session, salt, encrypted value, content type.
type Secret = (Path<'static>, Vec<u8>, Vec<u8>, String);

/// A session bus of the test's own, which starts nothing on demand. It goes with the test.
struct Bus {
    daemon: Child,
    config: PathBuf,
    address: String,
}

impl Bus {
    fn start() -> Self {
        let config = std::env::temp_dir().join(format!("krnl-keys-bus-{}.conf", std::process::id()));
        std::fs::write(
            &config,
            r#"<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>"#,
        )
        .unwrap();
        let mut daemon = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("dbus-daemon runs (Ubuntu's dbus-daemon package)");
        // It prints its address once it is listening.
        let mut address = String::new();
        BufReader::new(daemon.stdout.take().unwrap()).read_line(&mut address).unwrap();
        Self { daemon, config, address: address.trim().to_owned() }
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
        let _ = std::fs::remove_file(&self.config);
    }
}

/// The stand-in Secret Service: one unlocked collection that holds one item, and a slow disk. It says
/// on `ready` when it has its name, and serves until the bus goes.
fn serve(address: &str, ready: mpsc::Sender<()>) {
    let mut channel = Channel::open_private(address).unwrap();
    channel.register().unwrap();
    let bus = Connection::from(channel);
    bus.request_name("org.freedesktop.secrets", false, false, true).unwrap();
    ready.send(()).unwrap();

    let none = || Path::from("/");
    let item = || Path::from("/item");
    let mut held: Option<Secret> = None;
    while let Ok(message) = bus.channel().blocking_pop_message(Duration::from_secs(60)) {
        let Some(call) = message.filter(|m| m.msg_type() == MessageType::MethodCall) else { continue };
        let found = || held.iter().map(|_| item()).collect::<Vec<_>>();
        let answer = call.method_return();
        let answer = match call.member().as_deref().unwrap_or_default() {
            // The service's public key is 1, so the shared secret is 1 in every session, and what one
            // session encrypted another can read. The stand-in never needs to.
            "OpenSession" => answer.append2(Variant(vec![1u8]), Path::from("/session")),
            "ReadAlias" => answer.append1(Path::from("/collection")),
            "SearchItems" if call.path() == Some(Path::from("/collection")) => answer.append1(found()),
            "SearchItems" => answer.append2(found(), Vec::<Path>::new()),
            // The collection's Locked property.
            "Get" => answer.append1(Variant(false)),
            "CreateItem" => {
                let (_, secret, _) = call.read3::<PropMap, Secret, bool>().unwrap();
                std::thread::sleep(SLOW_DISK);
                held = Some(secret);
                answer.append2(item(), none())
            }
            "GetSecret" => answer.append1(held.clone().unwrap()),
            other => panic!("the stand-in keyring has no {other}"),
        };
        bus.send(answer).unwrap();
    }
}

#[test]
fn a_first_launch_waits_for_a_keyring_on_a_slow_disk() {
    let bus = Bus::start();
    let address = bus.address.clone();
    let (ready, is_ready) = mpsc::channel();
    std::thread::spawn(move || serve(&address, ready));
    is_ready.recv().unwrap();
    std::env::set_var("DBUS_SESSION_BUS_ADDRESS", &bus.address);

    let source = KeySource::Keychain { profile: "slow-disk".into() };
    let made = database_key(&source, true).expect("the key is saved, however slow the disk");
    let read = database_key(&source, false).expect("the next launch finds it");
    assert_eq!(made, read);
}
