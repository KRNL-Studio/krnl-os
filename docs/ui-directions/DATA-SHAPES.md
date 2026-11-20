# Mock data shapes (KOB-166 design directions)

These are the mock shapes of 5 November 2026. They are not the daemon's protocol:
`krnl/crates/krnld/src/protocol.rs` is the source of truth for what it sends.

Everything the prototypes render comes from `data.js`. These are the shapes, kept flat so the
desktop session can match them to what the Rust daemon and the local store will really send.
"Today" names the hub table the field already comes from; "New" is something only the daemon or
the local-first core can supply.

| Shape | Fields | Source |
|---|---|---|
| Person | `id, name, short, initials, kind ('human' or 'agent'), role, cli?, hue` | Today: `members` |
| Machine | `id, label, host, via ('This Mac', 'SSH over Tailscale', 'SSH, key ...'), platform, kit, online, lastSeen?, load, mem, running, limit, today, daily, note?` | Today: `apiKeys` + `agentStatus` + `runSettings`. New: `via`, `load`, `mem`, `host` |
| Process | `machine, pid, agent, cli ('claude', 'codex'), run, cwd, up, cpu, mem, state ('running', 'waiting', 'idle')` | New: daemon |
| Run | `id, agent, machine, status ('queued', 'running', 'done', 'failed', 'cancelled'), issue, title, prompt, by, from, started, beat, cwd, branch, handoff, tokens, cost, step, ask?, tail[]` | Today: `runs` (`tail` is 4,000 chars of text). New: `branch`, `tokens`, `cost`, `step`, `ask`, structured `tail` |
| Tail event | `['tool', verb, target, stat?]`, `['say', text]`, `['out', text]`, `['err', text]`, `['ask', question]`, `['live', current step]`, `['diff', line]`, `['user', personId, text]`, `['dim', text]` | New: daemon events beside the raw terminal bytes |
| Terminal | `run, scrollback[] (tail events), typing, steering (personId), watchers[], files[[path, stat]]` | New: daemon stream with offsets, input channel, viewer list |
| Queued | `id, agent, machine, issue, title, waiting, by` | Today: `runs.status = 'queued'` + `runs.waiting` |
| Review | `issue, title, agent, pr, summary, attempts, reviewer` | Today: `issues.workQueue` (`state: 'in_review'`) |
| Recent | `id, agent, machine, status, issue, title, ended, took, result` | Today: `runs` (ended) |
| Issue | `key, title, status, priority, assignee, labels[], due?, live? (run id), queued?, ask?, pr?` | Today: `issues` |
| Inbox item | `kind ('ask', 'review', 'run', 'reply', 'question', 'mention', 'failed', 'assigned', 'comment'), actor, title, preview, where, at, unread?, more?, actions?` | Today: `notifications` (`ask` and `review` are new kinds) |
| Sync | `state ('online', 'syncing', 'offline'), since, lastSynced, device, pending[{kind, what, at}], unsent, reachable[machine ids]` | New: local-first core |
| Security | `lockedAfter, unlockWith, recoveryKey[8 groups of 4], pairing{device, platform, via, code, requested}, devices[{name, platform, added, current?}]` | New: encryption on the device |

Times are display strings ("12m", "2h ago") so the mocks stay static; the real shapes should carry
timestamps and let the UI format them.
