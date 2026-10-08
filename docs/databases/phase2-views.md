# Atlas Databases Phase 2, track B: timeline, linked views in docs and personal views

Build the remaining Phase 2 views from `docs/databases/spec.md`.

## Milestones (one progress entry each)

1. **Timeline view:** rows as bars from a start date to an end date (a date range property, or two date properties), at day, week, month and quarter zoom. Drag a bar to move it and drag its edges to change dates, optimistically, keeping time zones as the calendar view does. A table of chosen properties on the left that can be hidden. Grouping into swimlanes. Rows with no dates in a side tray, draggable onto the timeline. Today line, jump to today, smooth horizontal scroll. Virtualized rows: 10,000 rows at 60 fps. Optional dependencies are out of scope (they need relations, built in parallel by another session).
2. **Linked views in docs:** a BlockNote block that embeds any view of any database the reader can see, with its own filters, sorts and visible properties stored in the block, not in the source view. It renders with the same view components, live, and rows open as row pages. Insert it from the slash menu ("Database view") with a picker of databases and views. Readers without access see a "No access" placeholder, never data. Agents' doc reads show the block as a readable reference (database name, view, link), and `atlas_doc_write` can keep or add one. Doc export and the knowledge archive keep it.
3. **Personal views:** a view can be shared (the Phase 1 default) or personal to its creator. Personal views show only to their creator, in their own tab group, and can be duplicated into a shared view by someone with edit access. Changing filters or sorts on a shared view as a viewer (no edit access) applies to that person only, for their session, with a "Save as personal view" action.
4. **Polish:** view settings for the new views on phone widths (`src/mobile.css`), keyboard access, empty states, and loading skeletons that match the existing views.
5. **Performance check:** timeline open, scroll and drag on 10,000 rows, and a doc with three embedded views opening warm. Report the numbers against the spec's budgets.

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

- Test database: `postgres://postgres:postgres@127.0.0.1:54332/postgres`
- Table numbers: 10125–10129
- Progress file: `docs/databases/PROGRESS-views.md`
