use std::fs::File;
use std::io::Write as _;
use std::path::PathBuf;

use krnl_core::{new_id, Hlc};
use krnl_store::import_provenance::{row_origin, workspace_origin};
use krnl_store::{Op, Store};
use serde_json::{json, Value};

use super::{archive::Archive, inventory, Refusal, Table, TypedRowId};

struct Fixture {
    archive: PathBuf,
    store: Store,
    workspace: TypedRowId,
    issue: TypedRowId,
    lines: Vec<Value>,
}

impl Fixture {
    fn new() -> Self {
        let workspace = TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap();
        let issue = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
        let dir = std::env::temp_dir().join(format!("legacy-import-repair-{}", workspace.id()));
        std::fs::create_dir_all(&dir).unwrap();
        let archive = dir.join("original.jsonl.gz");
        let store = Store::open(&dir.join("krnl.db"), &[9; 32]).unwrap();
        let lines = vec![
            json!({"kind":"header","format":"krnl-os-workspace","version":1,"workspace":{"id":workspace.id()}}),
            json!({"kind":"row","table":"workspaces","id":workspace.id(),"creationTime":10.0,"doc":{"name":"Original"}}),
            json!({"kind":"row","table":"issues","id":issue.id(),"creationTime":12.0,"doc":{"workspaceId":workspace.id(),"title":"Original issue"}}),
            json!({"kind":"footer","rows":{"workspaces":1,"issues":1}}),
        ];
        write_archive(&archive, &lines);
        // The legacy importer used the tagged hash's first eight bytes on each creation and its
        // field changes. It recorded neither archive nor row provenance.
        let namespace = Archive::open(&archive).unwrap().namespace;
        let device = u64::from_str_radix(&namespace, 16).unwrap();
        store
            .write(|w| {
                let rows = [
                    (&workspace, "_creationTime", json!(10.0)),
                    (&workspace, "name", json!("Original")),
                    (&issue, "_creationTime", json!(12.0)),
                    (&issue, "title", json!("Original issue")),
                    (&issue, "workspaceId", json!(workspace.id())),
                ];
                let ops = rows
                    .into_iter()
                    .enumerate()
                    .map(|(counter, (row, field, value))| stamp(row, field, value, device, counter as u32))
                    .collect::<Vec<_>>();
                w.apply(&ops)?;
                Ok(())
            })
            .unwrap();
        Self { archive, store, workspace, issue, lines }
    }

    fn repair(&self, archive: &mut Archive) -> anyhow::Result<Value> {
        self.store.write(|w| inventory::repair(w, &self.workspace, archive))
    }

    fn refused(&self, archive: &mut Archive, code: &str) -> Refusal {
        let refusal = self.repair(archive).unwrap_err().downcast::<Refusal>().unwrap();
        assert_eq!(refusal.code, code);
        self.store
            .read(|r| {
                assert!(workspace_origin(r, self.workspace.id())?.is_none());
                assert!(row_origin(r, &self.issue)?.is_none());
                Ok(())
            })
            .unwrap();
        refusal
    }
}

fn stamp(row: &TypedRowId, field: &str, value: Value, device: u64, counter: u32) -> Op {
    Op {
        hlc: Hlc { millis: 1_760_000_000_000, counter, device }.encode(),
        table: row.table().number(),
        id: row.id().into(),
        field: field.into(),
        value: Some(value),
    }
}

fn write_archive(path: &std::path::Path, lines: &[Value]) {
    let mut gzip = flate2::write::GzEncoder::new(File::create(path).unwrap(), flate2::Compression::fast());
    for line in lines {
        writeln!(gzip, "{line}").unwrap();
    }
    gzip.finish().unwrap();
}

#[test]
fn sync_repair_keeps_later_edits_and_creations_native() {
    let f = Fixture::new();
    let created = f
        .store
        .write(|w| {
            w.patch(Table::Issues, f.issue.id(), crate::functions::fields(json!({"title":"Edited locally"})))?;
            w.insert(
                Table::Issues,
                crate::functions::fields(json!({"workspaceId":f.workspace.id(),"title":"New local issue"})),
            )
        })
        .unwrap();
    let mut archive = Archive::open(&f.archive).unwrap();
    let digest = archive.digest;
    let before = f.store.ops_since(0, 100).unwrap();
    let receipt = f.repair(&mut archive).unwrap();
    assert_eq!(receipt["verifiedRows"], 1);
    assert_eq!(receipt["nativeRows"], 1);
    f.store
        .read(|r| {
            let origin = workspace_origin(r, f.workspace.id())?.unwrap();
            assert_eq!(origin.archive_sha256, digest);
            assert_eq!(origin.importer_plan, 1);
            assert_eq!(row_origin(r, &f.workspace)?, Some(origin));
            assert!(row_origin(r, &f.issue)?.is_none());
            assert!(row_origin(r, &TypedRowId::new(Table::Issues, created)?)?.is_none());
            assert_eq!(r.get(Table::Issues, f.issue.id())?.unwrap()["title"], "Edited locally");
            Ok(())
        })
        .unwrap();
    assert_eq!(f.store.ops_since(0, 100).unwrap(), before);
    assert_eq!(f.repair(&mut Archive::open(&f.archive).unwrap()).unwrap()["alreadyVerified"], true);
}

#[test]
fn sync_repair_refuses_a_newer_file_for_the_same_workspace() {
    let mut f = Fixture::new();
    f.lines[2]["doc"]["title"] = json!("Later hosted edit");
    let wrong = f.archive.with_file_name("newer.jsonl.gz");
    write_archive(&wrong, &f.lines);
    f.refused(&mut Archive::open(&wrong).unwrap(), "import_archive_mismatch");
}

#[test]
fn sync_repair_refuses_another_workspace() {
    let f = Fixture::new();
    let stranger = Fixture::new();
    f.refused(&mut Archive::open(&stranger.archive).unwrap(), "import_archive_wrong_workspace");
}

#[test]
fn sync_repair_rolls_back_if_the_open_archive_is_tampered_with() {
    let mut f = Fixture::new();
    let mut archive = Archive::open(&f.archive).unwrap();
    f.lines[2]["doc"]["title"] = json!("Different from the bytes initially verified");
    write_archive(&f.archive, &f.lines);
    f.refused(&mut archive, "import_archive_mismatch");
}

#[test]
fn sync_repair_names_a_legacy_row_absent_from_the_archive() {
    let f = Fixture::new();
    let mut archive = Archive::open(&f.archive).unwrap();
    let id = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
    let device = u64::from_str_radix(&archive.namespace, 16).unwrap();
    f.store
        .write(|w| {
            w.apply(&[stamp(&id, "_creationTime", json!(44.0), device, 200)])?;
            Ok(())
        })
        .unwrap();
    let refusal = f.refused(&mut archive, "import_row_unverified");
    assert_eq!(refusal.row, Some(("issues".into(), id.id().into())));
}
