# Atlas: bounded document revision storage

Lane: **sol-atlas-diary@rog**. Worktree `atlas-diary`, branch `sol/diary-revisions` (off `main`). Test database: `ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54332/postgres`. Progress file: `docs/PROGRESS-diary.md`.

Read `hub/CLAUDE.md` and `hub/AGENTS.md`, then the revision code: `hub/convex/prosemirror.ts` (`recordDocument`, `EDIT_SESSION_MS`), `hub/convex/knowledgeTransport.ts`, `hub/convex/knowledge.ts`, `hub/convex/knowledgeRestore.ts`, `docRevisions` in `hub/convex/schema.ts`, and the doc tools in `hub/public/agent/atlas-tools.mjs`.

## The problem (production numbers, 9 Oct 2026)

One agent's diary page ("Codex income run — diary and lessons") was appended to through the night with `atlas_doc_write` (mode append). It now holds **51 revisions totalling 11 MB**, about 215 KB each, over 9 hours. That is 11 of the 14 MB of revision storage in the whole workspace. Each append stores a full copy of the document (Markdown and blocks), so storage grows with the square of the page's length. People's edits are already merged into one revision per 10-minute session; agent writes are not.

## What to build

1. **Bounded growth for repeated writes:** consecutive writes by the same author (agent or person) to the same document within a session window become one stored revision, as people's edits already do. Choose the window and say why. A long-running agent's diary should end up with a handful of revisions per hour at most, never one per append.
2. **Keep every guarantee agents rely on:**
   - `expectedRevision` / `baseVersion` optimistic concurrency must still reject stale writes and accept fresh ones, including two agents writing to the same doc.
   - Revision lists and restore must still work.
   - A write from a different author, a restore, or a status change must still start a new revision.
   - Document and test exactly what a revision number means after this change.
3. **Smaller revisions:** check whether storing both Markdown and blocks in every revision is needed. If one can be derived from the other at restore time without loss, store one; otherwise compress or keep only what restore needs. Measure the size per revision before and after on a 200 KB document.
4. **Thin existing history:** a script, `hub/scripts/compact-revisions.ts`, that reports what it would remove by default (dry run) and changes data only with `--apply`. It thins over-dense history, keeping the first and latest revision, every restore point, and at most one revision per author per hour. Run it only against your test database, with a seeded copy of the diary scenario (51 appends of growing text). Claude will run it on production later. Report bytes before and after.
5. **Tests** for all of the above, including a 51-append simulation that asserts storage stays bounded.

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
