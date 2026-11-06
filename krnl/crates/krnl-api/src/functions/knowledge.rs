//! knowledge.ts: so far only `refreshLinksFor`, which every recorded change of a page calls. The
//! rest of the knowledge base (search, details, review, import and export) comes in later units.

use krnl_core::AppResult;
use krnl_store::Write;
use serde_json::Value;

/// TS: knowledge.ts:985 refreshLinksFor.
pub(crate) fn refresh_links_for(
    _w: &Write,
    _doc_id: &str,
    _markdown: &str,
    _blocks: Option<&[Value]>,
) -> AppResult<()> {
    krnl_core::unported!("refreshLinksFor");
}
