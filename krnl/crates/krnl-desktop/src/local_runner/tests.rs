//! The app's side of running krnld, against a stand-in krnld: a shell script that answers `homes`,
//! `pair`, `service` and `serve` as krnld does, from files in the test's folder. The real krnld's
//! pairing and runner are tested in krnld (tests/pair.rs).

use std::os::unix::fs::PermissionsExt;

use super::*;
use crate::tests::Scratch;

const ORIGIN: &str = "http://127.0.0.1:9";

/// A stand-in krnld in `dir`, and the runner that uses it.
fn runner(dir: &Path) -> LocalRunner {
    let d = dir.display();
    let script = format!(
        r#"#!/bin/sh
D='{d}'
case "$1" in
  homes)
    if [ -f "$D/paired" ]; then
      printf '[{{"url":"{ORIGIN}","device":"lab","health":%s}}]' "$(cat "$D/health" 2>/dev/null || echo '{{"state":"not running"}}')"
    else echo '[]'; fi ;;
  pair)
    [ "$3" = GOODCODE ] || {{ echo "krnld: {ORIGIN} did not pair this machine: That code is used or expired" >&2; exit 1; }}
    [ "$2" = "{ORIGIN}" ] || {{ echo "krnld: wrong home $2" >&2; exit 1; }}
    touch "$D/paired" ;;
  service) echo "not installed ($D/none)" ;;
  serve)
    echo "$@" > "$D/serve-args"
    if [ -f "$D/crash" ]; then echo "krnld: the key was rejected; make a new one in Settings → Agents" >&2; exit 1; fi
    printf '{{"state":"idle","pid":%s}}' $$ > "$D/health"
    exec sleep 60 ;;
esac
"#
    );
    let krnld = dir.join("krnld-stand-in");
    std::fs::write(&krnld, script).unwrap();
    std::fs::set_permissions(&krnld, std::fs::Permissions::from_mode(0o755)).unwrap();
    LocalRunner::with_krnld(ORIGIN, &dir.join("krnl.db"), Some(krnld))
}

fn wait_for(r: &LocalRunner, state: &str) -> Status {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let s = r.status();
        if s.state == state {
            return s;
        }
        assert!(Instant::now() < deadline, "never {state}: {s:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { kill(pid as i32, 0) == 0 }
}

#[test]
fn a_build_without_krnld_says_so() {
    let dir = Scratch::new("runner-none");
    let r = LocalRunner::with_krnld(ORIGIN, &dir.path().join("krnl.db"), None);
    assert_eq!(r.status().state, "unavailable");
    assert_eq!(r.start(Some("GOODCODE"), false).unwrap_err(), NO_KRNLD);
}

#[test]
fn it_pairs_with_this_core_then_runs_and_stops_krnld() {
    let dir = Scratch::new("runner-run");
    let r = runner(dir.path());
    assert_eq!(r.status().state, "not_installed");
    assert_eq!(r.start(None, false).unwrap_err(), "Pairing needs a code from this KRNL OS.");
    let e = r.start(Some("BADCODE"), false).unwrap_err();
    assert_eq!(e, format!("{ORIGIN} did not pair this machine: That code is used or expired"));
    assert_eq!(r.status().state, "not_installed");

    r.start(Some("GOODCODE"), false).unwrap();
    let s = wait_for(&r, "idle");
    assert_eq!(s.device.as_deref(), Some("lab"));
    let args = std::fs::read_to_string(dir.path().join("serve-args")).unwrap();
    assert!(
        args.starts_with(&format!("serve --runner --home {ORIGIN} --dir {}", dir.path().join("krnld").display())),
        "{args}"
    );
    let pid = r.child.0.lock().unwrap().pid.unwrap();
    assert!(r.choice().enabled);

    // Stopped by the person: the child goes, the pairing stays, and starting needs no code.
    assert_eq!(r.stop().unwrap().state, "stopped");
    assert!(!alive(pid), "krnld was left running");
    assert!(!r.choice().enabled);
    r.start(None, false).unwrap();
    wait_for(&r, "idle");
    // The app quitting stops it too.
    let pid = r.child.0.lock().unwrap().pid.unwrap();
    r.stop_child();
    assert!(!alive(pid), "krnld outlived the app");
}

#[test]
fn a_krnld_that_keeps_failing_is_shown_with_its_reason_and_left_stopped() {
    let dir = Scratch::new("runner-crash");
    let r = runner(dir.path());
    std::fs::write(dir.path().join("crash"), "").unwrap();
    r.start(Some("GOODCODE"), false).unwrap();
    let s = wait_for(&r, "error");
    assert_eq!(s.error.as_deref(), Some("the key was rejected; make a new one in Settings → Agents"));
    // It is not started again on its own.
    assert!(!r.child.0.lock().unwrap().running);
}

#[test]
fn started_with_the_app_again_only_when_it_ran_with_the_app() {
    let dir = Scratch::new("runner-resume");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), false).unwrap();
    wait_for(&r, "idle");
    r.stop_child();
    // The next launch runs it again.
    let again = runner(dir.path());
    again.resume();
    wait_for(&again, "idle");
    again.stop().unwrap();
    let third = runner(dir.path());
    third.resume();
    assert_eq!(third.status().state, "stopped");
}

#[test]
fn a_socket_path_too_long_for_unix_goes_in_a_short_folder() {
    let short = Path::new("/tmp/k");
    assert_eq!(dir_args(short), ["--dir", "/tmp/k"]);
    let long = PathBuf::from(format!("/tmp/{}", "x".repeat(120)));
    let args = dir_args(&long);
    assert_eq!(args[..3], ["--dir".to_string(), long.to_string_lossy().into_owned(), "--socket".into()]);
    assert!(args[3].len() <= 100, "{}", args[3]);
    assert!(args[3].ends_with(".sock"));
}
