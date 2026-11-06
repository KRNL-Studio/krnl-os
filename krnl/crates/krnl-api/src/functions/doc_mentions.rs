//! lib/docMentions.ts: who a page names with @ (KOB-60), telling them, and naming them as they are
//! called now.

use krnl_core::AppResult;
use krnl_store::{Doc, Read, Write};
use serde_json::Value;

use crate::access::{Folders, Place};
use crate::rpc::Ctx;

/// TS: lib/docMentions.ts:103 notifyMentions.
pub(crate) fn notify_mentions(
    _ctx: &Ctx,
    _w: &Write,
    _doc: &Doc,
    _before: Option<&Value>,
    _after: &[Value],
    _by: &str,
) -> AppResult<()> {
    krnl_core::unported!("notifyMentions");
}

/// TS: lib/docMentions.ts:86 readsOnOwn.
pub(crate) fn reads_on_own(_ctx: &Ctx, _r: &Read, _folders: &Folders, _m: &Doc, _place: &Place) -> AppResult<bool> {
    krnl_core::unported!("readsOnOwn");
}

/// TS: lib/docMentions.ts:139 withCurrentNames.
pub(crate) fn with_current_names(_ctx: &Ctx, _r: &Read, _me: &Doc, _blocks: Vec<Value>) -> AppResult<Vec<Value>> {
    krnl_core::unported!("withCurrentNames");
}
