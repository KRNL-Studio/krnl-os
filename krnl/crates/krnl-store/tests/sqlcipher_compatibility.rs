use anyhow::Result;
use krnl_store::{rusqlite::Connection, Store};

const KEY: [u8; 32] = [0x42; 32];

// Generated with main f03662a8, which built SQLCipher 4.6.1 with vendored OpenSSL.
// It contains only fixture_notes(body text not null) and the row below. The key
// is public test data, and the fixture was closed with its WAL checkpointed.
const VENDORED_DB: &[u8] = include_bytes!("fixtures/vendored-openssl.db");

fn assert_cipher_format(conn: &Connection) -> Result<()> {
    let provider =
        if cfg!(all(target_os = "macos", not(feature = "vendored-openssl"))) { "commoncrypto" } else { "openssl" };
    for (setting, expected) in [
        ("cipher_provider", provider),
        ("cipher", "aes-256-cbc"),
        ("cipher_page_size", "4096"),
        ("kdf_iter", "256000"),
        ("cipher_kdf_algorithm", "PBKDF2_HMAC_SHA512"),
        ("cipher_use_hmac", "1"),
        ("cipher_hmac_algorithm", "HMAC_SHA512"),
        ("cipher_plaintext_header_size", "0"),
    ] {
        let actual: String = conn.pragma_query_value(None, setting, |row| row.get(0))?;
        assert!(actual.eq_ignore_ascii_case(expected), "{setting} should be {expected}, got {actual}");
    }
    Ok(())
}

fn note(store: &Store) -> Result<String> {
    store.read(|r| Ok(r.conn().query_row("select body from fixture_notes", [], |row| row.get(0))?))
}

#[test]
fn reads_and_updates_a_database_written_by_vendored_openssl() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("legacy.db");
    std::fs::write(&path, VENDORED_DB)?;

    let store = Store::open(&path, &KEY)?;
    store.read(|r| assert_cipher_format(r.conn()))?;
    assert_eq!(note(&store)?, "written by vendored OpenSSL");
    store.write(|w| {
        w.conn().execute("update fixture_notes set body = 'updated by this build'", [])?;
        Ok(())
    })?;
    drop(store);

    let reopened = Store::open(&path, &KEY)?;
    assert_eq!(note(&reopened)?, "updated by this build");
    Ok(())
}

#[test]
fn round_trips_a_new_encrypted_database() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("fresh.db");

    let store = Store::open(&path, &KEY)?;
    store.read(|r| assert_cipher_format(r.conn()))?;
    store.write(|w| {
        w.conn().execute_batch(
            "create table fixture_notes (body text not null);
             insert into fixture_notes values ('written by this build');",
        )?;
        Ok(())
    })?;
    drop(store);

    assert!(!std::fs::read(&path)?.starts_with(b"SQLite format 3\0"));
    assert!(Store::open(&path, &[0x43; 32]).is_err());
    let reopened = Store::open(&path, &KEY)?;
    assert_eq!(note(&reopened)?, "written by this build");
    Ok(())
}
