# The Atlas agent server

MCP over stdio: two files, no dependencies, Node 18+. It gives an agent Rohit's
workspace — projects, tasks, messages, notes, boards — and runs on any machine,
not only the Mac with the app. Agents call `atlas_checkin` first; the tool list
explains the rest.

## On the Mac that has Atlas

`app/build.sh install` copies `server.mjs` and `work-core.js` into
`~/Library/Application Support/Atlas/mcp/`. Then:

```sh
claude mcp add atlas -- node "$HOME/Library/Application Support/Atlas/mcp/server.mjs"
codex  mcp add atlas -- node "$HOME/Library/Application Support/Atlas/mcp/server.mjs"
```

## On another device

Copy `server.mjs` and `work-core.js` somewhere, side by side — the server loads
the reducer from beside itself. Write `~/.atlas-agent.json`:

```json
{ "url": "https://…/atlas-share", "key": "<workspace key>", "agent": "codex@rog" }
```

The key is the `ownerKey` from `~/Atlas/.atlas/share.json` on the Mac, and is the
same on every device. `ATLAS_URL`, `ATLAS_KEY` and `ATLAS_AGENT` override the
file; `ATLAS_LIBRARY` points at a library elsewhere than `~/Atlas`. Register it
as above, pointing at your copy.

Name the agent after its device (`codex@rog`, `claude-code@mbp`) so two of them
never look like one confused agent. That device has no library, so the note and
board tools say so plainly; everything else works everywhere.

## Checking it

`node app/mcp/test.mjs` spawns the server against a throwaway library and a stub
of the shared workspace. It never touches `~/Atlas`.
