use anyhow::Result;
use krnl_core::{sync_types::TypedRowId, Table};
use krnl_store::import_provenance::row_origin;
use krnl_store::{Doc, Write};

pub(super) fn promote(w: &Write<'_>, table: Table, id: &str, created: f64, doc: Doc) -> Result<()> {
    let row = TypedRowId::new(table, id.to_owned())?;
    if let Some(origin) = row_origin(w, &row)? {
        w.insert_moved_with_origin(table, id, created, doc, origin)
    } else {
        w.insert_moved(table, id, created, doc)
    }
}
