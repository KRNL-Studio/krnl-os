use anyhow::Result;
use krnl_store::{rusqlite::Connection, Store};

const KEY: [u8; 32] = [0x42; 32];

// Generated with main f03662a8, which built SQLCipher 4.6.1 with vendored OpenSSL.
// It contains only fixture_notes(body text not null) and the row below. The key
// is public test data, and the fixture was closed with its WAL checkpointed.
const VENDORED_DB: &[u8] = include_bytes!("fixtures/vendored-openssl.db");

// Generated with train/r2 6bf020da3 (rusqlite 0.40.2), which built SQLCipher 4.14.0 on SQLite 3.51.3,
// the build before the move to SQLCipher 4.21 for RUSTSEC-2026-0459. Made the same way as the one above,
// through open_encrypted_connection with the key above, and closed with its WAL checkpointed.
const SQLCIPHER_4_14_DB: &[u8] = include_bytes!("fixtures/sqlcipher-4.14.db");
// The same build's file as a crash leaves it: a committed row still only in the write-ahead log, which the
// next open replays. Copied while its connection was open, with automatic checkpoints off.
const SQLCIPHER_4_14_WAL_DB: &[u8] = include_bytes!("fixtures/sqlcipher-4.14-wal.db");
const SQLCIPHER_4_14_WAL: &[u8] = include_bytes!("fixtures/sqlcipher-4.14-wal.db-wal");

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

/// Opens a database an earlier build wrote (and its write-ahead log, if it left one), checks it whole,
/// changes it and opens it again.
fn reads_and_updates(fixture: &[u8], wal: Option<&[u8]>, written_by: &str) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("legacy.db");
    std::fs::write(&path, fixture)?;
    if let Some(wal) = wal {
        std::fs::write(dir.path().join("legacy.db-wal"), wal)?;
    }

    let store = Store::open(&path, &KEY)?;
    store.read(|r| assert_cipher_format(r.conn()))?;
    store.read(|r| {
        let check: String = r.conn().query_row("pragma integrity_check", [], |row| row.get(0))?;
        assert_eq!(check, "ok");
        // Each page's HMAC: no row means every page checks out.
        let bad: Vec<String> = r
            .conn()
            .prepare("pragma cipher_integrity_check")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        assert!(bad.is_empty(), "{bad:?}");
        Ok(())
    })?;
    assert_eq!(note(&store)?, written_by);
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
fn reads_and_updates_a_database_written_by_vendored_openssl() -> Result<()> {
    reads_and_updates(VENDORED_DB, None, "written by vendored OpenSSL")
}

#[test]
fn reads_and_updates_a_database_written_by_sqlcipher_4_14() -> Result<()> {
    reads_and_updates(SQLCIPHER_4_14_DB, None, "written by SQLCipher 4.14.0")
}

#[test]
fn replays_the_write_ahead_log_sqlcipher_4_14_left_behind() -> Result<()> {
    assert_eq!(SQLCIPHER_4_14_WAL_DB.len() % 4096, 0);
    assert!(!SQLCIPHER_4_14_WAL.is_empty());
    reads_and_updates(SQLCIPHER_4_14_WAL_DB, Some(SQLCIPHER_4_14_WAL), "in the log of SQLCipher 4.14.0")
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
