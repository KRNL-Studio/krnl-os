//! Prepare and install the normalized v2 baseline pinned by the signed workspace policy.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{
    Change, Field, ImportOrigin, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
    FORMAT,
};
use krnl_core::Table;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Deserializer, Serialize};

use crate::docs::{local_write_table, sync_fields};
use crate::ops::V2Record;
use crate::schema::Migration;
use crate::{Read, Write, SYNC_CAPTURE_MIGRATION};

mod archive_people;
mod deleted_source;
mod native_people;
pub use archive_people::ArchivePersonPin;

pub(crate) const MIGRATION: Migration = Migration {
    name: "sync/002-baseline-v2",
    sql: "create table sync_baseline_v2 (
              singleton integer primary key check (singleton = 1),
              manifest_id blob not null check (length(manifest_id) = 32),
              manifest text not null,
              source_head integer,
              next_page integer not null,
              last_row text
          ) without rowid;",
};

/// Supplied by the native sync caller, which already has SHA-256 and verifies signed policy.
pub type BaselineSha256 = fn(&[u8]) -> [u8; 32];

pub const BASELINE_PAGE_ROWS: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BaselineManifestV2 {
    #[serde(deserialize_with = "manifest_format")]
    format: u16,
    pub workspace: TypedRowId,
    #[serde(deserialize_with = "Option::deserialize")]
    pub import: Option<ImportOrigin>,
    pub pages: Vec<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    people: Vec<ArchivePersonPin>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    native_users: Vec<TypedRowId>,
}

impl BaselineManifestV2 {
    pub fn new(workspace: TypedRowId, import: Option<ImportOrigin>, pages: Vec<[u8; 32]>) -> Self {
        Self { format: FORMAT, workspace, import, pages, people: Vec::new(), native_users: Vec::new() }
    }

    pub fn digest(&self, sha256: BaselineSha256) -> Result<[u8; 32]> {
        self.validate()?;
        digest(self, sha256)
    }

    fn validate(&self) -> Result<()> {
        if !self.native_people_format() {
            self.validate_archive_people()?;
        }
        self.validate_native_people()?;
        ensure!(self.workspace.table() == Table::Workspaces, "invalid baseline workspace");
        ensure!(!self.pages.is_empty() && u32::try_from(self.pages.len()).is_ok(), "invalid baseline page count");
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaselineOriginV2 {
    Legacy,
    Imported,
    ImportedPerson,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BaselineRowV2 {
    pub row: TypedRowId,
    pub origin: BaselineOriginV2,
    pub operations: Vec<Operation>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BaselinePageV2 {
    #[serde(deserialize_with = "baseline_format")]
    format: u16,
    pub index: u32,
    pub rows: Vec<BaselineRowV2>,
}

impl BaselinePageV2 {
    pub fn new(index: u32, rows: Vec<BaselineRowV2>) -> Self {
        Self { format: FORMAT, index, rows }
    }

    pub fn digest(&self, sha256: BaselineSha256) -> Result<[u8; 32]> {
        ensure!(self.format == FORMAT, "unsupported baseline page format {}", self.format);
        ensure!(!self.rows.is_empty() && self.rows.len() <= BASELINE_PAGE_ROWS, "invalid baseline page size");
        ensure!(self.rows.windows(2).all(|pair| pair[0].row < pair[1].row), "baseline rows must be strictly ordered");
        digest(self, sha256)
    }
}

fn manifest_format<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u16, D::Error> {
    let format = u16::deserialize(deserializer)?;
    if matches!(format, FORMAT | archive_people::ARCHIVE_PEOPLE_FORMAT | native_people::NATIVE_PEOPLE_FORMAT) {
        Ok(format)
    } else {
        Err(serde::de::Error::custom(format!("unsupported baseline manifest format {format}")))
    }
}

fn baseline_format<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u16, D::Error> {
    let format = u16::deserialize(deserializer)?;
    if format == FORMAT {
        Ok(format)
    } else {
        Err(serde::de::Error::custom(format!("unsupported baseline format {format}")))
    }
}

fn digest(value: &impl Serialize, sha256: BaselineSha256) -> Result<[u8; 32]> {
    let mut canonical = serde_json::to_value(value)?;
    canonical.sort_all_objects();
    Ok(sha256(&serde_json::to_vec(&canonical)?))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BaselineTargetV2 {
    /// Attach the journal to the same local snapshot that supplied the signed baseline.
    Source {
        legacy_head: i64,
    },
    Replica,
}

impl BaselineTargetV2 {
    fn source_head(self) -> Option<i64> {
        match self {
            Self::Source { legacy_head } => Some(legacy_head),
            Self::Replica => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BaselineProgressV2 {
    pub manifest_id: [u8; 32],
    pub next_page: u32,
    pub page_count: u32,
}

impl BaselineProgressV2 {
    pub fn complete(self) -> bool {
        self.next_page == self.page_count
    }
}

struct InstalledBaseline {
    progress: BaselineProgressV2,
    manifest: BaselineManifestV2,
    source_head: Option<i64>,
    last_row: Option<TypedRowId>,
}

/// Durable state needed to preserve an execution fence after backup recovery.
#[derive(Serialize, Deserialize)]
pub struct BackupFence {
    pub resource: Vec<u8>,
    pub reservation: crate::sync_authority_store::Reservation,
}

impl Read<'_> {
    /// Capture this in the same read snapshot as the authority's normalized baseline rows.
    pub fn baseline_legacy_head_v2(&self) -> Result<i64> {
        Ok(self.conn().query_row("select coalesce(max(seq), 0) from ops", [], |row| row.get(0))?)
    }

    /// Enumerate the live rows and known tombstones of the workspace in this read snapshot.
    /// Admission still supplies verified import origins and the field policy when reading a row.
    pub fn baseline_workspace_rows_v2(&self, workspace: &TypedRowId) -> Result<BTreeSet<TypedRowId>> {
        ensure!(workspace.table() == Table::Workspaces, "invalid baseline workspace");
        let mut selected = BTreeSet::from([workspace.clone()]);
        let mut links = BTreeMap::<TypedRowId, Vec<TypedRowId>>::new();
        let mut member_users = BTreeMap::<TypedRowId, TypedRowId>::new();
        for table in Table::ALL.into_iter().filter(|table| baseline_inventory_table(*table)) {
            let parents = inventory_parents(table);
            let mut stmt = self.conn().prepare(&format!(
                "select id, doc from {} where doc ->> '$.workspaceId' = ?1 {}",
                table.name(),
                if parents.is_empty() { "" } else { "or doc ->> '$.workspaceId' is null" },
            ))?;
            let mut rows = stmt.query([workspace.id()])?;
            while let Some(row) = rows.next()? {
                let id = TypedRowId::new(table, row.get(0)?)?;
                let doc: crate::Doc = serde_json::from_str(&row.get::<_, String>(1)?)?;
                if doc.get("workspaceId").and_then(serde_json::Value::as_str) == Some(workspace.id()) {
                    if table == Table::Members {
                        if let Some(user) = typed_field(&doc, "userId", Table::Users) {
                            member_users.insert(id.clone(), user);
                        }
                    }
                    selected.insert(id);
                } else {
                    add_inventory_links(&mut links, id, &doc);
                }
            }
        }
        let mut deleted = self.conn().prepare_cached("select distinct tbl, id from merge_ops where field = ?1")?;
        let mut rows = deleted.query([crate::TOMBSTONE])?;
        while let Some(row) = rows.next()? {
            let Some(table) = Table::from_number(row.get(0)?).filter(|table| baseline_inventory_table(*table)) else {
                continue;
            };
            let id = TypedRowId::new(table, row.get(1)?)?;
            let mut doc = crate::Doc::new();
            for field in
                ["workspaceId", "userId"].into_iter().chain(inventory_parents(table).iter().map(|(key, _)| *key))
            {
                let json: Option<String> = self
                    .conn()
                    .prepare_cached(
                        "select value from merge_ops where id = ?1 and field = ?2 order by hlc desc limit 1",
                    )?
                    .query_row((id.id(), field), |r| r.get(0))
                    .optional()?
                    .flatten();
                if let Some(json) = json {
                    doc.insert(field.into(), serde_json::from_str(&json)?);
                }
            }
            match doc.get("workspaceId").and_then(serde_json::Value::as_str) {
                Some(id_value) if id_value == workspace.id() => {
                    selected.insert(id);
                }
                None => add_inventory_links(&mut links, id, &doc),
                _ => {}
            }
        }
        loop {
            let before = selected.len();
            links.retain(|child, parents| {
                if parents.iter().any(|parent| selected.contains(parent)) {
                    selected.insert(child.clone());
                    false
                } else {
                    true
                }
            });
            if before == selected.len() {
                break;
            }
        }
        for (member, user) in member_users {
            if selected.contains(&member)
                && (self.get(Table::Users, user.id())?.is_some() || self.has_legacy_tombstone_v2(&user)?)
            {
                selected.insert(user);
            }
        }
        Ok(selected)
    }

    pub(crate) fn ensure_baseline_writable_v2(&self) -> Result<()> {
        if self.has_v2_migration(&MIGRATION)? && self.sync_capture_device_v2()?.is_none() {
            let pinned: bool = self
                .conn()
                .prepare_cached("select exists(select 1 from sync_baseline_v2)")?
                .query_row([], |row| row.get(0))?;
            ensure!(!pinned, "shared writes wait for baseline activation");
        }
        Ok(())
    }

    pub(crate) fn ensure_baseline_receivable_v2(&self, workspace: &TypedRowId) -> Result<()> {
        // The replica may need the signed user row from catch-up before it can activate.
        if self.sync_capture_device_v2()?.is_some() {
            return Ok(());
        }
        if let Some(baseline) = self.installed_baseline_v2()? {
            ensure!(
                baseline.source_head.is_none()
                    && baseline.progress.complete()
                    && &baseline.manifest.workspace == workspace,
                "shared writes wait for baseline activation"
            );
        }
        Ok(())
    }

    /// Read an authority-selected row. The caller proves import provenance and selects the
    /// permitted shared fields from its scope policy. Creation metadata always accompanies a live row.
    pub fn baseline_row_v2(
        &self,
        row: TypedRowId,
        origin: BaselineOriginV2,
        keep: impl Fn(&Field) -> bool,
    ) -> Result<Option<BaselineRowV2>> {
        ensure!(!local_write_table(row.table()), "device-local row cannot be seeded");
        let doc = self.get(row.table(), row.id())?;
        let deleted = self.has_legacy_tombstone_v2(&row)?;
        let operations = match (doc, deleted) {
            (Some(doc), false) => {
                let portable = self.portable_sync_image(row.table(), &doc)?;
                sync_fields(row.table(), &portable)?
                    .into_iter()
                    .filter(|(field, _)| creation_field(field) || *field == Field::ValuesPresent || keep(field))
                    .map(|(field, value)| baseline_op(Change::Set { field, value: value.clone() }))
                    .collect()
            }
            (None, true) => vec![baseline_op(Change::Delete)],
            (None, false) => return Ok(None),
            (Some(_), true) => anyhow::bail!("live baseline row has a legacy tombstone"),
        };
        Ok(Some(BaselineRowV2 { row, origin, operations }))
    }

    fn has_legacy_tombstone_v2(&self, row: &TypedRowId) -> Result<bool> {
        Ok(self
            .conn()
            .prepare_cached("select exists(select 1 from merge_ops where id = ?1 and field = ?2 and tbl = ?3)")?
            .query_row((row.id(), crate::TOMBSTONE, row.table().number()), |r| r.get(0))?)
    }

    pub fn next_scoped_baseline_v2(&self, after: i64) -> Result<Option<(i64, Vec<u8>)>> {
        let exists = self.conn().query_row(
            "select exists(select 1 from sqlite_master where name = 'sync_scoped_seed_outbox_v2')",
            [],
            |r| r.get::<_, bool>(0),
        )?;
        if !exists {
            return Ok(None);
        }
        Ok(self
            .conn()
            .prepare_cached(
                "select position, plan from sync_scoped_seed_outbox_v2 where position > ?1 order by position limit 1",
            )?
            .query_row([after], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?)
    }

    pub fn baseline_manifest_v2(&self) -> Result<Option<BaselineManifestV2>> {
        Ok(self.installed_baseline_v2()?.map(|state| state.manifest))
    }

    pub fn baseline_progress_v2(&self) -> Result<Option<BaselineProgressV2>> {
        Ok(self.installed_baseline_v2()?.map(|state| state.progress))
    }

    /// Verify that the installed manifest and signed policy describe the same workspace and import.
    pub fn baseline_matches_policy_v2(
        &self,
        manifest_id: [u8; 32],
        workspace: &TypedRowId,
        origin: Option<&ImportOrigin>,
    ) -> Result<bool> {
        Ok(self.installed_baseline_v2()?.is_some_and(|baseline| {
            baseline.progress.manifest_id == manifest_id
                && &baseline.manifest.workspace == workspace
                && baseline.manifest.import.as_ref() == origin
        }))
    }

    /// The last committed local capture in this app-store snapshot. A sync cursor must cover
    /// this exact transaction before the snapshot can be staged as a checkpoint.
    pub fn backup_outbox_head_v2(&self) -> Result<u64> {
        ensure!(self.sync_capture_device_v2()?.is_some(), "backup requires active v2 capture");
        Ok(self.conn().query_row("select coalesce(max(seq), 0) from sync_outbox_v2", [], |row| row.get(0))?)
    }

    /// Reconstruct the original pages from their retained baseline operations. This also reads
    /// profiles installed before backup existed. The original signed page digests are mandatory.
    pub fn backup_baseline_v2(&self, sha256: BaselineSha256) -> Result<(BaselineManifestV2, Vec<BaselinePageV2>)> {
        let state = self.installed_baseline_v2()?.context("backup baseline is missing")?;
        ensure!(state.progress.complete(), "backup baseline is incomplete");
        ensure!(
            state.manifest.digest(sha256)? == state.progress.manifest_id,
            "backup baseline manifest digest mismatch"
        );
        let mut statement = self.conn().prepare_cached(
            "select j.op_id from sync_journal_v2 j
             join sync_retained_ops_v2 r on r.op_id = j.op_id and r.source = 'baseline'
             where j.transaction_id = ?1 order by j.seq",
        )?;
        let mut pages = Vec::new();
        for (index, digest) in state.manifest.pages.iter().enumerate() {
            let mut rows = Vec::<BaselineRowV2>::new();
            let mut query = statement.query([&digest[..16]])?;
            while let Some(record) = query.next()? {
                let bytes: Vec<u8> = record.get(0)?;
                let (origin, row, operation) = Operation::from_id(&bytes)?;
                let origin = match origin {
                    RowOrigin::LegacyBaseline { manifest } if manifest == state.progress.manifest_id => {
                        BaselineOriginV2::Legacy
                    }
                    RowOrigin::Imported(origin) if Some(&origin) == state.manifest.import.as_ref() => {
                        BaselineOriginV2::Imported
                    }
                    _ => anyhow::bail!("backup baseline operation has a different origin"),
                };
                if let Some(last) = rows.last_mut().filter(|last| last.row == row) {
                    ensure!(last.origin == origin, "backup baseline row has multiple origins");
                    last.operations.push(operation);
                } else {
                    rows.push(BaselineRowV2 { row, origin, operations: vec![operation] });
                }
            }
            let page = BaselinePageV2::new(u32::try_from(index)?, rows);
            ensure!(page.digest(sha256)? == *digest, "backup cannot reproduce the pinned baseline page {index}");
            pages.push(page);
        }
        Ok((state.manifest, pages))
    }

    /// Retain resource fencing, with no cached command replies, queue entries, or credentials.
    pub fn backup_authority_fences(&self, workspace: [u8; 32]) -> Result<Vec<BackupFence>> {
        use crate::sync_authority_store::MIGRATION;
        if !self.has_v2_migration(&MIGRATION)? {
            return Ok(vec![]);
        }
        let mut statement = self.conn().prepare_cached(
            "select resource from sync_authority_resources_v2 where workspace = ?1 order by resource",
        )?;
        let mut query = statement.query([workspace])?;
        let mut fences = Vec::new();
        while let Some(row) = query.next()? {
            let resource: Vec<u8> = row.get(0)?;
            let reservation =
                self.authority_reservation(workspace, &resource)?.context("backup authority fence disappeared")?;
            fences.push(BackupFence { resource, reservation });
        }
        Ok(fences)
    }

    fn installed_baseline_v2(&self) -> Result<Option<InstalledBaseline>> {
        if !self.has_v2_migration(&MIGRATION)? {
            return Ok(None);
        }
        let stored = self.conn().prepare_cached(
            "select manifest_id, manifest, source_head, next_page, last_row from sync_baseline_v2 where singleton = 1",
        )?.query_row([], |r| {
            Ok((r.get(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get(3)?, r.get::<_, Option<String>>(4)?))
        }).optional()?;
        let Some((manifest_id, manifest, source_head, next_page, last_row)) = stored else { return Ok(None) };
        let manifest: BaselineManifestV2 = serde_json::from_str(&manifest)?;
        manifest.validate()?;
        let page_count = u32::try_from(manifest.pages.len())?;
        ensure!(next_page <= page_count && (next_page == 0) == last_row.is_none(), "invalid baseline progress");
        let progress = BaselineProgressV2 { manifest_id, next_page, page_count };
        let last_row = last_row.as_deref().map(serde_json::from_str).transpose()?;
        Ok(Some(InstalledBaseline { progress, manifest, source_head, last_row }))
    }
}

// The native journal's workspace data. Device-local credentials, queues and projections
// do not become baseline coverage obligations. Scope admission still decides what may travel.
fn baseline_inventory_table(table: Table) -> bool {
    !local_write_table(table)
        && !matches!(
            table,
            Table::Workspaces
                | Table::Users
                | Table::ApiKeys
                | Table::Pairings
                | Table::AgentStatus
                | Table::ClientErrors
                | Table::ErrorDigests
                | Table::RetiredKeys
                | Table::McpClients
                | Table::McpCodes
                | Table::McpTokens
                | Table::McpGrants
                | Table::LiveSessions
                | Table::HistoryItems
                | Table::HistoryMessages
                | Table::HistoryNodes
                | Table::HistorySessions
                | Table::DocLinks
                | Table::DocRevisions
                | Table::DocEdits
                | Table::Deletions
                | Table::Notifications
                | Table::WhatsTrueEvents
                | Table::ReleaseFeedQueue
                | Table::GithubDeliveries
                | Table::StaleDigests
                | Table::SiteConnections
                | Table::IssueBulkJobs
                | Table::IssueBulkPieces
        )
}

pub(crate) fn inventory_parents(table: Table) -> &'static [(&'static str, &'static str)] {
    if table == Table::DocUpdates {
        &[("docId", "docs")]
    } else {
        krnl_core::parents::parents(table.name())
    }
}

fn typed_field(doc: &crate::Doc, key: &str, table: Table) -> Option<TypedRowId> {
    TypedRowId::new(table, doc.get(key)?.as_str()?.to_owned()).ok()
}

fn add_inventory_links(links: &mut BTreeMap<TypedRowId, Vec<TypedRowId>>, row: TypedRowId, doc: &crate::Doc) {
    let parents = inventory_parents(row.table())
        .iter()
        .filter_map(|(key, name)| {
            let table = krnl_core::parents::number_of(name).and_then(Table::from_number)?;
            typed_field(doc, key, table)
        })
        .collect::<Vec<_>>();
    if !parents.is_empty() {
        links.insert(row, parents);
    }
}

impl Write<'_> {
    /// Pin the signed workspace baseline. The source can replace its pin before activation,
    /// because source installation never changed its app rows.
    pub fn begin_baseline_v2(
        &self,
        manifest_id: [u8; 32],
        manifest: &BaselineManifestV2,
        target: BaselineTargetV2,
        sha256: BaselineSha256,
    ) -> Result<BaselineProgressV2> {
        ensure!(manifest.digest(sha256)? == manifest_id, "baseline manifest does not match the signed pin");
        let source_head = target.source_head();
        let previous = self.installed_baseline_v2()?;
        if let Some(state) = &previous {
            if state.progress.manifest_id == manifest_id
                && state.manifest == *manifest
                && state.source_head == source_head
            {
                return Ok(state.progress);
            }
            ensure!(
                state.manifest.workspace == manifest.workspace && source_head.is_some() && state.source_head.is_some(),
                "a different baseline is already pinned"
            );
        }
        ensure!(self.sync_capture_device_v2()?.is_none(), "sync capture is already active");
        self.check_baseline_source(source_head)?;
        self.sync_atomic(|| {
            self.install_v2_migration(&SYNC_CAPTURE_MIGRATION)?;
            self.install_v2_migration(&MIGRATION)?;
            if previous.is_some() {
                self.reset_stale_source_baseline_v2()?;
            } else {
                let already_admitted: bool = self.conn().query_row(
                    "select exists(select 1 from sync_journal_v2 union all select 1 from sync_receipts_v2)",
                    [],
                    |row| row.get(0),
                )?;
                ensure!(!already_admitted, "baseline must precede v2 admission");
            }
            self.conn().execute(
                "insert into sync_baseline_v2 values (1, ?1, ?2, ?3, 0, null)",
                (manifest_id, serde_json::to_string(manifest)?, source_head),
            )?;
            Ok(BaselineProgressV2 { manifest_id, next_page: 0, page_count: u32::try_from(manifest.pages.len())? })
        })
    }

    fn reset_stale_source_baseline_v2(&self) -> Result<()> {
        // A source starts with no v2 admission. No receive or ordinary shared write can run
        // between pinning and activation. Only its baseline operations can precede a restart.
        let unrelated: bool = self.conn().query_row(
            "select exists(select 1 from sync_journal_v2 j where not exists (
                select 1 from sync_retained_ops_v2 r where r.op_id = j.op_id and r.source = 'baseline'))
             or exists(select 1 from sync_receipts_v2)
             or exists(select 1 from sync_retained_ops_v2 where source != 'baseline')",
            [],
            |row| row.get(0),
        )?;
        ensure!(!unrelated, "cannot replace a baseline with unrelated sync history");
        self.conn().execute_batch(
            "delete from sync_parent_links_v2;
             delete from sync_retained_ops_v2;
             delete from sync_journal_v2;
             delete from sync_origins_v2;
             delete from sync_baseline_v2;",
        )?;
        Ok(())
    }

    /// Apply exactly the next committed page. A verified repeat returns the persisted progress.
    pub fn install_baseline_page_v2(
        &self,
        manifest_id: [u8; 32],
        page: &BaselinePageV2,
        sha256: BaselineSha256,
    ) -> Result<BaselineProgressV2> {
        self.install_baseline_page_with_coverage_v2(manifest_id, page, sha256, |_| true)
    }

    /// Protocol source coverage checks the common manifest independently of encrypted scope seeds.
    pub fn install_baseline_page_with_coverage_v2(
        &self,
        manifest_id: [u8; 32],
        page: &BaselinePageV2,
        sha256: BaselineSha256,
        common: impl Fn(&TypedRowId) -> bool,
    ) -> Result<BaselineProgressV2> {
        let state = self.installed_baseline_v2()?.context("no pinned baseline")?;
        let progress = state.progress;
        ensure!(progress.manifest_id == manifest_id, "baseline page belongs to a different manifest");
        let expected = state.manifest.pages.get(page.index as usize).context("baseline page index out of range")?;
        ensure!(page.digest(sha256)? == *expected, "baseline page digest does not match the manifest");
        if page.index < progress.next_page {
            return Ok(progress);
        }
        ensure!(page.index == progress.next_page, "baseline page is ahead of the resume point");
        ensure!(
            state.last_row.as_ref().is_none_or(|row| row < &page.rows[0].row),
            "baseline row order crosses a page boundary"
        );
        self.check_baseline_source(state.source_head)?;

        self.sync_atomic(|| {
            let transaction = TransactionId(expected[..16].try_into().expect("SHA-256 prefix"));
            let mut dirty = BTreeSet::new();
            for row in &page.rows {
                let mutation = row.mutation(&state, transaction)?;
                let doc = self.read_untracked(row.row.table(), row.row.id())?;
                ensure!(!self.sync_has_origin_v2(&row.row)?, "baseline row already has a v2 origin");
                if state.source_head.is_some() {
                    if row.origin == BaselineOriginV2::ImportedPerson {
                        ensure!(
                            crate::import_provenance::row_origin(self, &row.row)?.as_ref()
                                == state.manifest.archive_for_person(&row.row),
                            "secondary archive did not introduce this person on the source"
                        );
                    }
                    self.check_baseline_row_v2(&mutation, doc.as_ref())?;
                } else {
                    ensure!(doc.is_none(), "baseline replica would overwrite a local row");
                }
                ensure!(
                    matches!(self.record_v2_mutation(&mutation, true)?, V2Record::Recorded { waiting: false, .. }),
                    "baseline row failed to establish its origin"
                );
                self.retain_sync_contribution_v2(&mutation, "baseline")?;
                if state.source_head.is_some() {
                    self.replace_sync_parent_links_v2(&row.row, doc.as_ref())?;
                } else {
                    self.reconcile_sync_row_v2(&row.row, &mut dirty)?;
                }
            }
            let next_page = progress.next_page + 1;
            let last_row = &page.rows.last().expect("validated nonempty page").row;
            let progress = BaselineProgressV2 { next_page, ..progress };
            if progress.complete() {
                let workspace = &state.manifest.workspace;
                ensure!(
                    self.sync_has_origin_v2(workspace)? && self.get(Table::Workspaces, workspace.id())?.is_some(),
                    "baseline must establish its live workspace"
                );
                if state.source_head.is_some() {
                    self.check_baseline_coverage_v2(workspace, &common)?;
                }
            }
            self.mark_sync_dirty(&dirty)?;
            self.conn().execute(
                "update sync_baseline_v2 set next_page = ?1, last_row = ?2 where singleton = 1",
                (next_page, serde_json::to_string(last_row)?),
            )?;
            Ok(progress)
        })
    }

    pub fn activate_baseline_v2(&self, manifest_id: [u8; 32], device: [u8; 32]) -> Result<()> {
        self.activate_baseline_with_coverage_v2(manifest_id, device, |_| true)
    }

    pub fn activate_baseline_with_coverage_v2(
        &self,
        manifest_id: [u8; 32],
        device: [u8; 32],
        shared: impl Fn(&TypedRowId) -> bool,
    ) -> Result<()> {
        let state = self.installed_baseline_v2()?.context("no pinned baseline")?;
        ensure!(state.progress.manifest_id == manifest_id && state.progress.complete(), "baseline is incomplete");
        if self.sync_capture_device_v2()?.is_none() {
            self.check_baseline_source(state.source_head)?;
            if state.source_head.is_some() {
                self.check_baseline_coverage_v2(&state.manifest.workspace, shared)?;
            }
        }
        self.enable_sync_capture_after_baseline_v2(device)
    }

    fn check_baseline_coverage_v2(&self, workspace: &TypedRowId, included: impl Fn(&TypedRowId) -> bool) -> Result<()> {
        for row in self.baseline_workspace_rows_v2(workspace)?.into_iter().filter(included) {
            ensure!(self.sync_has_origin_v2(&row)?, "baseline omitted {} {}", row.table().name(), row.id());
        }
        Ok(())
    }

    /// Associate an authority's scoped source row with the pinned baseline origin.
    /// The sync profile derives the row from this transaction's local snapshot.
    pub fn seed_scoped_source_row_v2(&self, row: &BaselineRowV2) -> Result<RowMutation> {
        let state = self.installed_baseline_v2()?.context("no pinned baseline")?;
        ensure!(state.source_head.is_some(), "only a source can seed existing scoped rows");
        let transaction = TransactionId(state.progress.manifest_id[..16].try_into().expect("SHA-256 prefix"));
        let mutation = row.mutation(&state, transaction)?;
        ensure!(!self.sync_has_origin_v2(&row.row)?, "scoped seed row already has an origin");
        ensure!(
            matches!(self.record_v2_mutation(&mutation, true)?, V2Record::Recorded { waiting: false, .. }),
            "scoped seed row failed to establish its origin"
        );
        self.retain_sync_contribution_v2(&mutation, "baseline")?;
        let local = self.read_untracked(row.row.table(), row.row.id())?;
        self.replace_sync_parent_links_v2(&row.row, local.as_ref())?;
        Ok(mutation)
    }

    /// Adopt the existing copy of a verified imported scope row when its pinned history
    /// arrives. Keep its contribution under the receipt so a later cut can retract it.
    pub fn adopt_scoped_import_v2(
        &self,
        mutation: &RowMutation,
        export: impl Fn(Table, &Operation) -> Option<Operation>,
    ) -> Result<()> {
        if self.sync_has_origin_v2(&mutation.row)? || self.get(mutation.row.table(), mutation.row.id())?.is_none() {
            return Ok(());
        }
        let state = self.installed_baseline_v2()?.context("no pinned baseline")?;
        ensure!(
            state.source_head.is_none()
                && matches!(&mutation.origin, RowOrigin::Imported(origin) if state.manifest.import.as_ref() == Some(origin)),
            "scoped baseline does not match the verified local import"
        );
        let local = self
            .baseline_row_v2(mutation.row.clone(), BaselineOriginV2::Imported, |_| true)?
            .context("missing scoped import row")?;
        let expected =
            local.operations.iter().filter_map(|operation| export(mutation.row.table(), operation)).collect::<Vec<_>>();
        ensure!(expected == mutation.operations, "scoped baseline row differs from the verified local import");
        ensure!(
            matches!(self.record_v2_mutation(mutation, true)?, V2Record::Recorded { waiting: false, .. }),
            "scoped baseline row could not adopt its import origin"
        );
        let doc = self.read_untracked(mutation.row.table(), mutation.row.id())?;
        self.replace_sync_parent_links_v2(&mutation.row, doc.as_ref())
    }

    pub fn queue_scoped_baseline_v2(&self, bytes: &[u8]) -> Result<()> {
        self.conn().execute_batch(
            "create table if not exists sync_scoped_seed_outbox_v2 (
                position integer primary key autoincrement, plan blob not null
            )",
        )?;
        self.conn().execute("insert into sync_scoped_seed_outbox_v2 (plan) values (?1)", [bytes])?;
        Ok(())
    }

    fn check_baseline_source(&self, source_head: Option<i64>) -> Result<()> {
        if let Some(head) = source_head {
            ensure!(self.baseline_legacy_head_v2()? == head, "legacy source changed after the baseline snapshot");
        }
        Ok(())
    }

    fn check_baseline_row_v2(&self, mutation: &RowMutation, doc: Option<&crate::Doc>) -> Result<()> {
        if matches!(mutation.operations.as_slice(), [Operation { change: Change::Delete, .. }]) {
            ensure!(
                doc.is_none() && self.has_legacy_tombstone_v2(&mutation.row)?,
                "baseline tombstone is absent from the source"
            );
            return Ok(());
        }
        let portable = self
            .portable_sync_image(mutation.row.table(), doc.context("live baseline row is absent from the source")?)?;
        check_source_fields(mutation, &portable)
    }
}

fn check_source_fields(mutation: &RowMutation, doc: &crate::Doc) -> Result<()> {
    let fields = sync_fields(mutation.row.table(), doc)?;
    for op in &mutation.operations {
        let Change::Set { field, value } = &op.change else { unreachable!("validated baseline fields") };
        let actual = fields.get(field).context("baseline field is absent from the source")?;
        ensure!(
            serde_json::to_string(actual)? == serde_json::to_string(value)?,
            "baseline field changed on the source"
        );
    }
    Ok(())
}

fn creation_field(field: &Field) -> bool {
    matches!(field, Field::Column(key) if key == "_creationTime")
}

fn baseline_op(change: Change) -> Operation {
    Operation { hlc: Operation::BASELINE_CLOCK, kind: WriteKind::Baseline, change }
}

impl BaselineRowV2 {
    fn mutation(&self, state: &InstalledBaseline, transaction: TransactionId) -> Result<RowMutation> {
        ensure!(
            state.manifest.archive_for_person(&self.row).is_some() == (self.origin == BaselineOriginV2::ImportedPerson),
            "baseline person differs from its signed archive pin"
        );
        let origin = match self.origin {
            BaselineOriginV2::Legacy => RowOrigin::LegacyBaseline { manifest: state.progress.manifest_id },
            BaselineOriginV2::Imported => RowOrigin::Imported(
                state.manifest.import.clone().context("baseline imported row has no pinned import origin")?,
            ),
            BaselineOriginV2::ImportedPerson => RowOrigin::Imported(
                state.manifest.archive_for_person(&self.row).cloned().context("person has no secondary archive pin")?,
            ),
        };
        if self.row.table() == Table::Workspaces {
            ensure!(self.row == state.manifest.workspace, "baseline contains another workspace");
        }
        let mut fields = BTreeSet::new();
        let tombstone = self.operations.len() == 1 && self.operations[0] == baseline_op(Change::Delete);
        for op in &self.operations {
            ensure!(
                op.kind == WriteKind::Baseline && op.hlc == Operation::BASELINE_CLOCK,
                "invalid baseline operation clock"
            );
            if tombstone {
                break;
            }
            let Change::Set { field, value } = &op.change else { anyhow::bail!("invalid live baseline operation") };
            ensure!(fields.insert(field), "duplicate baseline field");
            if matches!(field, Field::Column(key) if key == "workspaceId") {
                ensure!(value.as_str() == Some(state.manifest.workspace.id()), "baseline row names another workspace");
            }
        }
        ensure!(
            tombstone || fields.iter().any(|field| creation_field(field)),
            "live baseline row needs its creation time"
        );
        Ok(RowMutation {
            transaction,
            row: self.row.clone(),
            origin,
            placement: Placement { before: None, after: None },
            operations: self.operations.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::hash::{DefaultHasher, Hash, Hasher};

    use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope};
    use krnl_core::{new_id, Hlc};
    use serde_json::{json, Value};

    use super::*;
    use crate::{temp_db, Doc, Op, Store};

    // The sync host supplies SHA-256. Unit tests need a deterministic content-sensitive seam.
    pub(super) fn test_hash(bytes: &[u8]) -> [u8; 32] {
        let mut digest = [0; 32];
        for (index, chunk) in digest.chunks_exact_mut(8).enumerate() {
            let mut hash = DefaultHasher::new();
            index.hash(&mut hash);
            bytes.hash(&mut hash);
            chunk.copy_from_slice(&hash.finish().to_le_bytes());
        }
        digest
    }

    fn obj(value: Value) -> Doc {
        value.as_object().unwrap().clone()
    }

    fn snapshot(store: &Store, mut rows: Vec<(TypedRowId, BaselineOriginV2)>) -> (i64, Vec<BaselineRowV2>) {
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        store
            .read(|r| {
                let head = r.baseline_legacy_head_v2()?;
                let rows = rows
                    .into_iter()
                    .map(|(row, origin)| Ok(r.baseline_row_v2(row, origin, |_| true)?.unwrap()))
                    .collect::<Result<_>>()?;
                Ok((head, rows))
            })
            .unwrap()
    }

    fn manifest(workspace: TypedRowId, origin: Option<ImportOrigin>, pages: &[BaselinePageV2]) -> BaselineManifestV2 {
        BaselineManifestV2::new(workspace, origin, pages.iter().map(|p| p.digest(test_hash).unwrap()).collect())
    }

    #[test]
    fn legacy_cells_and_tombstones_round_trip_with_stable_identities_and_disjoint_edits() {
        let source = Store::open(&temp_db("seed-origin"), &[3; 32]).unwrap();
        let replica = Store::open(&temp_db("seed-replica"), &[4; 32]).unwrap();
        let row = TypedRowId::new(Table::DatabaseRows, new_id(Table::DatabaseRows)).unwrap();
        let (workspace, deleted) = source
            .write(|w| {
                let workspace =
                    TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, obj(json!({"name":"Shared"})))?)?;
                let deleted = TypedRowId::new(
                    Table::Issues,
                    w.insert(Table::Issues, obj(json!({"workspaceId":workspace.id()})))?,
                )?;
                w.delete(deleted.table(), deleted.id())?;
                // Pre-cell history, including a legacy invalid key. The store still retains its original op.
                let legacy_ops = [
                    ("_creationTime", json!(1.5)),
                    ("workspaceId", json!(workspace.id())),
                    ("values", json!({"left":"legacy","right":null,"bad\0key":1})),
                ]
                .into_iter()
                .enumerate()
                .map(|(i, (field, value))| Op {
                    hlc: Hlc { millis: 4, counter: i as u32, device: 5 }.encode(),
                    table: row.table().number(),
                    id: row.id().into(),
                    field: field.into(),
                    value: Some(value),
                })
                .collect::<Vec<_>>();
                w.apply(&legacy_ops)?;
                Ok((workspace, deleted))
            })
            .unwrap();
        let previous = source.ops_since(0, 100).unwrap();
        assert!(previous.0.iter().any(|op| op.field == "values" && op.value.as_ref().unwrap()["bad\0key"] == 1));

        let (legacy_head, rows) = snapshot(
            &source,
            vec![
                (workspace.clone(), BaselineOriginV2::Legacy),
                (deleted.clone(), BaselineOriginV2::Legacy),
                (row.clone(), BaselineOriginV2::Imported),
            ],
        );
        let page = BaselinePageV2::new(0, rows);
        let import = ImportOrigin { archive_sha256: [7; 32], importer_plan: 3 };
        let manifest = manifest(workspace.clone(), Some(import.clone()), std::slice::from_ref(&page));
        let id = manifest.digest(test_hash).unwrap();

        for (store, target, device) in [
            (&source, BaselineTargetV2::Source { legacy_head }, [3; 32]),
            (&replica, BaselineTargetV2::Replica, [4; 32]),
        ] {
            store
                .write(|w| {
                    w.begin_baseline_v2(id, &manifest, target, test_hash)?;
                    assert!(w.install_baseline_page_v2(id, &page, test_hash)?.complete());
                    w.activate_baseline_v2(id, device)?;
                    assert!(w.sync_outbox_v2(0, 1)?.is_empty());
                    assert_eq!(w.get(row.table(), row.id())?.unwrap()["values"], json!({"left":"legacy","right":null}));
                    assert!(w.get(deleted.table(), deleted.id())?.is_none());
                    let history = w.eligible_operations_v2(&deleted)?;
                    assert_eq!(history.len(), 1);
                    assert_eq!(history[0].operation.change, Change::Delete);
                    Ok(())
                })
                .unwrap();
        }
        let keys = |store: &Store| {
            store
                .read(|r| {
                    let operations = r.eligible_operations_v2(&row)?;
                    for operation in &operations {
                        assert_eq!(operation.origin, RowOrigin::Imported(import.clone()));
                    }
                    Ok(operations.into_iter().map(|entry| entry.identity).collect::<Vec<_>>())
                })
                .unwrap()
        };
        assert_eq!(keys(&source), keys(&replica));
        assert_eq!(source.ops_since(0, 100).unwrap(), previous);
        assert!(replica.ops_since(0, 100).unwrap().0.is_empty());

        source.write(|w| w.patch(row.table(), row.id(), obj(json!({"values":{"left":"peer","right":null}})))).unwrap();
        replica
            .write(|w| w.patch(row.table(), row.id(), obj(json!({"values":{"left":"legacy","right":"local"}}))))
            .unwrap();
        let mutation =
            source.read(|r| Ok(r.sync_outbox_v2(0, 1)?.into_values().next().unwrap().pop().unwrap().mutation)).unwrap();
        assert_eq!(mutation.operations.len(), 1);
        let batch = BatchProvenance {
            scope: Scope { workspace, place: Place::Workspace, feature: Feature::Docs, epoch: 1 },
            author: [3; 32],
            sequence: 1,
            batch_hash: [9; 32],
        };
        replica.write(|w| w.apply_batch_v2(&batch, &[mutation])).unwrap();
        assert_eq!(
            replica.read(|r| r.get(row.table(), row.id())).unwrap().unwrap()["values"],
            json!({"left":"peer","right":"local"}),
        );
    }

    #[test]
    fn signed_pages_resume_after_rollback_and_reject_changed_content_or_plan() {
        let source = Store::open(&temp_db("seed-page-source"), &[3; 32]).unwrap();
        let (workspace, document) = source
            .write(|w| {
                let workspace =
                    TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, obj(json!({"name":"Shared"})))?)?;
                let document = TypedRowId::new(
                    Table::Docs,
                    w.insert(Table::Docs, obj(json!({"workspaceId":workspace.id(),"title":"Verified"})))?,
                )?;
                Ok((workspace, document))
            })
            .unwrap();
        let (_, rows) = snapshot(
            &source,
            vec![(workspace.clone(), BaselineOriginV2::Legacy), (document.clone(), BaselineOriginV2::Imported)],
        );
        let pages: Vec<_> =
            rows.into_iter().enumerate().map(|(i, row)| BaselinePageV2::new(i as u32, vec![row])).collect();
        let origin = ImportOrigin { archive_sha256: [7; 32], importer_plan: 3 };
        let manifest = manifest(workspace, Some(origin.clone()), &pages);
        let id = manifest.digest(test_hash).unwrap();
        let mut incompatible = manifest.clone();
        incompatible.import = Some(ImportOrigin { importer_plan: 4, ..origin });
        let mut unknown_format = pages[0].clone();
        unknown_format.format = 3;
        let unknown_wire = serde_json::to_string(&unknown_format).unwrap();
        assert!(serde_json::from_str::<BaselinePageV2>(&unknown_wire).is_err());
        let mut tampered = pages[0].clone();
        tampered.rows[0].operations[0].change = Change::Delete;
        let path = temp_db("seed-page-resume");
        let key = [4; 32];
        let store = Store::open(&path, &key).unwrap();
        let initial = store
            .write(|w| {
                assert!(w.begin_baseline_v2(id, &incompatible, BaselineTargetV2::Replica, test_hash).is_err());
                let start = w.begin_baseline_v2(id, &manifest, BaselineTargetV2::Replica, test_hash)?;
                assert!(w.activate_baseline_v2(id, [4; 32]).is_err());
                let unknown = w.install_baseline_page_v2(id, &unknown_format, test_hash).unwrap_err();
                assert!(unknown.to_string().contains("unsupported baseline page format 3"));
                assert!(w.install_baseline_page_v2(id, &tampered, test_hash).is_err());
                assert!(w.install_baseline_page_v2(id, &pages[1], test_hash).is_err());
                Ok(start)
            })
            .unwrap();
        assert_eq!(initial.next_page, 0);
        let first = store.write(|w| w.install_baseline_page_v2(id, &pages[0], test_hash)).unwrap();
        assert_eq!(first.next_page, 1);
        let stopped: Result<()> = store.write(|w| {
            assert!(w.install_baseline_page_v2(id, &pages[1], test_hash)?.complete());
            anyhow::bail!("simulated interruption");
        });
        assert!(stopped.is_err());
        drop(store);

        let store = Store::open(&path, &key).unwrap();
        assert_eq!(store.read(|r| r.baseline_progress_v2()).unwrap(), Some(first));
        store
            .write(|w| {
                assert_eq!(w.install_baseline_page_v2(id, &pages[0], test_hash)?, first);
                assert!(w.install_baseline_page_v2(id, &pages[1], test_hash)?.complete());
                w.activate_baseline_v2(id, [4; 32])?;
                Ok(())
            })
            .unwrap();
        assert_eq!(store.read(|r| r.get(document.table(), document.id())).unwrap().unwrap()["title"], "Verified");
    }

    #[test]
    fn late_kept_promotion_preserves_edits_clear_and_deletion_after_retry() {
        let path = temp_db("seed-kept-late");
        let key = [3; 32];
        let a = Store::open(&path, &key).unwrap();
        let b = Store::open(&temp_db("seed-kept-peer"), &[4; 32]).unwrap();
        let workspace = TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap();
        let kept = TypedRowId::new(Table::DatabaseRows, new_id(Table::DatabaseRows)).unwrap();
        let origin = ImportOrigin { archive_sha256: [7; 32], importer_plan: 3 };
        for (store, device) in [(&a, [3; 32]), (&b, [4; 32])] {
            store
                .write(|w| {
                    w.enable_sync_capture_v2(device)?;
                    w.insert_moved_with_origin(
                        kept.table(),
                        kept.id(),
                        12.0,
                        obj(json!({"workspaceId":workspace.id(),"values":{"edit":1,"clear":2,"null":null}})),
                        origin.clone(),
                    )
                })
                .unwrap();
        }
        let late =
            b.read(|r| Ok(r.sync_outbox_v2(0, 1)?.into_values().next().unwrap().pop().unwrap().mutation)).unwrap();
        let batch = BatchProvenance {
            scope: Scope { workspace, place: Place::Workspace, feature: Feature::Docs, epoch: 1 },
            author: [4; 32],
            sequence: 1,
            batch_hash: [8; 32],
        };
        a.write(|w| w.patch(kept.table(), kept.id(), obj(json!({"values":{"edit":5,"null":null}})))).unwrap();
        let aborted: Result<()> = a.write(|w| {
            w.apply_batch_v2(&batch, std::slice::from_ref(&late))?;
            anyhow::bail!("interrupted before receipt commit");
        });
        assert!(aborted.is_err());
        drop(a);
        let a = Store::open(&path, &key).unwrap();
        a.write(|w| {
            assert!(w.apply_receipt_v2(&batch.batch_hash)?.is_none());
            w.apply_batch_v2(&batch, std::slice::from_ref(&late))?;
            assert_eq!(w.get(kept.table(), kept.id())?.unwrap()["values"], json!({"edit":5,"null":null}));
            w.delete(kept.table(), kept.id())?;
            let resealed = BatchProvenance { sequence: 2, batch_hash: [9; 32], ..batch };
            w.apply_batch_v2(&resealed, &[late])?;
            assert!(w.get(kept.table(), kept.id())?.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_pinned_baseline_fences_source_and_replica_writes_and_a_stale_source_can_restart() {
        let source = Store::open(&temp_db("seed-source-change"), &[3; 32]).unwrap();
        let replica = Store::open(&temp_db("seed-replica-fence"), &[4; 32]).unwrap();
        let workspace = source
            .write(|w| TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, obj(json!({"name":"Initial"})))?))
            .unwrap();
        let (legacy_head, rows) = snapshot(&source, vec![(workspace.clone(), BaselineOriginV2::Legacy)]);
        let page = BaselinePageV2::new(0, rows);
        let pin = manifest(workspace.clone(), None, std::slice::from_ref(&page));
        let id = pin.digest(test_hash).unwrap();
        let batch = BatchProvenance {
            scope: Scope {
                workspace: workspace.clone(),
                place: Place::Workspace,
                feature: Feature::Workspace,
                epoch: 1,
            },
            author: [7; 32],
            sequence: 1,
            batch_hash: [8; 32],
        };
        let received = [RowMutation {
            transaction: TransactionId([9; 16]),
            row: workspace.clone(),
            origin: RowOrigin::LegacyBaseline { manifest: id },
            placement: Placement { before: None, after: None },
            operations: vec![Operation {
                hlc: Hlc { millis: 1, counter: 0, device: 7 },
                kind: WriteKind::User,
                change: Change::Set { field: Field::Column("name".into()), value: json!("Received") },
            }],
        }];
        for (store, target) in
            [(&source, BaselineTargetV2::Source { legacy_head }), (&replica, BaselineTargetV2::Replica)]
        {
            store.write(|w| w.begin_baseline_v2(id, &pin, target, test_hash)).unwrap();
            let error = store.write(|w| w.apply_batch_v2(&batch, &received)).unwrap_err();
            assert!(error.to_string().contains("wait for baseline activation"));
            store.write(|w| w.install_baseline_page_v2(id, &page, test_hash)).unwrap();
            let error = store
                .write(|w| w.patch(workspace.table(), workspace.id(), obj(json!({"name":"Blocked"}))))
                .unwrap_err();
            assert!(error.to_string().contains("wait for baseline activation"));
            assert!(store.write(|w| w.enable_sync_capture_v2([3; 32])).is_err());
        }
        let error = source.write(|w| w.apply_batch_v2(&batch, &received)).unwrap_err();
        assert!(error.to_string().contains("wait for baseline activation"));
        replica
            .write(|w| {
                w.apply_batch_v2(&batch, &received)?;
                assert_eq!(w.get(workspace.table(), workspace.id())?.unwrap()["name"], "Received");
                assert!(w.sync_capture_device_v2()?.is_none());
                w.activate_baseline_v2(id, [4; 32])?;
                w.patch(workspace.table(), workspace.id(), obj(json!({"name":"Captured"})))?;
                assert_eq!(w.sync_outbox_v2(0, 10)?.len(), 1);
                Ok(())
            })
            .unwrap();

        // Simulate a legacy build that wrote after pinning, before the fence existed.
        source
            .write(|w| {
                w.conn().execute(
                    "update workspaces set doc = json_set(doc, '$.name', 'Changed') where id = ?1",
                    [workspace.id()],
                )?;
                w.log(&w.tick(), workspace.table(), workspace.id(), "name", Some(&json!("Changed")))
            })
            .unwrap();
        assert!(source
            .write(|w| w.activate_baseline_v2(id, [3; 32]))
            .unwrap_err()
            .to_string()
            .contains("legacy source changed"));
        let (new_head, rows) = snapshot(&source, vec![(workspace.clone(), BaselineOriginV2::Legacy)]);
        let page = BaselinePageV2::new(0, rows);
        let new_pin = manifest(workspace.clone(), None, std::slice::from_ref(&page));
        let new_id = new_pin.digest(test_hash).unwrap();
        assert_ne!(id, new_id);
        source
            .write(|w| {
                let start = w.begin_baseline_v2(
                    new_id,
                    &new_pin,
                    BaselineTargetV2::Source { legacy_head: new_head },
                    test_hash,
                )?;
                assert_eq!(start.next_page, 0);
                w.install_baseline_page_v2(new_id, &page, test_hash)?;
                w.activate_baseline_v2(new_id, [3; 32])?;
                assert!(w
                    .eligible_operations_v2(&workspace)?
                    .iter()
                    .all(|op| op.origin == RowOrigin::LegacyBaseline { manifest: new_id }));
                assert_eq!(w.get(workspace.table(), workspace.id())?.unwrap()["name"], "Changed");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn database_baseline_seeds_input_cells_and_refuses_cached_source_fields() {
        let source = Store::open(&temp_db("seed-computed"), &[5; 32]).unwrap();
        let (workspace, database, row, edge) = source
            .write(|w| {
                let insert = |table, fields| TypedRowId::new(table, w.insert(table, fields)?);
                let workspace = insert(Table::Workspaces, obj(json!({"name":"Shared"})))?;
                let database = insert(Table::Databases, obj(json!({
                    "workspaceId":workspace.id(),
                    "properties":[{"id":"title","type":"title"},{"id":"calculated","type":"formula"}],
                    "storedComputed":["calculated"], "computedLeases":[], "computedRelations":[], "timeRefreshAt":100
                })))?;
                let row = insert(Table::DatabaseRows, obj(json!({
                    "workspaceId":workspace.id(), "databaseId":database.id(),
                    "values":{"title":null,"calculated":10}, "computedErrors":{"calculated":"ignored"}
                })))?;
                let edge = insert(Table::DatabaseRelationEdges, obj(json!({
                    "workspaceId":workspace.id(), "sourceId":row.id(), "propertyId":"relation", "targetId":row.id()
                })))?;
                Ok((workspace, database, row, edge))
            })
            .unwrap();
        let (head, rows) = source
            .read(|r| {
                assert!(r.baseline_row_v2(edge.clone(), BaselineOriginV2::Legacy, |_| true).is_err());
                assert!(!r.baseline_workspace_rows_v2(&workspace)?.contains(&edge));
                let rows = [workspace.clone(), database.clone(), row.clone()]
                    .into_iter()
                    .map(|row| Ok(r.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                    .collect::<Result<Vec<_>>>()?;
                assert!(rows[2]
                    .operations
                    .iter()
                    .any(|op| op.change == Change::Set { field: Field::Cell("title".into()), value: Value::Null }));
                let fields = rows.iter().flat_map(|row| &row.operations);
                for op in fields {
                    let Change::Set { field, .. } = &op.change else { panic!("expected live row") };
                    assert!(!matches!(field, Field::Cell(id) if id == "calculated"));
                    assert!(!matches!(field, Field::Column(key) if [
                        "storedComputed", "computedLeases", "computedRelations", "timeRefreshAt", "computedErrors"
                    ].contains(&key.as_str())));
                }
                Ok((r.baseline_legacy_head_v2()?, rows))
            })
            .unwrap();
        let target = BaselineTargetV2::Source { legacy_head: head };
        let mut forged = rows.clone();
        forged[2]
            .operations
            .push(baseline_op(Change::Set { field: Field::Cell("calculated".into()), value: json!(10) }));
        let page = BaselinePageV2::new(0, forged);
        let pin = manifest(workspace.clone(), None, std::slice::from_ref(&page));
        let id = pin.digest(test_hash).unwrap();
        let error = source
            .write(|w| {
                w.begin_baseline_v2(id, &pin, target, test_hash)?;
                w.install_baseline_page_v2(id, &page, test_hash)
            })
            .unwrap_err();
        assert!(error.to_string().contains("baseline field is absent from the source"));
        let page = BaselinePageV2::new(0, rows);
        let pin = manifest(workspace, None, std::slice::from_ref(&page));
        let id = pin.digest(test_hash).unwrap();
        source
            .write(|w| {
                w.begin_baseline_v2(id, &pin, target, test_hash)?;
                w.install_baseline_page_v2(id, &page, test_hash)?;
                w.activate_baseline_v2(id, [1; 32])?;
                assert_eq!(w.get(Table::DatabaseRows, row.id())?.unwrap()["values"]["calculated"], 10);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn baseline_inventory_covers_live_and_deleted_rows_and_preserves_empty_database_containers() {
        let source = Store::open(&temp_db("seed-source-coverage"), &[3; 32]).unwrap();
        let replica = Store::open(&temp_db("seed-replica-coverage"), &[4; 32]).unwrap();
        let (workspace, omitted, gone, absent, empty) = source
            .write(|w| {
                let workspace =
                    TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, obj(json!({"name":"Shared"})))?)?;
                let insert = |table, fields| TypedRowId::new(table, w.insert(table, fields)?);
                let omitted = insert(Table::Issues, obj(json!({"workspaceId":workspace.id()})))?;
                let gone = insert(Table::Issues, obj(json!({"workspaceId":workspace.id()})))?;
                let foreign = insert(Table::Workspaces, obj(json!({"name":"Local workspace"})))?;
                let foreign_issue = insert(Table::Issues, obj(json!({"workspaceId":foreign.id()})))?;
                w.delete(foreign_issue.table(), foreign_issue.id())?;
                w.delete(gone.table(), gone.id())?;
                let absent = insert(Table::DatabaseRows, obj(json!({"workspaceId":workspace.id()})))?;
                let empty = insert(Table::DatabaseRows, obj(json!({"workspaceId":workspace.id(), "values":{}})))?;
                Ok((workspace, omitted, gone, absent, empty))
            })
            .unwrap();
        let (head, rows) = source
            .read(|r| {
                let rows = r.baseline_workspace_rows_v2(&workspace)?;
                assert_eq!(
                    rows,
                    BTreeSet::from([workspace.clone(), omitted.clone(), gone.clone(), absent.clone(), empty.clone()])
                );
                let source = rows
                    .into_iter()
                    .map(|row| Ok(r.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                    .collect::<Result<Vec<_>>>()?;
                Ok((r.baseline_legacy_head_v2()?, source))
            })
            .unwrap();
        let page = BaselinePageV2::new(0, rows.clone());
        for missing in [&omitted, &gone] {
            let incomplete = BaselinePageV2::new(0, rows.iter().filter(|row| &row.row != missing).cloned().collect());
            let pin = manifest(workspace.clone(), None, std::slice::from_ref(&incomplete));
            let digest = pin.digest(test_hash).unwrap();
            source
                .write(|w| {
                    w.begin_baseline_v2(digest, &pin, BaselineTargetV2::Source { legacy_head: head }, test_hash)?;
                    assert!(w
                        .install_baseline_page_v2(digest, &incomplete, test_hash)
                        .unwrap_err()
                        .to_string()
                        .contains(missing.id()));
                    assert!(w.activate_baseline_v2(digest, [3; 32]).is_err());
                    Ok(())
                })
                .unwrap();
        }
        let pin = manifest(workspace.clone(), None, std::slice::from_ref(&page));
        let digest = pin.digest(test_hash).unwrap();
        for (store, target) in
            [(&source, BaselineTargetV2::Source { legacy_head: head }), (&replica, BaselineTargetV2::Replica)]
        {
            store
                .write(|w| {
                    w.begin_baseline_v2(digest, &pin, target, test_hash)?;
                    w.install_baseline_page_v2(digest, &page, test_hash)?;
                    w.activate_baseline_v2(digest, [3; 32])
                })
                .unwrap();
        }
        for row in [&absent, &empty] {
            let read = |store: &Store| store.read(|r| r.get(row.table(), row.id())).unwrap().unwrap();
            assert_eq!(read(&source), read(&replica));
            assert_eq!(read(&replica).get("values"), (row == &empty).then_some(&json!({})));
        }
    }
}
