# Atlas Databases — UI polish

Lane: `sol-atlas-polish@rog`. Worktree: `atlas-db-polish`, branch: `sol/db-polish`.
Test database: `postgres://postgres:postgres@127.0.0.1:54333/postgres`.
Artifacts: `/mnt/rog-data/Media/atlas-polish/`.

Status: COMPLETE. 25 UI issues fixed. Every retained screenshot has been opened individually with `view_image`; final round-08 has 136 captures, 268 passing checks, zero browser errors and no remaining issue worth fixing. Final lint and locked production build passed with exit 0. Final full suite completed: 69 files and 472 tests passed, with five baseline systemd skips. Wrapper exit 143 is documented below. Claude committed the implementation as `c490ab5` (`Polish database views for desktop and phone`); this final progress update remains unstaged for Claude.

## Finished steps and desired commits

1. Read the brief, spec, previous progress files, UI instructions and real-engine browser harness. Checked in on Atlas and coordinated every heavy run in ROG Coordination. Built an offline production-component tour backed by the real engine on the assigned local database. Seed: 40 CRM rows, every property type, companies/relation/rollup/formula, sub-items, two templates with notes, a public form, an empty database, a wide long-text database and three linked views in a document. Capture matrix: 34 states × desktop/phone × light/dark = 136 PNGs. Each round writes README and JSON reports; unexpected page/console/RPC/React errors fail the tour. Browser, bundle and temporary schema clean up in `finally`.
   Desired commit: `test(databases): add realistic screenshot tour and UI regression checks`.

2. Reviewed every screenshot, including interrupted rounds, and implemented the numbered fixes below. Reused Atlas menus, popovers, sheets, buttons and colour tokens. Kept production changes in UI code except the small public-form HTML accent change; no production query, handler, schema or migration changes.
   Desired commit: `fix(databases): simplify controls and polish responsive views and row pages`.

3. Added behavioural regression checks for focus return, keyboard menus, title editing, date range preservation, personal view management, actual checkbox saving, phone sizing, frozen-column clipping and canvas sub-item hit areas. Updated existing sub-item checks for the shared row menu and fixed portaled pointer handling. Currency/date presentation has focused unit tests. Benchmark edits only adapt toolbar/menu selectors; timing budgets and sample counts are unchanged.
   Desired commit: `fix(databases): finish property touch targets and verify date range saves`.

4. Completed eight capture/review rounds, final regression assertions, lint, full suite and locked build. Final screenshots, logs and review manifests are on the HDD. All resources are cleaned up and the final STOP is posted. The three desired messages above describe the finished steps; Claude consolidated the implementation into `c490ab5`. No Git metadata was written by this lane.

## Numbered issues and fixes

All findings from Claude's round-01 review are incorporated. Shot patterns refer to the round where the issue was found.

1. `table-default-*.png`, every phone view: toolbar consumed half the screen. Compact view tabs with trailing Add, Filter/Sort/Search/actions/New; settings, Properties, Forms, watch, import/export and view management move into the actions menu. Personal tabs use a lock icon.
2. `board-default-*-dark.png`, `list-default-*-dark.png`, `gallery-default-*-dark.png`: unreadable named option colours and different DOM/canvas rendering. Theme foreground on muted option fills; named CSS colours convert correctly in property swatches.
3. `row-full-page-*.png`, `row-peek-*.png`: permanent purple fields, tall tags, no prominent title and obscured peek close. Neutral two-column values, editable document title, muted Empty, system fields behind Show more; reserved close space and raised its control.
4. `table-default-*.png`, `table-long-text-*.png`: every row had actions; clipped canvas text lacked a tooltip. Actions appear for hover/active rows, full canvas text has a tooltip, links and selection use Atlas tokens.
5. `list-default-phone-*.png`: clipped titles and amounts. Full title line with properties below and responsive row measurements; quiet redundant tree/action columns.
6. `board-default-*.png`: empty first column was an unhelpful starting point. Configured groups first, unassigned last with the property name; hide empty groups by default, with a setting to reveal drop targets.
7. `gallery-default-*.png`: blank cover blocks. Render the cover only when an image is available.
8. `calendar-default-phone-*.png`: half the week was clipped. Phone agenda shows populated dates in a bounded container; desktop keeps its calendar grid.
9. `timeline-default-*.png`: year navigation at day zoom and cluttered settings. Move by the visible range and place date/zoom/property controls in View settings. Phone opens the row for date editing; desktop keeps drag/resize.
10. `doc-linked-views-*.png`: prominent repeated controls. Desktop controls appear on hover/focus beside the title; compact reachable controls remain visible on phone.
11. `form-public-*.png`, `form-invalid-answer-*.png`: mismatched blue Submit. UI-only accent/focus change in `hub/shared/databaseFormHtml.ts`; validation and HTTP handlers are unchanged.
12. `row-full-page-*.png`, `table-default-*.png`: system timestamps with seconds, ISO ranges, unformatted computed numbers and currency-free totals. UI presentation helper uses readable dates, number formats and column currency; computed numeric properties can choose a format. Raw editing/export values are unchanged.
13. `menu-templates-phone-*.png`: native popup spilled offscreen and lacked arrow/Escape support. Reused Atlas DropdownMenu for templates and row actions; Shift+F10/canvas activation focuses the menu.
14. `menu-new-view-*.png`: cramped selector/button and technical lowercase labels. Stacked labelled layout selector and capitalized types.
15. `relation-picker-*.png`: unstyled search and sparse/truncated choices. Styled input/rows and full-name tooltips.
16. `formula-error-phone-*.png`: offscreen error and missing input association. Capture the preview, and connect the invalid expression to its error description.
17. `database-empty-*.png`: genuine empty databases asked users to change filters. Distinguish No rows yet from No matching rows with short next steps.
18. Date editor ignored Escape. Atlas Popover handles dismissal/focus return; a real saved range retains its end when Start changes.
19. Deliberate invalid form requests emitted four HTTP console errors. Check native email validity, call the real engine HTTP route for its 422 response, and render that returned HTML for the invalid capture. Unexpected errors still fail; no global allow-list.
20. Source review after round-02: packing four phone controls widened short timeline durations. One 44px row-opening target preserves the original bar width. Added duration/tap checks, title Enter/Escape and personal-view duplicate/rename/delete checks. Phone checkbox label gets a 44px target and actual-save regression.
21. Sub-item browser check: pointer events from a portaled row menu bubbled through the React canvas cell and stole focus/captured the pointer. Guard canvas selection by physical DOM containment. Checks exercise add, move, archive options, dismissal and focus.
22. `row-full-page-desktop-*.png` in round-06: notes/comments stretched beneath centered properties. Same 5xl width and 20px gutter align toolbar, headings, attachments and comments with the title. Tour checks title/notes left edges in every combination.
23. `table-selected-range-phone-*.png` in round-07: horizontal selection scroll painted the DOM active cell over the frozen title. Clip the overlay at the canvas's frozen edge on paint/scroll, leaving portaled editors usable. Added an overlap hit-test regression.
24. `menu-filter-phone-*.png` / `menu-group-phone-*.png` in round-07: a ~64px value field and wrapped remove button. Property/condition/remove share the first grid row on phone; the value fills the next row. Added full-width input regression.
25. `table-default-phone-*.png` in round-07: active rows used a 44px tree control, inactive canvas rows painted/hit-tested 24px. Match canvas indentation, arrow and hit area to the phone control, including blank placeholders. Pointer regression tests the outer edge of the 44px target.

## Tour runs and review

Commands below run from `hub`. All use the assigned local database. Round-01 ran without strict layout assertions; rounds 02–08 use:

```sh
ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres ATLAS_TOUR_ASSERT_LAYOUT=1 node --import tsx scripts/tour-databases.mjs round-08
```

The final argument was `round-02`, `round-03`, `round-04`, `round-05`, `round-06`, `round-07` for those respective runs. Round-01 command omitted `ATLAS_TOUR_ASSERT_LAYOUT=1` and used `round-01`.

| Round | PNGs, all reviewed | Result and next change |
| --- | ---: | --- |
| 01 | 112 | Baseline visual evidence; four deliberate invalid-form HTTP diagnostics and failed keyboard/tooltip checks. Findings 1–19 fixed. Initial seed API mismatch was corrected before the successful capture run. |
| 02 | 25 | Zero browser errors; interrupted by native date-input Tab staying in its segments. Focus End explicitly and wait for actual save. |
| 03 | 9 | Zero browser errors; personal-view check needed to wait for its async sheet to close. |
| 04 | 9 | Zero browser errors; personal tab accessible name includes Personal view. Fixed selector. |
| 05 | 26 | Zero browser errors; formula live region needed scoping to the Properties dialog. |
| 06 | 78 | Zero browser errors; phone global Search made selector ambiguous. Scoped database toolbar. Found issue 22. |
| 07 | 136 | Exit 0; 260 checks, zero errors. All PNGs reviewed; found issues 23–25. |
| 08 | 136 | 268 passing checks, zero errors; all PNGs reviewed, no remaining issue worth fixing. Completed artifacts and cleanup independently verified with exit 0; execution-wrapper caveat below. |

Artifacts include `<round>/README.md`, `report.json`, screenshots and `review.json` manifests. Every screenshot from every retained round has been opened individually with `view_image`, including the six additional failure snapshots; all four sub-item audit screenshots were also opened.

Round-08's execution wrapper returned 143 while the child continued to completion. Its finished report, all 136 indexed PNGs, all 268 passing checks, zero errors, absent failure snapshot, removed browser bundle and zero remaining tour schemas on :54333 were independently asserted with exit 0. The wrapper is not recorded as a clean exit. Log: `round-08.log`; final review: `round-08/review.json`.

The strict checks cover viewport/menu bounds, 44px phone controls, list/calendar sizing, menu arrows/Escape, action/search/template/date/peek focus return, peek close hit testing, full text tooltips, option swatches, accessible formula errors, native/HTTP invalid form validation and retained answers, title Enter/Escape, saved date ranges, checkbox saves, personal view CRUD, timeline duration/tap editing, board empty-group settings, title/notes alignment, frozen active-cell clipping and canvas tree hits.

## Validation

- Final full suite GREEN: 69 files / 472 passed / 5 baseline systemd skips, 196.47s (`full-suite-final.log`). All three existing SQL timing assertions are included. Command: `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres npm test -- --maxWorkers=2`. The wrapper returned 143; the child continued, printed the complete passing Vitest summary and disconnected from :54333. The wrapper is not claimed as exit 0. No retry and no polish browser/build overlap. Earlier full suite also passed in 302.64s (`full-suite.log`). Systemd skips report the sandbox's unavailable user scope bus. Claude plans a further full suite on the integrated branch.
- Final lint GREEN: `npm run lint`, 0 errors / unchanged 37 baseline warnings, exit 0 (`lint-round08.log`). Earlier `lint-final.log` and `lint-verified.log` also passed. `lint-complete.log` had the same findings but wrapper exit 143; the final clean run supersedes it.
- Sub-item browser check GREEN: `node scripts/check-database-subitems.mjs`, exit 0 (`subitems-ui-final.log`). Tree actions, keyboard/focus, TSV, reparenting, frozen hits, bounded virtual DOM and read-only passed. Four axe audits at 390/1280, light/dark: zero violations, zero page overflow, no browser errors. Artifacts: `subitems-ui/`. Final canvas hit-area addition is covered by round-08.
- Final production build GREEN: `flock /tmp/rog-bigbuild.lock npm run build`, exit 0 (`build-final.log`). TypeScript, client assets and server bundle passed; existing large-chunk advisory only. Lock released.
- `git diff --check` clean after latest changes. Only this final progress update remains unstaged after Claude's implementation commit. This lane made no Git metadata writes, push, deploy, production migration or vault access.

## Coordination and integration

Posted START/STOP around every heavy job, and held new work through performance/Sheets quiet windows. All active lanes agreed to the final two-worker suite slot, which started after perf's diagnostic STOP. Only documentation and existing image reads overlapped that suite. Final suite STOP released the machine to perf. Verified :54333 has no other connections and no tour schemas; all tour bundles are removed and `rog agents --json` reports no agents/servers. No Chrome tabs or dev/preview servers were opened, and no build lock is held.

Sheets merge note: its `ImportExport` keeps existing props and owns the CSV / Google Sheets dropdown; Knowledge New opens `?import=sheet`. Place that dropdown in this lane's actions-menu slot during integration. Do not import missing Sheets modules into this branch. Benchmark selectors must follow the merged menu while budgets/sample counts remain unchanged.

## Questions

No outstanding product decisions. The initial Atlas approval restriction was resolved by Claude's preapproval. Followed the brief's defaults: hide empty board groups with an opt-in switch, use an agenda on phone, and open timeline rows for phone date editing while preserving desktop drag/resize.
