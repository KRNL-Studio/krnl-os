//! Immutable archive provenance and the second-pass inventory check for native imports.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use anyhow::{ensure, Result};
use krnl_core::managed_refs::{parse_url, ArchiveTarget, Inventory, ManagedUrl, ReferenceError};
use krnl_core::sync_types::{ImportOrigin, TypedRowId};
use krnl_core::Table;
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Read, Write};
use serde_json::Value;

/// Increment when the importer's baseline classification or normalization changes.
/// 5: a row dated after its export moves in just after the export's time (lib.rs `land_future`).
pub const IMPORTER_PLAN: u32 = 5;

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

/// The archive's own inventory, and what to do with a link to a page it does not hold.
pub(super) struct Links<'a> {
    pub inventory: Inventory<'a>,
    /// Set for the operator's move into a fresh database, and counts the links left as they were.
    /// Such a link was already dead in the source: its page was deleted, or somebody typed the
    /// address. It can name no other workspace's page, as there is no other workspace. Without it,
    /// one dead link in one page would keep a whole saved workspace from coming back.
    pub dead: Option<Cell<u64>>,
}

impl Links<'_> {
    /// Whether an address is one of the archive's own, to be checked against its inventory.
    fn checked(&self, url: &str) -> bool {
        if !managed_destination(url) {
            return false;
        }
        let Some(dead) = &self.dead else { return true };
        let missing = match parse_url(url.trim()) {
            Ok(Some(ManagedUrl::Document { id, .. })) => {
                self.inventory.targets.get(id.as_ref()).is_none_or(|target| target.table != Table::Docs)
            }
            Err(ReferenceError::InvalidUrl) => true,
            _ => false,
        };
        if missing {
            dead.set(dead.get() + 1);
        }
        !missing
    }
}

pub(super) fn rewrite(table: &str, fields: &mut Doc, links: &Links) -> Result<()> {
    if let Some(blocks) = fields.get_mut("blocks") {
        *blocks = links.inventory.rewrite_blocks_where(blocks, |url| links.checked(url))?;
    }
    if let Some(id) = fields.get("parentId").and_then(Value::as_str) {
        links.inventory.require(id, Table::Docs)?;
    }
    if let Some(Value::String(url)) = fields.get_mut("sourceUrl") {
        rewrite_url(url, links)?;
    }
    if let Some(Value::String(markdown)) = fields.get_mut("markdown") {
        *markdown = rewrite_markdown(markdown, links)?;
    }
    if table == "prosemirrorSync/snapshots" {
        if let Some(Value::String(content)) = fields.get_mut("content") {
            rewrite_editor(content, links)?;
        }
    }
    if table == "prosemirrorSync/deltas" {
        if let Some(Value::Array(steps)) = fields.get_mut("steps") {
            for step in steps {
                if let Value::String(content) = step {
                    rewrite_editor(content, links)?;
                }
            }
        }
    }
    Ok(())
}

fn rewrite_editor(content: &mut String, links: &Links) -> Result<()> {
    // Legacy archives could retain an opaque editor payload. Such a value cannot
    // be materialized as editor JSON. Keep it available for offline recovery.
    let Ok(parsed) = serde_json::from_str(content.as_str()) else { return Ok(()) };
    let checked = links.inventory.rewrite_blocks_where(&parsed, |url| links.checked(url))?;
    if checked != parsed {
        *content = checked.to_string();
    }
    Ok(())
}

// Version 1 hosted archives identify no source URL. Their canonical origin is
// https://os.krnl.studio. Explicit atlas links and local routes also travel in archives.
fn managed_destination(value: &str) -> bool {
    let value = value.trim();
    if value.starts_with("atlas://") {
        return true;
    }
    let mut normalized = value.replace('\\', "/");
    normalized.retain(|c| !matches!(c, '\r' | '\n' | '\t'));
    let host = if let Some(tail) = normalized.strip_prefix("//") {
        tail
    } else if let Some((scheme, tail)) = normalized.split_once("://") {
        if !scheme.eq_ignore_ascii_case("https") {
            return false;
        }
        tail
    } else {
        return !normalized.split(['/', '?', '#']).next().unwrap_or_default().contains(':');
    };
    let authority = host.trim_start_matches('/').split(['/', '?', '#']).next().unwrap_or_default();
    authority.eq_ignore_ascii_case("os.krnl.studio") || authority.eq_ignore_ascii_case("os.krnl.studio:443")
}

fn rewrite_url(url: &mut String, links: &Links) -> Result<()> {
    if links.checked(url) {
        if let Some(replacement) = links.inventory.rewrite_destination(url.trim())? {
            *url = replacement;
        }
    }
    Ok(())
}

/// Reads inline destinations and autolinks in the Markdown emitted by the editor.
/// Copy code and escapes as source bytes, so imports retain the original formatting.
/// A line indented four spaces is code only where CommonMark makes it code: after a blank line and
/// outside a list. The editor nests list items two spaces a level, so the links of an item two
/// levels down, or under an item numbered 10, sit four spaces in and are still checked.
fn rewrite_markdown(text: &str, links: &Links) -> Result<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut fence = None;
    let mut labels = 0usize;
    let mut after_blank = true;
    let mut in_list = false;
    while !rest.is_empty() {
        if rest.len() == text.len() || text.as_bytes()[text.len() - rest.len() - 1] == b'\n' {
            let end = rest.find('\n').map_or(rest.len(), |n| n + 1);
            let line = &rest[..end];
            if line.trim().is_empty() {
                labels = 0;
            }
            let code = line.trim_start_matches(' ');
            let mark = code.as_bytes().first().copied().filter(|b| matches!(b, b'`' | b'~'));
            let open = mark.map(|mark| (mark, code.bytes().take_while(|b| *b == mark).count()));
            if let Some((mark, width)) = fence {
                if open.is_some_and(|(b, n)| b == mark && n >= width && code[n..].trim().is_empty()) {
                    fence = None;
                }
                after_blank = false;
                out.push_str(line);
                rest = &rest[end..];
                continue;
            }
            let blank = line.trim().is_empty();
            let indent = indent_width(line);
            let indented_code = !blank && indent >= 4 && after_blank && !in_list;
            if list_item(line.trim_start()) {
                in_list = true;
            } else if !blank && indent == 0 && after_blank {
                in_list = false;
            }
            after_blank = blank;
            if let Some(open) = open.filter(|(_, n)| *n >= 3 && line.len() - code.len() <= 3) {
                fence = Some(open);
                out.push_str(line);
                rest = &rest[end..];
                continue;
            }
            if indented_code {
                out.push_str(line);
                rest = &rest[end..];
                continue;
            }
        }

        let (first, tail) = rest.split_at(rest.chars().next().expect("nonempty Markdown").len_utf8());
        let consumed = match first {
            "\\" => first.len() + tail.chars().next().map_or(0, char::len_utf8),
            "`" => {
                let width = rest.bytes().take_while(|b| *b == b'`').count();
                let close = rest[width..].match_indices('`').find_map(|(i, _)| {
                    let at = width + i;
                    (rest.as_bytes()[at - 1] != b'`'
                        && rest.as_bytes()[at..].iter().take_while(|b| **b == b'`').count() == width)
                        .then_some(at + width)
                });
                close.unwrap_or(width)
            }
            "<" if tail.find('>').is_some() => {
                let end = tail.find('>').expect("autolink end");
                let target = &tail[..end];
                if !target.contains(char::is_whitespace) && target.contains("://") {
                    let mut url = target.to_owned();
                    rewrite_url(&mut url, links)?;
                    out.push('<');
                    out.push_str(&url);
                    out.push('>');
                    rest = &tail[end + 1..];
                    continue;
                }
                1
            }
            "[" => {
                labels += 1;
                1
            }
            "]" if labels > 0 && tail.starts_with('(') => {
                labels -= 1;
                let body = &tail[1..];
                let (prefix, body, stop) = body.strip_prefix('<').map_or(("](", body, ')'), |body| ("](<", body, '>'));
                let end = body.find(|c: char| c == stop || c.is_ascii_whitespace());
                if let Some(end) = end {
                    let mut url = body[..end].to_owned();
                    rewrite_url(&mut url, links)?;
                    out.push_str(prefix);
                    out.push_str(&url);
                    rest = &body[end..];
                    continue;
                }
                1
            }
            "]" => {
                labels = labels.saturating_sub(1);
                1
            }
            _ => first.len(),
        };
        out.push_str(&rest[..consumed]);
        rest = &rest[consumed..];
    }
    Ok(out)
}

/// Columns of leading whitespace, a tab reaching the next multiple of four.
fn indent_width(line: &str) -> usize {
    let mut width = 0;
    for c in line.chars() {
        match c {
            ' ' => width += 1,
            '\t' => width += 4 - width % 4,
            _ => break,
        }
    }
    width
}

/// Whether a line, its indent removed, starts a bullet or numbered list item.
fn list_item(line: &str) -> bool {
    let after_marker = |rest: &str| rest.is_empty() || rest.starts_with([' ', '\t', '\n', '\r']);
    if let Some(rest) = line.strip_prefix(['-', '*', '+']) {
        return after_marker(rest);
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    (1..=9).contains(&digits) && line[digits..].strip_prefix(['.', ')']).is_some_and(after_marker)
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

    fn checked<'a>(targets: &'a HashMap<String, ArchiveTarget<'a>>) -> Links<'a> {
        Links { inventory: Inventory { workspace: "workspace", targets }, dead: None }
    }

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
    fn historical_doc_references_can_outlive_their_targets() {
        let targets = HashMap::new();
        let links = checked(&targets);
        let missing = new_id(Table::Docs);
        let mut page = json!({"supersededBy":missing,"archivedWith":missing}).as_object().unwrap().clone();
        rewrite("docs", &mut page, &links).unwrap();
        assert_eq!(page["supersededBy"], missing);
        page.insert("parentId".into(), json!(missing));
        assert!(rewrite("docs", &mut page, &links).is_err());
    }

    #[test]
    fn external_routes_and_literal_markdown_are_preserved_in_live_and_kept_content() {
        let targets = HashMap::new();
        let links = checked(&targets);
        let file = new_id(Table::Storage);
        let markdown = format!(
            "[external](https://example.com/docs/setup)\n`[example](atlas://doc/example)`\n```md\n[example](atlas://doc/example)\n```\n[local](https://os.krnl.studio/api/storage/blob?storageId={file})"
        );
        let mut page = json!({"markdown":markdown}).as_object().unwrap().clone();
        rewrite("docs", &mut page, &links).unwrap();
        let (literal, _) = markdown.rsplit_once("[local]").unwrap();
        assert_eq!(page["markdown"], format!("{literal}[local](#attachment-unavailable)"));
        let content =
            json!({"type":"doc","content":[{"type":"link","attrs":{"href":"https://example.com/docs/setup"}}]})
                .to_string();
        let mut snapshot = json!({"content":content}).as_object().unwrap().clone();
        rewrite("prosemirrorSync/snapshots", &mut snapshot, &links).unwrap();
        assert_eq!(snapshot["content"], content);
        assert!(rewrite_markdown("[missing](https://os.krnl.studio/docs/missing)", &links).is_err());
    }

    #[test]
    fn links_in_nested_list_items_are_checked_and_indented_code_stays_literal() {
        let targets = HashMap::new();
        let links = checked(&targets);
        let missing = "[missing](https://os.krnl.studio/docs/missing)";
        // Two levels down, and under an item numbered 10: four spaces in, and still a list.
        assert!(rewrite_markdown(&format!("- a\n  - b\n    - {missing}\n"), &links).is_err());
        assert!(rewrite_markdown(&format!("- a\n\n  - b\n\n    - {missing}\n"), &links).is_err());
        let file = new_id(Table::Storage);
        let nested = format!("10. x\n    - [f](https://os.krnl.studio/api/storage/blob?storageId={file})\n");
        assert_eq!(rewrite_markdown(&nested, &links).unwrap(), "10. x\n    - [f](#attachment-unavailable)\n");
        // Indented code after a blank line, outside a list, is copied as it is.
        let code = format!("Example:\n\n    {missing}\n\tatlas://doc/example\n");
        assert_eq!(rewrite_markdown(&code, &links).unwrap(), code);
        // A paragraph after the list ends it, so code after that is code again.
        let after = format!("- a\n\nText\n\n    {missing}\n");
        assert_eq!(rewrite_markdown(&after, &links).unwrap(), after);
    }

    #[test]
    fn foreign_storage_destinations_stay_literal_in_live_and_kept_rows() {
        let targets = HashMap::new();
        let links = checked(&targets);
        let file = new_id(Table::Storage);
        let path = format!("/%61pi/StOrAgE/blob?storageId={file}");
        let missing = new_id(Table::Docs);
        for origin in [
            "//archive.invalid",
            "/\\archive.invalid",
            "///archive.invalid",
            "http://os.krnl.studio",
            "https://os.krnl.studio:8443",
        ] {
            let url = format!("{origin}{path}");
            let content = json!({"type":"doc","content":[{"type":"file","attrs":{"url":url}}]}).to_string();
            let mut snapshot = json!({"content":content}).as_object().unwrap().clone();
            rewrite("prosemirrorSync/snapshots", &mut snapshot, &links).unwrap();
            assert_eq!(snapshot["content"], content);
            let mut page = json!({
                "sourceUrl": url,
                "blocks": [
                    {"type":"file","props":{"url":url}},
                    {"type":"paragraph","content":[{"type":"link","href":format!("{origin}/w/old/p/old/%64OCS/{missing}")}]}
                ]
            })
            .as_object()
            .unwrap()
            .clone();
            let original = page.clone();
            rewrite("docs", &mut page, &links).unwrap();
            assert_eq!(page, original);
        }
        for origin in ["", "https://os.krnl.studio", "//os.krnl.studio:443"] {
            let mut url = format!("{origin}{path}");
            rewrite_url(&mut url, &links).unwrap();
            assert_eq!(url, "#attachment-unavailable");
        }
    }

    #[test]
    fn archive_validation_and_provenance_commit_with_live_and_kept_rows() {
        let dir = krnl_store::test_support::test_dir("krnl-import-origin-");
        let dir = dir.path();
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
        let a = Store::open_for_test(&dir.join("a.db"), &[23; 32]).unwrap();
        std::fs::write(&archive, build(format!("/w/old/DoCs/{}", new_id(Table::Docs)))).unwrap();
        assert!(crate::import(&a, &archive, "owner@example.test").is_err());
        assert!(a.ops_since(0, 100).unwrap().0.is_empty());
        assert!(a.read(|r| workspace_origin(r, &workspace)).unwrap().is_none());
        assert!(a.read(|r| Ok(r.get(Table::Docs, &page)?.is_none())).unwrap());

        let bytes = build(format!("/api/%2e/storage/blob?%73torageId={file}"));
        std::fs::write(&archive, &bytes).unwrap();
        let b = Store::open_for_test(&dir.join("b.db"), &[24; 32]).unwrap();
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
    }
}
