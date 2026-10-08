# Atlas Databases — Phase 1 progress

Worktree: `atlas-databases`. Local tests use Postgres on `127.0.0.1:54329`. No production connections, deployment, push, or secrets changes.

## Milestone 1 — Engine and data

- Added pinned database, row, shared view, and per-cell change records (table numbers 10110–10113). Values use stable property IDs and support all 18 Phase 1 property types. Relations remain out of scope.
- Added database and row mutations, automatic properties, typed validation, key-column upsert, shared view configuration, conversion history, and bounded change-history paging.
- Added a parameterized SQL query path with validated properties/operators, nested filters, multi-level sorts, full-text search, keyset paging (100 rows by default), group counts, and column aggregates in one SQL round trip. Migration DDL includes partial values GIN and database/manual-order indexes.
- Every read and write uses the existing Docs ACL, including project and private folder restrictions. Tests cover outsiders, cross-database row IDs, unsafe inputs, paging with missing values, rollback, and concurrent edits to different cells.
- Batch undo pages through history, records its own batch, skips later conflicting cell edits, and protects created rows that have subsequent changes.
- Correctness and performance tests are separate ordered Vitest projects. The performance project runs last to avoid timing concurrent test-schema migrations and writes.
- Commit: `2604a03` — `Databases: milestone 1 engine and data (milestone 2 table view in progress)` (session checkpoint also includes the table work in progress).
- Validation: 44 test files green, 394 tests passed and 5 existing environment skips; lint passes with 0 errors and the baseline 37 warnings; build passes.
- Measurement: 10,000 rows × 25 properties, 5,000 filtered matches, two sorts, three groups, sum, 100-row first page. Final standalone Postgres execution p95: 70.7 ms (20 samples); full-suite performance assertion also passes. Unisolated concurrent-suite measurements reached 140.2 ms, which led to the ordered performance project.
- Known gaps: table and other view UIs, row pages, import/export, agent tools, and browser performance measurements belong to milestones 2–7.

## Milestone 2 — Table view

- Added the Knowledge library database entry and creation flow, project/workspace routes, shared view tabs, rename/delete, and early code/data loading. The opening query includes schema, shared views, and the first 100 rows.
- Added a TanStack grid with row and column virtualization, a bounded cache of ten 100-row pages, inline typed editors, keyboard navigation, range selection, TSV copy/paste, column resize/reorder/hide/freeze, grouping/collapse, and global column totals. Text supports links and mentions; files use the existing private attachment store.
- Added nested filter, sort, group, visible-property and totals controls; property names/settings/options/colours can be edited. Type conversion stages values, keeps the active schema consistent until completion, records incompatible values in history, blocks conflicting writes, and can resume after interruption.
- Optimistic cell edits and changed-row notifications patch open views without a view refetch. Tests verify external edits update filter membership and authoritative totals, including removal from a view.
- Added lazy row-page storage as the attachment foundation, with idempotent concurrent creation and current database ACL inheritance. The document editor/comments UI follows in milestone 4.
- Validation: full `npm test` passed (45 files, 398 passed, 5 existing environment skips); the additional lazy-page test passed with all 9 database correctness tests. `npm run lint` passes (0 errors, baseline 37 warnings). `npm run build` passes.
- Commit: `9ab3881` — `Databases: milestone 2 virtualized table and row-level live editing` (host checkpoint).
- Known gaps: other view renderers follow in milestone 3; row bodies/comments/history UI in milestone 4; import/export and browser budgets in milestones 5–7.

## Milestone 3 — Board, list, gallery, calendar

- Added virtualized board columns/cards, pointer and keyboard drag, manual ordering, collapsible columns and selectable swimlanes. Shared sorts govern card order when enabled; clear sorts to reorder manually.
- Added compact virtualized lists, virtualized responsive galleries with three card sizes and private file/page-image covers, chosen properties, group collapse, search, filters, and totals.
- Added month/week calendars, navigation, range events, a paged undated tray, and drag rescheduling that preserves duration, local time, offset and time zone. Calendar queries include ranges overlapping the visible dates rather than loading the database in the browser.
- SQL sorts now extract typed numeric/boolean/text keys, preserving parameterized filters and cursor guards. This resolves a full-suite p95 regression of 101.8 ms; the isolated and subsequent full-suite 100 ms assertions both pass.
- Validation: full tests pass (46 files, 403 passed, 5 existing environment skips); drag/range helper tests pass; lint passes with 0 errors and baseline 37 warnings; build passes.
- Commit: `129036f` — `Databases: milestone 3 board, list, gallery and calendar views` (host checkpoint).
- Default: person boards group by the first assigned member; dragging assigns the destination member. Phase 1 has no multi-group card duplication requirement. Browser drag/scroll measurements follow in milestone 7.

## Milestone 4 — Rows as pages

- Rows open from every view in a side sheet or full screen, with live, optimistic typed properties above the existing synced Docs editor. The body is initialized lazily and once even when two people open it together.
- Added private attachments, row comments with separate Docs comment/edit permission checks, paged cell history with batch undo, and the existing document revision/restore UI.
- Row pages inherit the database's current project/folder ACL. They cannot be moved out of the database; Docs title/archive changes update the canonical row and history. Undo restores page archival/title metadata along with row values and automatic edited fields.
- Tests cover viewers versus commenters/editors, own-comment removal, outsiders and cross-database IDs, private-folder page/editor/comment access, concurrent initialization, title synchronization, and archive undo.
- Validation: full tests pass (47 files, 404 passed, 5 existing environment skips); lint passes (0 errors, baseline 37 warnings); build passes.
- Commit: `0a2d543` — `Databases: milestone 4 rows as pages` (host checkpoint).

## Milestone 5 — CSV import/export and paste-to-add

- Added CSV file/drop import with type inference, editable mapping/new columns, sample preview, key-column upsert, 500-row batches, progress, and retry from the last completed batch. Imports share one undo batch; completed batches are retained if a later batch fails.
- Batched row and history inserts and scoped key lookups replace per-cell insert loops. Repeated keys within a batch merge into one row; invalid batches roll back atomically. Existing row pages retain their canonical titles on upsert.
- Added CSV export of the current view/visible columns (including member names and spreadsheet formula escaping), and a paged JSON archive containing schema, views, active/archived rows, exact rich page bodies, comments, and private attachment records. Nested records continue through separate bounded pages when needed.
- Paste fills existing rows beyond the currently loaded page before adding rows at the end, uses bounded temporary pages, resolves member names, and skips collapsed groups. Tab wraps between rows; Enter works for option and checkbox editors.
- Live imports now retain usable keyset cursors after the first 100 rows, and edits to another database do not refetch the open view. Schema changes retire old page windows without querying incompatible cursors.
- Validation: full tests pass (49 files, 410 passed, 5 existing environment skips); CSV, upsert/rollback, rich archive, live import/paging and clipboard tests pass; lint passes (0 errors, baseline 37 warnings); build passes.
- Commit: `984a0e1` — `Databases: milestone 5 CSV import and export, paste to add rows` (host checkpoint). The 10,000-row end-to-end import timing is measured in milestone 7.
- Default: batch undo changes row values/archival; column definitions added during import remain available.

## Milestone 6 — Agents and search

- Added all eight `atlas_db_*` tools to the shared device/remote catalog, agent API, agent-key HTTP route, and OAuth MCP read/write dispatch. Query values use property names and option labels; creation and property changes use the same typed validation and Docs ACL as the UI.
- Bulk updates select at most 500 rows per call. Above 50 rows they return a preview with selected/total counts and an expiring, single-use confirmation bound to the caller, schema, exact IDs/values and row-state hashes. Changed rows or changed requests require another preview. A shared batch ID keeps multi-page sweeps undoable together.
- Row page reads return live Markdown and exact rich blocks; replacements require a prior revision/version, append uses live content, and OAuth read tokens cannot write through the dual-purpose tool.
- Added canonical row results to Knowledge and command search, including titles, text properties and page bodies. Results respect the database's current folder/project access, deduplicate page/row matches, and link to the full row page. Lazy row documents stay out of the ordinary document library.
- Updated README and remote MCP documentation with tools, typed filters, paging, guarded body edits and confirmation examples.
- Validation: full tests pass (50 files, 413 passed, 5 existing environment skips). Targeted agent and remote HTTP/OAuth tests pass, including stale/forged/expired/reused previews, cross-database IDs, exact rich blocks, private folders and revoked access. Lint passes with 0 errors and baseline 37 warnings; build passes.
- Performance: the initial full run reached 108.8 ms p95. The query now materializes only values/manual order and joins full documents after selecting the page, avoiding large document spooling. Explicit final aggregate ordering preserves keyset order; the subsequent full-suite 100 ms assertion passes.
- Commit: `c4edb5d` — `Databases: milestone 6 agent tools and knowledge search` (host checkpoint also includes the initial milestone 7 seed/fixture).

## Milestone 7 — Performance check (performance gate blocked)

- Added a deterministic 10,000-row × 25-property seed, including all 18 Phase 1 types, and a loopback Playwright benchmark against the actual database UI and Postgres engine. The script measures all spec budgets, asserts changed-row-only live updates, checks all views, native TSV range copy/paste and phone overflow, and cleans up its own server, browser, schema and temporary build. Retained seeds have a guarded cleanup command.
- The original DOM table measured 83.2 ms p95 per frame. Replaced its body with a viewport canvas, keeping typed DOM editors, accessible virtual rows, TanStack navigation/paging, selection, clipboard, resize/reorder/hide/freeze, grouping and totals. Asynchronous virtualizer updates meet the local scroll target without blanks.
- Optimized compatible ID encoding/decoding, validated transactional COPY for 500-row imports and history, flat-record JSON encoding, narrow SQL projections and a database-scoped full-text GIN index. Tests preserve special Convex values, reject invalid encoding/timestamps, verify COPY rollback and escaped text, and retain golden ID compatibility. Numeric cells and manual order normalize negative zero so SQL continues to see numbers.
- DDL upgrades document ID indexes to byte collation idempotently; the legacy-schema test verifies data preservation and ID ordering. This rebuilds affected existing indexes and needs operational planning before an eventual production migration. No production migration was run.
- Validation: `npm test` passes (53 files, 418 tests passed, 5 existing systemd environment skips); `npm run lint` passes (0 errors, baseline 37 warnings); `npm run build` passes. Browser interaction checks pass. The performance command deliberately exits 1 because two budgets fail.
- Final 20-sample p95 measurements: warm open 137.8 ms; cold load 314.6 ms; filter 123.7 ms; sort 137.3 ms; group 130.0 ms; optimistic paint 12.8 ms; cell acknowledgement 45.3 ms; external edit 92.1 ms; agent HTTP query of 500 rows 189.4 ms; filtered/sorted/grouped Postgres execution 63.2 ms. Table scroll and 1,000-card board drag each measured 16.8 ms p95 per frame (about 60 Hz); zero blank rows across all 10,000 rows, at most 1,000 rows in the paged view cache, and no phone page overflow.
- **Unmet budgets:** search 349 ms p95 against 300 ms; CSV import 20,045 ms p95 against 15,000 ms. The search SQL plan independently took 35.5 ms using the scoped GIN index. End-to-end search includes two spikes (349 and 421 ms); CSV samples range from roughly 15.7–20.3 seconds, with most time in transactional row/history writes. Earlier runs and subsequent optimization attempts are retained in `/tmp/atlas-db-performance-*.log`; no samples were dropped from the final report.
- Numbers, reproduction commands and measurement limits: [PERFORMANCE.md](PERFORMANCE.md), [performance-results.json](performance-results.json). These are ROG loopback measurements with synthetic sign-in and SSE delivery of real engine notices. The production-from-India laptop gate is unverified under the brief's no-production rule. Phase 1 is not certified for shipping.
- Commit: pending — intended message `Databases: milestone 7 performance harness and canvas grid`; linked-worktree Git metadata remains read-only. A snapshot of the changed files is retained under `/tmp/atlas-databases-milestones/m7` for review and committing when that access is corrected.

## Questions

- **Resolved validation interruption (milestone 2):** local `atlas-test-pg` entered recovery mode while the UI was being built. The targeted backend tests failed to connect at 21:28 IST. Docker logs show active recovery/fsync progress; recovery finished at 21:33:54 IST without a restart. Targeted tests now pass. Added per-test disposal of the harness’s own schemas to avoid further fixture accumulation.

- **Commit blocker:** `git add` cannot create `/home/rohit/Coding/atlas/.git/worktrees/atlas-databases/index.lock` (`Read-only file system`). This conflicts with the session’s listed writable root for `atlas/.git`. Implementation can continue, but committing each milestone requires writable linked-worktree Git metadata. Asked for the session permission to be corrected; no permission-bypass workaround is being used.

- No product blocker. Brief decisions govern Knowledge placement, Docs permissions, and default ₹ currency.
- Performance runs need isolation from the correctness suites' simultaneous DDL and writes. Default `npm test` now runs the latency suite after correctness tests; the 100 ms assertion is retained.
- **Performance gate blocker (milestone 7):** local end-to-end search and 10,000-row CSV import still exceed their p95 budgets after query, grid and bulk-write optimizations. All other measured budgets pass. The script and report retain these failures; do not treat the implementation as cleared for Phase 1 shipping or the next phase. The production-from-India laptop gate also cannot be measured within this brief, which prohibits production connections and deployment.
