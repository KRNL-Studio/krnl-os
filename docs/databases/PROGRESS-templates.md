# Atlas Databases Phase 2 — track C progress

**Status: all five milestones complete.** Final verified results are recorded at the end; earlier pending gate notes are historical checkpoints.

Worktree: `atlas-db-templates`. Test database: `postgres://postgres:postgres@127.0.0.1:54333/postgres`. New tables use 10130–10134 only. No production connections, deployment, pushes, migrations outside the test database, secrets, or new network services. Git metadata is read-only; commit messages below are for Claude.

## Milestone 1 — Templates (implementation complete; validation being finalised)

- Added per-database templates with typed presets and live rich document bodies, edited through the shared row-page property cells and Docs editor. Create, edit, duplicate, delete, reorder, set/clear default, New template picker and blank-row override are available.
- `@today`, `@now` and `@me` resolve when a row is created. Explicit row values, board column/swimlane values and calendar dates override presets. Existing key-upsert rows keep their bodies and receive only supplied values.
- Templates inherit the database's current Docs/project/folder ACL; their pages stay out of Knowledge and cannot be moved out of the database. Deletion clears the default. Agent row creation accepts a template name.
- Desired commit: `feat(databases): add row templates and default creation presets`.
- Focused tests: 3 passed initially, then all 5 template/sub-item tests passed. Full suite was started at this milestone; heavy shared-machine contention caused three existing timeouts and a 148.3 ms performance sample. Adding the next milestone during the run also exposed a generated-module snapshot mismatch. A constrained full-suite rerun is in progress. Lint/build validation is being finalised after correcting test nullability.
- Known gaps: final full-suite/lint/build gate pending; public forms and agent listing follow below.
- Questions: dynamic dates use UTC, consistent with the existing calendar's day anchor; `@me` is the creating member (text uses their name, person lists use their ID). No product blocker.

## Milestone 2 — Sub-items (implementation complete; validation being finalised)

- Added canonical parent IDs, bounded ancestry/order paths, server-side nested keyset ordering and bounded ancestor context. Filter/search matches retain their missing parents with a dimmed context marker; matching counts/totals exclude those context rows.
- Table/list nesting is virtualized and collapsible. Row menus add sub-items or detach them, and Tab on a new Untitled title nests it under the preceding row. Moving a parent updates descendants' order paths. Parent archival requires an explicit keep/archive-children choice; keeping children promotes them, and history supports undo.
- Depth is limited to five levels. Cycles, foreign parents, foreign databases and unauthorized writers are rejected atomically, including creation at the depth limit.
- Desired commit: `feat(databases): add nested sub-items and parent-aware row actions`.
- Focused tests: 2 sub-item tests and 3 template tests passed together. Full-suite/lint/build gate and the 10,000-row/2,000-sub-item measurement follow in final validation.
- Known gaps: final validation pending.
- Questions: root counts as level one. Keeping sub-items on archive promotes immediate children to the archived row's parent, preserving their own descendants. No product blocker.

## Milestone 3 — Forms (implementation complete; final gate pending)

- Added a form builder with selected/reordered properties, labels, help, required flags, hidden defaults, thank-you text and optional validated redirect. Public links start off; only a human editor can enable them. Disable, regenerate and delete invalidate the link immediately. Publisher removal/loss of current Docs access also closes it.
- Public GET/POST uses the existing Atlas HTTP handler at `/api/forms/<token>`, without sign-in, scripts, external fonts, workspace/database metadata or hidden defaults. Accessible labels/help, mobile layout, escaped text, CSP and no-store headers are included.
- Valid submissions use the ordinary row writer, default template, typed validation and per-cell history, with a dedicated `Form: <name>` actor. Watch responses creates inbox notifications only for watchers who still have view access.
- Persistent token-bucket limits: 10 attempts/minute/IP and 100 attempts/minute/form, with matching burst capacities; honeypot and 64 KiB streamed input cap. Invalid/abusive requests receive the same thank-you response. The IP comes from Vercel's overwritten `x-vercel-forwarded-for` header, as documented at https://vercel.com/docs/headers/request-headers.
- Desired commit: `feat(databases): add private-by-default public lead forms`.
- Focused validation: form correctness, abuse and permission cases pass in the final focused run (28 tests across five suites). Lint previously reached 0 errors / baseline 37 warnings. A final lint/build run and frozen full-suite rerun are pending. Earlier full runs encountered shared-machine latency failures and test-file edits during execution; those runs are not claimed green.
- Known gaps: final full-suite/lint/build gate pending.
- Questions: public questions support user-entered scalar/option types; people/files/automatic properties are not exposed. Hidden defaults may assign a person but cannot preset private files. Defaults belong to hidden properties. No product blocker.

## Milestone 4 — Agents (implementation complete; final gate pending)

- Added read-only `atlas_db_templates` and `atlas_db_forms` throughout device, agent-key HTTP and OAuth MCP catalogs/dispatch. Lists enforce current database permissions, show template names/defaults/body IDs and form questions/public state, and omit link tokens and internal publication metadata.
- `atlas_db_rows_add` accepts an optional template name. Omission applies the default, an empty name bypasses it, supplied values override presets, and missing templates fail atomically. Agents have no publication action; the publishing mutation also rejects agent principals.
- Added agent tests for catalog read flags, template creation/overrides, read dispatch and rejection of publication; updated README and remote MCP documentation.
- Desired commit: `feat(databases): expose templates and forms to agent readers`.
- Focused validation: all 28 final targeted tests passed, including the four database-agent tests and row-level nested live-cache updates without a view refetch. Frozen full-suite/lint/build validation is pending below.
- Known gaps: final gate pending.
- Questions: agents get concise lists and can use existing document tools for a template body. No product blocker.

## Milestones 1–4 — final validation gate passed

- The frozen full-suite run passed: **54 files; 431 tests passed, 5 skipped** in 321.37 s. The five skips are the existing systemd user-scope checks: this sandbox cannot reach the user scope bus. All Atlas/database suites, including both ordered performance suites, pass.
- Final focused coverage: **29 tests passed across five files**, covering templates, sub-items, forms, agents and the nested live-cache update path. Added regressions ensure file presets/body attachments are privately copied into new row/template pages with corrected file history, foreign attachment IDs fail, and undoing a parent creation promotes children created later rather than hiding them.
- `npm run lint`: **0 errors, baseline 37 warnings**. `npm run build`: **passed**, including typecheck, browser output and server bundle; the existing large-chunk warning remains. `git diff --check`: passed.
- Templates now support file property presets through the existing attachment uploader as well as files in the rich body. Person/file presets receive the ordinary workspace/document reference validation. Sub-items keep their independent property values when their parent moves; their hierarchy and ordering move together.
- Milestones 1, 2, 3 and 4 are complete; their earlier pending validation notes are superseded by this entry. Desired commit messages are recorded in each milestone above. Additional fixes belong in the milestone 5 commit.
- Known gaps: none blocking these four milestones. Public forms intentionally expose scalar/option questions; private files can be supplied by the database's default template.
- Questions: root is level one; dynamic dates use UTC; keeping children promotes them; child properties remain independent; public questions exclude people/files/automatic fields. These defaults are implemented and covered. No product blocker.

## Milestone 5 — Tests and checks (final verification in progress)

- Added permission coverage for template CRUD/default/order/body writes, sub-item add/reparent/archive, form save/publish/delete/watch, private-folder revocation, foreign IDs, and agent publication rejection. Public abuse cases cover durable IP/form limits, honeypot, 64 KiB cap, malformed/unknown/invalid values, disabled/deleted/regenerated links, publisher revocation and redirect validation.
- Nested live-cache regressions preserve filtered ancestor context beyond the match limit, remove orphan context, refresh parents and loaded descendants after a parent edit, and refresh expansion controls after adding/detaching children. Those last two cases failed before the fix; **15 affected tests pass after it**, without any full-view refetch. Parent-only updates expand the existing bounded 500-ID delta batches to affected loaded descendants; structural mutations publish the affected parents' row IDs.
- Seeded benchmark: 10,000 rows × 25 properties, 2,000 sub-items, two root sorts, a filter matching the 2,000 children, three groups, sum, 100 matching rows plus missing-parent context. Twenty samples per run; the SQL assertion remains **under 100 ms p95**. Default hierarchy order/paging is also checked at a 500-row page.
- The earlier complete milestone 5 run passed **54 files / 431 tests / 5 existing systemd skips** in 332.11 s. Its measurements: flat filtered/sorted/grouped SQL **57.1 ms p95**; nested SQL **61.7 ms**, complete authenticated nested API **117.5 ms**, bounded-page hierarchy flatten **0.243 ms**. The prior full run measured nested SQL 63.8 ms / API 134.3 ms. These full runs preceded the final parent-live-update regressions; a fresh frozen run is now verifying that fix.
- Offline public-form audit with `scripts/check-database-forms.ts`: **0 WCAG 2/2.1 A/AA violations, no horizontal overflow** at 390 px and 1280 px. Native labelled inputs were filled, both screenshots visually inspected, and the headless browser closed. No network service or logged-in browser was used.
- Desired commit: `fix(databases): refresh nested parents and finish Phase 2 checks`.
- Known gaps: final full-suite/lint/build confirmation for the parent-live-update fix is pending below. No product blocker.
- Questions: public-form `@me` resolves to the publishing editor, whose authority creates the row; the row and its cell history are attributed to the dedicated Form actor. Public forms use 10 attempts/minute/IP and 100 attempts/minute/form, counting rejected attempts too. Query timings use Postgres execution, as in Phase 1; the complete API and flatten timings are reported separately.

## Milestone 5 — final gate passed; all milestones complete

- **Final full suite:** `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres npm test -- --maxWorkers=1 --reporter=verbose` passed **54 files / 432 tests**, with **5 existing systemd user-scope skips**, in **448.78 s**. The new parent-context/expansion regressions and the reparenting automatic edit-time/edit-person checks pass in this run. No failing Atlas tests remain.
- **Final lint:** `npm run lint` passed with **0 errors and the baseline 37 warnings**, including typecheck. **Final build:** `npm run build` passed, including typecheck, browser build and server bundle; only the existing large-chunk notice. **Diff whitespace check:** passed.
- **Final measurements**, twenty samples per benchmark, measured after the correctness suites on the dedicated local test Postgres:

| Check | p95 | Budget / result |
| --- | ---: | --- |
| Flat 10,000 rows × 25 properties, filtered/sorted/grouped SQL | **44.0 ms** | <100 ms; pass |
| Nested 10,000 rows × 25 properties / 2,000 sub-items SQL | **70.4 ms** | <100 ms; pass |
| Complete authenticated nested API, including ACL, parent context and expansion indicators | **145.2 ms** | <300 ms filter/sort budget; pass |
| Bounded-page hierarchy flatten | **0.499 ms** | Reported separately from DOM rendering |
| Public form, 390 px and 1280 px WCAG A/AA audit | **0 violations** | No overflow; screenshots inspected |

- Evidence logs: `/tmp/atlas-templates-final-verified.log`, `/tmp/atlas-templates-final-verified-perf.json` (includes EXPLAIN plan), `/tmp/atlas-templates-final-lint.log`, `/tmp/atlas-templates-final-build.log`, `/tmp/atlas-form-accessibility.json`. Form screenshots: `/tmp/atlas-form-390.png` and `/tmp/atlas-form-1280.png`. Before/after live regression logs: `/tmp/atlas-templates-parent-live-before.log` and `/tmp/atlas-templates-parent-live-after.log`.
- All five track-C milestones are complete. Desired final commit: **`fix(databases): refresh nested parents and finish Phase 2 checks`**. Git metadata remains read-only to this session; commit messages are provided for Claude. No push, deployment, production connection, secrets access or new network service occurred. All test/browser processes started for validation have finished; the offline browser was closed.
- Known gaps: no blocking track-C gaps. The existing five systemd checks need a reachable user scope bus; this sandbox does not provide one. Full DOM scroll/paint budgets remain part of the ongoing Phase 1 performance track; this track measures the nested query and bounded-page flattening explicitly.
- Questions: the defaults documented above are implemented. No unresolved product decision or external blocker.

## Integration onto Phase 1

- Completed on `sol/db-templates-on-phase1` on 2026-10-09. Read Phase 1 milestone 7 and `PERFORMANCE.md` before resolving the four source conflicts. Preserved negative-zero normalization, scoped full-text search, byte-order IDs, narrow SQL materialization, COPY support, the canvas body and asynchronous virtualizers. Nested root sort keys and numeric hierarchy paths remain in the query; all request values, property IDs, search terms and cursor keys are parameters. Fixed a conflict-free client merge problem: numeric hierarchy paths compare lexicographically, while ordinary property arrays retain Phase 1's PostgreSQL JSONB ordering.
- Public GET/POST form routes remain in `http.ts`. `/api/agent` retains the shared `agentDispatch.ts` path, whose common read-action catalog includes templates and forms. Actual handler tests exercise both HTTP and remote MCP template/form reads and verify that neither reveals a public form token. Fixed the handler's eager body read for public forms: the original request stream now reaches the form action, and an oversized stream is cancelled after its first chunk.
- Nested rows use `CanvasRows.tsx`, including depth indentation, accessible collapse/expand controls, dimmed parent context and row actions. The grid exposes ordered semantic rows/cells, depth and expansion state, parent-context text and the active descendant. Only the active cell uses visible DOM controls; accessible rows remain bounded to the virtual window. Left/right collapse/expand, Shift+F10 row actions, Escape, new-row Tab reparenting, Enter editing/opening, frozen and unfrozen pointer hit testing, range TSV copy/paste and scrolling pass the offline production-component interaction check. Corrected Enter accidentally choosing the new collapse button, row-menu state leaking between active rows, and active controls lacking row/cell semantics. Parent text stays dimmed at a contrast-safe opacity.
- Public validation now returns **422** with the form, preserved answers, a short plain message, `aria-invalid` and errors linked by `aria-describedby`. Required answers, invalid email/phone, out-of-range numbers and stale options are covered. Current options are fetched again for retry; removed choices remain visibly selected as unavailable. Successful correction creates exactly one row and notification. Honeypot, rate-limit, oversized, malformed and unknown-field rejections retain the silent thank-you/redirect response. HTML escaping, JSON and URL-encoded submissions, checkbox/multi-select preservation and absence of private database details are checked.
- **Codegen:** ran `npm run codegen`; generated module drift checks pass. **Full suite:** `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres npm test -- --maxWorkers=2` passed **58 files / 442 tests**, with **5 existing systemd user-scope skips**, in **184.60 s** on the final verification run. An earlier integration run also passed the same totals. **Lint:** passed, **0 errors / baseline 37 warnings**, including typecheck. **Build:** passed, including typecheck, browser build and server bundle; the existing large-chunk notice remains. **Conflict-marker scan and diff whitespace check:** passed.
- Both original and nested performance tests were rerun alone after correctness tests, lint and build finished: `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres ATLAS_DATABASE_PERF_REPORT=/tmp/atlas-integration-perf.json npx vitest run --project database-performance --maxWorkers=1 --reporter=verbose`. Both pass, using twenty samples each:

| Check | p95 | Result |
| --- | ---: | --- |
| Original flat 10,000 rows × 25 properties, filtered/sorted/grouped SQL | **60.5 ms** | <100 ms; pass |
| Nested 10,000 rows × 25 properties / 2,000 sub-items SQL | **46.7 ms** | <100 ms; pass |
| Complete authenticated nested API, including ACL and ancestor context | **102.0 ms** | Reported separately from SQL |
| Bounded-page hierarchy flatten | **0.367 ms** | Reported separately from canvas rendering |
| Public form: normal/error states, 390/1280 px, light/dark | **0 WCAG A/AA violations** | All eight audits pass; no overflow |
| Canvas: 390/1280 px, light/dark | **0 WCAG A/AA violations** | All four audits pass; no overflow or browser errors |

- Evidence: `/tmp/atlas-integration-suite-final.log`, `/tmp/atlas-integration-lint.log`, `/tmp/atlas-integration-build.log`, `/tmp/atlas-integration-perf.log`, `/tmp/atlas-integration-perf.json` (includes EXPLAIN plan), `/tmp/atlas-integration-form-a11y.log`, `/tmp/atlas-form-accessibility.json`, `/tmp/atlas-integration-canvas.log` and `/tmp/atlas-subitems-canvas.json`. Reproducible browser checks: `npx tsx scripts/check-database-forms.ts` and `node scripts/check-database-subitems.mjs`. Normal/error form and canvas screenshots are in `/tmp/atlas-form-*` and `/tmp/atlas-subitems-canvas-*`; mobile error forms and mobile/light plus desktop/dark canvas screenshots were visually inspected. Both checks block network access and close their headless browsers; no dev/preview server was started.
- Desired commit: **`fix(databases): integrate Phase 2 templates with Phase 1 canvas and form feedback`**. Nothing was staged or committed by this session. The source conflicts are resolved; Git's index still reports the four unmerged paths until Claude stages them. No push, deployment, production connection, migration or secrets access occurred.
- Known gaps: no remaining integration or public-validation blocker. The five systemd tests still lack a reachable user-scope bus. Phase 1's recorded search p95 **349 ms** and CSV import p95 **20,045 ms** misses remain open; the full browser performance/shipping gate and production-from-India gate were not rerun or certified here. The SQL benchmarks and offline canvas interaction/accessibility checks above do not replace that gate.
- Questions: none outstanding. Visible value-validation failures are recoverable; abuse and malformed requests remain silent, as requested.
