//! Immutable archive provenance and the second-pass inventory check for native imports.

use std::collections::{HashMap, HashSet};

use anyhow::{ensure, Result};
use krnl_core::managed_refs::{parse_url, ArchiveTarget, Inventory};
use krnl_core::sync_types::{ImportOrigin, TypedRowId};
use krnl_core::Table;
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Read, Write};
use serde_json::Value;

/// Increment when the importer's baseline classification or normalization changes.
pub const IMPORTER_PLAN: u32 = 1;

/// A profile imported before provenance was recorded answers None.
pub fn workspace_origin(r: &Read, workspace_id: &str) -> Result<Option<ImportOrigin>> {
    if !has_provenance(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .query_row("select digest, plan from sync_import_archives_v2 where workspace = ?1", [workspace_id], read_origin)
        .optional()?)
}

/// Use this provenance when selecting a row for the signed baseline. Existing people
/// reused from another workspace do not acquire a second creation origin.
pub fn row_origin(r: &Read, row: &TypedRowId) -> Result<Option<ImportOrigin>> {
    if !has_provenance(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .query_row(
            "select a.digest, a.plan from sync_import_rows_v2 i
             join sync_import_archives_v2 a on a.workspace = i.workspace
             where i.tbl = ?1 and i.id = ?2",
            (row.table().name(), row.id()),
            read_origin,
        )
        .optional()?)
}

/// Called after comparing the signed control record to the profile's selected archive.
pub fn require_matching_origin(local: Option<&ImportOrigin>, signed: Option<&ImportOrigin>) -> Result<()> {
    ensure!(local == signed, "workspace import archive or importer plan does not match");
    Ok(())
}

fn has_provenance(r: &Read) -> Result<bool> {
    Ok(r.conn().query_row(
        "select exists(select 1 from sqlite_schema where type = 'table' and name = 'sync_import_archives_v2')",
        [],
        |row| row.get(0),
    )?)
}

fn read_origin(row: &krnl_store::rusqlite::Row<'_>) -> krnl_store::rusqlite::Result<ImportOrigin> {
    Ok(ImportOrigin { archive_sha256: row.get(0)?, importer_plan: row.get(1)? })
}

pub(super) fn record_archive(w: &Write, workspace: &str, origin: &ImportOrigin) -> Result<()> {
    // These tables appear with the first verified import and commit with its app rows.
    w.conn().execute_batch(
        "create table if not exists sync_import_archives_v2 (
             workspace text primary key, digest blob not null check(length(digest) = 32), plan integer not null
         ) without rowid;
         create table if not exists sync_import_rows_v2 (
             tbl text not null, id text not null, workspace text not null, kept integer not null,
             original text, primary key (tbl, id)
         ) without rowid;",
    )?;
    w.conn().execute(
        "insert into sync_import_archives_v2 values (?1, ?2, ?3)",
        params![workspace, origin.archive_sha256.as_slice(), origin.importer_plan],
    )?;
    Ok(())
}

pub(super) fn record_row(
    w: &Write,
    workspace: &str,
    table: &str,
    id: &str,
    kept: bool,
    original: Option<String>,
) -> Result<()> {
    w.conn().execute(
        "insert into sync_import_rows_v2 values (?1, ?2, ?3, ?4, ?5)",
        params![table, id, workspace, kept, original],
    )?;
    Ok(())
}

pub(super) fn managed_payload(table: &str) -> bool {
    matches!(table, "docs" | "docRevisions" | "prosemirrorSync/snapshots" | "prosemirrorSync/deltas")
}

pub(super) fn inventory<'a>(
    workspace: &'a str,
    ids: &HashMap<String, String>,
    files: &HashSet<String>,
) -> HashMap<String, ArchiveTarget<'a>> {
    ids.iter()
        .filter_map(|(id, name)| {
            let (table, available) = match name.as_str() {
                "docs" => (Table::Docs, true),
                "_storage" => (Table::Storage, files.contains(id)),
                _ => return None,
            };
            Some((id.clone(), ArchiveTarget { table, workspace, available }))
        })
        .collect()
}

pub(super) fn rewrite(table: &str, fields: &mut Doc, inventory: &Inventory) -> Result<()> {
    if let Some(blocks) = fields.get_mut("blocks") {
        *blocks = inventory.rewrite_blocks(blocks)?;
    }
    for field in ["supersededBy", "archivedWith", "parentId"] {
        if let Some(id) = fields.get(field).and_then(Value::as_str) {
            inventory.require(id, Table::Docs)?;
        }
    }
    if let Some(Value::String(url)) = fields.get_mut("sourceUrl") {
        rewrite_url(url, inventory)?;
    }
    if let Some(Value::String(markdown)) = fields.get_mut("markdown") {
        *markdown = rewrite_markdown(markdown, inventory)?;
    }
    if table == "prosemirrorSync/snapshots" {
        if let Some(Value::String(content)) = fields.get_mut("content") {
            rewrite_editor(content, inventory)?;
        }
    }
    if table == "prosemirrorSync/deltas" {
        if let Some(Value::Array(steps)) = fields.get_mut("steps") {
            for step in steps {
                if let Value::String(content) = step {
                    rewrite_editor(content, inventory)?;
                }
            }
        }
    }
    Ok(())
}

fn rewrite_editor(content: &mut String, inventory: &Inventory) -> Result<()> {
    // Legacy archives could retain an opaque editor payload. Such a value cannot
    // be materialized as editor JSON. Keep it available for offline recovery.
    let Ok(parsed) = serde_json::from_str(content.as_str()) else { return Ok(()) };
    let checked = inventory.rewrite_blocks(&parsed)?;
    if checked != parsed {
        *content = checked.to_string();
    }
    Ok(())
}

fn rewrite_url(url: &mut String, inventory: &Inventory) -> Result<()> {
    if parse_url(url)?.is_some() {
        let block = serde_json::json!({"type": "link", "href": url});
        let checked = inventory.rewrite_blocks(&block)?;
        *url = checked["href"].as_str().expect("link href").to_owned();
    }
    Ok(())
}

/// Rewrite exported inline destinations and autolinks, leaving ordinary text intact.
fn rewrite_markdown(text: &str, inventory: &Inventory) -> Result<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((start, marker)) = rest.match_indices(['<', ']']).next() {
        let after = &rest[start + 1..];
        let (prefix, target, stop) = match marker {
            "<" => ("<", after, '>'),
            _ if after.starts_with("(<") => ("](<", &after[2..], '>'),
            _ if after.starts_with('(') => ("](", &after[1..], ')'),
            _ => {
                out.push_str(&rest[..start + 1]);
                rest = after;
                continue;
            }
        };
        let end = target.find(|c: char| c == stop || c.is_ascii_whitespace()).unwrap_or(target.len());
        let mut url = target[..end].to_owned();
        if !url.is_empty() {
            rewrite_url(&mut url, inventory)?;
        }
        out.push_str(&rest[..start]);
        out.push_str(prefix);
        out.push_str(&url);
        rest = &target[end..];
    }
    out.push_str(rest);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use krnl_core::new_id;
    use krnl_core::sync_types::{Change, Field, Operation, RowOrigin, WriteKind};
    use krnl_store::Store;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;

    #[test]
    fn full_digest_and_plan_define_the_origin_instead_of_legacy_clock_suffix() {
        let mut origin = ImportOrigin { archive_sha256: [0; 32], importer_plan: IMPORTER_PLAN };
        let mut other = origin.clone();
        let row = TypedRowId::new(Table::DatabaseRows, new_id(Table::DatabaseRows)).unwrap();
        let operation = Operation {
            hlc: Operation::BASELINE_CLOCK,
            kind: WriteKind::Baseline,
            change: Change::Set { field: Field::Cell("cell".into()), value: json!(null) },
        };
        require_matching_origin(Some(&origin), Some(&other)).unwrap();
        assert_eq!(
            operation.id(&RowOrigin::Imported(origin.clone()), &row),
            operation.id(&RowOrigin::Imported(other.clone()), &row)
        );
        other.importer_plan += 1;
        assert!(require_matching_origin(Some(&origin), Some(&other)).is_err());
        origin.archive_sha256[31] = 1;
        other.importer_plan = IMPORTER_PLAN;
        assert_eq!(origin.archive_sha256[..8], other.archive_sha256[..8]);
        assert_ne!(operation.id(&RowOrigin::Imported(origin), &row), operation.id(&RowOrigin::Imported(other), &row));
    }

    #[test]
    fn archive_validation_and_provenance_commit_with_live_and_kept_rows() {
        let dir = std::env::temp_dir().join(new_id(Table::Workspaces));
        std::fs::create_dir(&dir).unwrap();
        let workspace = new_id(Table::Workspaces);
        let user = new_id(Table::Users);
        let member = new_id(Table::Members);
        let page = new_id(Table::Docs);
        let file = new_id(Table::Storage);
        let snapshot = krnl_core::id::new_id_numbered(30011);
        let build = |href: String| {
            let row = |table, id: &str, doc| json!({"kind":"row","table":table,"id":id,"creationTime":1750000000000.0,"doc":doc});
            let data = [
                json!({"kind":"header","format":"krnl-os-workspace","version":1,"exportedAt":"2025-06-15T00:00:00.000Z",
                    "workspace":{"id":workspace,"name":"Docs"},
                    "tables":["workspaces","users","members","docs","prosemirrorSync/snapshots"]}),
                row("workspaces", &workspace, json!({"name":"Docs","color":"blue","createdBy":user})),
                row("users", &user, json!({"name":"Owner","email":"owner@example.test"})),
                row(
                    "members",
                    &member,
                    json!({"workspaceId":workspace,"userId":user,"role":"owner","kind":"human","name":"Owner"}),
                ),
                row(
                    "docs",
                    &page,
                    json!({"workspaceId":workspace,"title":"Page","markdown":format!("[file]({href})"),
                    "createdBy":member,"updatedBy":member,"updatedAt":0,"archived":false,
                    "blocks":[{"id":"media","type":"image","props":{"storageId":file,"url":href}}]}),
                ),
                row(
                    "prosemirrorSync/snapshots",
                    &snapshot,
                    json!({"id":page,"version":1,
                    "content":json!({"type":"doc","content":[{"type":"image","attrs":{"url":href}}]}).to_string()}),
                ),
                json!({"kind":"footer","rows":{"workspaces":1,"users":1,"members":1,"docs":1,"prosemirrorSync/snapshots":1},
                    "files":0,"bytes":0,"missingFiles":[file]}),
            ];
            let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            for line in data {
                writeln!(gzip, "{line}").unwrap();
            }
            gzip.finish().unwrap()
        };
        let archive = dir.join("archive.gz");
        let a = Store::open(&dir.join("a.db"), &[23; 32]).unwrap();
        std::fs::write(&archive, build(format!("/w/old/DoCs/{}", new_id(Table::Docs)))).unwrap();
        assert!(crate::import(&a, &archive, "owner@example.test").is_err());
        assert!(a.ops_since(0, 100).unwrap().0.is_empty());
        assert!(a.read(|r| workspace_origin(r, &workspace)).unwrap().is_none());
        assert!(a.read(|r| Ok(r.get(Table::Docs, &page)?.is_none())).unwrap());

        let bytes = build(format!("/api/%2e/storage/blob?%73torageId={file}"));
        std::fs::write(&archive, &bytes).unwrap();
        let b = Store::open(&dir.join("b.db"), &[24; 32]).unwrap();
        b.write(|w| w.insert_moved(Table::Storage, &file, 1.0, Doc::new())).unwrap();
        let expected = ImportOrigin { archive_sha256: Sha256::digest(bytes).into(), importer_plan: IMPORTER_PLAN };
        for store in [&a, &b] {
            crate::import(store, &archive, "owner@example.test").unwrap();
            store.read(|r| {
                assert_eq!(workspace_origin(r, &workspace)?, Some(expected.clone()));
                assert_eq!(row_origin(r, &TypedRowId::new(Table::Docs, page.clone())?)?, Some(expected.clone()));
                let live = r.get(Table::Docs, &page)?.unwrap();
                assert_eq!(live["markdown"], "[file](#attachment-unavailable)");
                assert_eq!(live["blocks"][0]["props"], json!({"url":"#attachment-unavailable"}));
                let (doc, original): (String, String) = r.conn().query_row(
                    "select k.doc, i.original from importedRows k join sync_import_rows_v2 i on i.id = k.id where k.id = ?1",
                    [&snapshot], |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert!(doc.contains("#attachment-unavailable"));
                assert!(original.contains(&file));
                Ok(())
            }).unwrap();
        }
        drop((a, b));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
