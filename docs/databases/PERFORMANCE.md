# Database performance

Run from `hub` with the local test Postgres on port 54330:

```sh
ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54330/postgres npm run test:databases:performance -- --samples 20
```

The script creates an isolated `db_bench_*` schema, writes 10,000 rows with 25 properties through real 500-row mutations, builds the actual database page, and drives it with the installed Playwright Chromium. It removes its browser, HTTP server, temporary build and schema on completion. It never connects to production or reads app credentials. `ATLAS_TEST_DATABASE_URL`, if supplied, must point to loopback.

To retain a seed for local inspection:

```sh
npm run db:seed:databases
npm run db:seed:databases -- --cleanup db_bench_<printed suffix>
```

Retained seeds belong to an isolated test schema, not the ordinary application schema. Cleanup accepts only the script's schema-name format. Use `--output /tmp/results.json` to keep an experimental measurement out of the repository.

## Historical Phase 1 results

Measured 2026-10-08T18:32:11.467Z on an Intel i7-7700HQ with eight logical CPUs, Chromium 153.0.8010.12, and a 1366 × 900 viewport. Each latency metric has 20 repetitions.

| Action | p95 (ms) | Budget (ms) | Result |
| --- | ---: | ---: | --- |
| Warm open | 137.80 | 400 | Pass |
| Cold page load | 314.60 | 1,500 | Pass |
| Optimistic cell paint | 12.80 | 50 | Pass |
| Cell write acknowledgement | 45.30 | 300 | Pass |
| Filter | 123.70 | 300 | Pass |
| Sort | 137.30 | 300 | Pass |
| Group | 130.00 | 300 | Pass |
| External edit appears | 92.11 | 1,000 | Pass |
| Search | 349.00 | 300 | **Miss** |
| CSV import, 10,000 rows | 20,045.25 | 15,000 | **Miss** |
| Agent HTTP query, 500 rows | 189.42 | 500 | Pass |
| Postgres filtered/sorted/grouped execution | 63.22 | 100 | Pass |

Table scroll and board drag each measured 16.8 ms p95 per frame (about 60 Hz). Scrolling reached row 10,000 across 3,842 frames, with zero blank rows and at most 1,000 rows in the paged view cache. Board dragging used exactly 1,000 cards over 1,658 frames. The phone overflow and range copy/paste checks passed.

**The performance gate fails:** search p95 exceeds 300 ms and CSV import p95 exceeds 15 seconds. The script exited with status 1. The complete search SQL plan separately took 35.5 ms and used the scoped GIN index; its end-to-end samples include two spikes of 349 and 421 ms. CSV samples ranged from roughly 15.7 to 20.3 seconds, with most time in transactional row/history writes. These results do not certify Phase 1 for shipping.

The initial DOM grid measured 83.2 ms p95 per frame. The canvas body and asynchronous virtualizer updates brought scrolling within the local target. COPY, compatible faster ID encoding, narrower SQL projection, scoped full-text search and flat-record encoding improved the implementation, but the two remaining misses are retained in this report.

The machine-readable report is [performance-results.json](performance-results.json). Per-sample timings and import RPC breakdowns from this run are in `/tmp/atlas-db-performance-m7-final2.log`; no correctness suites or builds ran during the measurement.

## Measurement method

- The fixture includes all 18 property types and seven extra numbers, saved filtered/sorted/grouped views, a 1,000-card board, and list/gallery/calendar views.
- Cold timing starts at navigation and includes code, fonts, schema and the first 100 rows. Warm timing keeps the app loaded but creates a fresh data client. Filter, sort, group and search timings start at the browser input event and end at the first painted result, with fresh query caches for each sample.
- Cell edits measure optimistic paint and the write acknowledgement separately. External edits use real engine notices delivered over loopback SSE; the normal client must issue only a one-row `changedRows` query, with no view refetch.
- The agent measurement runs the real agent-key HTTP route, including authentication, Docs ACL and rate limiting, and verifies that 500 compact rows are returned.
- Server timing uses `EXPLAIN ANALYZE` execution time for a filtered 5,000-match view with two sorts, grouping, a sum and a 100-row page. It excludes transport and planning time.
- Scrolling traverses all 10,000 rows across the bounded page cache. Every animation frame checks painted title pixels and cache size. The report gives raw p95 frame duration; 17.1 ms is the script's tolerance for 60 Hz clock jitter. Board measurements drag across 1,000 loaded cards.
- CSV timing includes file parsing, mapping preview, confirmation and 20 sequential 500-row writes with creation history and visible progress. Each repetition uses a new database. The separate undo timing clicks the actual Undo batch button, waits for the API/client updates and completion paint, then verifies all 10,000 rows are archived, counts are zero and creation records are marked undone. Deletion and vacuum of that repetition's fixture happen outside both measured intervals.
- The script also verifies inline editing, native TSV range copy/paste, the other three views, and a 390 px phone viewport without page-level horizontal overflow. Screenshots remain in `/tmp/atlas-database-qa` for local inspection.
- For 20 repetitions, p95 is the nineteenth sorted sample. The script exits unsuccessfully if a measured budget fails, a blank row appears, the row cache exceeds 1,000, a view refetch occurs on an external edit, or a browser/interaction check fails.

## Scope

These are ROG loopback measurements with a synthetic identity and the real engine, SQL and database UI. They omit WorkOS sign-in, the complete authenticated shell, Vercel and Supabase network delivery. The spec's production-from-India laptop gate remains unverified: this build brief explicitly prohibits production connections and deployment.

The original DOM grid missed the scroll target, so Phase 1 now uses a canvas body with typed DOM editors, accessible virtual rows, TanStack paging/navigation, and the existing resize/reorder/freeze headers. Query materialization retains only the fields used by sorting/grouping/totals, and a database-scoped GIN index supports title/text search. Bulk writes use validated transactional Postgres COPY; ID encoding remains compatible with existing Convex IDs.

DDL adds the database indexes only. An earlier draft also switched `atlas.documents.id` to byte collation; it was dropped because a local insert benchmark showed no measurable gain and it would rebuild production indexes under an exclusive lock. The view query applies `collate "C"` itself.


## Combined branch performance lane — 2026-10-09

Baseline supplied by Claude's quiet 20-sample run on `f3eaafe`: search **374.8 ms p95** against **300 ms**, 10,000-row CSV import **27,310 ms p95** against **15,000 ms**; all other budgets passed. The required browser fixture contains 10,000 database rows × 25 properties, plus about 210,000 history documents. A separate real-Postgres regression now checks search scope and keyset ordering against 100,000 rows across ten databases, each below the 50,000-row limit.

The first board-coordinated diagnostic window ran from 21:27 to 21:30 UTC, after the Atlas lanes agreed and ten minutes elapsed without an objection from Vale. `--samples 2 --profile` reproduced imports of **27,236 / 26,948 ms**. This is a diagnostic run, not a substitute for the required twenty samples. The report is [performance-before-lane.json](performance-before-lane.json).

Search EXPLAIN found an order-index scan rebuilding full-text vectors for all 10,000 matches: **166.783 ms** total SQL execution, **150.577 ms** in the scan. Search already includes a database-specific lexeme in the full-text predicate; an additional scalar database predicate made the planner prefer the wrong index. Removing the redundant predicate selected the existing scoped GIN index; a diagnostic probe took **56.844 ms**. The scoped vector still enforces database membership. Hierarchy keys remain numeric arrays, root property sorts still use root values, and cursor comparisons use precisely the same native keys and ordering. Root-only hierarchy paths avoid JSONB construction/parsing; expansion checks match the existing JSONB database/parent index.

The first import spent **21,885 ms** in row mutations, including **17,090 ms** in cell-history work (**2,813 ms** encoding, **13,212 ms** SQL writing, **1,060 ms** notice bookkeeping), **2,704 ms** in row writes and **534 ms** in no-op computed refresh. The client also awaited **2,391 ms** of changed-row queries, and each batch invalidated three metadata queries. Inserts were already batched COPY; per-row SQL insertion was not the cause. Phase 2 added reverse relation/computed refresh, more metadata observers, and undo-owner metadata/index maintenance.

History batches validate identical fields once and send their encoded metadata as one bound JSONB parameter. SQL merges it with each independently validated event's varying fields. Notification bookkeeping coalesces repeated IDs while preserving every workspace and pinned-row scope. Fresh rows without relation properties cannot have incoming edges; they materialize their own stored formula keys without a reverse traversal. Existing key upserts still refresh incoming rollups/formulas and relation labels. This first candidate improved search to **93.7 / 95.6 ms** and CSV to **20,289 / 20,186 ms**, but the remaining 9.1 seconds of physical history writes still missed the CSV gate.

Fresh rows now log one `kind: created` event, with row, actor, time and batch, rather than one event for each initial cell. Their initial values remain in the row; history displays creation by its author and time. Import, form, template and agent inserts share this path. Repeated keys in the same import still count as one creation. Upserts of existing rows retain before/after records only for changed cells; cell edits/pastes/bulk updates and old per-cell creation records stay readable.

Undo archives ordinary created rows in one set-based statement, marks their events and batches its undo history. It updates edited metadata/automatic fields and the database count, and sends the usual row/history notices. A later write protects the entire created row. Rows requiring document-page, hierarchy or incoming/outgoing relation side effects use the existing undo path, preserving cross-database cleanup and computed refresh. Changed upsert cells still restore through the existing conflict checks. The benchmark adds a **15,000 ms** budget for a complete 10,000-row import undo without changing any existing budget.

The first real UI undo check exposed a second planner trap: immediately after import, stale scope estimates selected the database/parent index for each creation's row lookup. That repeatedly scanned the whole 10,000-row root scope. A bounded lateral lookup by unique ID now precedes scope/parent checks, retaining the existing primary-key seek. Both a 10k API timing regression and the actual toolbar undo check guard this path; no planner flags or database-wide settings change.

These changes add **no physical schema, index or collation migration**, require no backfill, and do not change `npm run db:migrate` or acquire new production DDL locks. History stays in `atlas.documents`, with the existing JSONB document/ID format and indexes; `kind` is an optional document field. User values, scope/search terms, parent IDs, payloads and cursor keys remain parameters. All existing budgets and browser interactions are unchanged.

### Final quiet twenty-sample result

The final run completed at **2026-10-08T23:11:39.617Z**, with profiling disabled. Claude and Vale explicitly held heavy work after polish's STOP; the board reserved this lane's window, and host one-minute load was **3.01** when the final benchmark started. No suite, lint or build overlapped browser timing. The command exited **0**. Every existing budget passes without changes.

| Target | Before p95 (ms), `f3eaafe` | After p95 (ms) | Budget (ms) |
| --- | ---: | ---: | ---: |
| Search | 374.80 | 120.30 | 300 |
| CSV import, 10,000 rows | 27,310.00 | 8,913.91 | 15,000 |
| Undo import, 10,000 rows | Not previously measured | 5,867.74 | 15,000 |

The before numbers are Claude's supplied quiet twenty-sample measurements, rather than the separate two-sample diagnostic artifact. The final report retains every raw timing in [performance-after-lane.json](performance-after-lane.json).

| Action | Final p95 (ms) | Budget (ms) | Result |
| --- | ---: | ---: | --- |
| Cold page load | 223.10 | 1,500 | Pass |
| Warm open | 109.40 | 400 | Pass |
| Filter | 120.40 | 300 | Pass |
| Sort | 129.00 | 300 | Pass |
| Group | 125.30 | 300 | Pass |
| Search | 120.30 | 300 | Pass |
| Agent HTTP query, 500 rows | 219.32 | 500 | Pass |
| Postgres filtered/sorted/grouped execution | 41.82 | 100 | Pass |
| Optimistic cell paint | 13.60 | 50 | Pass |
| Cell write acknowledgement | 66.40 | 300 | Pass |
| External edit appears | 100.60 | 1,000 | Pass |
| Undo import, 10,000 rows | 5,867.74 | 15,000 | Pass |
| CSV import, 10,000 rows | 8,913.91 | 15,000 | Pass |

Table scroll and board drag both pass at **16.8 ms p95 per frame**. Table scrolling reaches row 10,000 over **3,842 frames**, with **zero blank rows** and a maximum cache of **1,000 rows**. Board dragging uses **1,000 cards** over **1,636 frames**. Phone overflow, inline editing, range copy/paste, live row updates and alternate-view checks pass. Every import undo restores all 10,000 creations in **one API call**, with **zero conflicts**, zero active rows, zero database count and all creation events marked undone. The slowest undo is **6,370.77 ms**.

The preceding profiled two-sample check measured import mutations at **4.0 / 4.3 s**, creation history at **0.575 / 0.671 s**, and no-op computed refresh at about **1.6 ms**. Baseline mutations took **21.9 s**, including **17.1 s** of history. Undo's archived-row SQL now uses the primary key; a separate engine probe completed all 10,000 rows in **5,199.5 ms**, including **4,176.2 ms** for the archive statement and **879.9 ms** for undo history. Logs: `/tmp/atlas-perf-final2-samples.log`, `/tmp/atlas-perf-undo-fixed.log`, `/tmp/atlas-perf-final20.log`.

Final validation is green on port 54330: focused checks **8 files / 43 tests**; full suite **68 files / 477 passed / five existing systemd environment skips**, **220.75 s**, `--maxWorkers=2`; lint **0 errors / unchanged 37 warnings**; `flock /tmp/rog-bigbuild.lock npm run build` passes typecheck and both bundles. Tests cover scoped 100k search and nested keysets, batched SDK encoding and validation rollback, changed-cell upserts, later-write conflicts, legacy creation records, 10k creation undo, relation/computed refresh, template attachments and form authorship. Logs: `/tmp/atlas-perf-focused-final2.log`, `/tmp/atlas-perf-full-final3.log`, `/tmp/atlas-perf-lint-final2.log`, `/tmp/atlas-perf-build-final2.log`.
