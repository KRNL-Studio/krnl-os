# Atlas Databases Phase 2, track A: relations, rollups and formulas

Build the computed side of databases from `docs/databases/spec.md`: Relation, Rollup and Formula properties.

## Milestones (one progress entry each)

1. **Relations:** a Relation property links rows in another database or the same one. Two-way by default: adding one creates the paired property on the other side, and both sides store the linked row ids and stay in step through every write path (UI, CSV import, paste, agent tools, undo). Picking linked rows uses a searchable picker that pages through the target database. Linked rows show as chips that open the row page. A person needs at least view access to the target database to see or pick its rows; rows they cannot see show as a count, never as titles. Deleting or archiving a row cleans its links, undoably. Filters: contains, does not contain, is empty, is not empty.
2. **Rollups:** count, count values, sum, average, min, max, earliest, latest and percent checked over a related property. Computed per page in the API, not stored, except when a view sorts or filters on one: then the value is stored on the row and refreshed when its inputs change (the spec's Engine section), so the view query stays in SQL.
3. **Formulas:** a per-row expression language that is safe by construction: a small parser and evaluator, with no `eval`, no `Function` and no access to anything but the row. Math, text, dates, comparison, `if`, `and`/`or`/`not`, `empty`, `length`, `contains`, `format`, `dateAdd`, `dateBetween`, `now`, `prop("Name")` and related values through relations. Typed results (number, text, date, checkbox) with clear errors shown in the cell. An editor with property autocomplete, a live preview on the first rows, and documentation of every function. The same stored-when-sorted rule as rollups. Limits on depth, length and evaluation steps.
4. **Agents and import:** the `atlas_db_*` tools read and write relations by row title or id and return rollup and formula values. The CSV import maps a column of titles to a relation. The JSON archive keeps relations between databases exported together.
5. **Performance check:** 10,000 rows with two relations, a rollup and a formula; filtered, sorted pages under 100 ms p95, plus the time to refresh stored values after an edit. Report the numbers.

## How this run works (all Phase 2 tracks)

Three Sol sessions build Phase 2 in parallel, each in its own worktree and branch off Phase 1 milestone 6 (`c4edb5d`). Phase 1 milestone 7 (performance) is still finishing on `sol/databases-phase1`. Claude merges the tracks afterwards, so **stay inside your track's scope** and keep shared files (`convex/schema.ts`, `convex/databases.ts`, `server/engine/registry.ts`, `src/databases/Views.tsx`, `public/agent/atlas-tools.mjs`) to small, additive edits: new fields, new cases and new files rather than rewrites or renames.

- Read `hub/CLAUDE.md`, `hub/AGENTS.md`, `docs/databases/spec.md`, `docs/databases/phase1-brief.md` and `docs/databases/PROGRESS.md` first. The Phase 1 brief's codebase facts and its **Bar for every milestone** apply unchanged.
- **Your own test database:** run every test with `ATLAS_TEST_DATABASE_URL` set to the URL below (export it in each shell). Never use port 54329; another session's tests run there.
- **Table numbers:** pin new tables in `APP_NUMBERS` only from your block below. Never reuse another number.
- **Git:** your sandbox cannot write this worktree's git metadata. Do not try to stage or commit, and do not work around it. When a milestone is done, record it in your progress file with the commit message you want; Claude commits for you.
- Never push, deploy, connect to production, run migrations against anything but your test database, or touch the vault or secrets. No new network services.
- Keep the performance budgets from the spec. Any change to the view query path must keep the 10,000-row × 25-property test under 100 ms p95, measured on your own test database.
- The machine is shared with three other sessions: run targeted tests while you work and the full suite once per milestone.
- **Progress log (required):** append to your progress file (below) after each milestone: what is done, the commit message, test, lint and build results, measured numbers, known gaps, and **Questions**. If a product decision blocks you, write it under Questions, choose the most reasonable default, and continue.

- Test database: `postgres://postgres:postgres@127.0.0.1:54331/postgres`
- Table numbers: 10120–10124
- Progress file: `docs/databases/PROGRESS-relations.md`
