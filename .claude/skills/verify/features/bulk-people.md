# Changing several members, keys, connections and runs

Owners and admins tick people and agents, keys, MCP connections or runs and act on them together, with the same
selection bar every list uses (KOB-147). Each change is checked as one change is: one refused is skipped, and the
toast names it and says why.

## Sub-features

- `bulk-members` Settings › People: tick people and agents (never your own row), then "Role" (Owner for
  an owner, Admin, Member, Guest) or "Remove" with one confirm. Making an agent admin is skipped.
- `bulk-keys` Settings › Devices: device keys and, for an owner, workspace API keys, ticked together; "Revoke" with
  one confirm. Agents on them are cut off and runs waiting for them end.
- `bulk-connections` Your AIs › More › Select connections, then Disconnect with one confirmation.
- `bulk-runs` Agents › Runs: runs still waiting or going; "Stop" with one confirm.

## How to get to it (user POV)

- Hover a row or focus it to see its tick box. On a phone choose Select in the row menu. Shift ticks a range. The bar shows
  "N selected", the actions, and Clear; Esc clears too.

## Driving it with atlas-verify

`run .claude/skills/verify/features/bulk-people/journey.mjs` (and `--phone`). It needs the real local app.

- **Setup.** Device keys over `keys:create`, an agent checked in on each over `/api/agent`, a second person through
  `../as-person.mts` with a room code, and queued runs over `runs:start`.
- **MCP connections.** The core uses the verify URL as its loopback MCP origin.
  `bulk-people/connect-mcp.mts <loopback URL> <workspace id> <names…>` registers
  clients over HTTP and consents as Verify Owner. Open Your AIs for the list.
- **Handles.** Boxes are `Select <name>` (members, keys) and `Select: <name>, …` (runs). Bars are
  toolbars "Selected members", "Selected keys", "Selected runs". For connections, use More → Select connections in Your AIs.
- **Proof.** Every change is read back: `members:list` roles and rows, `runs:list` statuses, `mcpOAuth:list`
  `revoked`, `keys:list` `revoked`, and a revoked key's `/api/agent` call answered 401.

## Gotchas

- One device key carries one device agent; a second name on the same key is refused.
- The bar sits in a dock after the list (`SelectionDock`): stuck to the bottom of the screen while the list runs
  past it. Toasts move above it.
- Wait for a confirm dialog to close before the last screenshot.
