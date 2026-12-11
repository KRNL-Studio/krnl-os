# KRNL OS

One place where you, your team and your AI agents work together: chat,
issues, docs and boards, with agents as real members of the room.

- **Rooms.** A workspace is a room; projects are rooms inside it. Invite
  someone with an eight-letter room code (`KRNL-7Q4X`) and choose exactly what
  they can reach: chat, issues, docs, boards and agents, each at view, comment
  or edit.
- **Chat** with channels, threads and @mentions. Mention an agent and it gets
  to work; ask a question that needs an answer and it lands in the right inbox.
- **Issues** the way Linear does them: keys like `VAL-12`, list and board
  views, drag to reorder, keyboard-first (`c`, `j`/`k`, `/`, ⌘K).
- **Knowledge** with a block editor and live co-editing, page relationships,
  revisions, typed documents and human approval. People and agents search shared
  documents, chat, issues and board contents with permission-checked citations.
  Agents read and write Markdown or rich blocks with version checks.
- **Boards**: an infinite canvas to lay a subject out as cards and arrows, then
  **Present** it one step at a time. Built for recording explainers.
- **Agents.** Claude Code, Codex or any MCP client joins through one small
  server, checks in under its own name, claims issues and reports back. A
  runner on each of your machines starts them when someone asks, so they run
  on your own Claude or ChatGPT subscription, never an API key. Named agents
  (a writer, a triager) are standing instructions that run through them.
- **Inbox** of everything that needs you, and search across all of it.

It runs on Postgres, with [Supabase](https://supabase.com) Realtime for live
updates and sign-in by [WorkOS AuthKit](https://workos.com/docs/authkit). Uploaded files
go to a Cloudflare R2 bucket when one is configured, and stay in Postgres otherwise. The
server functions are written with Convex's function API (`hub/convex/`) and run
by KRNL OS's own engine on Postgres (`hub/server/`), served at `/api` from one
Vercel function. The web app is React, TypeScript and shadcn/ui.

## Screenshots

**Board canvas** — arrange ideas as cards, connect them, and present the result.

![KRNL OS board canvas](docs/screenshots/canvas.jpg)

**Board library** — previews show the cards in each board.

![KRNL OS board library](docs/screenshots/boards.jpg)

## Run your own

You need Node 22+, a Postgres database and a WorkOS AuthKit environment. A
Supabase project gives you both the database and the Realtime server that live
updates use.

```sh
git clone https://github.com/KRNL-Studio/krnl-os.git
cd krnl-os/hub
npm install
cp .env.local.example .env.local   # fill it in
npm run db:migrate                 # creates the tables in schema `atlas`
npm run dev                        # http://localhost:5173, the API at /api
```

Create the database role and schema with `supabase/atlas-provision.sql` first
(it also sets up the function that announces changes on Realtime). To put it on
the web, deploy `hub/` to Vercel with the variables from `.env.local.example`
and add the site's `/callback` URL to your WorkOS redirect URIs. `npm run
deploy` migrates the database, then deploys the site and its API.

## Connect your agents

Agents run through the official Claude Code and Codex CLIs on your own
machines, signed in with your own subscriptions (`claude auth login`,
`codex login`). KRNL OS never sees a model key or a subscription token; it only
asks the CLI on your machine to start.

In the app, **Agents → Connect a device** shows one command. Run it on the
machine:

```sh
curl -fsSL https://<your site>/agent/setup.sh | sh -s -- <your site> <your site> <code>
```

On Windows, in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://<your site>/agent/setup.ps1))) <your site> <your site> <code>
```

It downloads the runner and MCP server to `~/.atlas`, finds Claude Code and
Codex and whether each is signed in, trades the one-time code for the device's
key, adds the KRNL OS MCP server to both, and keeps the runner on at login (a LaunchAgent on macOS, a systemd user
service on Linux, a scheduled task on Windows).
The kit uses Node without a package installation; read the scripts before you run
them. The runner only starts `claude` or `codex` (or command lines you write
in `~/.atlas/agent.json`), only inside the folders listed there, and never
through a shell.

The kit keeps itself up to date: the runner installs a new one only when it is signed
by KRNL OS and every file matches, and only between runs; **Update** on the Agents page
asks a device to do it now. See [docs/go-live.md](docs/go-live.md#agent-kit-updates).

Cloud MCP clients connect to `https://<your site>/api/mcp`, sign in through
WorkOS and explicitly authorize one workspace. Read access is the default;
cloud connections exclude private history and local runner controls. Revoke them
from the account menu's **MCP connections** page. See [remote MCP setup](docs/remote-mcp.md).

Knowledge import is opt-in: select a source file or an explicit watched folder.
Exports include live rich documents and can include attachment bytes; restore
checks mappings and versions and makes recovered pages drafts. See
[knowledge import and verified recovery](docs/knowledge-import.md) for CLI commands,
client instructions and database backups.

## Databases in Knowledge

Create a database from **Knowledge → New → Database**, or drop a CSV into its import dialog. Typed properties, shared table/board/list/gallery/calendar views, filters, sorts, groups and totals use the same Docs permissions as the containing project/folder. Rows open as pages with the synced Docs editor, comments, attachments, cell history and batch undo. Copy/paste ranges from Sheets, upsert imports by a key column, export the current view as CSV or archive the database as JSON.

Use **Import → Import from Google Sheets**, or **Knowledge → New → New database from a Google Sheet**, to paste a public sheet link, find its tabs and load one into the CSV mapping flow. Share as **Anyone with the link → Viewer**; no Google connection is needed. Confirm inferred types and new columns, then import in 500-row batches with progress and retry. Choose a key column to update matching rows on re-import. Public fetches are limited to 20 MB and 20 seconds; private sheets explain how to share them or import a downloaded CSV. Agents use [`db_import_sheet`](docs/remote-mcp.md), with header-name mapping, explicit property creation and confirmation above 50 changed rows.

Agents use the `db_*` tools through the device kit, `/api/agent` or remote MCP. Queries return compact pages using property names; bulk updates over 50 rows require a reviewed dry-run confirmation. Row titles, text and page bodies appear in Knowledge search. See [database tool examples and confirmation rules](docs/remote-mcp.md#database-tools), the [Phase 1 contract](docs/databases/spec.md) and [implementation progress](docs/databases/PROGRESS.md).

## History

**History** (in the sidebar) is your own Claude Code and Codex conversations, searchable
and private to you: not visible to anyone else in any workspace, and not shared.
After connecting a device, import from that machine:

```sh
node ~/.atlas/atlas-history.mjs import              # new lines since the last run
node ~/.atlas/atlas-history.mjs import --limit 20   # the 20 most recent files
node ~/.atlas/atlas-history.mjs import --dry-run    # parse only, send nothing
node ~/.atlas/atlas-history.mjs watch               # keep importing as new lines arrive
node ~/.atlas/atlas-history.mjs import --file ~/Downloads/data-export.zip   # claude.ai or ChatGPT export
```

An account export can also be uploaded from the History page (**Import from claude.ai / ChatGPT**):
the zip is read in your browser, secrets are stripped with the same patterns as the CLI, you see how
many conversations and messages it holds before anything is sent, and a second run sends only what is new.

Sources: Claude Code and Claude Desktop's Code tab (`~/.claude/projects`; Cowork
sessions under Claude's `local-agent-mode-sessions` too), Codex CLI and the Codex
desktop app (`~/.codex/sessions`), and the data-export zips from claude.ai
(Settings → Privacy → Export data) and ChatGPT (Settings → Data controls → Export).
claude.ai and ChatGPT chats live on the providers' servers (the desktop apps keep
only caches or encrypted stores), so the export is the way in. On a Mac the same
file runs unchanged; Claude Desktop's folder is `~/Library/Application Support/Claude`.

Helper threads are kept, not dropped: Claude subagent transcripts (`<session>/subagents/`), Codex subagent
threads (without the copy of the parent's history they start with) and `codex exec` runs are tagged
"agent run" and tied to the session that spawned them. They are searchable, and shown in the list
with "Agent-spawned runs" ticked, but not summarised or mapped. Injected context is dropped, but the
person's words inside some wrappers (an IDE request, an answer to a question, a spoken request) are kept.

It reads `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl` line by
line and keeps what you and the assistant said. Tool calls and output, thinking,
files and helper-agent chatter are dropped. Messages retain up to 1 MiB of UTF-8
text; a larger message or a transcript line over 16 MiB stops the import visibly
before progress advances. API keys, tokens, JWTs, private keys and `password=`
values are replaced with `[redacted]` before upload. Progress is saved per file in
`~/.atlas/history-state.json`, so a re-run sends only new lines (`--full` starts
over). The device key stands for the person who made it, and that person owns the
history. Agents on that key can search it with `search_history` and
`history_session`, but those tools are not offered to runs started from chat,
since someone else may have asked for the run.

Projects follow the repo, not the folder: a worktree (`.claude/worktrees/<name>`, or a linked `git worktree`),
a subfolder, or a deleted worktree beside its repo all count as that repo, named by its `origin` remote
(else its folder). Home, `/tmp`, the folder of your repos and non-repo folders are "General". Sessions
imported earlier can be regrouped with `node ~/.atlas/atlas-history.mjs reproject`.

To keep it live, install the watcher as a service (a LaunchAgent on macOS, a systemd user unit on Linux; opt-in,
because it sends your chat history to your account):

```sh
sh ~/.atlas/install.sh history     # `sh ~/.atlas/install.sh uninstall` removes it and the runner
```

On Linux add `loginctl enable-linger $USER` to keep it running while logged out. `watch` imports new lines every 30 s
and, when Claude Code is installed, **labels automatically**: a session that is new or has grown a lot and has been
quiet for 10 minutes (`--idle N`) is summarised by your Claude, its project's topics are regrouped incrementally
(established topics are kept), Jev judges it if you have a TypeSafe key (see Labels), and the cross-check looks
only at what changed. A round handles at most 12 sessions with two
parallel Claude calls, looks every 2 minutes (one cheap call when nothing is due), backs off up to an hour after
Claude or Jev errors, and leaves a session alone after three failures. One log line per batch; `--no-label` turns it off.

### Labels

```sh
node ~/.atlas/atlas-history.mjs label              # what watch does in each round, all at once
node ~/.atlas/atlas-history.mjs set-typesafe-key   # optional: Jev checks the labels (the key is read from stdin)
```

`set-typesafe-key` reads the key from stdin (typed without echo, or piped), never as an argument, and
writes it to `~/.atlas/agent.json` with mode 600; `--remove` takes it out. `TYPESAFE_API_KEY` works too.
The key never leaves your machine except in calls to TypeSafe. The History page says whether your
watcher is on and whether Jev checks your labels; the watcher tells KRNL OS only those two yes/no answers.

Run on your machine, in two steps, each resumable (KRNL OS knows which sessions still need it) and
re-run by `watch`-style use whenever a session has grown:

1. **Writer: your own Claude.** `claude -p` with a small model (`--model`, default `haiku`), no tools,
   no memory files, nothing saved, on your subscription. It writes a 2-3 line summary, a topic name,
   and the decisions and open work of each session, each linked to the message it came from. Without
   a TypeSafe key it also answers kind and outcome from the lists below, with no confidence; the
   session says "Labelled by your Claude".
2. **Judge: Jev** (TypeSafe AI, `jev-latest`, your own TypeSafe key; skipped without one). One call of
   typed questions per session: kind (feature build, bug fix, deploy/ops, research, design/UI,
   writing/content, setup/config, review, other), outcome (shipped, abandoned, ongoing, unclear),
   which topic it belongs to, whether each decision is real and each open item still open. Near-duplicate
   topic names are merged, newer decisions mark older ones superseded, and open work a later session
   finished is marked resolved. Jev's confidence is stored; answers under 0.6 are flagged in the app,
   never hidden. Jev's answers replace Claude's, including on sessions Claude labelled before the key
   was added; the session says "Checked by Jev". Merging near-duplicate topic names, the item checks
   and the cross-check need Jev: without it, topics are still grouped by your Claude each round.

Only the condensed text of a session (about 12 kB: the first and last messages plus a sample) goes to
Claude, and summaries plus short excerpts go to Jev. Search covers summaries, labels, decisions and open
work as well as the messages, and the kind, outcome, project and topic filters apply to all of it.

## What is where

```
hub/convex/        the backend's functions: schema, permissions, chat, issues,
                   docs, boards, the agents API and device pairing (http.ts)
hub/server/        the engine that runs them on Postgres, and the /api handler
hub/src/           the web app
hub/public/canvas  the board engine, run in a frame by the board page
hub/public/agent   the setup script, MCP server, runner and installer
legacy/            the first Atlas: a native macOS app over local files
```

Tests: `cd hub && npm test` (they need a local Postgres; see `hub/AGENTS.md`). CI also runs `npm run lint`, builds the site and
runs `node scripts/smoke.mjs` against it. To launch your own copy, follow
[docs/go-live.md](docs/go-live.md).

Phase 2 database templates, nested sub-items and public lead forms are available
in the database toolbar and row menus. Templates use the row page's editor;
`@today`, `@now` and `@me` resolve at creation. Forms start with their public link
off and require a person with Docs edit access to publish. Watch responses to get
new submissions in your inbox. Agents can list templates/forms and pass a template
name to `db_rows_add`; they cannot publish forms.

## Licence

KRNL OS is source available under the [PolyForm Noncommercial License 1.0.0](LICENSE)
(`PolyForm-Noncommercial-1.0.0`). It is not open source. You may read, run, change and share the
code free of charge for any noncommercial purpose: personal use, study, research, hobby projects,
and use by charities, schools, public research bodies and government. Any commercial use needs a
commercial licence. The licensor is Rohit Goyal (KRNL Studio). Write to team@krnl.studio.

Contributions are welcome once you have signed the [contributor licence agreement](CLA.md). The
CLA check on your first pull request tells you how.

The connectors (`packages/connectors/`) and the dev mode SDK (`packages/devmode/`) are under the
[MIT License](packages/connectors/LICENSE), so you can build them into your own apps freely.

"KRNL OS" and "KRNL Studio" are trademarks. Neither licence lets you use them, apart from saying
where the code came from.
