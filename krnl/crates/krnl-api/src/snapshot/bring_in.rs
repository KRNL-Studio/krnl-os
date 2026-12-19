//! Offline copies for the operator from a verified backup or a checked hosted export.
//! No running core or tenant request can invoke this path.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use krnl_core::Table;
use krnl_store::{sign_in, DbLock, Store, Write};
use uuid::Uuid;

use crate::backup::{self, RestoreOptions};
use crate::storage_s3::S3Client;
use crate::{storage, App, Identity};

/// Restore into new scratch space, check all bucket pointers, hydrate and
/// authenticate the bytes, then change the SQLCipher key on this copy only.
pub fn from_backup(
    db: &Path,
    source: &S3Client,
    object: &str,
    sha256: &str,
    old: &[u8; 32],
    new: &[u8; 32],
) -> Result<Store> {
    ensure!(old != new, "the two database keys must differ");
    restore(db, source, object, sha256, old, None)?;
    super::rekey(db, old, new)?;
    Store::open_for_serving(DbLock::take(db)?, db, new, true)
}

fn restore(
    db: &Path,
    client: &S3Client,
    object: &str,
    sha256: &str,
    key: &[u8; 32],
    workspace: Option<Uuid>,
) -> Result<()> {
    let options = RestoreOptions { backup: Some(object.into()), ..Default::default() };
    let (info, store) = backup::restore_locked(client, DbLock::take(db)?, db, key, &options, true, workspace)?;
    ensure!(info.sha256 == sha256, "the source digest differs");
    drop(store);
    super::self_contained(db, key, Some(client), None)?;
    Ok(())
}

// Count live and kept rows together. Promoting an imported file or its media
// claims must not drop a row, even when the normal scheduler would deduplicate it.
#[derive(PartialEq, Eq, Debug)]
struct Inventory {
    rows: BTreeMap<String, u64>,
    files: super::Digests,
}

fn counts(conn: &krnl_store::rusqlite::Connection) -> Result<BTreeMap<String, u64>> {
    let mut counts = BTreeMap::new();
    for name in Table::ALL.into_iter().map(Table::name).chain(["databaseFormPublications", "productCredentials"]) {
        let n = conn.query_row(&format!("SELECT count(*) FROM {name}"), [], |r| r.get(0))?;
        counts.insert(name.to_owned(), n);
    }
    let mut stmt = conn.prepare("SELECT tbl, count(*) FROM importedRows GROUP BY tbl")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        *counts.entry(row.get(0)?).or_default() += row.get::<_, u64>(1)?;
    }
    Ok(counts)
}

impl Inventory {
    fn read(conn: &krnl_store::rusqlite::Connection) -> Result<Self> {
        let files = super::chunk_digests(conn)?;
        super::check_inventory(&super::stored_files(conn)?, &files, &Default::default())?;
        Ok(Self { rows: counts(conn)?, files })
    }

    fn compare(&self, other: &Self) -> Result<()> {
        ensure!(self.rows == other.rows, "the restored row counts differ");
        ensure!(self.files == other.files, "the restored file sizes or hashes differ");
        Ok(())
    }
}

pub struct Receipt {
    pub object: String,
    pub rows: u64,
    pub files: u64,
}

/// Keep agent keys and form publications. Drop grants and sign-in credentials
/// for the old origin, including any replayable copies in the journal.
pub fn rebind_access(w: &Write, buyer: &str, owner: &str) -> Result<()> {
    let conn = w.conn();
    let mut expected = counts(conn)?;
    for table in [
        Table::DeviceSignIns,
        Table::Pairings,
        Table::RoomCodes,
        Table::SiteConnections,
        Table::McpCodes,
        Table::McpTokens,
        Table::McpGrants,
        Table::McpClients,
    ] {
        let removed = conn.execute(&format!("DELETE FROM {}", table.name()), [])?;
        *expected.get_mut(table.name()).context("missing access table")? -= removed as u64;
        super::strip_history(conn, table, &[])?;
        conn.execute("DELETE FROM sync_origins_v2 WHERE tbl = ?1", [table.number()])?;
    }
    conn.execute_batch(
        "DELETE FROM fileUploadChunks; DELETE FROM fileUploads; DELETE FROM fileUploadNonces;
            DELETE FROM receipts; DELETE FROM meta WHERE key = 'devmode_keys';",
    )?;
    backup::clear_first_backup_receipts(conn)?;
    sign_in::bind(w, buyer, owner, sign_in::Via::Import)?;
    w.patch(Table::Users, owner, serde_json::json!({"tokenIdentifier": buyer}).as_object().unwrap().clone())?;
    *expected.get_mut(Table::DeviceSignIns.name()).context("missing sign-ins")? += 1;
    ensure!(expected == counts(conn)?, "rebinding changed unexpected row counts");
    Ok(())
}

/// Copy through the core's offloader. Restore the exact object and read every
/// file back from the destination before allowing the first machine to start.
pub fn publish(store: Store, key: &[u8; 32], target: &S3Client, check_db: &Path, workspace: Uuid) -> Result<Receipt> {
    let before = store.read(|r| counts(r.conn()))?;
    let kept = store.read(|r| {
        let mut stmt =
            r.conn().prepare("SELECT id, created, doc FROM importedRows WHERE tbl = '_storage' ORDER BY id")?;
        let files =
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))?;
        Ok(files.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?)
    })?;
    for (id, created, doc) in kept {
        store.write(|w| {
            crate::functions::file_move_in::move_one(w, &id, created, &doc)?;
            Ok(())
        })?;
    }
    let (inventory, files) = store.write(|w| {
        let conn = w.conn();
        ensure!(
            conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM importedFiles)
            AND NOT EXISTS(SELECT 1 FROM importedRows WHERE tbl = '_storage')",
                [],
                |r| r.get::<_, bool>(0)
            )?,
            "an imported file could not be moved"
        );
        conn.execute_batch("DROP TABLE IF EXISTS _snapshotBlobs")?;
        storage::ensure_remote_tables(w)?;
        let files = super::stored_files(conn)?;
        for file in files.iter().filter(|f| f.size == 0) {
            conn.execute(
                "INSERT OR IGNORE INTO fileChunks(id, n, bytes) VALUES (?1, 0, X'')",
                [file.key.as_deref().context("an empty file has no key")?],
            )?;
        }
        Ok((Inventory::read(conn)?, files))
    })?;
    ensure!(before == inventory.rows, "file promotion changed row counts");
    let app =
        App::new(store, Identity { token_identifier: String::new(), name: String::new(), email: String::new() }, None);
    let mut copied = std::collections::HashSet::new();
    for file in &files {
        let path = file.key.as_deref().context("a stored file has no key")?;
        if copied.insert(path) {
            ensure!(storage::offload_one(&app, target, &file.id, path, file.size)?, "file offload failed");
        }
    }
    let db = app.store.path().to_owned();
    drop(app);
    // Reclaim the pages used to check attachments before sizing a volume restore.
    krnl_store::open_encrypted_connection(&db, key)?.execute_batch("VACUUM")?;
    let info = backup::migration_backup(&db, key, target)?;
    restore(check_db, target, &info.object, &info.sha256, key, Some(workspace))?;
    let restored = Store::open_for_serving(DbLock::take(check_db)?, check_db, key, true)?;
    inventory.compare(&restored.read(|r| Inventory::read(r.conn()))?)?;
    Ok(Receipt { object: info.object, rows: inventory.rows.values().sum(), files: files.len() as u64 })
}
