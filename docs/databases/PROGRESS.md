# Atlas Databases — Phase 1 progress

Worktree: `atlas-databases`. Local tests use Postgres on `127.0.0.1:54329`. No production connections, deployment, push, or secrets changes.

## Milestone 1 — Engine and data

- Added pinned database, row, shared view, and per-cell change records (table numbers 10110–10113). Values use stable property IDs and support all 18 Phase 1 property types. Relations remain out of scope.
- Added database and row mutations, automatic properties, typed validation, key-column upsert, shared view configuration, conversion history, and bounded change-history paging.
- Added a parameterized SQL query path with validated properties/operators, nested filters, multi-level sorts, full-text search, keyset paging (100 rows by default), group counts, and column aggregates in one SQL round trip. Migration DDL includes partial values GIN and database/manual-order indexes.
- Every read and write uses the existing Docs ACL, including project and private folder restrictions. Tests cover outsiders, cross-database row IDs, unsafe inputs, paging with missing values, rollback, and concurrent edits to different cells.
- Batch undo pages through history, records its own batch, skips later conflicting cell edits, and protects created rows that have subsequent changes.
- Correctness and performance tests are separate ordered Vitest projects. The performance project runs last to avoid timing concurrent test-schema migrations and writes.
- Commit pending: `feat(databases): add typed storage and permission-checked view engine`. Git staging was denied because the linked worktree metadata is read-only.
- Validation: 44 test files green, 394 tests passed and 5 existing environment skips; lint passes with 0 errors and the baseline 37 warnings; build passes.
- Measurement: 10,000 rows × 25 properties, 5,000 filtered matches, two sorts, three groups, sum, 100-row first page. Final standalone Postgres execution p95: 70.7 ms (20 samples); full-suite performance assertion also passes. Unisolated concurrent-suite measurements reached 140.2 ms, which led to the ordered performance project.
- Known gaps: table and other view UIs, row pages, import/export, agent tools, and browser performance measurements belong to milestones 2–7.

## Questions

- **Validation blocker (milestone 2):** local `atlas-test-pg` entered recovery mode while the UI was being built. The targeted backend tests failed to connect at 21:28 IST. Docker logs show active recovery/fsync progress; leaving recovery running. Added per-test disposal of the harness’s own schemas to avoid further fixture accumulation.

- **Commit blocker:** `git add` cannot create `/home/rohit/Coding/atlas/.git/worktrees/atlas-databases/index.lock` (`Read-only file system`). This conflicts with the session’s listed writable root for `atlas/.git`. Implementation can continue, but committing each milestone requires writable linked-worktree Git metadata. Asked for the session permission to be corrected; no permission-bypass workaround is being used.

- No product blocker. Brief decisions govern Knowledge placement, Docs permissions, and default ₹ currency.
- Performance runs need isolation from the correctness suites' simultaneous DDL and writes. Default `npm test` now runs the latency suite after correctness tests; the 100 ms assertion is retained.
