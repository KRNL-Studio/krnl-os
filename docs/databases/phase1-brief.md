# Atlas Databases, Phase 1: build brief

Build Phase 1 of `docs/databases/spec.md` in this worktree. The spec is the product contract; this brief adds the decisions, the codebase facts you need, the milestones and the bar each must meet. Read `hub/CLAUDE.md` and `hub/AGENTS.md` first.

## Decisions already made (from the spec's open questions)

- Databases live **inside Knowledge**: the Knowledge library lists databases beside docs, and **New → Database** creates one (in the workspace or a project, optionally a folder).
- Databases **reuse the Docs access level** (view, comment, edit) through the existing project/folder access (`hub/convex/lib/access.ts`, `access(ctx, me).at(place).docs`). No new permission.
- Number columns pick their format per property; currency offers ₹ (default) and $.
- Forms, templates, relations, rollups, formulas, timeline, embedded views, Notion and Google Sheets import are **Phase 2: do not build them now**. Leave the data model ready for relations (row ids in values) but ship no UI for them.

## Phase 1 scope

18 property types (spec table, Phase 1 rows); table, board, list, gallery and calendar views; filters (nested and/or), multi-level sorts, grouping, hidden properties, in-database search, column totals; saved shared views as tabs; rows open as pages (side panel and full screen, same editor as docs, created on first open); CSV import (type inference, mapping, key-column upsert, progress) and export (CSV of a view, JSON archive); paste ranges from Google Sheets into the table; agent tools; per-cell change history with batch undo; live updates of changed rows only; row titles and text in knowledge search.

## Codebase facts you will need

- Server functions are written with Convex's API in `hub/convex/` but run on Atlas's own engine on Postgres (`hub/server/engine/`). Every app table is stored as rows of one `atlas.documents` table (`tbl`, `id`, `creation_time`, `doc jsonb`). Declared indexes become expression indexes; search indexes are GIN over `to_tsvector('simple', left(field, 100000))`.
- **New tables must be pinned** in `APP_NUMBERS` in `hub/server/engine/registry.ts` (next free numbers after 10109), or existing ids shift. `registry.test.ts` checks this.
- After adding, renaming or removing a file in `hub/convex/`, run `npm run codegen`. Never run `npx convex`.
- The engine only queries through declared indexes. The spec's **view query path** (filters and sorts on arbitrary properties) needs a new, safe SQL path: parameterized SQL over `atlas.documents` rows of the database, with values addressed as `doc->'values'->'<propertyId>'`. Property ids and operators must be validated against the database schema and an allowlist; user values only ever go in as parameters. Do the permission check in normal engine code first. Keyset paging, 100 rows a page; group counts and column aggregates in the same round trip. Add the indexes it needs (a GIN `jsonb_path_ops` on values for the database's rows is a good start) through `ddl()` in `hub/server/engine/sql.ts` so `npm run db:migrate` creates them.
- The browser data client is `hub/src/backend/client.ts`. Today a write invalidates whole queries by table and the client refetches them. Databases need row-level live updates: a change announces the row id on the database's topic and open views fetch only that row (spec: "never a refetch of the view"). `client.prefetch` and `hub/src/lib/prefetch.ts` exist for early loading.
- Docs: `hub/src/docs/` (DocPage, DocEditor, BlockNoteRender), synced through `hub/convex/prosemirror.ts`. Row pages should reuse this editor and sync, keyed by the row.
- Knowledge library page: `hub/src/docs/DocsPage.tsx`. Knowledge search: `searchFor` in `hub/convex/knowledge.ts` (add a row type).
- Agent tools: actions in `hub/convex/agentApi.ts` (`ACTIONS`, `READ_ACTIONS`); the shared tool catalog `hub/public/agent/atlas-tools.mjs` (used by the local kit and the remote MCP); remote MCP lists in `hub/server/mcp.ts` (`READ_ACTIONS`, `WRITE_ACTIONS`) and `hub/convex/agentApi.ts` (`REMOTE_READ_ACTIONS`, `REMOTE_WRITE_ACTIONS`). Agent keys reach all agent actions through `/api/agent`.
- UI is React + shadcn (`hub/src/components/ui`). Match existing pages (DocsPage, BoardsPage, IssuesPage) for layout, type and spacing; phone widths must work (see `hub/src/mobile.css`).
- New libraries you may add (MIT): `@tanstack/react-table`, `@tanstack/react-virtual`, `papaparse`, `@dnd-kit/*`. Ask in PROGRESS.md before adding anything heavier.

## Milestones (commit after each)

1. **Engine and data:** schema (databases, rows, views, changes), mutations with per-type validation, the view query path with filters, sorts, groups, aggregates, search and keyset paging, change log with batch undo, permissions. Tests, including a 10,000-row × 25-property seeded test showing filtered, sorted pages under 100 ms server-side on the local database.
2. **Table view:** virtualized grid; inline editors per type; keyboard navigation; multi-cell select with copy and paste (tab-separated, to and from Google Sheets); column resize, reorder, hide and freeze; property editor (add, rename, change type with conversion, options and colours); view tabs; filter, sort and group UI; totals; optimistic edits; row-level live updates.
3. **Board, list, gallery, calendar** views with the spec's behaviour (board drag between and within columns, swimlanes; calendar month and week, drag to reschedule, undated tray).
4. **Rows as pages:** side panel and full screen, properties header, the docs editor, comments and attachments.
5. **CSV import and export**, and paste-to-add-rows.
6. **Agents and search:** `atlas_db_*` tools (spec table) through agentApi and the catalogs above, with the dry-run rule for bulk updates over 50 rows; rows in knowledge search; `docs/remote-mcp.md` and README updated.
7. **Performance check:** a seed script for 10,000 rows × 25 properties and a scripted measurement of the spec's budgets that can run locally (Playwright is already a dev dependency). Report the numbers.

## Bar for every milestone

- `npm run lint` with 0 errors and no new warnings, `npm test` green, `npm run build` passing.
- Tests use the local test Postgres: `docker start atlas-test-pg` (port 54329). Never connect to production, never run migrations against it, never deploy, never push, never touch the vault or secrets.
- Match the surrounding code's style, naming and comment density. UI text is short, plain English.
- Security: permission checks on every read and write, including agent and remote paths; no SQL built from user strings.

## Progress log (required)

After each milestone, append to `docs/databases/PROGRESS.md`: what is done, the commit, test and lint results, any measured numbers, known gaps, and questions. If a product decision blocks you, write it under **Questions**, choose the most reasonable default, and continue. Keep going milestone by milestone until all seven are done or you are truly blocked.
