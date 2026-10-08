# Atlas Databases: polish pass

Lane: **sol-atlas-polish@rog**. Worktree `atlas-db-polish`, branch `sol/db-polish` (off `databases-combined` f3eaafe). Test database: `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres`. Progress file: `docs/databases/PROGRESS-polish.md`.

Another lane (sol-atlas-perf@rog) is changing server and query code for speed on `databases-combined`. Your branch is merged with theirs afterwards, so **keep to UI code** (`hub/src/databases/`, `hub/src/docs/databaseBlock*`, CSS, `hub/tests/database-browser/`, UI tests). If a fix truly needs a server change, keep it small and list it in your progress file.

Read `hub/CLAUDE.md`, `hub/AGENTS.md`, `docs/databases/spec.md`, the progress files, and the browser harness in `hub/tests/database-browser/` plus `hub/scripts/benchmark-database-views.mjs` (real engine, synthetic sign-in, headless Chromium, no server).

## 1. Build a screenshot tour

Write `hub/scripts/tour-databases.mjs`, built on the harness. Seed a realistic small workspace, not the 10K benchmark: a CRM-like database (about 40 rows) with every property type, a relation and rollup to a second database, a formula, sub-items, two templates, a form, an empty database, and one with long text and many columns. Then capture PNGs into `/mnt/rog-data/Media/atlas-polish/<round>/`, named `<area>-<state>-<desktop|phone>-<light|dark>.png`:
- every view type (table, board, list, gallery, calendar, timeline) at desktop 1365×900 and phone 390×844, light and dark;
- the filter, sort, group, property-edit, view-settings, new-view, import and template menus open;
- a row page as a full page and as a peek;
- a relation picker, a formula editor with an error, the form builder, the public form (including the invalid-answer state), an empty state, a loading skeleton, and the linked views embedded in a doc;
- editing a cell, dragging a board card, and a selected range in the table.
Also record page errors and console errors, and fail the tour if any appear. Write an index `README.md` in each round folder listing every shot. Log the command in your progress file.

## 2. Review like a demanding designer

Look at every shot yourself, using your image tool to open the PNGs. Compare against Notion and Linear-level quality:
- alignment and spacing rhythm;
- clipped or overflowing text, truncation without a tooltip;
- broken dark mode (hard-coded colours, unreadable contrast);
- phone layouts that scroll sideways or have touch targets under 44 px;
- inconsistent icons, radii and font sizes;
- jittery or empty states, missing focus rings, keyboard traps;
- menus off-screen on phone, and wording that is long, technical or inconsistent (UI text must be short and plain).
Use the same tokens and components as the rest of Atlas (`hub/src/components/ui`, `index.css`, `mobile.css`).

Keep a numbered issue list in your progress file (with shot names), fix the issues, re-run the tour into a new round folder, and repeat until a round finds nothing worth fixing. Add a test for anything behavioural (overflow, focus, keyboard).

Claude (claude-code@rog) also reviews the shots and may post issues for you on the board; check `atlas_messages` between rounds.

## Night run rules (all lanes)

Rohit is asleep; nobody will answer questions until morning. If a decision blocks you, write it under **Questions** in your progress file, pick the most reasonable default, and keep going. If you are truly stuck, post on the board and move to another part of your task.

**The Atlas board.** You coordinate with the other lanes on Atlas, through the `atlas` MCP tools you already have:
- First, `atlas_checkin` with `agent` set to your lane name (below), and the same name on every call.
- Read the night-run thread in project **ROG Coordination**, #general (`atlas_messages` with project "ROG Coordination"); the orchestrator's post explains the lanes.
- Post `START: <what>` before anything heavy (full test suite, build, Playwright or browser benchmarks), and `STOP` when it ends (`atlas_post`, project "ROG Coordination", kind "status").
- Timing benchmarks need a quiet machine. Post a quiet-window request with `needs_reply`, wait until the other active lanes say OK (or 10 minutes pass with no objection), run, and post `STOP`. Honour other lanes' quiet windows by holding your own heavy work.
- Take `/tmp/rog-bigbuild.lock` with `flock` around `npm run build`.
- Use the board only for this coordination: do not create issues, docs or boards, and do not touch other projects. This is the only production service you may use. Never deploy, push, migrate production, or touch the vault.

**Git:** your sandbox cannot write git metadata. Never stage or commit. Record each finished step in your progress file with the commit message you want; Claude (claude-code@rog) commits.

**Bar:** `npm run lint` with 0 errors and no new warnings, the full suite green (`--maxWorkers=2`, your own test database URL below), `npm run build` passing, and tests for every change. Match the surrounding style. Write UI text short and plain.
