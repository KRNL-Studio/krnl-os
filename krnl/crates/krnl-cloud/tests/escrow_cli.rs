#![cfg(unix)]

use std::process::Command;

#[test]
fn canary_seals_and_recovers_without_printing_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = uuid::Uuid::from_u128(1).to_string();
    let run = |args: &[&str], keys: Option<&str>| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_krnl-cloud"));
        cmd.current_dir(dir.path()).env_clear().args(args);
        if let Some(public) = keys {
            cmd.env("KRNL_CLOUD_ESCROW_KEY", "42".repeat(32)).env("KRNL_CLOUD_ESCROW_RECOVERY_PUBLIC_KEY", public);
        }
        let output = cmd.output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(output.stderr.is_empty());
        output.stdout
    };
    std::fs::write(dir.path().join("private.hex"), "31".repeat(32)).unwrap();
    let public = run(&["escrow-public-key", "private.hex"], None);
    let public = std::str::from_utf8(&public).unwrap().trim();
    assert!(run(&["escrow-canary", &workspace, "canary.escrow"], Some(public)).is_empty());
    assert!(
        run(&["escrow-recover", &workspace, "keys", "canary.escrow", "private.hex", "canary.json"], None).is_empty()
    );
    let recovered = std::fs::read(dir.path().join("canary.json")).unwrap();
    let recovered: serde_json::Value = serde_json::from_slice(&recovered).unwrap();
    assert_eq!(recovered["db_key_hex"].as_str().unwrap().len(), 64);
    assert_eq!(recovered["admin_token"].as_str().unwrap().len(), 64);
}
