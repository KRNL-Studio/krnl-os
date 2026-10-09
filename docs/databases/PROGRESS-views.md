# Atlas Databases Phase 2 — views track

Worktree: `atlas-db-views`. Tests use `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54332/postgres`. No production, migrations outside the fixture database, deployment, push, vault changes, or Git metadata writes. No new tables are needed.

## Milestone 1 — Timeline

- Added timeline views with day/week/month/quarter zoom, a hideable chosen-property table, grouped collapsible swimlanes, Today marker/navigation, horizontal scrolling and year navigation.
- Pointer bar moves and edge resizes preview locally; commits use existing optimistic row writes. Arrow keys move/resize a day, Shift a week. Date range and separate start/end properties preserve calendar wall time, UTC offsets and zone metadata. Crossing edges clamp to the opposite day.
- SQL overlap queries now support an optional, validated end property, retaining parameterized SQL and bounded pages. Timeline uses virtual rows/columns and the existing ten-page live cache, automatically paging at its edges. Undated rows have a paged tray, drag scheduling and a keyboard-accessible Schedule action.
- Requested commit: `feat(databases): add virtualized timeline with date range editing`.
- Validation: targeted helper/query tests pass (2 files, 3 tests). Build passes. Full tests and lint were started; workstation contention (load 54, swap in use) caused a baseline file-server test to time out. Restarted full checks with two workers; results will be appended when completed. No new lint warnings permitted.
- Measurements: browser and SQL budgets will be recorded at milestone 5.
- Known gaps: phone layout/skeleton polish is milestone 4. Dependencies are intentionally outside this track. Performance has not yet been certified.
- Questions: No product blocker. Missing end dates display as a one-day bar; start/end handles cannot cross calendar days. Timeline has a four-calendar-year window with year navigation.

## Milestone 2 — Linked views in documents

- Added a BlockNote databaseView block and slash-menu “Database view” picker across all accessible workspace/project databases. Block-local filters, sorts and visible properties reuse DatabaseView/TableGrid/OtherViews and row-page sheets, without saving source settings.
- Source database and view access is checked when opening, picking or adding/changing references. Revoked database access returns a No access placeholder without source rows. Row notifications patch embedded initial pages and live pages through the existing changed-row path.
- Both client and server document schemas understand the block. Agent doc reads resolve readable database/view names and links and redact denied source names; exact blocks and reversible atlas-database-view fences survive writes, revisions, doc export and the existing archive path. Updated the shared tool description and remote-MCP documentation.
- Requested commit: `feat(docs): embed live database views with independent settings`.
- Validation: targeted linked-view, rich Markdown and document-edit tests pass (3 files, 36 tests). Full suite, lint and build have been requested; cumulative results follow below. Full-suite attachment tests have timed out under workstation contention; these are outside changed code.
- Measurements: three-embed warm opening is measured at milestone 5.
- Known gaps: a deleted source view has a clear placeholder; choose a replacement by inserting a new block. No source rows are copied into the document/archive.
- Questions: Default links stay in the document after source deletion/revocation; unchanged references can be retained during later doc edits.

## Milestone 3 — Personal views

- Added optional creator/visibility fields, keeping legacy views shared. All database get/open, linked pickers/open and database archives filter personal views by creator. Personal updates/deletes also check ownership, even for workspace owners.
- Viewers can create/update/delete their own personal views. Shared changes still require Docs edit access. Editors can duplicate their own personal view into a shared view; deletion always retains at least one shared view.
- Added separate Shared/My views tab groups and visibility choices. Shared-view changes by viewers stay in member-scoped sessionStorage and expose Save as personal view. Database row permissions remain independent of view ownership.
- Requested commit: `feat(databases): add creator-only personal views and viewer session settings`.
- Validation: targeted ownership/list/export/embed permission tests and timeline helpers pass (2 files, 3 tests). Full lint, suite and build results follow below.
- Measurements: no extra SQL row-query work is introduced by personal-view visibility.
- Known gaps: none identified in product scope. The existing 50-view cap counts shared and personal views together.
- Questions: Editors duplicate only personal views they can see (their own). Viewers may adjust grouping/properties locally as well as filters/sorts; all remain session-local until saved as personal.

## Milestone 4 — Polish

- Added phone layouts in src/mobile.css for timeline settings, scrolling, larger drag handles, the undated tray, linked pickers and view tabs. Timeline and embedded settings stay inside the viewport; the 390 px browser check shows no horizontal page overflow.
- Added matching view/loading skeletons, table/no-date empty states, descriptive deleted/denied references, roving keyboard tabs, date-bar arrow/Shift-arrow controls and keyboard scheduling from the undated tray.
- Requested commit: `feat(databases): polish linked and timeline views for phones and keyboards`.
- Validation: cumulative lint passes with 0 errors and the unchanged 37 baseline warnings. Build passes. Targeted date, linked round-trip, editing and ownership checks pass. Full-suite attempts are recorded under validation below; baseline attachment timeouts and the SQL latency budget are being investigated.
- Measurements: first phone-width screenshot inspection passed (timeline and settings at 390 × 844); no page overflow, visible labels and large date handles.
- Known gaps: performance budgets are not yet all met; milestone 5 follows.
- Questions: No product blocker.

## Validation checkpoints

- Host-created commits observed read-only: c23003a (timeline), 4e24856 (linked and personal views), e6b34fa (polish), 94b9f6c (performance checkpoint). This session has not staged/committed or modified Git metadata.
- Full milestone 1 attempt: 49 passing files; 3 failures under severe workstation contention. Full milestone 2 attempt: 50 passing files, 415 passing tests, 5 baseline skips; two 5 MB attachment tests timed out and the existing SQL performance assertion measured 132.6 ms p95. Changes in this track do not touch attachment code. Full milestone 3/4 checks and final bounded-worker results follow.
- Latest cumulative lint: 0 errors, 37 baseline warnings. Latest cumulative build: passed, including the server bundle. Targeted linked/editor tests: 36 passed; personal/date tests: 3 passed.

## Milestone 5 — Performance check

- Added scripts/benchmark-database-views.mjs and a browser-only fixture entry. It builds the real React/BlockNote renderers and uses the real engine and this track's Postgres database, seeded with 10,000 rows × 25 properties. Playwright fulfills assets/API calls in-process; it starts no network service and closes Chromium/drops its fixture schema on completion.
- Warm opening and date saves are measured over 20 samples. Timeline scrolling uses 180 frames with concurrent horizontal/vertical movement; pointer bar moves and edge resizes perform real optimistic writes. The three-embed doc includes table, list and timeline blocks. Phone screenshots were inspected at 390 × 844.
- Initial measurements exposed extra date-window queries, header rendering on every horizontal day, and an initial-page dependency issue for linked views. Embedded date views now receive their bounded date-window page in the opening query, initial row subscriptions inherit their source dependencies, timeline header ticks are generated by zoom unit, and Virtual updates positions directly with batched rendering. A regression test confirms both an embedded initial page and its primed row query receive changed-row patches without refetching the embedded view.
- Kept SQL page sort keys typed until selecting the 100-row result; JSON cursor keys are built for returned rows. Correctness tests retain numeric/text/array ordering, cursors and filters. This reduces work in the existing filtered/sorted path while retaining parameterized SQL.
- Requested commit: `perf(databases): verify timeline and linked views at 10000 rows`.

| Action | Final local result | Spec budget | Result |
| --- | ---: | ---: | --- |
| Timeline warm open, p95 (20 samples) | 205.4 ms | 400 ms | Pass |
| Timeline open from the three-embed doc, p95 | 203.0 ms | 400 ms | Pass |
| Three-embed doc, first embedded rows visible, p95 | 135.2 ms | 400 ms | Pass |
| Three embeds all ready, p95 | 145.7 ms | 400 ms reference | Pass |
| Timeline scroll (180 frames) | 60.0 fps; 17.9 ms frame p95 | 60 fps, no blanks | Pass; zero blank frames |
| Timeline pointer drag | 61.1 fps | 60 fps | Pass |
| Date move/resize backend save, p95 | 86.9 ms | 300 ms | Pass |
| 10,000 × 25 filtered/sorted/grouped SQL, p95 | 89.0 ms | 100 ms local query gate | Pass |

- Raw samples and environment are in phase2-views-performance.json. Save samples measure backend RPC execution, excluding production transport latency. At most 31 bars were mounted during the scroll check; the row cache stays bounded to ten pages. No browser errors or horizontal phone-page overflow were recorded.
- Validation: targeted linked/live tests pass (2 files, 12 tests); broader engine/ownership/live tests pass (4 files, 23 tests). The two baseline attachment suites pass in isolation (22 tests). The final full suite runs with one worker to avoid repeating workstation contention; final lint/build/suite results are appended below.
- Known gaps: these are local loopback/shared-ROG measurements. Production network latency from India, cold sign-in/opening on a mid-range laptop, and production realtime latency cannot be measured under this run's no-production/no-deployment restriction. No production performance certification is claimed.
- Questions: No remaining product blocker. First visible rows is the spec's warm-open measure; all-three-embed readiness is reported separately. Optional dependency arrows remain outside this track.


## Final validation and completion

- All five milestones are implemented. The final full suite passed with `ATLAS_TEST_DATABASE_URL` on port 54332 and one worker: **54 files, 420 tests passed, 5 existing skips** (414.84 s for the final rerun; the preceding full run also passed in 329.12 s). The existing systemd-scope availability skip remains. Earlier contention-related attachment failures passed both in isolation and in this final suite.
- Final browser QA uses all 25 selected properties with the Timeline property table visible. The pane is capped at 42% of the viewport (maximum 480 px), renders only visible columns, and keeps header/row horizontal scroll synchronized. This avoids covering the bars when many properties are chosen. Memoized panes prevent horizontal date scrolling from repainting their cells. The benchmark found a 470 px pane, four mounted columns, synchronized scrolling, at most 31 bars and zero blank frames.
- Final local results in the milestone 5 table replace the earlier hidden-pane measurements. A pre-optimization visible-pane run measured 50.5 fps (idle cadence 58.0 fps); the final memoized run measured 60.0 fps scrolling (idle 60.5 fps), with all opening/save/query budgets met. Phone Timeline rendering at 390 × 844 shows date labels and no page overflow. Pointer moves, edge resizing and 18 alternating keyboard moves produced 20 successful date writes.
- Embedded personal views belonging to another member now return `no_access`, matching the reader placeholder requirement. The ownership regression checks cover both directions (owner reading viewer-personal and viewer reading owner-personal). Deleted views retain the separate deleted-view placeholder.
- Phone view options were inspected after the opening animation at 390 × 844; filters, grouping and the property list fit the sheet with vertical scrolling.
- Requested final follow-up commit: `fix(databases): bound timeline panes and show denied personal embeds`.
- Final lint passes with **0 errors and 37 unchanged baseline warnings**. Final build passes (browser build 2.22 s, server bundle generated). The final full-suite rerun includes the personal-view placeholder correction and passes all 54 files / 420 tests, with five existing skips. `git diff --check` passes. No Git metadata writes, production changes, deployments or new services were made by this session. Benchmark Chromium instances and fixture schemas are cleaned up in `finally`.
- Known gaps: only the production/cold-auth/India-network measurements excluded by this run's authorization; no remaining product blocker.
- Questions: None.


## Integration onto Phase 1

- Integrating on `sol/db-views-on-phase1`, based on Phase 1's final code rebased onto main. Read milestone 7 and `PERFORMANCE.md` before resolving the patch. No staging or commits are performed; the index conflict entries remain for the host to stage after review.
- Resolved the SQL conflict by retaining Phase 1's narrow materialized projection, scoped full-text search and byte-order collation, together with Timeline range/separate-end overlap predicates. Page sorting stays typed and cursor JSON is built only for selected rows. Database/property IDs, dates, filter/search values, cursor keys and limits remain SQL parameters. A regression check covers quoted filter text and date/property/database parameters.
- Resolved the CSS conflict by keeping the canvas grid styles and adding Timeline, embeds, tabs and skeleton styles. Timeline property panes use their own bounded, column-virtualized `Cell` renderer and do not depend on the former DOM table body.
- Canvas integration fixes: per-table accessibility ID prefixes keep multiple embeds of the same database distinct; canvas viewport height and sticky position follow the actual header/footer sizes, including 44 px phone headers. Personal/session/block-local settings continue to flow through `DatabaseView` into the canvas renderer.
- Agent integration: this track has no transport-specific changes left in `http.ts` or `server/handler.ts`. Their agent-key paths delegate to `agentDispatch.ts`, whose rich document path already calls the updated `knowledgeTransport`/`docsNode`. The linked-view regression now exercises real HTTP `doc_read` in both formats and guarded `doc_write`, covering shared dispatch rather than bypassing it.
- Codegen completed: 50 API modules and 39 server modules, including shared dispatch and linked views. Targeted integration checks pass (4 files, 15 tests). Lint passes with 0 errors and the unchanged 37 warnings. Browser/server build passes (2.60 s browser build). Full suite with the required port 54332 and `--maxWorkers=2`: **57 files, 427 tests passed, 5 existing skips** (197.10 s).
- Browser benchmark now waits for painted canvas title pixels instead of hidden accessibility rows. Additional checks cover two table embeds, scoped active-cell IDs, keyboard row-page opening, independent visible properties, personal table sort/columns, viewer session restoration without source view writes, and embedded phone canvas layout. The standalone original `convex/databases.performance.test.ts` passed (7.84 s), including its 20-sample p95 < 100 ms assertion. Browser integration checks and benchmark passed; results follow below. Final validation after the embed refresh fix also passed, as recorded below.
- Inherited limits: Phase 1's recorded search (349 ms p95 / 300 ms budget) and CSV import (20,045 ms / 15,000 ms budget) misses are retained. This integration does not claim they are fixed or certify production performance.
- Questions: None.


### Integration measurements and final checks

- The browser check exposed an embed settings-sheet remount during configuration-query refreshes. `DatabaseBlock` now retains its last ready data only while a changed, same-source configuration query is pending, keeping controls mounted. Normal reloads do not use that snapshot. Source changes clear the snapshot, and ready/denied/deleted/invalid responses replace it immediately. The browser regression verifies that a visible-property edit stays usable and leaves source settings unchanged.
- Earlier browser attempts timed out while opening a row page because the fixture lacked `SidebarProvider`, then while changing block properties because the query refresh closed the controls. Both issues were corrected. The fixture now includes Phase 1's shell providers, waits for the selected canvas cell before keyboard row opening, and captures React boundary errors. No unsuccessful attempt is presented as a completed benchmark.
- Final successful benchmark: 10,000 rows × 25 properties, 20 warm samples and 20 real date saves; table/list/timeline doc with a painted canvas table. Integration QA then swaps the list for a second table to verify independent active-cell IDs, opens a row page by keyboard, changes block-local properties, checks personal sort/properties and viewer session restoration, and inspects 390 × 844 layouts. All structural checks passed; no browser/React boundary errors, source settings writes, blank frames or phone overflow.

| Integration action | Local result | Budget |
| --- | ---: | ---: |
| Timeline warm open, p95 | 187.1 ms | 400 ms |
| Timeline from three embeds, p95 | 189.4 ms | 400 ms |
| Three-embed doc, painted first rows, p95 | 83.9 ms | 400 ms |
| All three embeds ready, p95 | 91.0 ms | 400 ms reference |
| Timeline scroll, 180 frames | 60.0 fps; 17.4 ms frame p95; zero blanks | 60 fps, no blanks |
| Timeline pointer drag | 60.3 fps | 60 fps |
| Date backend save, p95 | 70.1 ms | 300 ms |
| Filtered/sorted/grouped Postgres, p95 | 64.0 ms | 100 ms |

- The preceding successful browser run measured 104.9 ms Timeline opening, 94.5 ms embed opening and 49.6 ms SQL p95. The final run replaces those results above; both runs meet this track’s local budgets.
- Raw integration samples: `phase2-views-integration-performance.json`. Measurements are local ROG loopback with warm query caches; backend saves exclude transport. The pane mounted four property columns, scrolling mounted at most 31 bars, and two embedded canvas tables had distinct cell IDs and correctly scoped active descendants. Personal sort/columns and viewer session restoration passed with zero source view writes. Fixture schemas and browsers are cleaned up in `finally`; no dev server was started.
- Final full suite after the refresh fix passes with `--maxWorkers=2`: **57 files, 427 tests passed, 5 existing skips** (203.75 s). Final lint passes with **0 errors / 37 baseline warnings**; final browser/server build passes (5.15 s browser build). The final browser rerun passed on the finalized refresh guard; the table and raw JSON above contain that run’s samples. No staging or commits were made. The SQL/CSS working files contain no conflict markers; their index entries remain unmerged as requested until host staging.
- Integration is complete. All requested checks passed, and no conflict markers remain in working files. The inherited Phase 1 search/import gate remains unmet.
- Requested host commit: `fix(databases): integrate timeline and embeds with Phase 1 canvas queries`.
- Known gaps: inherited Phase 1 search/import misses and the excluded production/cold-auth/India-network checks described above.
- Questions: None.
