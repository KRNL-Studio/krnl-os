//! Attribute only rows witnessed in the selected legacy import. No application rows are rewritten.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId};
use krnl_core::Table;
use krnl_store::import_provenance::{record_archive, record_row, row_origin, workspace_origin};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    archive::Archive,
    files::{checksum, FileProofs, FileWitness},
    Refusal,
};

use super::LEGACY_IMPORTER_PLAN;

pub(super) fn repair(w: &Write<'_>, workspace: &TypedRowId, archive: &mut Archive) -> Result<Value> {
    ensure!(
        w.sync_capture_device_v2()?.is_none() && w.baseline_progress_v2()?.is_none(),
        Refusal::new("profile_conflict", "Repair the original import before this profile enrolls in device sync.")
    );
    let namespace = archive.namespace.clone();
    let digest = archive.digest;
    let mut inventory = Inventory::default();
    let previous = workspace_origin(w, workspace.id())?;
    archive.read(|line| {
        let kind = text(&line, "kind")?;
        ensure!(!inventory.footer, "archive has data after its footer");
        if kind != "bytes" {
            inventory.files.finish_file()?;
        }
        if !inventory.header {
            ensure!(
                kind == "header" && line["format"] == "krnl-os-workspace" && line["version"] == 1,
                "invalid workspace export header"
            );
            ensure!(
                line["workspace"]["id"] == workspace.id(),
                Refusal::new(
                    "import_archive_wrong_workspace",
                    "This export is for another workspace. Select the original export for this workspace."
                )
            );
            if let Some(previous) = &previous {
                ensure!(previous.archive_sha256 == digest, Refusal::mismatch());
            } else {
                let root = creation(w, Table::Workspaces, workspace.id())?.ok_or_else(Refusal::mismatch)?;
                ensure!(namespace_of(&root.0) == Some(&namespace), Refusal::mismatch());
                record_archive(
                    w,
                    workspace.id(),
                    &ImportOrigin { archive_sha256: digest, importer_plan: LEGACY_IMPORTER_PLAN },
                )?;
            }
            inventory.header = true;
            return Ok(());
        }
        match kind {
            "row" => inventory.row(w, workspace, &namespace, &line, previous.is_some()),
            "file" => inventory.files.begin(&line),
            "bytes" => inventory.files.bytes(&line),
            "footer" => inventory.finish(&line),
            _ => anyhow::bail!("invalid workspace export record"),
        }
    })?;
    ensure!(inventory.footer && inventory.ids.contains(workspace.id()), "workspace export is incomplete");
    if previous.is_none() {
        inventory.check_creations(w, &namespace)?;
        for id in inventory.files.verified()? {
            record_row(w, workspace.id(), Table::Storage.name(), id, false, None)?;
            inventory.verified += 1;
        }
    }
    Ok(json!({
        "state":"verified", "workspaceId":workspace.id(), "verifiedRows":inventory.verified, "nativeRows":inventory.native,
        "alreadyVerified":previous.is_some()
    }))
}

#[derive(Default)]
struct Inventory {
    header: bool,
    footer: bool,
    ids: BTreeSet<String>,
    counts: BTreeMap<String, u64>,
    verified: u64,
    native: u64,
    files: FileProofs,
}

impl Inventory {
    fn row(
        &mut self,
        w: &Write<'_>,
        workspace: &TypedRowId,
        namespace: &str,
        line: &Value,
        already_verified: bool,
    ) -> Result<()> {
        let table = text(line, "table")?;
        let id = text(line, "id")?;
        ensure!(self.ids.insert(id.into()), "duplicate archive row");
        *self.counts.entry(table.into()).or_default() += 1;
        if already_verified {
            return Ok(());
        }
        let created = line["creationTime"].as_f64().context("missing archive row creation time")?;
        let doc = line["doc"].as_object().context("missing archive row fields")?;
        match attributable(w, workspace.id(), namespace, table, id, created, doc)? {
            Attribution::Native => self.native += 1,
            Attribution::File(local) => self.files.expect(id, local),
            evidence @ (Attribution::Kept | Attribution::Live) => {
                record_row(w, workspace.id(), table, id, matches!(evidence, Attribution::Kept), None)?;
                self.verified += 1;
            }
        }
        Ok(())
    }

    fn finish(&mut self, line: &Value) -> Result<()> {
        let expected = line["rows"].as_object().context("missing archive row counts")?;
        for (table, count) in expected {
            ensure!(count.as_u64() == Some(*self.counts.get(table).unwrap_or(&0)), "archive row count differs");
        }
        ensure!(self.counts.keys().all(|table| expected.contains_key(table)), "archive row count missing");
        self.footer = true;
        Ok(())
    }

    fn check_creations(&self, r: &Read<'_>, namespace: &str) -> Result<()> {
        let mut stmt =
            r.conn().prepare_cached("select tbl,id from ops where field='_creationTime' and substr(hlc,-16)=?1")?;
        let mut rows = stmt.query([namespace])?;
        while let Some(row) = rows.next()? {
            let table = Table::from_number(row.get(0)?).context("unknown legacy row table")?;
            let id: String = row.get(1)?;
            ensure!(self.ids.contains(&id), Refusal::row(table.name(), &id));
        }
        Ok(())
    }
}

fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value[field].as_str().with_context(|| format!("missing archive {field}"))
}

fn namespace_of(hlc: &str) -> Option<&str> {
    hlc.rsplit_once('-').map(|(_, namespace)| namespace)
}

fn creation(r: &Read<'_>, table: Table, id: &str) -> Result<Option<(String, f64)>> {
    Ok(r.conn().query_row(
        "select hlc,cast(value as real) from ops where id=?1 and tbl=?2 and field='_creationTime' order by hlc limit 1",
        (id, table.number()),
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?)
}

enum Attribution {
    Native,
    Kept,
    Live,
    File(FileWitness),
}

fn attributable(
    r: &Read<'_>,
    workspace: &str,
    namespace: &str,
    name: &str,
    id: &str,
    created: f64,
    doc: &Doc,
) -> Result<Attribution> {
    let kept: Option<(f64, String)> = r
        .conn()
        .query_row(
            "select created,doc from importedRows where id=?1 and tbl=?2 and workspaceId=?3",
            (id, name, workspace),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((time, saved)) = kept {
        ensure!(time == created && serde_json::from_str::<Doc>(&saved)? == *doc, Refusal::row(name, id));
        return Ok(Attribution::Kept);
    }
    if matches!(name, "prosemirrorSync/snapshots" | "prosemirrorSync/deltas" | "databaseRelationEdges") {
        // Promotion replaces these raw records with locally produced projections.
        return Ok(Attribution::Native);
    }
    let table = Table::ALL.into_iter().find(|table| table.name() == name).ok_or_else(|| Refusal::row(name, id))?;
    let row = TypedRowId::new(table, id.into()).map_err(|_| Refusal::row(name, id))?;
    let anchor = creation(r, table, id)?;
    if let Some((hlc, time)) = &anchor {
        if namespace_of(hlc) == Some(namespace) {
            ensure!(*time == created, Refusal::row(name, id));
            let changed: bool = r.conn().query_row(
                "select exists(select 1 from ops where id=?1 and tbl=?2 and hlc>?3 and substr(hlc,-16)<>?4)",
                (id, table.number(), hlc, namespace),
                |row| row.get(0),
            )?;
            return Ok(if changed { Attribution::Native } else { Attribution::Live });
        }
    }
    if table == Table::Users && row_origin(r, &row)?.is_some() {
        // A reused person keeps the earlier archive's origin.
        return Ok(Attribution::Native);
    }
    let saved = r.get(table, id)?.ok_or_else(|| Refusal::row(name, id))?;
    ensure!(saved.get("_creationTime").and_then(Value::as_f64) == Some(created), Refusal::row(name, id));
    match table {
        Table::Storage => promoted_storage(r, id, doc),
        Table::BoardMedia | Table::DocMedia | Table::IssueMedia => {
            Ok(if doc.iter().all(|(field, value)| saved.get(field) == Some(value)) {
                Attribution::Live
            } else {
                Attribution::Native
            })
        }
        _ => Err(Refusal::row(name, id).into()),
    }
}

fn promoted_storage(r: &Read<'_>, id: &str, doc: &Doc) -> Result<Attribution> {
    let metadata = crate::storage::get_metadata(r, id)?.ok_or_else(|| Refusal::attachment(id))?;
    let size = metadata.size;
    if let Some(original) = doc.get("size").filter(|value| !value.is_null()) {
        ensure!(original.as_u64() == Some(size), Refusal::attachment(id));
    }
    let mut actual = Sha256::new();
    const CHUNK: usize = 64 * 1024;
    for offset in (0..size).step_by(CHUNK) {
        let bytes = crate::storage::read_sync_blob_part(r, id, offset, CHUNK).map_err(|_| Refusal::attachment(id))?;
        actual.update(bytes);
    }
    let digest = actual.finalize().into();
    let Some(original) = doc.get("sha256").filter(|value| !value.is_null() && value.as_str() != Some("")) else {
        return Ok(Attribution::File(FileWitness { size, digest }));
    };
    let original = original.as_str().ok_or_else(|| Refusal::attachment(id))?;
    ensure!(checksum(original, id)? == digest, Refusal::attachment(id));
    Ok(Attribution::Live)
}
