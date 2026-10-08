# Phase 1 performance

Run from `hub` with the local test Postgres on port 54329:

```sh
npm run test:databases:performance -- --samples 20
```

The script creates an isolated `db_bench_*` schema, writes 10,000 rows with 25 properties through real 500-row mutations, builds the actual database page, and drives it with the installed Playwright Chromium. It removes its browser, HTTP server, temporary build and schema on completion. It never connects to production or reads app credentials. `ATLAS_TEST_DATABASE_URL`, if supplied, must point to loopback.

To retain a seed for local inspection:

```sh
npm run db:seed:databases
npm run db:seed:databases -- --cleanup db_bench_<printed suffix>
```

Retained seeds belong to an isolated test schema, not the ordinary application schema. Cleanup accepts only the script's schema-name format. Use `--output /tmp/results.json` to keep an experimental measurement out of the repository.

## Recorded results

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
- CSV timing includes file parsing, mapping preview, confirmation and 20 sequential 500-row writes with per-cell history and visible progress. Each repetition uses a new database. Deletion and vacuum of that repetition's fixture happen outside the measured interval.
- The script also verifies inline editing, native TSV range copy/paste, the other three views, and a 390 px phone viewport without page-level horizontal overflow. Screenshots remain in `/tmp/atlas-database-qa` for local inspection.
- For 20 repetitions, p95 is the nineteenth sorted sample. The script exits unsuccessfully if a measured budget fails, a blank row appears, the row cache exceeds 1,000, a view refetch occurs on an external edit, or a browser/interaction check fails.

## Scope

These are ROG loopback measurements with a synthetic identity and the real engine, SQL and database UI. They omit WorkOS sign-in, the complete authenticated shell, Vercel and Supabase network delivery. The spec's production-from-India laptop gate remains unverified: this build brief explicitly prohibits production connections and deployment.

The original DOM grid missed the scroll target, so Phase 1 now uses a canvas body with typed DOM editors, accessible virtual rows, TanStack paging/navigation, and the existing resize/reorder/freeze headers. Query materialization retains only the fields used by sorting/grouping/totals, and a database-scoped GIN index supports title/text search. Bulk writes use validated transactional Postgres COPY; ID encoding remains compatible with existing Convex IDs.

DDL adds the database indexes only. An earlier draft also switched `atlas.documents.id` to byte collation; it was dropped because a local insert benchmark showed no measurable gain and it would rebuild production indexes under an exclusive lock. The view query applies `collate "C"` itself.
