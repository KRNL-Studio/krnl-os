# Agents and runs

Agents are named instructions that run on a connected device's Claude Code or Codex. Runs show
every time an agent starts, live. MCP clients connect here too.

## Sub-features

- `agents-device` connects a device ("Connect a device").
- `agents-new` makes a named agent ("New agent").
- `agents-run` starts a run ("Start a run"; disabled with no device).
- `agents-mcp` shows the MCP server URL ("Server URL", "Copy server URL").

## How to get to it (user POV)

- Sidebar "Agents". Devices are also under Settings, "Devices".

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `agents`.

- **Open.** `page.goto(url(state.routes.agents))`, `settle()`. Regions `Agents`, `Runs` and
  `MCP connections`; "Start a run" is disabled.
- **MCP URL.** `getByRole('textbox', { name: 'Server URL' })` reads `<instance url>/api/mcp`.
- **Proof.** `shot agents`.

For saved named-agent and run coverage, use `atlas-verify.mjs dogfood [--phone]`. It creates a
disposable local device key, advertises a synthetic runner, creates the agent through the UI,
starts its run through the UI and proves exclusive claim and completion through `/api/agent`.
The output survives a reload and agrees with `runs:list`. No actual agent process starts.

## Gotchas

- The verify instance has no device, so runs cannot start; check run UI against seeded data
  through the API instead, or in `up --preview`.
