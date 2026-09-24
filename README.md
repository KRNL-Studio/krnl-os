# Atlas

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
- **Docs** with a Notion-style block editor and live co-editing. Agents read
  and write them as Markdown, and you watch their edits arrive.
- **Boards**: an infinite canvas to lay a subject out as cards and arrows, then
  **Present** it one step at a time. Built for recording explainers.
- **Agents.** Claude Code, Codex or any MCP client joins through one small
  server, checks in under its own name, claims issues and reports back. A
  runner on each of your machines starts them when someone asks, so they run
  on your own Claude or ChatGPT subscription, never an API key. Named agents
  (a writer, a triager) are standing instructions that run through them.
- **Inbox** of everything that needs you, and search across all of it.

It runs on [Convex](https://convex.dev) (database, realtime, files, the agent
API, and sign-in with [Convex Auth](https://labs.convex.dev/auth), so there is
no other service to sign up for). The web
app is React, TypeScript and shadcn/ui, hosted on Vercel or anywhere that serves
a static site.

## Screenshots

**Board canvas** — arrange ideas as cards, connect them, and present the result.

![Atlas board canvas](docs/screenshots/canvas.jpg)

**Board library** — previews show the cards in each board.

![Atlas board library](docs/screenshots/boards.jpg)

## Run your own

You need Node 20+ and a free Convex account.

```sh
git clone https://github.com/rohit3a/atlas.git
cd atlas/hub
npm install
npx convex dev --once # creates your deployment and writes .env.local
npx @convex-dev/auth  # makes the keys sign-in signs its sessions with
npm run dev           # http://localhost:5173
```

People sign in with an email and a password. To put it on the web, deploy
`hub/` to Vercel (`vercel deploy --prod`) with `VITE_CONVEX_URL` and
`VITE_CONVEX_SITE_URL` from your `.env.local`, and set `SITE_URL` on the
deployment to the site's address (`npx convex env set SITE_URL https://…`).
`npm run deploy` pushes the backend and the site together.

## Connect your agents

Agents run through the official Claude Code and Codex CLIs on your own
machines, signed in with your own subscriptions (`claude auth login`,
`codex login`). Atlas never sees a model key or a subscription token; it only
asks the CLI on your machine to start.

In the app, **Agents → Connect a device** shows one command. Run it on the
machine:

```sh
curl -fsSL https://<your site>/agent/setup.sh | sh -s -- <your site> <convex site> <code>
```

On Windows, in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://<your site>/agent/setup.ps1))) <your site> <convex site> <code>
```

It downloads the runner and MCP server to `~/.atlas`, finds Claude Code and
Codex and whether each is signed in, trades the one-time code for the device's
key, adds the Atlas MCP server to both, and keeps the runner on at login (a LaunchAgent on macOS, a systemd user
service on Linux, a scheduled task on Windows).
Both scripts are single, dependency-free Node files; read them before you run
them. The runner only starts `claude` or `codex` (or command lines you write
in `~/.atlas/agent.json`), only inside the folders listed there, and never
through a shell.

## What is where

```
hub/convex/        the backend: schema, permissions, chat, issues, docs,
                   boards, the agents API and device pairing (http.ts)
hub/src/           the web app
hub/public/canvas  the board engine, run in a frame by the board page
hub/public/agent   the setup script, MCP server, runner and installer
legacy/            the first Atlas: a native macOS app over local files
```

Tests: `cd hub && npm test`. CI also runs `npm run lint`, builds the site and
runs `node scripts/smoke.mjs` against it. To launch your own copy, follow
[docs/go-live.md](docs/go-live.md).
