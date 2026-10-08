# Atlas Databases: import from Google Sheets

Lane: **sol-atlas-sheets@rog**. Worktree `atlas-db-sheets`, branch `sol/db-sheets` (off `databases-combined`: Phase 1, all Phase 2 tracks, combined). Test database: `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54331/postgres`. Progress file: `docs/databases/PROGRESS-sheets.md`.

Read `hub/CLAUDE.md`, `hub/AGENTS.md`, `docs/databases/spec.md` (Import and sync), and the CSV import code (milestone 5 in `docs/databases/PROGRESS.md`) first.

## What to build

There are no Google credentials for Atlas, so the import works with sheets shared as **"Anyone with the link can view"** (or published to the web), through Google's CSV export.

1. **Import from a link:** in the database's import menu, add **Import from Google Sheets**. You paste a sheet link, pick a tab when the sheet has several, then land in the existing CSV import flow: type inference, mapping, new columns, key-column upsert, 500-row batches, progress and retry. Re-importing the same sheet with a key column updates rows instead of duplicating them. "New database from a Google Sheet" works the same way.
2. **Server fetch, safely:**
   - Accept only links whose host is `docs.google.com` with a `/spreadsheets/d/<id>` path. Parse the sheet id (and `gid`), then build the export URL yourself: `https://docs.google.com/spreadsheets/d/<id>/export?format=csv&gid=<gid>`. Never fetch a URL the user typed.
   - Follow redirects only to `docs.google.com` and `*.googleusercontent.com`, over https.
   - Time out after 20 s, cap the response at 20 MB, and rate-limit per member.
   - Tabs: read the sheet's tab names and gids from the same public sources, or fall back to the first tab with a clear note.
   - The caller needs edit access to the target database, checked in normal engine code.
3. **Clear failures:** a private sheet (Google returns a sign-in page or 401/403) → "This sheet isn't shared. In Google Sheets choose Share → Anyone with the link → Viewer, or download it as CSV and import that." Also handle a bad link, a deleted sheet, too big, and timeout.
4. **Agents:** an `atlas_db_import_sheet` tool (and agent API action) taking a database, a sheet link, an optional tab and an optional key property. Columns map by header name to existing properties; unknown columns are reported, not created, unless `create_properties: true`. Use the same dry-run rule as bulk updates above 50 changed rows. Add it to the shared tool catalog (`hub/public/agent/atlas-tools.mjs`), the agent dispatch, and the remote MCP read/write lists.
5. **Tests:** mock the fetch for unit and integration tests: link parsing, host and redirect rules, size and time limits, private-sheet detection, tab parsing, upsert re-import and permissions. Add a live check script (not in `npm test`) against Google's public sample sheet `https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit`, and run it once.
6. Document it in `docs/remote-mcp.md` and the README's database section.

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
