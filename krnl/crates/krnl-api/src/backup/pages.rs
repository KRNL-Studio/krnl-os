//! Stream a SQLite pager snapshot. SQLCipher decrypts reads and encrypts writes through its usual
//! pager codec. Only the current group of pages is held outside SQLite's page cache.

use std::path::Path;

use anyhow::{ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OpenFlags};

use super::format::CHUNK;
use crate::snapshot;

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const PENDING_BYTE: u64 = 1 << 30;

pub(super) struct Source {
    conn: Connection,
    pub(super) user_version: i64,
    pub(super) bytes: u64,
    page_size: usize,
}

impl Source {
    pub(super) fn open(db: &Path, key: &[u8; 32]) -> Result<Self> {
        let conn = snapshot::open_keyed(db, key, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
        // The first read pins a snapshot including every committed WAL page it can see.
        conn.execute_batch("begin")?;
        let integrity: String = conn.query_row("pragma integrity_check", [], |row| row.get(0))?;
        ensure!(integrity == "ok", "{} fails integrity_check: {integrity}", db.display());
        let user_version = conn.query_row("pragma user_version", [], |row| row.get(0))?;
        let page_size = cipher_page_size(&conn)?;
        let page_count: u64 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
        ensure!((512..=65536).contains(&page_size) && page_size.is_power_of_two(), "invalid SQLite page size");
        let bytes = page_count.checked_mul(page_size as u64).context("the SQLite database is too large")?;
        ensure!(bytes != 0, "the backup database is empty");
        Ok(Self { conn, user_version, bytes, page_size })
    }

    pub(super) fn stream(self, mut consume: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
        let mut stmt = self.conn.prepare("select pgno, data from sqlite_dbpage order by pgno")?;
        let mut rows = stmt.query([])?;
        let mut chunk = Vec::with_capacity(CHUNK);
        let mut pages = 0u64;
        let mut reserve = 0;
        while let Some(row) = rows.next()? {
            let number: u64 = row.get(0)?;
            let page = row.get_ref(1)?.as_blob()?;
            pages += 1;
            ensure!(number == pages && page.len() == self.page_size, "the SQLite page stream has a gap");
            if number == 1 {
                reserve = reserve_bytes(page)?;
            }
            // SQLCipher will generate fresh IVs and MACs on restore. The reserve area is not SQLite data.
            chunk.extend_from_slice(&page[..self.page_size - reserve]);
            chunk.resize(chunk.len() + reserve, 0);
            if chunk.len() == CHUNK {
                consume(&chunk)?;
                chunk.clear();
            }
        }
        ensure!(pages * self.page_size as u64 == self.bytes, "the SQLite page count changed");
        if !chunk.is_empty() {
            consume(&chunk)?;
        }
        Ok(())
    }
}

fn reserve_bytes(page: &[u8]) -> Result<usize> {
    ensure!(page.len() >= 512 && page.starts_with(SQLITE_MAGIC), "the backup has an invalid SQLite header");
    let reserve = usize::from(page[20]);
    ensure!(reserve > 0 && reserve <= page.len() - 480, "the backup must contain a SQLCipher database");
    Ok(reserve)
}

fn cipher_page_size(conn: &Connection) -> Result<usize> {
    let size: String = conn.query_row("pragma cipher_page_size", [], |row| row.get(0))?;
    size.parse().context("invalid SQLCipher page size")
}

pub(super) fn stage(
    path: &Path,
    key: &[u8; 32],
    stream: impl FnOnce(&mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>,
) -> Result<()> {
    let conn = snapshot::open_keyed(path, key, snapshot::read_write())?;
    conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
    // Only the new private file is written. It is removed on failure, so it needs no rollback log.
    conn.execute_batch("pragma journal_mode = off; pragma synchronous = off; begin exclusive;")?;
    let page_size = cipher_page_size(&conn)?;
    let mut insert = conn.prepare("insert into sqlite_dbpage (pgno, data) values (?1, ?2)")?;
    let mut first = Vec::new();
    let mut number = 0u64;
    stream(&mut |data| {
        ensure!(data.len() % page_size == 0, "the backup contains a partial SQLite page");
        for page in data.chunks_exact(page_size) {
            number += 1;
            if number == 1 {
                reserve_bytes(page)?;
                let stored_size = u16::from_be_bytes([page[16], page[17]]);
                let stored_size = if stored_size == 1 { 65536 } else { usize::from(stored_size) };
                ensure!(stored_size == page_size, "the backup uses a different SQLCipher page size");
                first.extend_from_slice(page);
            } else if number != PENDING_BYTE / page_size as u64 + 1 {
                // SQLite reserves the page containing its file-lock byte. It is never written.
                insert.execute(params![number, page])?;
            }
        }
        Ok(())
    })?;
    ensure!(!first.is_empty(), "the backup has no SQLite header");
    // The source may have been in WAL mode. These pages include its committed WAL contents.
    first[18..20].fill(1);
    insert.execute(params![1, first])?;
    drop(insert);
    conn.execute_batch("commit")?;
    Ok(())
}
