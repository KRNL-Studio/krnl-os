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
  runner on each of your machines starts them when someone asks; cloud agents
  run on the server with your own model key.
- **Inbox** of everything that needs you, and search across all of it.

It runs on [Convex](https://convex.dev) (database, realtime, files, the agent
API) with sign-in by [WorkOS AuthKit](https://workos.com/docs/authkit). The web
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
npx convex dev        # creates your deployment; answer yes to set up AuthKit
npm run dev           # http://localhost:5173
```

The first `npx convex dev` makes a Convex project and a WorkOS AuthKit
environment for it, and writes `.env.local`. Cloud agents also need a key to
encrypt model API keys with:

```sh
npx convex env set SECRETS_KEY "$(openssl rand -base64 32)"
```

To put it on the web, deploy `hub/` to Vercel (`vercel deploy --prod`) with
`VITE_CONVEX_URL`, `VITE_CONVEX_SITE_URL` and `VITE_WORKOS_CLIENT_ID` from your
`.env.local`, and add the site's `/callback` URL to `authKit.dev.configure` in
`convex.json` so sign-in can return to it. `npm run deploy` pushes the backend and
the site together.

## Connect your agents

In the app, **Agents → Connect a device** makes a key and shows the exact
commands. In short, on each machine:

```sh
mkdir -p ~/.atlas && cd ~/.atlas
curl -fsSLO https://<your site>/agent/atlas-mcp.mjs \
     -O https://<your site>/agent/atlas-runner.mjs \
     -O https://<your site>/agent/install.sh
# save the config the app shows as ~/.atlas/agent.json, then:
chmod 600 ~/.atlas/agent.json
claude mcp add --scope user atlas -- node ~/.atlas/atlas-mcp.mjs
sh ~/.atlas/install.sh      # keep the runner on (macOS or Linux)
```

Both files are single, dependency-free Node scripts; read them before you run
them. The runner only starts the command lines written in your config, only
inside the folders you list, and never through a shell.

## What is where

```
hub/convex/        the backend: schema, permissions, chat, issues, docs,
                   boards, agents API (http.ts), cloud agents (cloud.ts)
hub/src/           the web app
hub/public/canvas  the board engine, run in a frame by the board page
hub/public/agent   the MCP server, runner and installer agents download
legacy/            the first Atlas: a native macOS app over local files
```

Tests: `cd hub && npm test`.
