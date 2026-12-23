use std::process::{Command, Output};

use krnl_store::rusqlite::Connection;
use ring::digest::{digest, SHA256};
use url::Url;
use uuid::Uuid;

#[test]
fn operator_commands_print_each_secret_once_and_store_only_its_digest() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let key = [2u8; 32];
    let command = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_krnl-cloud"));
        command
            .env_clear()
            .env("KRNL_CLOUD_DB_PATH", &path)
            .env("KRNL_CLOUD_DB_KEY_HEX", hex::encode(key))
            .env("KRNL_CLOUD_CALLBACK_URL", "https://app.krnlcloud.test/auth/callback");
        command
    };
    // Without its database, the command makes none unless told this is the first start.
    let refused = command().args(["invite", "list"]).output().unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("KRNL_CLOUD_INIT=1"));
    assert!(!path.exists());
    let run = |args: &[&str]| -> Output { command().env("KRNL_CLOUD_INIT", "1").args(args).output().unwrap() };
    let stdout = |output: Output| {
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        String::from_utf8(output.stdout).unwrap()
    };
    let created = stdout(run(&["invite", "create", "CaseSensitive@EXAMPLE.TEST"]));
    assert_eq!(created.lines().count(), 1);
    let link = Url::parse(created.trim()).unwrap();
    assert_eq!(link.origin().ascii_serialization(), "https://app.krnlcloud.test");
    assert_eq!(link.path(), "/invite");
    assert!(link.query().is_none());
    let secret = link.fragment().unwrap();
    assert_eq!(secret.len(), 43);
    assert_eq!(created.matches(secret).count(), 1);

    let conn: Connection = krnl_store::open_encrypted_connection(&path, &key).unwrap();
    let (id, stored, email, valid_for): (String, Vec<u8>, String, i64) = conn
        .query_row("SELECT id, digest, email, expires_at - created_at FROM workspace_invites", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap();
    assert!(Uuid::parse_str(&id).is_ok());
    let hash = digest(&SHA256, secret.as_bytes());
    assert_eq!(stored, hash.as_ref());
    assert_eq!(email, "casesensitive@example.test");
    assert_eq!(valid_for, 14 * 86_400);
    assert_eq!(
        conn.query_row("SELECT count(*) FROM pragma_table_info('workspace_invites')", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        7
    );

    let confirm = |output: String, expected: &str| {
        assert!(output.contains(expected));
        assert!(!output.contains(secret));
        assert!(!output.contains(&hex::encode(&stored)));
    };
    confirm(stdout(run(&["invite", "list"])), &format!("{id}\t{email}\t"));
    confirm(stdout(run(&["invite", "revoke", &id])), &id);
    confirm(stdout(run(&["invite", "list"])), "\trevoked");
    let repeated = run(&["invite", "revoke", &id]);
    assert!(!repeated.status.success());
    assert!(!String::from_utf8(repeated.stderr).unwrap().contains(secret));
    assert!(repeated.stdout.is_empty());

    let next = stdout(run(&["invite", "create", "other@example.test", "--expires-in-days", "1"]));
    assert!(!next.contains(secret));
    let valid_for: i64 = conn
        .query_row(
            "SELECT expires_at - created_at FROM workspace_invites WHERE email = 'other@example.test'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(valid_for, 86_400);
}
