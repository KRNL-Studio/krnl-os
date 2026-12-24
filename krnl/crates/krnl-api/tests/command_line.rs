//! What `krnl-serve` says to a person who asks it what it is, or mistypes a command.

use std::process::{Command, Output};

/// None of these may start a server or make a database.
fn krnl_serve(args: &[&str]) -> Output {
    let db = std::env::temp_dir().join(format!("krnl-command-line-{}.db", std::process::id()));
    let out = Command::new(env!("CARGO_BIN_EXE_krnl-serve")).args(args).env("KRNL_DB", &db).output().unwrap();
    assert!(!db.exists(), "{args:?} made a database");
    out
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[test]
fn the_version_is_printed_however_it_is_asked_for() {
    for ask in ["version", "--version", "-V"] {
        let out = krnl_serve(&[ask]);
        assert!(out.status.success(), "{ask}: {}", text(&out.stderr));
        assert_eq!(text(&out.stdout), format!("krnl-serve {}\n", env!("CARGO_PKG_VERSION")), "{ask}");
    }
}

#[test]
fn help_lists_the_commands_and_starts_no_server() {
    for ask in [&["help"][..], &["--help"], &["-h"], &["serve", "--help"], &["invite", "create", "-h"]] {
        let out = krnl_serve(ask);
        assert!(out.status.success(), "{ask:?}: {}", text(&out.stderr));
        for command in ["krnl-serve serve", "krnl-serve invite create --email <email>", "krnl-serve backup list"] {
            assert!(text(&out.stdout).contains(command), "{ask:?} does not name {command}");
        }
    }
    let out = krnl_serve(&["maintenance", "vacuum", "--help"]);
    assert!(text(&out.stdout).starts_with("usage: krnl-serve maintenance vacuum"), "{}", text(&out.stdout));
}

#[test]
fn a_mistyped_command_starts_no_server() {
    let out = krnl_serve(&["invites", "list"]);
    assert!(!out.status.success());
    assert!(
        text(&out.stderr).contains("unknown command invites (`krnl-serve help` lists them)"),
        "{}",
        text(&out.stderr)
    );
}
