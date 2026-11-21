//! Materialize the local page and backlinks from accepted editor content.

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{document_blocks, document_markdown};
use krnl_docs::knowledge::search_tail;
use krnl_docs::pm::model::Node;
use krnl_store::Write;
use serde_json::json;

use crate::functions::{fields, knowledge};

/// Move-in and incoming Docs repair share this transaction boundary. Search indexes follow the
/// tracked page patch. Revisions, review state and human edit attribution belong to their writers.
pub(crate) fn project(w: &Write, doc_id: &str, doc: &Node) -> AppResult<()> {
    let markdown = document_markdown(doc)?;
    let blocks = document_blocks(doc)?;
    let tail = search_tail(&markdown);
    w.project_locally(|w| {
        let row = w.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
        let mut patch = fields(json!({ "markdown": markdown, "searchTail": tail, "blocks": blocks }));
        patch.retain(|key, value| row.get(key) != Some(value));
        if !patch.is_empty() {
            w.patch(Table::Docs, doc_id, patch)?;
        }
        knowledge::refresh_links_for(w, doc_id, &markdown, Some(&blocks))?;
        Ok(())
    })?;
    Ok(())
}
