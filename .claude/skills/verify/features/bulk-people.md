# Changing several members, keys, connections and runs

Owners and admins tick people and agents, keys, MCP connections or runs and act on them together, with the same
selection bar every list uses (KOB-147). Each change is checked as one change is: one refused is skipped, and the
toast names it and says why.

## Sub-features

- `bulk-members` Settings › Members & access: tick people and agents (never your own row), then "Role" (Owner for
  an owner, Admin, Member, Guest) or "Remove" with one confirm. Making an agent admin is skipped.
- `bulk-keys` Settings › Devices: device keys and, for an owner, workspace API keys, ticked together; "Revoke" with
  one confirm. Agents on them are cut off and runs waiting for them end.
- `bulk-connections` Agents › MCP connections (and `/connections`): your own clients; "Revoke" with one confirm.
- `bulk-runs` Agents › Runs: runs still waiting or going; "Stop" with one confirm.

## How to get to it (user POV)

- Hover a row (or, on a phone, look at its left edge) for its tick box; Shift ticks a range. The bar shows
  "N selected", the actions, and Clear; Esc clears too.

## Driving it with atlas-verify

`run .claude/skills/verify/features/bulk-people/journey.mjs` (and `--phone`). It needs the real local app.

- **Setup.** Device keys over `keys:create`, an agent checked in on each over `/api/agent`, a second person through
  `../as-person.mts` with a room code, and queued runs over `runs:start`.
- **MCP connections.** Remote MCP needs an HTTPS origin and the verify server is plain HTTP, so
  `bulk-people/connect-mcp.mts <schema> <state.user> <workspace id> <names…>` registers clients and consents as
  Verify Owner in-process, with a synthetic HTTPS origin that is never fetched.
- **Handles.** Boxes are `Select <name>` (members, keys) and `Select: <name>, …` (runs, connections). Bars are
  toolbars "Selected members", "Selected keys", "Selected runs", "Selected connections".
- **Proof.** Every change is read back: `members:list` roles and rows, `runs:list` statuses, `mcpOAuth:list`
  `revoked`, `keys:list` `revoked`, and a revoked key's `/api/agent` call answered 401.

## Gotchas

- One device key carries one device agent; a second name on the same key is refused.
- The bar sits in a dock after the list (`SelectionDock`): stuck to the bottom of the screen while the list runs
  past it. Toasts move above it.
- Wait for a confirm dialog to close before the last screenshot.
