//! What `krnld` says to a person who asks it what it is.
#![cfg(unix)]

use std::process::{Command, Output};

/// Nothing here may start the daemon. It would make its folder, so that must not be there afterwards.
fn krnld(args: &[&str]) -> Output {
    let dir = std::env::temp_dir().join(format!("krnld-help-{}", std::process::id()));
    let out = Command::new(env!("CARGO_BIN_EXE_krnld")).arg("--dir").arg(&dir).args(args).output().unwrap();
    assert!(!dir.exists(), "{args:?} made {}", dir.display());
    out
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[test]
fn the_version_is_printed_however_it_is_asked_for() {
    for ask in ["version", "--version", "-V"] {
        let out = krnld(&[ask]);
        assert!(out.status.success(), "{ask}: {}", text(&out.stderr));
        assert_eq!(text(&out.stdout), format!("krnld {}\n", env!("CARGO_PKG_VERSION")), "{ask}");
    }
}

#[test]
fn help_lists_the_commands_and_runs_none() {
    for ask in
        [&["help"][..], &["--help"], &["-h"], &["pair", "--help"], &["serve", "-h"], &["service", "install", "--help"]]
    {
        let out = krnld(ask);
        assert!(out.status.success(), "{ask:?}: {}", text(&out.stderr));
        for command in ["krnld pair <address> <code>", "krnld service install --runner", "krnld update"] {
            assert!(text(&out.stdout).contains(command), "{ask:?} does not name {command}");
        }
    }
}

#[test]
fn an_unknown_command_points_to_the_help() {
    let out = krnld(&["pear"]);
    assert!(!out.status.success());
    assert!(text(&out.stderr).contains("unknown command pear (`krnld help` lists them)"), "{}", text(&out.stderr));
}
