# Serialization aborts across workspaces

Status: proposal. Only the low-risk part (step 1 below) is in the code.

## What happens

Every mutation runs in a `SERIALIZABLE` transaction and is retried, up to 16 times, when Postgres
aborts it (`hub/server/engine/runtime.ts`, `mutate`). Mutations in two different workspaces share
no rows, yet they still abort each other.

`hub/server/contention.test.ts` reproduces it. Two people post in their own workspaces at the
same moment, 20 times. On a fresh database, 19 of the 20 pairs abort once and are retried.

## Why

Postgres's serializable mode (SSI) records what each transaction read as predicate locks, called
SIREAD locks. It aborts one of two concurrent transactions when each wrote something the other
had read. Those locks are often coarser than a row:

- **B-tree indexes are locked by page.** Reading one row through an index locks the whole leaf
  page that holds its key.
- **Row locks become page locks.** When a transaction reads more than two rows on one heap page
  (`max_pred_locks_per_page`, default 2), Postgres locks the whole page instead.
- **Every table is one table.** All app tables live in `atlas.documents`, with one primary key
  index. Small, hot tables (users, members, channels, workspaces) share heap pages and primary key
  pages across workspaces. Updating a row never stays on its page as a HOT update, because the
  expression indexes cover `doc`. So it writes new index entries, often into the very pages other
  transactions have read.

Here is what one `messages.send` held just before commit, from `pg_locks` in the reproduction:

```
page  documents                              0
page  documents_pkey                         1
page  ix_members_by_userid_and_workspaceid   1
page  ix_users_by_tokenidentifier            1
```

The other workspace's send updates its channel (`lastMessageAt`) and inserts a message. That
writes into heap page 0 and primary key page 1, and so do we. Each transaction has written what
the other read, so Postgres cancels one of them as the "pivot".

On a large table the same rows spread over more pages, and the rate falls. With 20,000 extra
messages in the reproduction, the aborts stopped. They do not go away, though. Rows created around
the same time, such as a new team's user, member and channels, share pages. Hot rows, such as a
channel's `lastMessageAt`, are updated on every post. A busy hour gives many chances for overlap.

## Proposal, in order of risk

1. **Measure, and keep transactions short (done).**
   - Change notices are now sent after commit, not inside the transaction (`configure` and
     `announce` in runtime.ts). The transaction no longer writes to `realtime.messages`, and a
     retried attempt sends nothing. Working out the topics still happens inside it, a few primary
     key reads.
   - Every retry is counted (`conflicts` in runtime.ts).
   - A mutation that needed four or more attempts is logged as
     `[engine] mutation in app committed after N attempts`. Each log line now starts with the
     request's id, which leads to the call that collided.
   - None of this changes the isolation level or what a mutation sees.
2. **Raise `max_pred_locks_per_page` and `max_pred_locks_per_relation`.** These are server
   settings (`postgresql.conf`, or Supabase's database settings). They keep row-level SIREAD locks
   for longer before Postgres falls back to page locks. Cost: more shared memory for locks. Try it
   on a staging copy with the log from step 1 before and after.
3. **Partition `documents` by table** (`partition by list (tbl)`). Each app table then gets its own
   heap and its own primary key index. Users, members and channels no longer share pages with each
   other or with messages. The engine's queries already filter on `tbl`, so they stay the same. The
   migration is a copy into a new partitioned table and a rename, during a short write freeze.
4. **Keep each workspace's rows apart.** Hash-partition the hot tables by `workspaceId`, or give
   small tables a low `fillfactor`, so that two workspaces rarely share a page. This is a bigger
   change: rows found through `VIA` (`issueActivity`, `boardOps`) have no `workspaceId` to
   partition on, and every primary key lookup would need to name it.
5. **Read the caller's identity outside the transaction.** Every mutation reads `users` and
   `members` to find the caller, and those reads hold SIREAD locks on hot, shared pages. Reading
   them from a snapshot taken just before the transaction would drop those locks. The cost is a
   small window in which a member removed mid-request still acts once. That is a semantic change,
   so it needs its own review.

Not proposed: lowering the isolation level to `REPEATABLE READ` or `READ COMMITTED`. The app's
functions are written against Convex's guarantee that a mutation behaves as if it ran alone. Many
read-then-write checks (limits, unique names, claims) would become races without it.

## How to tell it worked

The reproduction test is marked `test.fails`. It passes while the aborts happen. When a change
removes them, it starts failing, and should then become an ordinary test. In production, the
"committed after N attempts" log lines should become rare.
