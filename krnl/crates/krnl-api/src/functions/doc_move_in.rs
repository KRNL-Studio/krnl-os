//! A page imported from os.krnl.studio gets its content (KOB-317): krnl-import keeps each page's
//! editor copy (the prosemirror-sync component's snapshots and deltas) in `importedRows`, and this
//! turns it into the page's `docUpdates` rows (doc_content.rs).

use super::Jobs;

pub const JOBS: Jobs = &[];
