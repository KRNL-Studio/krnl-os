//! krnld as a real service on this machine's own service manager (systemd --user on Linux,
//! launchd on macOS), installed by `krnld service install` under a name and a folder of its own,
//! so the machine's own krnld, if it has one, is never touched; and uninstalled when the test
//! ends, pass or fail. On macOS it runs in CI or with `KRNL_TEST_LAUNCHD=1`. A CI Mac must prove
//! the launchd service. Elsewhere it skips if the service manager does not answer.
#![cfg(unix)]

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, Instant};

use common::{remove_soon, service_manager_here, service_name, shell, temp_dir, Uninstall};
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

#[cfg(target_os = "macos")]
#[test]
fn launchd_service_tests_skip_without_opt_in() {
    let home = temp_dir("launchd-skip");
    let out = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "krnld_runs_as_a_service_that_comes_back_when_killed_and_goes_when_uninstalled",
            "--nocapture",
        ])
        .env_remove("CI")
        .env_remove("KRNL_TEST_LAUNCHD")
        .env("HOME", &home)
        .env("PATH", &home)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert!(String::from_utf8_lossy(&out.stderr).contains("KRNL_TEST_LAUNCHD=1"), "{}", said(&out));
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reinstall_and_binary_update_keep_the_launchd_registration() {
    use krnld::{
        daemon::{serve_connection, Daemon},
        paths::Dirs,
        service::Service,
        update,
    };
    use std::fs;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    // Scope HOME and the fake launchctl to a subprocess for the in-place update.
    if let Some(home) = std::env::var_os("KRNL_TEST_FAKE_LAUNCHD_HOME") {
        assert_eq!(std::env::var_os("HOME").unwrap(), home);
        let home = PathBuf::from(home);
        assert!(home.starts_with(Path::new("/tmp").canonicalize().unwrap()));
        assert!(home.join("launchctl").is_file());
        let exe = home.join("krnld");
        let dirs = Dirs::under(&home.join("k"));
        let service = Service::new("krnld", exe.clone(), &dirs).unwrap();
        let binary = b"#!/bin/sh\nprintf 'krnld 99.1.0\\n'\n";
        update::put(&exe, binary, &"99.1.0".parse().unwrap()).unwrap();
        assert_eq!(fs::read(&exe).unwrap(), binary);
        let pid = std::env::var("KRNL_TEST_FAKE_LAUNCHD_PID").unwrap().parse().unwrap();
        assert_eq!(service.restart_launchd().unwrap(), (Some(pid), None));
        return;
    }

    // Keep the socket path well within the macOS limit even with a long TMPDIR.
    let home = Path::new("/tmp").join(temp_dir("lc").file_name().unwrap());
    fs::create_dir(&home).unwrap();
    let home = home.canonicalize().unwrap();
    fs::create_dir(home.join("k")).unwrap();
    let dirs = Dirs::under(&home.join("k"));
    let socket = tokio::net::UnixListener::bind(&dirs.socket).unwrap();
    let daemon = Daemon::open(&dirs.state).unwrap();
    let serving = tokio::spawn(async move {
        while let Ok((stream, _)) = socket.accept().await {
            tokio::spawn(serve_connection(daemon.clone(), stream));
        }
    });
    let exe = home.join("krnld");
    fs::copy(env!("CARGO_BIN_EXE_krnld"), &exe).unwrap();
    let mut service = Service::new("krnld", exe.clone(), &dirs).unwrap();
    service.path_env = format!("/bin:{}:/usr/bin:/bin", home.display());
    let plist = service.plist(&home.join("Library/Logs/KRNL/krnld.log"));
    let file = home.join("Library/LaunchAgents/studio.krnl.krnld.plist");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, &plist).unwrap();
    let inode = fs::metadata(&file).unwrap().ino();

    let launchctl = home.join("launchctl");
    fs::write(
        &launchctl,
        "#!/bin/sh\ncase \"$1\" in\n\
         print) case \"$2\" in gui/*) exit 125;; esac;\n\
           if [ -f \"$HOME/launchctl-unloaded\" ]; then exit 113; fi;\n\
           if [ -f \"$HOME/launchctl-stopped\" ]; then printf '\\tstate = not running\\n'; exit 0; fi;\n\
           pid=$KRNL_TEST_FAKE_LAUNCHD_PID;\n\
           if [ -f \"$HOME/launchctl-changes\" ]; then pid=$((pid + 1)); fi;\n\
           printf '\\tstate = running\\n\\tpid = %s\\n' \"$pid\";;\n\
         kill) printf '%s %s %s\\n' \"$1\" \"$2\" \"$3\" >> \"$HOME/launchctl-changes\";;\n\
         kickstart) printf '%s %s\\n' \"$1\" \"$2\" >> \"$HOME/launchctl-changes\";\n\
           rm \"$HOME/launchctl-stopped\";;\n\
         bootout) printf '%s %s\\n' \"$1\" \"$2\" >> \"$HOME/launchctl-changes\";\n\
           touch \"$HOME/launchctl-unloaded\";;\n\
         bootstrap) case \"$2\" in gui/*) exit 125;; esac;\n\
           printf '%s %s\\n' \"$1\" \"$2\" >> \"$HOME/launchctl-changes\";\n\
           rm \"$HOME/launchctl-unloaded\";;\n\
         *) printf '%s\\n' \"$1\" >> \"$HOME/launchctl-changes\"; exit 1;;\n\
         esac\n",
    )
    .unwrap();
    fs::set_permissions(&launchctl, fs::Permissions::from_mode(0o755)).unwrap();
    let child = |program: &Path, args: &[&str]| {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .env("HOME", &home)
            .env("PATH", format!("{}:/usr/bin:/bin", home.display()))
            .env("KRNL_TEST_FAKE_LAUNCHD_PID", std::process::id().to_string())
            .env_remove("SHELL")
            .env_remove("KRNL_TEST_LAUNCHD")
            .env_remove("KRNLD_RESTART_SERVICE");
        cmd
    };
    let out = child(&exe, &["service", "install", "--dir", home.join("k").to_str().unwrap()]).output().unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert_eq!(fs::read_to_string(&file).unwrap(), plist);
    assert_eq!(fs::metadata(&file).unwrap().ino(), inode);
    let changes = home.join("launchctl-changes");
    assert!(!changes.exists());
    let uid = krnld::paths::uid();
    let restart = format!("kill SIGTERM user/{uid}/studio.krnl.krnld\n");

    // A stopped job starts again with its existing registration and search order.
    fs::write(home.join("launchctl-stopped"), "").unwrap();
    let out = child(&exe, &["service", "install", "--dir", home.join("k").to_str().unwrap()]).output().unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert_eq!(fs::read_to_string(&changes).unwrap(), format!("kickstart user/{uid}/studio.krnl.krnld\n"));
    assert_eq!(fs::read_to_string(&file).unwrap(), plist);
    assert_eq!(fs::metadata(&file).unwrap().ino(), inode);
    fs::remove_file(&changes).unwrap();

    // The previous version updates the executable and invokes this command on the new one.
    let out = child(
        &exe,
        &[
            "service",
            "install",
            "--name",
            "krnld",
            "--socket",
            dirs.socket.to_str().unwrap(),
            "--state",
            dirs.state.to_str().unwrap(),
        ],
    )
    .env("PATH", format!("{}:/usr/bin:/bin:/new", home.display()))
    .output()
    .unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert_eq!(fs::read_to_string(&file).unwrap(), plist);
    assert_eq!(fs::metadata(&file).unwrap().ino(), inode);
    assert_eq!(fs::read_to_string(&changes).unwrap(), restart);
    fs::remove_file(&changes).unwrap();

    let out = child(
        &std::env::current_exe().unwrap(),
        &["--exact", "reinstall_and_binary_update_keep_the_launchd_registration", "--nocapture"],
    )
    .env("KRNL_TEST_FAKE_LAUNCHD_HOME", &home)
    .env("PATH", format!("{}:/usr/bin:/bin:/new", home.display()))
    .output()
    .unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert_eq!(fs::read_to_string(&file).unwrap(), plist);
    assert_eq!(fs::metadata(&file).unwrap().ino(), inode);
    assert_eq!(fs::read_to_string(&changes).unwrap(), restart);
    fs::remove_file(&changes).unwrap();

    // Force applies the new search order. It also rewrites an already identical definition.
    fs::copy(env!("CARGO_BIN_EXE_krnld"), &exe).unwrap();
    service.path_env = format!("{}:/usr/bin:/bin", home.display());
    let forced = service.plist(&home.join("Library/Logs/KRNL/krnld.log"));
    let registration = format!("bootout user/{uid}/studio.krnl.krnld\nbootstrap user/{uid}\n");
    for _ in 0..2 {
        let before = fs::metadata(&file).unwrap().ino();
        let out = child(&exe, &["service", "install", "--force", "--dir", home.join("k").to_str().unwrap()])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", said(&out));
        assert_eq!(fs::read_to_string(&changes).unwrap(), registration);
        assert_eq!(fs::read_to_string(&file).unwrap(), forced);
        assert_ne!(fs::metadata(&file).unwrap().ino(), before);
        fs::remove_file(&changes).unwrap();
    }
    serving.abort();
    remove_soon(&home);
}

/// A service's definition written by an older krnld stays byte for byte the same when the old one asks this
/// one for its version, and when this one starts as the service: launchd may never start a job again whose
/// definition changed while it was loaded. In a home of the test's own, with no launchd.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn an_update_and_a_start_leave_the_definition_as_it_is() {
    use krnld::{paths::Dirs, service::Service};
    let home = Path::new("/tmp").join(temp_dir("link").file_name().unwrap());
    std::fs::create_dir(&home).unwrap();
    let home = home.canonicalize().unwrap();
    let dirs = Dirs::under(&home.join("k"));
    let exe = home.join("krnld");
    let linked = Service::new("krnld", exe.clone(), &dirs).unwrap().plist(&home.join("krnld.log"));
    let from = linked.find("  <key>AssociatedBundleIdentifiers</key>\n").unwrap();
    let to = linked.find("  <key>ProgramArguments</key>\n").unwrap();
    let old = format!("{}{}", &linked[..from], &linked[to..]);
    let file = home.join("Library/LaunchAgents/studio.krnl.krnld.plist");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, &old).unwrap();
    // An older krnld runs the new one under such a name to hear its version, then renames it over itself.
    for program in [&exe, &home.join(".krnld-new-1-a")] {
        std::fs::copy(env!("CARGO_BIN_EXE_krnld"), program).unwrap();
        let out = Command::new(program).arg("version").env("HOME", &home).output().unwrap();
        assert_eq!(said(&out), format!("krnld {}\n", env!("CARGO_PKG_VERSION")));
    }
    let mut serving = Command::new(&exe)
        .args(["serve", "--name", "krnld", "--dir", home.join("k").to_str().unwrap()])
        .env("HOME", &home)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while !answers(&dirs.socket).await {
        assert!(Instant::now() < deadline, "krnld answers");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    serving.kill().unwrap();
    serving.wait().unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), old);
    remove_soon(&home);
}

/// launchd as it was on a Mac where 0.1.9 took over from an older krnld: it has the job, and never starts it
/// again until the job is taken out and loaded afresh. What it is asked goes to `$LAUNCHD/calls`.
#[cfg(target_os = "macos")]
const STUCK_LAUNCHD: &str = r#"#!/bin/sh
cd "$LAUNCHD" || exit 1
echo "$1" >> calls
case "$1 $2" in
  "print "*/studio.krnl.*)
    [ -e loaded ] || exit 113
    [ -e pid ] || { printf 'job = {\n\tstate = spawn scheduled\n}\n'; exit 0; }
    printf 'job = {\n\tstate = running\n\tpid = %s\n}\n' "$(cat pid)" ;;
  "bootout "*) [ -e pid ] && kill "$(cat pid)"; rm -f loaded pid ;;
  "bootstrap "*)
    [ -e refuses ] && { echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; }
    touch loaded
    "$KRNLD" serve --name krnld --dir "$HOME/k" > /dev/null 2>&1 < /dev/null &
    echo $! > pid ;;
esac
"#;

/// A krnld service in a home of the test's own, with `STUCK_LAUNCHD` for launchctl.
#[cfg(target_os = "macos")]
struct Stuck {
    home: std::path::PathBuf,
    launchd: std::path::PathBuf,
}

#[cfg(target_os = "macos")]
impl Stuck {
    fn installed(tag: &str) -> Stuck {
        use std::os::unix::fs::PermissionsExt;
        let home = Path::new("/tmp").join(temp_dir(tag).file_name().unwrap());
        let launchd = home.join("launchd");
        std::fs::create_dir_all(&launchd).unwrap();
        std::fs::write(launchd.join("launchctl"), STUCK_LAUNCHD).unwrap();
        std::fs::set_permissions(launchd.join("launchctl"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let mac = Stuck { home, launchd };
        let out = mac.krnld(&["service", "install"], true);
        assert!(out.status.success(), "{}", said(&out));
        mac
    }

    /// Runs krnld, which is to restart its service if `restart` says so, as an installer asks it to.
    fn krnld(&self, args: &[&str], restart: bool) -> std::process::Output {
        let exe = env!("CARGO_BIN_EXE_krnld");
        let mut run = Command::new(exe);
        run.args(args).args(["--dir", self.home.join("k").to_str().unwrap()]).env("HOME", &self.home);
        run.env("SHELL", "/bin/sh").env("LAUNCHD", &self.launchd).env("KRNLD", exe);
        run.env("KRNLD_RESTART_SERVICE", if restart { "1" } else { "0" });
        run.env("PATH", format!("{}:/usr/bin:/bin", self.launchd.display())).output().unwrap()
    }

    /// Ends the service's krnld, forgets what launchd was asked, and says which pid it now gives, if any.
    fn now_runs(&self, pid: Option<u32>) {
        let file = self.launchd.join("pid");
        let was = std::fs::read_to_string(&file).unwrap();
        assert!(Command::new("/bin/kill").arg(was.trim()).status().unwrap().success());
        match pid {
            Some(pid) => std::fs::write(&file, pid.to_string()).unwrap(),
            None => std::fs::remove_file(&file).unwrap(),
        }
        std::fs::write(self.launchd.join("calls"), "").unwrap();
    }

    /// What launchd was asked to do since, without the questions.
    fn asked(&self) -> Vec<String> {
        let calls = std::fs::read_to_string(self.launchd.join("calls")).unwrap();
        calls.lines().filter(|c| *c != "print").map(String::from).collect()
    }

    fn definition(&self) -> String {
        std::fs::read_to_string(self.home.join("Library/LaunchAgents/studio.krnl.krnld.plist")).unwrap()
    }
}

#[cfg(target_os = "macos")]
impl Drop for Stuck {
    fn drop(&mut self) {
        self.krnld(&["service", "uninstall"], false);
        remove_soon(&self.home);
    }
}

/// A service that launchd does not start again after an update is loaded afresh by the krnld that asked for
/// the restart.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn a_service_launchd_does_not_start_again_is_loaded_afresh() {
    let mac = Stuck::installed("stuck");
    let definition = mac.definition();
    mac.now_runs(None);
    let out = mac.krnld(&["service", "status"], false);
    let told =
        format!("to load it afresh: {} service install --force --name krnld --socket ", env!("CARGO_BIN_EXE_krnld"));
    assert!(said(&out).contains(&told), "{}", said(&out));

    let out = mac.krnld(&["service", "install"], true);
    assert!(out.status.success(), "{}", said(&out));
    assert_eq!(mac.asked(), ["kickstart", "bootout", "bootstrap"]);
    assert_eq!(mac.definition(), definition);
}

/// When launchd will not take the service back either, a person still hears where the log is and what to run.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn a_service_that_cannot_be_loaded_afresh_says_both_what_failed_and_where_to_look() {
    let mac = Stuck::installed("refused");
    mac.now_runs(None);
    std::fs::write(mac.launchd.join("refuses"), "").unwrap();
    let out = mac.krnld(&["service", "install"], true);
    assert!(!out.status.success(), "{}", said(&out));
    assert_eq!(mac.asked(), ["kickstart", "bootout", "bootstrap", "bootstrap"]);
    for part in ["is not answering at", "Library/Logs/KRNL/krnld.log", "service install --force", "Bootstrap failed: 5"]
    {
        assert!(said(&out).contains(part), "{part}: {}", said(&out));
    }
}

/// A krnld that runs and is only slow to answer may have sessions, which a forced install would end.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_krnld_is_left_running_and_no_forced_install_is_offered() {
    let mac = Stuck::installed("slow");
    let mut slow = Command::new("/bin/sleep").arg("600").spawn().unwrap();
    mac.now_runs(Some(slow.id()));
    let out = mac.krnld(&["service", "install"], false);
    let left = slow.try_wait().unwrap().is_none();
    slow.kill().unwrap();
    slow.wait().unwrap();
    std::fs::remove_file(mac.launchd.join("pid")).unwrap();
    assert!(!out.status.success() && left, "{}", said(&out));
    assert!(said(&out).contains("is not answering at"), "{}", said(&out));
    assert!(!said(&out).contains("--force"), "{}", said(&out));
    assert!(mac.asked().is_empty(), "{:?}", mac.asked());
}

#[tokio::test(flavor = "multi_thread")]
async fn krnld_runs_as_a_service_that_comes_back_when_killed_and_goes_when_uninstalled() {
    if !service_manager_here() {
        return;
    }
    let exe = Path::new(env!("CARGO_BIN_EXE_krnld"));
    let name = service_name("local");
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
    if cfg!(target_os = "macos") {
        assert!(again.status.success(), "the unchanged LaunchAgent stays running: {}", said(&again));
    } else {
        assert!(!again.status.success(), "a krnld running a session is not replaced: {}", said(&again));
        assert!(said(&again).contains("running 1 session"), "{}", said(&again));
    }
    // Short, as the folder's socket path has to fit in the 103 bytes macOS allows.
    let elsewhere = temp_dir("moved");
    let moved = krnld(exe, &["service", "install", "--name", name, "--dir", &elsewhere.display().to_string()]);
    assert!(!moved.status.success(), "nor when the service is to serve another folder: {}", said(&moved));
    assert!(said(&moved).contains("running 1 session"), "{}", said(&moved));
    let gone = krnld(exe, &["service", "uninstall", "--name", name]);
    assert!(!gone.status.success(), "nor uninstalled: {}", said(&gone));
    assert!(said(&gone).contains("running 1 session"), "{}", said(&gone));
    assert_eq!(pid(name), Some(first), "and it was left running");
    assert!(!elsewhere.exists(), "with nothing made for the other folder");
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

/// A definition krnld did not write is never replaced or removed, whatever it is called. The
/// test gives krnld a home and config folder of its own, so it touches none of this machine's.
#[test]
fn a_service_file_krnld_did_not_write_is_left_alone() {
    if !service_manager_here() {
        return;
    }
    let exe = Path::new(env!("CARGO_BIN_EXE_krnld"));
    // Leave room for k/krnld.sock within Darwin's 103-byte socket path.
    let home = temp_dir("svc");
    let name = service_name("alien");
    let file = if cfg!(target_os = "macos") {
        home.join(format!("Library/LaunchAgents/studio.krnl.{name}.plist"))
    } else {
        home.join(format!(".config/systemd/user/{name}.service"))
    };
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let theirs = "[Service]\nExecStart=/usr/bin/their-sync\n";
    std::fs::write(&file, theirs).unwrap();
    let dir = home.join("k");
    for args in [
        vec!["service", "install", "--name", &name, "--dir", dir.to_str().unwrap()],
        vec!["service", "uninstall", "--name", &name],
    ] {
        let out = Command::new(exe)
            .args(&args)
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .output()
            .unwrap();
        assert!(!out.status.success(), "{args:?}: {}", said(&out));
        assert!(said(&out).contains("was not written by krnld"), "{args:?}: {}", said(&out));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), theirs, "{args:?} left it as it was");
    }
    let out = krnld(exe, &["service", "install", "--name", "syncthing"]);
    assert!(!out.status.success() && said(&out).contains("a service name is krnld"), "{}", said(&out));
    remove_soon(&home);
}
