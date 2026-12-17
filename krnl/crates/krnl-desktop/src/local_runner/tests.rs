//! The app's side of running krnld, against a stand-in krnld: a shell script that answers `homes`,
//! `pair` (with the code as an argument or, given `-`, on stdin, and `--core-socket`), `pin-core`,
//! `rehome`, `unpair`, `service` and `serve` as krnld does, from files in the test's folder. The real krnld's pairing and runner are tested in krnld (tests/pair.rs).

use std::os::unix::fs::PermissionsExt;

use super::*;
use crate::tests::Scratch;

const ORIGIN: &str = "http://127.0.0.1:9";
const MOVED: &str = "http://127.0.0.1:10";
/// Where the stand-in app's core has its socket.
const SOCKET: &str = "/app/krnld/core.sock";

/// A stand-in krnld in `dir`, and the runner for the core at `origin` that uses it. Each paired
/// home is a file in `homes-of/` holding its address, and its core's socket, if it has one, is in
/// `core-of/`; `calls` lists what krnld was asked to do.
fn runner_at(dir: &Path, origin: &str) -> LocalRunner {
    let d = dir.display();
    let script = format!(
        r#"#!/bin/sh
D='{d}'
mkdir -p "$D/homes-of" "$D/core-of"
name() {{ echo "$1" | tr -c 'a-z0-9\n' _; }}
case "$1" in
  homes)
    printf '['; sep=''
    for f in "$D"/homes-of/*; do
      [ -f "$f" ] || continue
      printf '%s{{"url":"%s","device":"lab","workspace":"KRNL","coreSocket":%s,"health":%s}}' "$sep" "$(cat "$f")" \
        "$(cat "$D/core-of/$(basename "$f")" 2>/dev/null || echo null)" \
        "$(cat "$D/health" 2>/dev/null || echo '{{"state":"not running"}}')"
      sep=','
    done
    printf ']' ;;
  pair)
    echo "$@" > "$D/pair-argv"
    code="$3"
    [ "$code" = - ] && read -r code
    [ "$code" = GOODCODE ] || {{ echo "krnld: $2 did not pair this machine: That code is used or expired" >&2; exit 1; }}
    echo "pair $2" >> "$D/calls"
    echo "$2" > "$D/homes-of/$(name "$2")"
    if [ "$4" = --core-socket ]; then printf '"%s"' "$5" > "$D/core-of/$(name "$2")"; fi ;;
  pin-core)
    echo "pin-core $2 $3" >> "$D/calls"
    printf '"%s"' "$3" > "$D/core-of/$(name "$2")" ;;
  rehome)
    echo "rehome $2 $3" >> "$D/calls"
    mv "$D/homes-of/$(name "$2")" "$D/homes-of/$(name "$3")" && echo "$3" > "$D/homes-of/$(name "$3")"
    if [ -f "$D/core-of/$(name "$2")" ]; then mv "$D/core-of/$(name "$2")" "$D/core-of/$(name "$3")"; fi ;;
  unpair)
    echo "unpair $2" >> "$D/calls"
    rm "$D/homes-of/$(name "$2")"; rm -f "$D/core-of/$(name "$2")" ;;
  service)
    case "$2" in
      install) echo "$@" > "$D/service"; echo "service install" >> "$D/calls" ;;
      uninstall) rm -f "$D/service" ;;
      status) if [ -f "$D/service" ]; then echo "running"; else echo "not installed"; fi ;;
    esac ;;
  serve)
    echo "$@" > "$D/serve-args"
    if [ -f "$D/crash" ]; then echo "krnld: the key was rejected; make a new one in Settings → Agents" >&2; exit 1; fi
    # A krnld whose runs take a while to send their last reports once asked to stop.
    if [ -f "$D/slow" ]; then trap 'kill $!; sleep 7; exit 0' TERM; else trap 'kill $!; exit 0' TERM; fi
    printf '{{"state":"idle","pid":%s}}' $$ > "$D/health"
    sleep 60 & wait ;;
esac
"#
    );
    let krnld = dir.join("krnld-stand-in");
    std::fs::write(&krnld, script).unwrap();
    std::fs::set_permissions(&krnld, std::fs::Permissions::from_mode(0o755)).unwrap();
    LocalRunner {
        core_socket: Some(SOCKET.into()),
        ..LocalRunner::with_krnld(origin, &dir.join("krnl.db"), Some(krnld))
    }
}

fn runner(dir: &Path) -> LocalRunner {
    runner_at(dir, ORIGIN)
}

fn calls(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("calls")).unwrap_or_default().lines().map(String::from).collect()
}

fn wait_for(r: &LocalRunner, state: &str) -> Status {
    let deadline = Instant::now() + Duration::from_secs(30);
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

fn pid_of(r: &LocalRunner) -> Option<u32> {
    r.child.0.lock().unwrap().pid
}

#[test]
fn a_build_without_krnld_says_so() {
    let dir = Scratch::new("runner-none");
    let r = LocalRunner::with_krnld(ORIGIN, &dir.path().join("krnl.db"), None);
    assert_eq!(r.status().state, "unavailable");
    assert_eq!(r.start(Some("GOODCODE"), false, None).unwrap_err(), NO_KRNLD);
}

#[test]
fn it_pairs_with_this_core_then_runs_and_stops_krnld() {
    let dir = Scratch::new("runner-run");
    let r = runner(dir.path());
    assert_eq!(r.status().state, "not_installed");
    assert_eq!(r.start(None, false, Some("ws1")).unwrap_err(), "Pairing needs a code from this KRNL OS.");
    let e = r.start(Some("BADCODE"), false, Some("ws1")).unwrap_err();
    assert_eq!(e, format!("{ORIGIN} did not pair this machine: That code is used or expired"));
    assert_eq!(r.status().state, "not_installed");

    r.start(Some("GOODCODE"), false, Some("ws1")).unwrap();
    let s = wait_for(&r, "idle");
    assert_eq!(s.device.as_deref(), Some("lab"));
    assert_eq!((s.workspace.as_deref(), s.workspace_id.as_deref()), (Some("KRNL"), Some("ws1")));
    let args = std::fs::read_to_string(dir.path().join("serve-args")).unwrap();
    assert!(
        args.starts_with(&format!("serve --runner --home {ORIGIN} --dir {}", dir.path().join("krnld").display())),
        "{args}"
    );
    let pid = pid_of(&r).unwrap();
    assert!(r.choice().enabled);

    // Stopped by the person: the child goes, the pairing stays, and starting needs no code.
    assert_eq!(r.stop().unwrap().state, "stopped");
    assert!(!alive(pid), "krnld was left running");
    assert!(!r.choice().enabled);
    assert_eq!(r.choice().workspace_id.as_deref(), Some("ws1"));
    r.start(None, false, Some("ws1")).unwrap();
    wait_for(&r, "idle");
    // The app quitting stops it too.
    let pid = pid_of(&r).unwrap();
    r.stop_child();
    assert!(!alive(pid), "krnld outlived the app");
}

#[test]
fn the_pairing_code_goes_to_krnld_on_stdin_never_in_its_command_line() {
    let dir = Scratch::new("runner-code");
    let r = runner(dir.path());
    let e = r.start(Some("BADCODE"), false, Some("ws1")).unwrap_err();
    assert!(e.ends_with("That code is used or expired"), "{e}");
    r.start(Some(" GOODCODE "), false, Some("ws1")).unwrap();
    let argv = std::fs::read_to_string(dir.path().join("pair-argv")).unwrap();
    assert!(argv.starts_with(&format!("pair {ORIGIN} - --core-socket {SOCKET} --dir ")), "{argv}");
    assert!(!argv.contains("GOODCODE"), "the code was in krnld's command line: {argv}");
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}")]);
    r.stop().unwrap();
}

#[test]
fn another_workspace_cannot_start_the_krnld_paired_with_the_first() {
    let dir = Scratch::new("runner-ws");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), false, Some("ws1")).unwrap();
    r.stop().unwrap();
    let e = r.start(Some("GOODCODE"), false, Some("ws2")).unwrap_err();
    assert_eq!(e, "krnld here runs agents for KRNL. Open KRNL to start or stop it.");
    assert_eq!(r.status().state, "stopped");
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}")]);
}

#[test]
fn a_krnld_that_keeps_failing_is_shown_with_its_reason_and_left_stopped() {
    let dir = Scratch::new("runner-crash");
    let r = runner(dir.path());
    std::fs::write(dir.path().join("crash"), "").unwrap();
    r.start(Some("GOODCODE"), false, None).unwrap();
    // Between its restarts it is starting again, never stopped.
    let deadline = Instant::now() + Duration::from_secs(30);
    let s = loop {
        let s = r.status();
        assert_ne!(s.state, "stopped", "a restart showed as stopped");
        if s.state == "error" {
            break s;
        }
        assert!(Instant::now() < deadline, "never error: {s:?}");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(s.error.as_deref(), Some("the key was rejected; make a new one in Settings → Agents"));
    // It is not started again on its own.
    assert!(!r.child.0.lock().unwrap().running);
}

#[test]
fn starting_while_a_slow_stop_finishes_still_leaves_krnld_running() {
    let dir = Scratch::new("runner-slow");
    let r = runner(dir.path());
    std::fs::write(dir.path().join("slow"), "").unwrap();
    r.start(Some("GOODCODE"), false, None).unwrap();
    wait_for(&r, "idle");
    let first = pid_of(&r).unwrap();
    // Start again: the old krnld takes longer to stop than the app waits for it.
    r.start(None, false, None).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let s = r.status();
        if s.state == "idle" && pid_of(&r).is_some_and(|p| p != first) {
            break;
        }
        assert!(Instant::now() < deadline, "krnld was not started again: {s:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!alive(first));
    std::fs::remove_file(dir.path().join("slow")).unwrap();
    r.stop_child();
}

#[test]
fn started_with_the_app_again_only_when_it_ran_with_the_app() {
    let dir = Scratch::new("runner-resume");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), false, None).unwrap();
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
fn when_the_core_moves_port_the_pairing_and_the_service_move_with_it() {
    let dir = Scratch::new("runner-port");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), true, Some("ws1")).unwrap();
    let service = std::fs::read_to_string(dir.path().join("service")).unwrap();
    assert!(service.contains(&format!("--runner --home {ORIGIN} --force")), "{service}");

    // The next launch finds its port taken and listens on another.
    let moved = runner_at(dir.path(), MOVED);
    moved.resume();
    assert_eq!(
        calls(dir.path()),
        [
            format!("pair {ORIGIN}"),
            "service install".into(),
            format!("rehome {ORIGIN} {MOVED}"),
            "service install".into()
        ]
    );
    // Nothing is left that would send the key to the old port, and the card says what it did.
    assert!(moved.home_at(ORIGIN).is_none());
    let service = std::fs::read_to_string(dir.path().join("service")).unwrap();
    assert!(service.contains(&format!("--home {MOVED} ")), "{service}");
    assert_eq!(moved.choice().origin.as_deref(), Some(MOVED));
    assert_ne!(moved.status().state, "not_installed");

    // Launched again on the same port: nothing moves.
    runner_at(dir.path(), MOVED).resume();
    assert_eq!(calls(dir.path()).len(), 4);
}

#[test]
fn a_stale_pairing_left_at_an_old_port_is_removed() {
    let dir = Scratch::new("runner-stale");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), false, None).unwrap();
    r.stop_child();
    // Paired again on another port, as a build before this one would have: two homes for one core.
    let moved = runner_at(dir.path(), MOVED);
    moved.krnld(&["pair", MOVED, "GOODCODE"]).unwrap();
    moved.resume();
    // The old pairing goes, and the new one, made over TCP, gets the socket.
    assert_eq!(calls(dir.path())[2..], [format!("unpair {ORIGIN}"), format!("pin-core {MOVED} {SOCKET}")]);
    assert!(moved.home_at(ORIGIN).is_none());
    wait_for(&moved, "idle");
    let args = std::fs::read_to_string(dir.path().join("serve-args")).unwrap();
    assert!(args.starts_with(&format!("serve --runner --home {MOVED} ")), "{args}");
    moved.stop_child();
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

#[test]
fn a_launch_on_another_profile_names_a_service_of_its_own() {
    assert_eq!(service_for("default"), "krnld-desktop");
    assert_eq!(service_for("agent"), "krnld-desktop-agent");
    let dir = Scratch::new("runner-profile");
    let db = dir.path().join("krnl.db");
    assert_eq!(LocalRunner::new(ORIGIN, &db, "default", None).service, "krnld-desktop");
    assert_eq!(LocalRunner::new(ORIGIN, &db, "agent", None).service, "krnld-desktop-agent");
}

/// What an app from before the socket left behind: krnld paired with this core over TCP, and the
/// person's choice to run it.
fn paired_by_an_older_app(dir: &Path, keep_running: bool) {
    let old = LocalRunner { core_socket: None, ..runner(dir) };
    old.krnld(&["pair", ORIGIN, "GOODCODE"]).unwrap();
    let choice = Choice {
        enabled: true,
        keep_running,
        origin: Some(ORIGIN.into()),
        workspace_id: Some("ws1".into()),
        ..Choice::default()
    };
    old.save_choice(&choice).unwrap();
    if keep_running {
        old.install_service().unwrap();
    }
}

#[test]
fn a_new_pairing_reaches_this_core_only_through_its_socket() {
    let dir = Scratch::new("runner-socket");
    let r = runner(dir.path());
    r.start(Some("GOODCODE"), false, Some("ws1")).unwrap();
    assert_eq!(r.home().unwrap()["coreSocket"], SOCKET);
    wait_for(&r, "idle");
    r.stop_child();
    // The next launch has nothing to change.
    let again = runner(dir.path());
    again.resume();
    wait_for(&again, "idle");
    again.stop().unwrap();
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}")]);
}

#[test]
fn without_its_socket_the_app_neither_pairs_nor_runs_krnld() {
    let dir = Scratch::new("runner-no-socket");
    let r = LocalRunner { core_socket: None, ..runner(dir.path()) };
    assert_eq!(r.start(Some("GOODCODE"), false, Some("ws1")).unwrap_err(), NO_SOCKET);
    assert!(calls(dir.path()).is_empty(), "{:?}", calls(dir.path()));
    // A pairing an older app made is not run over TCP either.
    paired_by_an_older_app(dir.path(), false);
    let r = LocalRunner { core_socket: None, ..runner(dir.path()) };
    r.resume();
    let s = r.status();
    assert_eq!((s.state.as_str(), s.error.as_deref()), ("error", Some(NO_SOCKET)));
    assert!(!dir.path().join("serve-args").exists(), "krnld was started");
    assert_eq!(r.start(None, false, Some("ws1")).unwrap_err(), NO_SOCKET);
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}")]);
}

#[test]
fn upgrading_a_login_service_waits_for_an_idle_launch() {
    let dir = Scratch::new("runner-active");
    paired_by_an_older_app(dir.path(), true);
    let health = dir.path().join("health");
    std::fs::write(&health, r#"{"state":"running","runs":1}"#).unwrap();
    let r = runner(dir.path());
    assert_eq!(r.status().runs, Some(1));
    r.resume();
    assert_eq!(r.home().unwrap()["coreSocket"], SOCKET);
    let mut expected = vec![format!("pair {ORIGIN}"), "service install".into(), format!("pin-core {ORIGIN} {SOCKET}")];
    assert_eq!(calls(dir.path()), expected);
    runner(dir.path()).resume();
    assert_eq!(calls(dir.path()), expected);

    std::fs::write(health, r#"{"state":"idle"}"#).unwrap();
    runner(dir.path()).resume();
    expected.push("service install".into());
    assert_eq!(calls(dir.path()), expected);
    runner(dir.path()).resume();
    assert_eq!(calls(dir.path()), expected);
}

#[test]
fn an_active_service_keeps_its_status_file_until_a_port_move_can_finish() {
    let dir = Scratch::new("runner-active-move");
    paired_by_an_older_app(dir.path(), true);
    let health = dir.path().join("health");
    std::fs::write(&health, r#"{"state":"running","runs":1}"#).unwrap();
    runner_at(dir.path(), MOVED).resume();
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}"), "service install".into()]);

    std::fs::write(health, r#"{"state":"idle"}"#).unwrap();
    runner_at(dir.path(), MOVED).resume();
    assert_eq!(
        calls(dir.path())[2..],
        [format!("rehome {ORIGIN} {MOVED}"), format!("pin-core {MOVED} {SOCKET}"), "service install".into()]
    );
}

#[test]
fn a_pairing_an_older_app_made_is_given_the_socket_and_its_service_installed_again() {
    let dir = Scratch::new("runner-pin");
    paired_by_an_older_app(dir.path(), true);
    assert_eq!(runner(dir.path()).home().unwrap()["coreSocket"], Value::Null);

    // This app's first launch gives krnld the socket, and the service runs this app's krnld.
    let r = runner(dir.path());
    r.resume();
    assert_eq!(r.home().unwrap()["coreSocket"], SOCKET);
    let pinned = [
        format!("pair {ORIGIN}"),
        "service install".into(),
        format!("pin-core {ORIGIN} {SOCKET}"),
        "service install".into(),
    ];
    assert_eq!(calls(dir.path()), pinned);
    // Once is enough.
    runner(dir.path()).resume();
    assert_eq!(calls(dir.path()), pinned);

    // The data moved, and its socket with it: krnld follows.
    let moved = LocalRunner { core_socket: Some("/elsewhere/krnld/core.sock".into()), ..runner(dir.path()) };
    moved.resume();
    assert_eq!(moved.home().unwrap()["coreSocket"], "/elsewhere/krnld/core.sock");
    assert_eq!(
        calls(dir.path())[4..],
        [format!("pin-core {ORIGIN} /elsewhere/krnld/core.sock"), "service install".into()]
    );
    moved.stop().unwrap();
}

#[test]
fn starting_krnld_paired_without_the_socket_gives_it_the_socket_first() {
    let dir = Scratch::new("runner-pin-start");
    paired_by_an_older_app(dir.path(), false);
    let r = runner(dir.path());
    // Stopped, so this launch did not reach it; pressing Start gives it the socket before krnld runs.
    r.stop().unwrap();
    r.start(None, false, Some("ws1")).unwrap();
    assert_eq!(calls(dir.path()), [format!("pair {ORIGIN}"), format!("pin-core {ORIGIN} {SOCKET}")]);
    wait_for(&r, "idle");
    r.stop().unwrap();
}

#[test]
fn a_core_that_moved_port_and_has_a_socket_now_installs_the_service_once() {
    let dir = Scratch::new("runner-move-pin");
    paired_by_an_older_app(dir.path(), true);
    runner_at(dir.path(), MOVED).resume();
    assert_eq!(
        calls(dir.path()),
        [
            format!("pair {ORIGIN}"),
            "service install".into(),
            format!("rehome {ORIGIN} {MOVED}"),
            format!("pin-core {MOVED} {SOCKET}"),
            "service install".into()
        ]
    );
    let service = std::fs::read_to_string(dir.path().join("service")).unwrap();
    assert!(service.contains(&format!("--home {MOVED} ")), "{service}");
    runner_at(dir.path(), MOVED).stop().unwrap();
}
