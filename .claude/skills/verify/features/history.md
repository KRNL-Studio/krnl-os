# History

Choose a day on the chart or with Pick a day. Each bar names the day and its count.
Everyone, People and AIs filter the highlights. A personal app counts as an AI.

Sessions and import opens your own Claude Code, Codex and chat-export history: private to you, searchable, labelled. The history watcher
(`hub/public/agent/atlas-history.mjs watch`) uploads it from your computer; `atlas-history-label.mjs` labels it
with your Claude, and with Jev when you have a TypeSafe key.

## Sub-features

- `history-setup` someone whose watcher has never reported sees what it does, that it is opt-in, and the one
  command to turn it on, with a copy button; it goes once the watcher reports (`history:watcher`).
- `history-labels` a session's kind and outcome come from your Claude without a key ("Labelled by your Claude")
  and from Jev with one ("Checked by Jev"); the Kind and Outcome filters find both.
- `history-search` search, project, kind, outcome and topic filters, and opening a passage in its session.
- `history-import` Import from claude.ai / ChatGPT (an account export).

## How to get to it (user POV)

- Sidebar "History", at `/w/<ws>/history`. Select Sessions and import for `/w/<ws>/history/sessions`. A session opens at `/w/<ws>/history/<id>`.

## Driving it with atlas-verify

- Run `journeys/settings-history.mjs` to check the old export link, the tablet file chooser, a refused rename and choosing a day by keyboard.

Preconditions: `doctor` is healthy; route `history`.

- **Journey.** `run ../.claude/skills/verify/journeys/history-setup.mjs` (and with `--phone`). A disposable device
  key stands in for the watcher and the labeller. It checks the setup (region "Bring in your Claude Code and Codex
  chats", the command and its copy button through the clipboard), uploads a session, sends Claude's labels as the
  labeller does without a key, reports the watcher, and checks the setup is gone, the filters find the session and
  it says "Labelled by your Claude"; then Jev's judgement and "Checked by Jev". It forgets the watcher's report at
  the start, on the loopback test database only, so it can run again.
- **A real label run.** With a device key in a temporary `agent.json`: upload a session to `/api/history`, then
  `ATLAS_CONFIG=<that file> TYPESAFE_API_KEY= node hub/public/agent/atlas-history.mjs label --limit 1`. It calls your
  real `claude -p`. Read the labels back with `rpc query history:list`, revoke the key and delete the file.
- **Proof.** Screenshots `history-setup`, `history-labelled-by-claude`, `history-session-claude` and
  `history-session-jev`, with `-phone` at 390px.

## Gotchas

- Changes are announced through the verify server's Realtime stand-in, as on the live site; if the page has
  not caught up after the watcher reports, reload before looking for the change.
- The seed has no history; Sessions and Map offer **Import history** until something is uploaded.
- Never point the CLI at production from a verification run, and never use the owner's own `~/.atlas/agent.json`: it
  holds his TypeSafe key.
