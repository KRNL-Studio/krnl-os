# Document revision history

`revision` is an optimistic concurrency token, not the count of saved snapshots.
It starts at 1 when tracked content is initialized, then increases for every
accepted content commit and actual review-status transition. Empty step batches,
reads, and unchanged status values do not advance it. `baseVersion` is the live
ProseMirror step version; it advances by the number of accepted steps and does
not advance for status-only changes. Supplying both guards checks both values.

Consecutive content edits by the same member share one snapshot for 10 minutes
from its first write. Each write replaces that snapshot with the latest content
and revision number; `createdAt` stays fixed and `updatedAt` tracks its last edit.
The window does not slide. Changing author, restoring content, or changing status
starts a separate snapshot; the next edit starts a fresh editing session.
Initialization and legacy pre-edit snapshots are retained separately.

History therefore has gaps. Revision 8 can be replaced by revision 9 in its open
session: guard 8 becomes stale, and revision 8 is no longer a restore target. Use
the IDs/numbers returned by the revision list to select a retained restore point,
and read the live document immediately before restoring. Restores always create
a new checkpoint, preserve exact rich content, and return the document to draft.
Status checkpoints preserve content, not historical approval authority on restore.

New snapshots store exact BlockNote blocks, including stable IDs and rich props.
Markdown is derived on reads, so the doc tools and preview continue returning it.
Legacy Markdown-only and dual-format rows are supported.

On a session rollover, at most once per hour, a background job thins history
older than 24 hours. Each transaction scans a page of at most 50 snapshots. It first
protects legacy restore sources, then retains the newest ordinary snapshot per
author per UTC hour, up to 16 MiB of old ordinary content per document. The first
and latest snapshots, restore events and sources, and status checkpoints are
exempt from that budget. Recent sessions are kept for the full 24 hours. Thus
ordinary history is bounded for a continuous single-author diary of bounded
document size; protected events remain available even if they exceed the budget.
Background failures do not roll back an accepted write; a later session rollover
can retry maintenance. The one-off script below does not apply the byte cap.

## Thinning existing history

`hub/scripts/compact-revisions.ts` reports a dry run by default. Run from `hub`:

```sh
ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54332/postgres \
  npx tsx scripts/compact-revisions.ts --schema atlas
```

`--apply` is required to modify data. `--doc ID` limits the operation to a document.
An explicitly supplied `ATLAS_DATABASE_URL` is also supported for the operator's
later production run; this lane runs only against its local test database.

The script retains the first and latest snapshot, every restore event and its
referenced source (including legacy `Restore revision N` reasons), status
checkpoints, and the latest ordinary snapshot per author per UTC hour. Protected
checkpoints are exceptions to the hourly limit. Retained legacy rows lose their
duplicate Markdown only when it exactly matches Markdown generated from blocks.
Markdown-only rows and differing legacy Markdown are preserved. Live documents,
revision counters and PM state are untouched. Serializable apply rolls back if
concurrent history changes conflict; rerun after edits stop.

The report lists removed and shrunk revision numbers and logical JSONB text bytes
before/after. These are reproducible payload sizes, not physical disk usage:
Postgres TOAST compression, indexes and later vacuuming affect disk usage.

## Test measurements

A 200 KiB plain document used 409,815 bytes for Markdown plus blocks and 204,999
bytes for blocks alone (UTF-8 JSON, excluding revision metadata). In the seeded
51-append legacy scenario across nine hours, compaction retained 11 snapshots and
reduced logical JSONB payload from 10,673,042 to 1,233,654 bytes. Dry run made no
changes, applying twice was idempotent, and retained first/latest restores were exact.

Automatic maintenance of a 1,000-session 200 KiB diary retained 227 snapshots
using 46,594,987 logical UTF-8 JSON bytes, below the 48 MiB test budget. Old ordinary
history used 16,421,040 bytes, below its 16 MiB cap; the first/latest and a legacy
restore event/source survived and restored exactly. Protected checkpoint payloads
remain exempt from the ordinary-history budget.
