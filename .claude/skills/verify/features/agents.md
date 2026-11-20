# Agents and runs

Agents are named instructions that run on a connected device's Claude Code or Codex. Runs show
every time an agent starts, live. MCP clients connect here too.

## Sub-features

- `agents-device` connects a device ("Connect a device").
- `agents-new` makes a named agent ("New agent").
- `agents-run` starts a run ("Start a run"; disabled with no device).
- `agents-mcp` shows the MCP server URL ("Server URL", "Copy server URL").
- `agents-archive` puts an agent away and brings it back (KOB-3). Owners and admins only: each row
  has "Agent actions: <name>" with "Archive"; the toast has "Undo". Archived agents are under the
  "Archived (N)" button, each with "Restore: <name>".
- `agents-ask-again` lists the agents this browser no longer asks about before a run (KOB-66), under the
  "Started without asking (N)" button, each with "Ask again: <name>". The list is local storage
  (`atlas.runConfirm.skip`), so it is per browser, and it is hidden when empty.
- `agents-push` sets who can message the owner's running Claude Code sessions (KOB-15). Under a device,
  "Who can start runs: <device>" opens the form; each other person has a checkbox "<name> can message your
  running sessions on <device>", saved by "Save run limits" and read back as `settings.push` from
  `runLimits:devices`. It needs a device key and a second person (`as-person.mts`, as in `journeys/leave.mjs`).
- `agents-levels` sets how far each allowed person's runs reach on a device (KOB-11). In the same form,
  ticking "<name> on <device>" under "Allow people" shows a select "Level for <name> on <device>" (`chat`,
  the default for someone newly allowed, or `edit`) and, when the device has more than one agent, one
  "<name>'s level for <agent>" select per agent (`default`, `chat`, `edit`). These are system Selects: click
  the `combobox`, then the `option` by its label. Read back as `settings.levels`
  from `runLimits:devices`, which also lists the device's `agents` for its owner.
- `agents-projects` asks a device's owner for a projects folder (KOB-11). When the runner polls with
  `projects: false`, the device row says "No projects folder, so every run here works in an empty folder of
  its own." and shows the `--projects <folder>` command; a poll with `projects: true` takes it away.
- `agents-idle` folds agents not about for 7 days under the "Idle (N)" button. A named agent is
  about when the device agent it runs as is.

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

- Idle needs an agent whose own check-in and whose creation are both over 7 days old. On a verify
  instance, age one by setting its `documents.creation_time` and its `agentStatus` `lastSeen` in
  the instance's schema before loading the page (the page reads them live only after a reload).
- A device for archive checks: `rpc('mutation', 'keys:create', …)`, then `runner_poll` on
  `/api/agent` with that key names its agents. Revoke the key in `finally`.
- Archiving the device's first agent does not stop its runner: `runner_poll`, `run_claim`,
  `run_update` and `agentLive:runnerWatch` still answer under that name and serve the others. Any
  other action under an archived name is refused with 403.

- The verify instance has no device, so runs cannot start; check run UI against seeded data
  through the API instead, or in `up --preview`.
