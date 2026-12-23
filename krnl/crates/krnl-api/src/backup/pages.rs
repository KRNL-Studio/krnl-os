//! Stream a SQLite pager snapshot. SQLCipher decrypts reads and encrypts writes through its usual
//! pager codec. Only the current group of pages is held outside SQLite's page cache.

use std::path::Path;

use anyhow::{ensure, Context, Result};
use krnl_store::rusqlite::{ffi, params, Connection, OpenFlags};
use zeroize::{Zeroize, Zeroizing};

use super::format::CHUNK;
use super::PrivateFile;
use crate::snapshot;
use crate::storage_s3::S3Client;

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
pub(super) const PENDING_BYTE: u64 = 1 << 30;

pub(super) fn require_dbpage(conn: &Connection) -> Result<()> {
    let enabled: bool =
        conn.query_row("select sqlite_compileoption_used('ENABLE_DBPAGE_VTAB')", [], |row| row.get(0))?;
    #[cfg(test)]
    let enabled = enabled && !super::tests::MISSING_DBPAGE.get();
    ensure!(enabled, "hosted backups need SQLITE_ENABLE_DBPAGE_VTAB. Build from the krnl workspace directory");
    Ok(())
}

pub(super) struct Source {
    conn: Connection,
    pub(super) user_version: i64,
    pub(super) bytes: u64,
    page_size: usize,
    restore_layout: PageLayout,
}

impl Source {
    pub(super) fn open(db: &Path, key: &[u8; 32]) -> Result<Self> {
        let conn = snapshot::open_keyed(db, key, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        require_dbpage(&conn)?;
        conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
        // The first read pins a snapshot including every committed WAL page it can see.
        conn.execute_batch("begin")?;
        let integrity: String = conn.query_row("pragma integrity_check", [], |row| row.get(0))?;
        ensure!(integrity == "ok", "{} fails integrity_check: {integrity}", db.display());
        let user_version = krnl_store::check_schema_compatibility(&conn)?;
        let page_size = cipher_page_size(&conn)?;
        let page_count: u64 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
        ensure!((512..=65536).contains(&page_size) && page_size.is_power_of_two(), "invalid SQLite page size");
        let bytes = page_count.checked_mul(page_size as u64).context("the SQLite database is too large")?;
        ensure!(bytes != 0, "the backup database is empty");
        // The existing database can request a different reserve from the fresh keyed restore target.
        let restore_layout = PageLayout::of_a_new_database(db, key)?;
        Ok(Self { conn, user_version, bytes, page_size, restore_layout })
    }

    pub(super) fn attachments(&self, client: &S3Client) -> Result<snapshot::AttachmentChecks> {
        snapshot::backup_attachments(&self.conn, client)
    }

    pub(super) fn stream(self, mut consume: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
        let mut stmt = self.conn.prepare("select pgno, data from sqlite_dbpage order by pgno")?;
        let mut rows = stmt.query([])?;
        let mut chunk = Zeroizing::new(Vec::with_capacity(CHUNK));
        let mut pages = 0u64;
        let mut reserve = 0;
        while let Some(row) = rows.next()? {
            let number: u64 = row.get(0)?;
            let page = row.get_ref(1)?.as_blob()?;
            pages += 1;
            ensure!(number == pages && page.len() == self.page_size, "the SQLite page stream has a gap");
            if number == 1 {
                self.restore_layout.check_header(page)?;
                reserve = self.restore_layout.reserve;
            }
            // SQLCipher will generate fresh IVs and MACs on restore. The reserve area is not SQLite data.
            chunk.extend_from_slice(&page[..self.page_size - reserve]);
            let page_end = chunk.len() + reserve;
            chunk.resize(page_end, 0);
            if chunk.len() == CHUNK {
                consume(&chunk)?;
                chunk.as_mut_slice().zeroize();
                chunk.clear();
            }
        }
        ensure!(pages.checked_mul(self.page_size as u64) == Some(self.bytes), "the SQLite page count changed");
        if !chunk.is_empty() {
            consume(&chunk)?;
        }
        Ok(())
    }
}

pub(super) struct PageLayout {
    pub(super) page_size: usize,
    pub(super) reserve: usize,
}

impl PageLayout {
    /// The layout a database made by this build gets, which is what a restore stages.
    pub(super) fn of_a_new_database(near: &Path, key: &[u8; 32]) -> Result<Self> {
        let reference = PrivateFile::new(near, "backup-layout")?;
        Self::read(&snapshot::open_keyed(&reference.0, key, snapshot::read_write())?)
    }

    pub(super) fn read(conn: &Connection) -> Result<Self> {
        Ok(Self { page_size: cipher_page_size(conn)?, reserve: cipher_reserve_bytes(conn)? })
    }

    pub(super) fn check_header(&self, page: &[u8]) -> Result<()> {
        ensure!(page.len() >= 512 && page.starts_with(SQLITE_MAGIC), "the backup has an invalid SQLite header");
        let stored_size = u16::from_be_bytes([page[16], page[17]]);
        let stored_size = if stored_size == 1 { 65536 } else { usize::from(stored_size) };
        ensure!(
            page.len() == self.page_size && stored_size == self.page_size,
            "the backup uses a different SQLCipher page size"
        );
        ensure!(
            matches!(page[18], 1 | 2) && matches!(page[19], 1 | 2),
            "the backup has invalid SQLite file format versions"
        );
        let reserve = usize::from(page[20]);
        ensure!(reserve > 0 && reserve <= page.len() - 480, "the backup must contain a SQLCipher database");
        ensure!(
            reserve == self.reserve,
            "the backup uses a different SQLCipher reserve size ({reserve} bytes, this build stages {} bytes)",
            self.reserve
        );
        Ok(())
    }
}

fn cipher_page_size(conn: &Connection) -> Result<usize> {
    let size: String = conn.query_row("pragma cipher_page_size", [], |row| row.get(0))?;
    size.parse().context("invalid SQLCipher page size")
}

/// What the database occupies once its free pages are gone.
pub(super) fn used_bytes(conn: &Connection) -> Result<u64> {
    let count = |sql| conn.query_row(sql, [], |row| row.get::<_, u64>(0));
    Ok((count("pragma page_count")? - count("pragma freelist_count")?) * cipher_page_size(conn)? as u64)
}

fn cipher_reserve_bytes(conn: &Connection) -> Result<usize> {
    let mut reserve: std::ffi::c_int = -1;
    // The connection stays open for the call. A negative input queries the current reserve
    // without setting it. SQLite writes the result into this int before returning.
    let result = unsafe {
        ffi::sqlite3_file_control(
            conn.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_RESERVE_BYTES,
            std::ptr::from_mut(&mut reserve).cast(),
        )
    };
    ensure!(result == ffi::SQLITE_OK, "reading the SQLCipher reserve size failed with SQLite code {result}");
    Ok(usize::from(u8::try_from(reserve).context("invalid SQLCipher reserve size")?))
}

pub(super) fn stage(
    path: &Path,
    key: &[u8; 32],
    stream: impl FnOnce(&mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>,
) -> Result<()> {
    let conn = snapshot::open_keyed(path, key, snapshot::read_write())?;
    require_dbpage(&conn)?;
    conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
    // Only the new private file is written. It is removed on failure, so it needs no rollback log.
    conn.execute_batch("pragma journal_mode = off; pragma synchronous = off; begin exclusive;")?;
    let layout = PageLayout::read(&conn)?;
    let page_size = layout.page_size;
    let mut insert = conn.prepare("insert into sqlite_dbpage (pgno, data) values (?1, ?2)")?;
    let mut first = Zeroizing::new(Vec::with_capacity(page_size));
    let mut number = 0u64;
    stream(&mut |data| {
        ensure!(data.len() % page_size == 0, "the backup contains a partial SQLite page");
        for page in data.chunks_exact(page_size) {
            number += 1;
            if number == 1 {
                layout.check_header(page)?;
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
    // SQLite updates the change counter on commit, which makes this size field authoritative.
    first[28..32].copy_from_slice(&u32::try_from(number)?.to_be_bytes());
    insert.execute(params![1, first.as_slice()])?;
    drop(insert);
    conn.execute_batch("commit")?;
    Ok(())
}
