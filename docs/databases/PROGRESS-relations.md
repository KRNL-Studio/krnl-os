# Atlas Databases Phase 2 — relations track

Worktree: `atlas-db-relations`. Tests use only `postgres://postgres:postgres@127.0.0.1:54331/postgres`. No Git metadata writes, production connections, deployment, push, migrations outside test fixtures, vault access or new services.

## Milestone 1 — Relations

- Implemented relation properties and automatic reciprocal properties, including same-database relations. Added indexed reverse edges (table 10120), title/id resolution, bounded searchable target paging, row-page chips and permission-safe restricted counts.
- Central row writes synchronize UI, import, paste and agent changes. Archiving clears outgoing and incoming links; batch undo restores canonical links and reciprocal state across databases. Relation removal clears both sides. Derived history records keep the source batch as their undo owner.
- Checkpoint committed by the host: `d43df46` — `Databases Phase 2: reciprocal relations and permission-safe row picker (rollups in progress)`. This agent made no Git metadata writes.
- Validation: relation/Phase 1 tests pass, including reciprocal and self links, one-way cleanup, permissions, import and undo of legacy history. The final full suite passed (428 tests, 5 existing environment skips); consolidated results are below. Lint passes (0 errors, existing 37 warnings); build passes. Initial contended failures are recorded under milestone 5.
- Known gaps: none in relation scope. Final validation is shared with the completed milestones below.
- **Questions:** Creating paired properties requires edit access to both databases; picking links requires view access to the target. Removing existing links remains possible after target access is revoked. Default chosen; no product blocker.

## Milestone 2 — Rollups

- All nine operations are implemented: count, count values, sum, average, min, max, earliest, latest and percent checked. API pages compute values with bounded, shared relation reads. Restricted related inputs return a cell error.
- Saved filters/sorts materialize computed values on rows for the existing parameterized SQL path. Writes and undo refresh reverse dependencies in the same transaction, using a recursive indexed lookup and bounded row batches.
- Requested commit: `feat(databases): compute rollups and refresh SQL view values`.
- Validation: targeted tests pass for every operation, empty inputs, page-only values, SQL storage, target/link edits and undo. The final full suite passed (428 tests, 5 existing environment skips); consolidated results are below. Lint passes (0 errors, existing 37 warnings); build passes. Measurements are under milestone 5.
- Known gaps: none in rollup scope.
- **Questions:** Computed grouping/totals also need stored values to preserve SQL execution. Removing the final saved SQL view reference removes the stored cells; changing an already initialized view skips database-wide recomputation. `now()` will recompute on reads and input refreshes; stored SQL values use the last refresh timestamp, with no new timer service.

## Milestone 3 — Formulas

- Added a small lexer, bounded expression parser and interpreter with typed number/text/date/checkbox results. It has no JavaScript execution, globals, arbitrary object access, networking, statements or loops. Limits cover source length, nodes, depth, steps and result size; computed dependencies have separate cycle/depth/work guards.
- Supports arithmetic, text, dates, comparisons, lazy `if`/`and`/`or`, `not`, `empty`, `length`, `contains`, `format`, `dateAdd`, `dateBetween`, `now`, stable property references and related values such as `sum(prop("Invoices").prop("Amount"))`.
- Added an editor with property completion, debounced previews on five rows, function documentation, typed results and cell errors. Existing and related property renames preserve bindings. Conversion into formulas retains old inputs in history; conversion out uses the computed result.
- Requested commit: `feat(databases): add bounded typed formulas and live editor preview`.
- Validation: formula safety/function tests and API tests pass, including lazy error branches, blocked globals/code access, resource exhaustion, cycles, restricted inputs, renames, storage lifecycle, conversion and live row announcements. Lint passes with 0 errors and the existing 37 warnings; build passes. Final consolidated full-suite results are recorded below.
- Documentation: `docs/databases/formulas.md` lists every function and the limits.
- Known gaps: none in this milestone's scope.
- **Questions:** Dates use UTC for arithmetic; dateBetween months uses calendar month positions. Stored `now()` values change on input refresh; API page reads evaluate the current time. No new timer service.

## Milestone 4 — Agents and import

- Extended all existing database tool schemas/descriptions with relation, rollup and formula properties. Agent query results include relation IDs/titles/restricted counts and computed values/errors. Writes accept exact titles or IDs; ambiguous titles require IDs. UI/agent relation filters also resolve titles to canonical IDs.
- CSV mapping and paste accept comma-separated relation titles/IDs through the shared write path. CSV and clipboard export visible relation titles with restricted counts. Computed properties remain read-only.
- JSON export can bundle up to 50 accessible related databases. It preserves database/property/row IDs and reciprocal definitions, with canonical links and page bodies/attachments/comments. Derived values are omitted so they can be rebuilt, including when a target is restricted.
- Requested commit: `feat(databases): expose computed relations to agents and linked archives`.
- Validation: agent, CSV, archive and remote MCP permission tests pass. Bulk confirmations bind relation titles to canonical row IDs before signing the preview, so renames cannot redirect an approved update. The final full suite passed at 428 tests, 5 existing environment skips, 54 files. Lint has 0 errors and the existing 37 warnings; build passes.
- Known gaps: none in this milestone's scope. Archive import/Notion import belong to the other Phase 2 track.
- **Questions:** Bundling follows accessible relation targets, includes the starting database and stops at 50 databases. Restricted targets remain ID references without exported titles or content. Relation cells accept up to 200 selected links, consistent with existing bounded list properties.

## Milestone 5 — Performance check

- Added `convex/databaseRelations.performance.test.ts`: temporary test-schema seed of 10,000 rows × 25 properties, two reciprocal relations to 1,000 targets, a rollup and a formula. It measures filtered/sorted/grouped pages and target edits refreshing ten dependent rows, with 20 samples each. Fixture schemas are removed after the test.
- Optimized the existing view query additively: project only group/aggregate inputs, compute typed sort columns once, and construct cursor JSON only for the selected page. Filters, counts, grouping and aggregates remain parameterized SQL. Correctness/keyset tests pass.
- Final separate performance run: SQL p95 **72.5 ms**, complete API page p95 **119.8 ms**, refresh of ten dependent rows p95 **138.4 ms** (20 samples each). Both this test and the original 10,000-row × 25-property <100 ms SQL assertion pass. Raw samples are retained in `docs/databases/performance-relations.json`. The complete API time includes related-row hydration and formula evaluation; the <100 ms local query budget is measured at the SQL engine, as in the Phase 1 test. This does not establish production browser budgets.
- Requested commit: `perf(databases): bound computed refresh and project typed SQL sort keys`.
- Reproduce from `hub`: `export ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54331/postgres`; `npm test -- convex/databaseRelations.performance.test.ts convex/databases.performance.test.ts --maxWorkers=1`. The Phase 2 test also writes `/tmp/atlas-db-relations-performance.json`.
- Earlier runs show shared-machine variability: standalone SQL/API/refresh p95 47.7/92.0/70.0 ms, an earlier full suite 63.1/108.2/76.9 ms, and the final full suite 94.5/267.0/212.3 ms. Contended failures included original Phase 1 SQL p95 154.9/110.7 ms and Phase 2 SQL p95 252.0/144.0 ms. The original attachment timeout failures disappeared in the lower-concurrency full run. Another full run had stale schema validators because edits continued while lazy test modules loaded; stable-code targeted and full checks pass. Performance assertions were never weakened.
- Known gaps: these are local engine/API measurements, not production-from-India browser measurements. Those Phase 1 browser budgets are owned by the Phase 1 performance track.
- **Questions:** No blocker. Tests use at most two workers on this shared machine; performance-only checks use one.

## Final validation

- All five milestones are complete. Final full suite: **54 files, 428 passed, 5 existing environment skips**, 205 seconds (`npm test -- --maxWorkers=2`, test database port 54331).
- Host checkpoint for milestones 2–5: `163c8ef` — `Databases Phase 2: rollups, formulas, agent and import support, performance check`; follow-up correctness fixes: `876a8f3` — `Databases Phase 2: relations final fixes and validation`. This agent made no Git metadata writes.
- `npm run lint`: 0 errors, existing 37 warnings. `npm run build`: passes; existing Vite chunk-size notice remains.
- `git diff --check`: passes. Generated function catalogs updated with `npm run codegen`; no `npx convex`, production access, deploy, push, vault access, new services or Git metadata writes.

## Integration onto Phase 1 — 2026-10-09

- Integrated on `sol/db-relations-on-phase1` after reading Phase 1 milestone 7 and `PERFORMANCE.md`. Removed the conflict markers from `databaseQuery.ts` and `TableGrid.tsx`; retained the canvas body, asynchronous virtualization, accessible virtual rows and existing table navigation/paging.
- Combined the SQL optimizations: project only grouping/aggregate inputs, compute native typed sort columns once, materialize the selected page, and join full documents/build cursor JSON after paging. Preserved byte-collated text/ID ordering, scoped full-text search, SQL aggregates and keyset paging. Relation filters and computed types use the same parameterized path. A regression test verifies that quoted property IDs, filter values and cursor values stay in bound parameters.
- Moved relation/error rendering into `CanvasRows.tsx` and `gridLabels.ts`. Visible relations paint as clickable chips; restricted references display counts and never IDs/titles. Overflow and edit actions open the existing searchable, paged DOM picker. Enter opens the picker for editors and the linked-row viewer for viewers; native links support keyboard activation. Screen reader cells contain real linked-row anchors and full error text with `aria-invalid`. The active DOM cell receives relation metadata/errors; computed cells remain read-only.
- Audited the former HTTP/handler dispatch paths. This track had no additional transport-only changes to port. The shared `agentDispatch.ts` already classifies `db_row_page` body writes through `databasePageWrite`, while database queries use the read path. Added direct shared-dispatch regression coverage for relation writes, rollup/formula reads and guarded row-page reads/writes; the existing HTTP and remote MCP permission tests pass. Regenerated catalogs with `npm run codegen` (53 API modules, 40 server modules).
- Full suite on port **54331**: `npm test -- --maxWorkers=2` — **59 files passed, 437 tests passed, 5 existing systemd environment skips**, 205.6 seconds. Targeted database/relations/computed/agent/MCP checks also pass; three new canvas-label/geometry and SQL-parameter tests pass.
- Browser integration: `node scripts/test-database-canvas.mjs` passes. It verifies painted chips/restricted counts/errors, linked-row navigation, picker search/paging/editing, keyboard and viewer access, active-cell errors, read-only formulas and phone overflow. All browser requests are intercepted against a synthetic fixture; no network server or credentials are used. The temporary build and browser are removed in `finally`. Screenshot reviewed at `/tmp/atlas-relations-canvas.png`.
- `npm run lint`: **0 errors, baseline 37 warnings**. `npm run build`: passes; existing Vite chunk-size notice remains. `git diff --check` passes and no conflict markers remain. No staging or commits were performed; Git's two unmerged index entries remain for the host to stage after review.
- Separate performance run: `npm test -- convex/databaseRelations.performance.test.ts convex/databases.performance.test.ts --maxWorkers=1` — **both tests pass**, including both <100 ms SQL assertions. Relation-heavy 10,000-row × 25-property p95 (20 samples): **SQL 66.6 ms**, **complete API page 138.7 ms**, **refresh ten dependent rows 129.2 ms**. Raw samples: [performance-relations-integration.json](performance-relations-integration.json). The full-suite relation-heavy run measured SQL/API/refresh p95 73.4/122.2/135.9 ms; no performance assertion or sample set was weakened.
- Requested commit: `fix(databases): integrate relations and computed cells with Phase 1 canvas and SQL paging`.
- Known gaps: no integration blocker. Phase 1's recorded search and CSV import budget misses remain; this integration does not certify the production-from-India browser gate and does not change Phase 1's shipping status.
- **Questions:** None. The existing canvas DOM editor and shared agent dispatch remain the canonical interaction and transport paths.
