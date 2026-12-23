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

/// Restore into new scratch space under a new SQLCipher key, check all bucket pointers,
/// then hydrate and authenticate the bytes.
pub fn from_backup(
    db: &Path,
    source: &S3Client,
    object: &str,
    sha256: &str,
    old: &[u8; 32],
    new: &[u8; 32],
) -> Result<Store> {
    ensure!(old != new, "the two database keys must differ");
    let options = RestoreOptions { backup: Some(object.into()), ..Default::default() };
    let restored = backup::restore_from_another(source, DbLock::take(db)?, db, old, new, &options)?;
    carry(restored, db, source, sha256, new)?;
    Store::open_for_serving(DbLock::take(db)?, db, new, true)
}

/// Check a restored copy's digest and bring every stored file into it.
fn carry(
    (info, store): (backup::BackupInfo, Store),
    db: &Path,
    client: &S3Client,
    sha256: &str,
    key: &[u8; 32],
) -> Result<()> {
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
        let removed = if table == Table::Pairings {
            // A redeemed pairing limits which agent names its device key may use.
            let n = conn.execute("DELETE FROM pairings WHERE coalesce(length(doc ->> '$.keyId'), 0) = 0", [])?;
            conn.execute("UPDATE pairings SET doc = json_remove(doc, '$.codeHash')", [])?;
            n
        } else {
            conn.execute(&format!("DELETE FROM {}", table.name()), [])?
        };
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

/// Promote files on private scratch only. Inventory and upload use exactly
/// the same transformations and check the same file hashes.
pub struct Prepared {
    store: Store,
    inventory: Inventory,
    files: Vec<super::StoredFile>,
}

pub fn prepare(store: Store) -> Result<Prepared> {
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
    Ok(Prepared { store, inventory, files })
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DamagedAttachment {
    pub storage_id: String,
    pub object: String,
    pub size: u64,
    pub sha256: String,
}

impl DamagedAttachment {
    pub(crate) fn confirm(&self, conn: &krnl_store::rusqlite::Connection, client: &S3Client) -> Result<()> {
        let file = super::stored_files(conn)?.into_iter().find(|f| f.id == self.storage_id).context("missing row")?;
        ensure!(file.size == self.size && !file.legacy && self.object == client.object_key(&file.id));
        ensure!(file.sha256.is_none_or(|hash| hex::encode(hash) == self.sha256));
        ensure!(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM blobObjects WHERE key=?1 AND bucket=?2 AND object=?3 AND size=?4 AND sha256=?5)",
            krnl_store::rusqlite::params![file.key, client.config.bucket, self.object, self.size, self.sha256],
            |row| row.get::<_,bool>(0)
        )?);
        Ok(())
    }
}

impl Prepared {
    /// Use the same first storage row per key as publish. Never accept an
    /// object path from the operator or treat an outage as damaged bytes.
    pub fn damaged(&self, target: &S3Client) -> Result<Vec<DamagedAttachment>> {
        let mut damaged = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for file in &self.files {
            let key = file.key.as_ref().context("missing file key")?;
            if !seen.insert(key) {
                continue;
            }
            let object = target.object_key(&file.id);
            target.check_key(&object)?;
            let (size, hash) = self.inventory.files.get(key).context("missing file hash")?;
            let sha256 = hex::encode(hash);
            match backup::verify_attachment(target, &object, *size, &sha256) {
                Ok(()) => {}
                Err(err) if err.is::<backup::BackupMismatch>() => {
                    damaged.push(DamagedAttachment { storage_id: file.id.clone(), object, size: *size, sha256 })
                }
                Err(err) => return Err(err),
            }
        }
        Ok(damaged)
    }

    /// Copy only the named original file from verified, hydrated scratch.
    pub fn repair(self, target: &S3Client, item: &DamagedAttachment) -> Result<()> {
        let id = &item.storage_id;
        let file = self.files.iter().find(|f| &f.id == id).context("unknown file")?;
        let path = file.key.as_deref().context("missing file key")?;
        let app = App::new(
            self.store,
            Identity { token_identifier: String::new(), name: String::new(), email: String::new() },
            None,
        );
        ensure!(storage::offload_one(&app, target, id, path, item.size)?, "file repair failed");
        backup::verify_attachment(target, &item.object, item.size, &item.sha256)
    }

    /// Space the first boot needs to restore this copy, before the compressed backup itself. Files leave the
    /// database and free pages go before the backup is made.
    pub fn restore_need(&self) -> Result<u64> {
        let files = self.inventory.files.values().map(|(size, _)| size).sum();
        self.store.read(|r| backup::compact_restore_need(r.conn(), files))
    }

    pub fn rows(&self) -> &BTreeMap<String, u64> {
        &self.inventory.rows
    }

    pub fn files(&self) -> usize {
        self.files.len()
    }

    pub fn file_inventory_sha256(&self) -> String {
        use sha2::{Digest, Sha256};
        let mut entries = self.inventory.files.values().collect::<Vec<_>>();
        entries.sort_unstable();
        let mut digest = Sha256::new();
        for (size, hash) in entries {
            digest.update(size.to_be_bytes());
            digest.update(hash);
        }
        hex::encode(digest.finalize())
    }
}

/// Copy through the core's offloader. Restore the exact object and read every
/// file back from the destination before allowing the first machine to start.
pub fn publish(
    prepared: Prepared,
    key: &[u8; 32],
    target: &S3Client,
    check_db: &Path,
    workspace: Uuid,
) -> Result<Receipt> {
    let Prepared { store, inventory, files } = prepared;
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
    // Leave out the pages used to check attachments, so the backup fits its volume. A plain VACUUM would
    // build the whole copy in memory, which a large workspace does not fit in.
    let compact = super::private_file(&db, "compact")?;
    super::vacuum_into(&db, key, &compact)?;
    super::remove_with_sidecars(&db);
    let info = backup::migration_backup(&compact, key, target)?;
    super::remove_with_sidecars(&compact);
    let options = RestoreOptions { backup: Some(info.object.clone()), ..Default::default() };
    let restored =
        backup::restore_locked(target, DbLock::take(check_db)?, check_db, key, &options, true, Some(workspace))?;
    carry(restored, check_db, target, &info.sha256, key)?;
    let restored = Store::open_for_serving(DbLock::take(check_db)?, check_db, key, true)?;
    inventory.compare(&restored.read(|r| Inventory::read(r.conn()))?)?;
    Ok(Receipt { object: info.object, rows: inventory.rows.values().sum(), files: files.len() as u64 })
}

#[cfg(test)]
mod tests;
