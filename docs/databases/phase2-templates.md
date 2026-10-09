# Atlas Databases Phase 2, track C: templates, sub-items and forms

Build the row-creation side of Phase 2 from `docs/databases/spec.md`.

## Milestones (one progress entry each)

1. **Templates:** per-database templates with preset property values and a page body, such as "New inbound lead" or "Weekly content brief". Create, edit (in the row page editor), duplicate, delete and reorder them; one can be the default for new rows. **New** has a menu to pick a template. Templates may use `@today`, `@now` and `@me` in values. Board, list, gallery and calendar "add" buttons honour the column or date they were pressed in on top of the template. Agents: `atlas_db_rows_add` takes an optional template name.
2. **Sub-items:** a row can have child rows (a parent property, stored as a row id). Table and list views show children nested under their parent, collapsible, with indentation; create a sub-item from a row's menu or with Tab on a new row. Filters keep a matching child's parents visible (dimmed). Moving a parent moves its children. Archiving a parent asks whether to archive the children. Depth limit 5.
3. **Forms:** a form for a database: choose the properties it asks for, their order, labels, help text and required flags; set hidden defaults (Status = New, Source = Website). A form has a public link, **off until someone with edit access turns it on**, that works without sign-in, so the website and ads can capture leads. Each submission becomes a normal row (created by "Form: <name>"), applies the default template if any, and notifies the database's watchers. Spam protection: a per-IP and per-form rate limit and a hidden honeypot field; submissions that fail are dropped silently. The public page is a plain, fast, accessible page in Atlas's style, works on phones, and reveals nothing about the database beyond the form. A thank-you message or redirect after submit. Turning the link off, or regenerating it, stops the old one immediately.
4. **Agents:** `atlas_db_*` tools can list templates and forms and create rows from a template. Agents cannot turn a form's public link on.
5. **Tests and checks:** permission tests for every new write path, public form abuse tests (rate limit, honeypot, oversized and malformed input, disabled link), and a nested-table performance check at 10,000 rows with 2,000 sub-items. Report the numbers.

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

- Test database: `postgres://postgres:postgres@127.0.0.1:54333/postgres`
- Table numbers: 10130–10134
- Progress file: `docs/databases/PROGRESS-templates.md`
