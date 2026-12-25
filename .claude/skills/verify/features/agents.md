# Agents and runs

Agents are named instructions that run on a connected device's Claude Code or Codex. Runs show
every time an agent starts, live. MCP clients appear in Your AIs.

## Sub-features

- `agents-device` connects a device ("Connect a device": the header icon, or the Empty's button when
  nothing is connected, when the header shows no actions).
- `agents-new` makes a named agent ("New agent").
- `agents-run` starts a run ("Start a run"; disabled with no device).
- `agents-archive` puts an agent away and brings it back (KOB-3). Owners and admins only: each row
  has the menu "Actions for <name>" with "Archive"; the toast has "Undo". Archived agents are under the
  collapsible group "Archived" in the Agents list, each with "Restore" on its row.
- `agents-ask-again` lists the agents this browser no longer asks about before a run (KOB-66), under the
  collapsible group "Started without asking", each with "Ask again" on its row. The list is local storage
  (`atlas.runConfirm.skip`), so it is per browser, and it is hidden when empty.
- `agents-push` sets who can message the owner's running Claude Code sessions (KOB-15). In Settings > Devices,
  the device row's menu "Who can start runs" (or opening the row) opens the form; each other person has a checkbox "<name> can message your
  running sessions on <device>", saved by "Save run limits" and read back as `settings.push` from
  `runLimits:devices`. It needs a device key and a second person (`as-person.mts`, as in `journeys/leave.mjs`).
- `agents-levels` sets how far each allowed person's runs reach on a device (KOB-11). In the same form,
  ticking "<name> on <device>" under "Allow people" shows a select "Level for <name> on <device>" (`chat`,
  the default for someone newly allowed, or `edit`) and, when the device has more than one agent, one
  "<name>'s level for <agent>" select per agent (`default`, `chat`, `edit`). These are system Selects: click
  the `combobox`, then the `option` by its label. Read back as `settings.levels`
  from `runLimits:devices`, which also lists the device's `agents` for its owner.
- `agents-projects` asks a device's owner for a projects folder (KOB-11). When the runner polls with
  `projects: false`, the device's row in Settings > Devices says "No projects folder", ahead of its agents'
  names; a poll with `projects: true` takes it away. No command for the Node kit's runner is offered.
- `agents-idle` folds agents not about for 7 days under the collapsible group "Idle for a week". A named agent is
  about when the device agent it runs as is.

## How to get to it (user POV)

- Sidebar "Your AIs", then "Agents and runs". Devices are under Settings, "Devices", and only there (spec 7): each row carries its kit,
  Update, and "Who can start runs". A new workspace API key ("New key") shows the MCP address, the
  `Authorization: Bearer` header and the Claude Code and Codex commands that carry it.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `agents` with `?runs`.

- **Open.** `page.goto(url(state.routes.agents))`, `settle()`. With nothing connected the page is one
  line, "No devices connected", and "Connect a device". With content, regions `Waiting on you`, `Running`,
  `Queue`, `Recent`, `Agents`, `Your sessions` and `Held runs`, each only with items. A run row
  opens its details dialog (`?run=<id>`); live rows have a checkbox that takes the glyph's place on hover.
- **Proof.** `shot agents`.

For saved named-agent and run coverage, use `atlas-verify.mjs dogfood [--phone]`. It creates a
disposable local device key, advertises a synthetic runner, creates the agent through the UI,
starts its run through the UI and proves exclusive claim and completion through `/api/agent`.
The output survives a reload and agrees with `runs:output`; `runs:list` has only the end of an ended run's. No actual agent process starts.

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

## Your AIs

At `/w/<ws>/agents`, choose a connection by name. A personal grant or a key you own
has one radio group per kind of work the core returns. A read-only grant has none.
`run .claude/skills/verify/journeys/ai-permissions.mjs` registers a disposable app,
changes Docs with the keyboard, checks the core and a reload, then disconnects it.
With no AI yet the ways in are on the page itself, and the first to sign in takes their place. Later, Connect another opens them. An app is named once it has signed in, not when you agree to it. Sign in with a second app while it is open and choose what the app can do.
An AI connected as the person works in all their spaces, and its page has a row and a switch for each. The row chosen
says which space the choices under it are for. One connected to a single workspace has "Use it in all my spaces" when its
person has others: on one core it asks there, on KRNL Cloud it goes to the account's own page. `spaces-ais.mjs` drives
one core and `spaces-cloud.mjs` the Cloud's page. A team's "Members can use their own AIs here" is in Settings, "Rules".
More offers Copy server URL, Select connections, Past connections and Agents and runs.
