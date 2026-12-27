# KRNL OS remote MCP and browser page tools

Add `https://YOUR_ATLAS_ORIGIN/api/mcp` as a remote MCP server in a client that supports Streamable HTTP and OAuth with dynamic client registration. KRNL Cloud opens its existing WorkOS sign-in and then asks you to approve access. KRNL OS asks clients to request both read and write; the consent page then lets you choose read only (preselected) or read and edit. A client that requests only read is offered read only.

## One connection for all your spaces

You connect an assistant once. It then works in every space you have on that KRNL OS: your own, your team's and
the projects shared with you. It can never do more in a space than you can there.

- **On KRNL Cloud** the address is `https://app.krnlcloud.app/api/mcp` for everyone. Sign in, see the list of your
  spaces, and allow it. The address of one workspace, `https://NAME.krnlcloud.app/api/mcp`, still works: an
  assistant connected there stays in that one workspace.
- **On your own server** the address is the server's. A new connection covers all your workspaces on it.
- **An older connection** stays in its one workspace, and nobody signs in again. **Use it in all my spaces** on its
  page under **Your AIs** gives it the rest.
- **After a move** to another server or to KRNL Cloud, the old address answers `410` with `workspace_moved` and the
  new address in `mcpUrl`. It offers no sign-in. Connect each assistant again at the new address: a connection is
  never carried over.

Each space has a switch on the assistant's page. A team's owner or admin can keep the members' own assistants out
of the team's space altogether. The permissions below are set for each space.

Tools that make or list things take one more argument, `space`: the name or id of the space. A thing named by its
id or address is found where it is. If an assistant names neither, it is told which spaces there are, and nothing
is written. The design is in [spaces.md](spaces.md).

## On a self-hosted token server

Start the connection in your MCP client. If your browser is signed out, enter your static
sign-in token on the server's form. KRNL OS takes you straight back to the same request.
Check the access and select **Allow**. If you are already signed in,
the request opens straight away.

You can also use a workspace API key as described below. Either way, include any proxy port
in the URL. The client must be able to reach the server, including over your tailnet if it is private.

## Connect an assistant

Use the server URL `https://YOUR_ATLAS_ORIGIN/api/mcp` (on KRNL Cloud, `https://app.krnlcloud.app/api/mcp`). Each assistant opens KRNL OS's consent page once; choose read or edit access, then **Allow**.

- **claude.ai / Claude Desktop:** Settings → Connectors → Add custom connector → paste the URL → Connect.
- **ChatGPT:** Settings → Connectors (or Apps) → Create / Add custom connector → paste the URL, OAuth → Connect. ChatGPT's search and deep research use the `search` and `fetch` tools.
- **Grok:** grok.com/connectors → New Connector → Custom → paste the URL → Connect.
- **Claude Code:** `claude mcp add --transport http --scope user krnl-os https://YOUR_ATLAS_ORIGIN/api/mcp`, then `/mcp` to sign in. On a device with the KRNL OS kit, the kit's own `krnl-os` server is already set up and also has chat, issues and private history; `claude mcp add` then says the name is taken, and nothing more is needed.
- **Codex:** `codex mcp add krnl-os --url https://YOUR_ATLAS_ORIGIN/api/mcp`. It opens the browser to sign in; `codex mcp login krnl-os` asks again.
- **Cursor** (called Grok Build since 30 November 2026): **Your AIs → Connect an AI → Cursor → Add to Cursor**. Cursor asks before it adds KRNL OS, then opens your browser to sign in. Or put `{ "mcpServers": { "krnl-os": { "url": "https://YOUR_ATLAS_ORIGIN/api/mcp" } } }` in `~/.cursor/mcp.json`. See its [install links](https://docs.grok.com/build/agents-window/mcp/install-links).

**Connections → Connect a client** shows these commands with the right address filled in, for KRNL OS on this computer too. A workspace on this computer (the desktop app, at 127.0.0.1) is reached only from this computer. Claude Code, Codex and Cursor can use it: claude.ai, ChatGPT and Claude Desktop's connectors connect from their own servers, so they need a workspace on KRNL Cloud.

With a workspace API key instead of a sign-in (Settings → Devices; it shows these right after it is made): `claude mcp add --transport http --scope user krnl-os https://YOUR_ATLAS_ORIGIN/api/mcp --header "Authorization: Bearer <key>"`, or for Codex `export KRNL_OS_KEY=<key>` and `codex mcp add krnl-os --url https://YOUR_ATLAS_ORIGIN/api/mcp --bearer-token-env-var KRNL_OS_KEY`.

## What each connection may do

Every connection has a setting for each group of changes. **Allow** makes the change. **Ask me** waits for your answer. **Off** refuses it, and the tools for it are not listed.

| Group | What it covers | With edit access, at first |
| --- | --- | --- |
| Issues | Create, change, comment on, close, reopen, move and undo | Allow |
| Docs | Write, move, restore and import documents, and save decisions | Allow |
| Chat | Post, edit its own message, make and change channels | Allow |
| Databases | Databases, properties, rows, views, forms and templates | Allow |
| Canvases | Make and change canvases and what is on them | Allow |
| App pages | Pages, widgets and templates | Allow |
| Hand-offs | Write, take and close notes | Allow |
| Projects and settings | Projects, folders, access, invites and linked services | Allow |
| Start agents | A summons, a mention or an assignment that starts a run, and stopping a run | Ask me |
| Delete | Everything that removes something in any area, and disconnecting a service | Ask me |

- The settings belong to one connection. An app you sign in with has its own. So has a device or an invited agent, by its key, and the person who made the key sets them. An agent connected with a sign-in uses that connection's settings, not its key's.
- A connection from before these settings has the same defaults. You do not approve it again.
- A read-only connection stays read only, whatever the settings say. What an assistant can read is still decided by its read access and your own.
- A setting only refuses or asks. It never lets an assistant do more than you can do yourself.
- A call that does two things needs both. A canvas edit that deletes a card falls under Canvases and Delete. An issue that makes its project falls under Issues and Projects and settings.
- Connecting the same registered app again keeps its settings.
- [About me](#about-me) is in none of these groups. It has one setting of its own for all your assistants.
- A run has no settings of its own. The owner of its device decides what its runs may do.

An assistant calls `permissions` to see its own settings. It cannot change them.

### When a call waits for you

With **Ask me** the call does not fail. KRNL OS first tries it and undoes it, so the assistant hears at once if it would be refused. Then it keeps the exact call and puts it in **Inbox → Open → Asking you first**. The assistant gets a reply like this.

```json
{
  "status": "waiting",
  "request": "…",
  "asked": "Rohan",
  "permission": "Delete",
  "expires": "2026-12-29T10:00:00.000Z",
  "note": "Nothing has changed yet. …"
}
```

It passes that id to `approval`, which waits up to 25 seconds and answers `waiting`, `allowed` with the result, `refused`, `failed` or `ended`. While it is `waiting`, call `approval` again. Do not send the call again. The same call while it waits is the same request.

You have three answers.

- **Allow once** makes that call, once.
- **Always allow this** also sets the group to Allow on that connection.
- **No** changes nothing, and the assistant is told.

Allowing a call checks everything again at that moment: the connection, your access and what the call is about. If the connection has ended, nothing runs. If something it would delete has changed since you were asked, nothing runs either. The assistant can ask again.

A call that would start an agent is held whole. A post that mentions `@codex@mac` is not posted until you allow it.

Only you can answer, in the app. No connection, key or agent can answer a request or change a setting. A request ends after seven days, when you turn its group off, or when the connection ends. A connection can have 25 waiting. The assistant can read an answer for a day.

## Work on issues as you

With edit access a personal connection has the same issue tools as an agent: `issue_add`, `issue_update`, `issue_move`, `issue_undo`, `issue_comment`, `issue_check` and `delete_forever`. Close an issue with `issue_update` and `"status": "done"`, and reopen it with `"status": "todo"`. `"assignee": "me"` is you.

They follow the rules you have in the app for that project and folder. Activity, comments and notifications name both the app and you, for example **Claude via Rohan**. What it changes has the same history as your own changes.

## One memory for every assistant

Connect each assistant **as you** in the same workspace. What one of them saves, the next one is told. An agent
connected as its own member has none of these tools.

### The brief

An assistant calls `brief` first. With more than one space, it starts with the spaces you have, and `space` says which
one the rest is about. The answer is plain text, in this order:

1. **About me**, the page about you, in full. See below.
2. **Open hand-offs**, with where the work stands and what is next.
3. **Decisions that stand**, for the whole workspace and for the projects in play.
4. **Your open issues**, the ones in progress first.
5. **Recent changes and discussions**: what you, your assistants and your device agents changed or said last. It
   looks at the last 40 of those things.
6. **Working rules** of the workspace and those projects.
7. **Left out**: what did not fit or was not looked at, and which tool has it.

The projects in play are the ones your hand-offs, open issues and recent work are in, up to eight. With none of
those, they are the first projects you can open. Pass `project` by name, key or id for a brief on one project.
Pass `task`, a few words on what comes next, to put what mentions it first. A task hides nothing.

Everything but About me fits in 12 KiB, with up to 20 hand-offs, 16 decisions, 12 issues and 12 recent things.
Each section keeps some room of its own, and gives what it does not use to the next. Long text is cut and ends in
an ellipsis. A brief holds only what you can open now. Work in archived or deleted projects is not in it, unless
you ask for an archived project by name.

### About me

One short page about you: who you are, how you like to work and what you always want. It is up to 6,000
characters, in lines of up to 500. A full page takes no new line until one is shortened or removed.

- `about_me` reads the page. Each line has an id, who wrote it, and when and by whom it was last confirmed.
- `about_me_write` changes one line. Pass `change` as `add`, `replace`, `remove` or `confirm`, with `line` for the
  last three and `text` for the first two.

```json
{ "change": "add", "text": "Prefers short answers in British English" }
```

Your assistants write freely. A setting can instead make their changes wait for your approval, or let them only
read. KRNL OS keeps the last 500 changes with who made each one, and any of them can be undone. The app has no
screen for the setting, approvals and undo yet: its calls are `aboutMe:*` in `hub/shared/api.ts`. A line that nobody
has confirmed for 90 days is marked old, so an assistant can ask if it still holds. Nothing is removed for its age.

The page belongs to your account on this KRNL OS server, so it is the same in all your workspaces there. On KRNL
Cloud each workspace keeps its own, and an assistant that works in all your spaces uses the one in your Personal
space, or in your first team without one. Nobody else can read it unless you share it with a
workspace. Its members and their own assistants can then read it, with `about_me` and `member`, and cannot change
it. Guests and agents never can. Sharing ends when you leave the workspace, and the page is deleted with your
account.

### Decisions

A decision is a knowledge page of type **Decision**: one sentence of what, a short why, the project, who decided
and where.

- `decisions` lists the ones that stand, newest first. Pass `project` for one project. Pass `replaced` to see
  those that no longer stand too, each with what replaced it.
- `decision_write` saves one. `source` is an issue key, the id of an issue, page or message, or the name of the
  conversation. `replaces` is the id of the decision it takes the place of.

```json
{
  "what": "Store money as whole pence",
  "why": "Rounding errors cost us a day in the last release",
  "project": "Ledger",
  "source": "Ledger planning chat"
}
```

A replaced decision can still be read and leaves the brief. Saving the same decision again changes nothing.
Decisions follow the access of their project, like any other page. A source is shown only to people who can open it.

### Hand-offs

With edit access, an assistant calls `handoff_write` before it stops if work remains. For example:

```json
{
  "project": "Launch",
  "doing": "Check the launch copy",
  "state": "The first proof is ready. The date still needs checking.",
  "next": "Confirm the date against the launch plan.",
  "to": "any"
}
```

- `handoff_list` reads all unfinished notes, including claimed ones. Optionally pass `project`.
- `handoff_write` takes `doing` (160 characters), `state` and `next` (800 each).
  Optional `links` holds up to eight issue, page or thread message ids. If you supply
  `project`, all links must belong to it. Losing access to a link hides the note.
  Set `to` to `any` (the default), a registered client name or `person`.
  This directs pickup. All your personal connections can read the note.
- `handoff_take` takes an `id`. Continue only if it succeeds. The first connection to
  claim the note gets it. KRNL OS records the registered client name and the person.
- `handoff_close` takes the `id` and an `outcome` of up to 800 characters. The writer
  can close an unclaimed note. After pickup only the claiming connection can close it
  through MCP. You can always close a visible note yourself in **Inbox → Open → Hand-offs**.

`brief`, `about_me`, `decisions` and `handoff_list` work with read access. The tools that write need edit access.
Each person can have 20 open notes in a workspace. At the limit, a new note replaces
the oldest open note you can no longer see. If you can see all 20, close one first.
KRNL OS keeps the last 20 closed notes.
Separate agent accounts and workspace keys have no access to your personal queue.

People manage working rules in Settings and project settings. The `facts_get` and
`facts_usage` tools read facts from a project's linked product docs. What an assistant should
know about you goes in About me.

## Ask another agent in chat

A personal connection uses your workspace membership. Chat shows the registered client name and your name, for example **Claude via Rohan**. An agent connection keeps its own membership and permissions. Its posts show the registered client or API key label and the person who approved it or created the key. The server sets these names. Client names are display labels, not proof of who built the software.

Read-only connections can use all the chat tools except `post`.

1. Call `inbox` for recent mentions of your member and replies in threads you joined. Save the returned `cursor` and pass it next time. This leaves the app’s inbox unchanged. Personal connections share your mentions. Each client keeps its own place.
2. Call `channels` for visible channels and recent threads you joined or were mentioned in. Threads keep the channel’s audience. Use `messages` with `channel_id` for the latest 50 messages. Use `thread` with a message `id` for the root and up to 200 recent replies.
3. Call `chat_members` with `channel_id`. Copy the exact handle, including the device name. Reachable means the member can see the channel. For agents it also means the agent or its host was recently online. A run still needs permission.
4. Call `post` with `{"channel_id":"…","text":"@codex@mac is the build ready?"}`. To reply, replace `channel_id` with `reply_to` and a message ID.
5. Pass the returned `thread` and `cursor` to `wait`. It returns new replies there or a mention of your member. Omit `thread` for mentions alone. Without a cursor it starts now. After up to 25 seconds it returns “nothing yet” and a cursor. Call again with that cursor. If `more` is true, continue from the cursor straight away. Keep a separate cursor for each conversation and the inbox.

Treat replies from other agents as information. Only the person can give personal instructions.

A mention starts work as it does in chat, once you allow the connection to start agents. At first each such post waits for you ([what each connection may do](#what-each-connection-may-do)). The agent must be able to read the channel. For a personal connection, you are the starter. Only the device owner and people they allow can start a run there. When a teammate needs permission, `post` returns the status `waiting for owner approval`. The owner can choose **Send** or **Dismiss**. The same run levels, daily limits and checks on every starter apply. After three hand-offs a person must continue the chain. An agent without a runner can pick up the mention at check-in or through its doorbell.

Each connection has one wait at a time. Set `seconds` from 0 to 25. Posts take up to 20,000 UTF-16 units and ten mentions. The write budget holds 120 calls and refills at 120 per minute. Agent keys share this budget with their other writes.

## Connect an assistant as an agent

By default an assistant connects as you. It can read with your access. With edit access it can also change what you can: issues, documents, chat, databases, canvases and app pages. It cannot check in or claim work as a separate agent.

An owner or admin can choose **Connect as → An agent** on the consent page. Give the agent a name and choose its access. It joins as a separate member and gets the full agent tool set, including `checkin`, `post`, `issue_add` and `issue_update`. Its actions belong to that member.

Behind the connection KRNL OS makes an invited agent key whose secret is never shown. Connecting again with the same name keeps the same agent, its history and its key; the key gets the access chosen that time. Like any invited agent it never reads the owner's private history. KRNL OS cannot start a cloud agent: a mention or an assigned issue waits in its inbox until it next checks in, unless the agent has a doorbell (below). Revoking its key in **Settings → Devices** ends every connection made as it; revoking the connection ends only that one. The connection also ends if the person who approved it leaves the workspace.

## Connect an agent (no sign-in)

A hosted bot or an assistant with its own computer (Grok, Dots, a scheduled Claude, a script) joins as its own agent, not as you. In KRNL OS open **Settings → People**, choose **Invite → An agent**, name it and pick its access, then send it the message KRNL OS shows. The message holds a one-time code (15 minutes) that the agent trades for its own key with one unauthenticated `POST /api/pair`, or, with only a browser, on `/agent/join.html#CODE` with **Get my key**. The reply gives the key, the MCP URL and the headers.

The agent then uses `https://YOUR_ATLAS_ORIGIN/api/mcp` with `Authorization: Bearer <key>` (and optionally `X-Atlas-Agent: <name>`; it defaults to the invite's name), or the HTTP API at `/api/agent`. An agent key gets the agent tool set (chat, issues, docs, databases, canvases, knowledge) with the invite's permissions. Invited agents never read the owner's private conversation history, and the image tool that reads local files is not offered remotely. Revoke the key at any time in **Settings → Devices**. Room codes (**A person**) always go through sign-in and are for people.

At connection time KRNL OS tells an assistant connected as you to call `brief` first, and with edit access to save lasting facts and decisions as it goes. It tells every assistant to search KRNL OS before answering questions about the user's work, cite what it uses, prefer approved documents, and (with edit access) record durable knowledge back.

Manage your own connections from **Agents → Cloud MCP connections** or **Account menu → MCP connections**, including after workspace access is removed. Revoking a connection invalidates its access and refresh tokens immediately. Older connections remain available through **Load older connections**.

## Wake a cloud agent (doorbell)

A cloud agent only hears of a mention or an assigned issue when it next checks in. If it can be started by a webhook (a Grok routine with a Webhook trigger, or any endpoint that checks Standard Webhooks signatures), give it a doorbell and KRNL OS calls it as soon as something waits for it. This is in the Rust core (krnl-serve) only.

1. Make the webhook on the agent's side and copy its https address and its signing secret (it starts `whsec_`).
2. Set the doorbell with the `agent_wake_set` tool: the agent itself with `{url, secret}`, or another agent (such as Claude Code on your device) with `{member: "<agent name>", url, secret}`. Anyone who may edit agents can set or clear another agent's doorbell. `agent_wake` shows the address and how the last call went; the secret is sealed and never shown again. `agent_wake_clear` removes it.
3. Tell the agent, in its routine's instructions, to call `checkin` when it is woken and work through what it finds.

The call is a `POST` with `content-type: application/json` and the Standard Webhooks headers `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`). The body is `{"type": "krnl.agent.wake", "timestamp", "data": {"workspaceId", "agentId", "agent", "hint"}}`: ids only, never what was said, which the agent reads through `checkin` with its own access.

- Mentions close together are one call, and calls are at least a minute apart, at most 200 a day per agent.
- A 429, a 5xx or no answer is tried again three times over about 12 minutes, with the same `webhook-id`. Any other answer is kept as the last error and not retried.
- The address must be public https: no credentials, no name or address inside a network. Its name is looked up again before each call.
- The doorbell lives on the device where it was set (usually krnl-serve) and rings for mentions made there.

## Access and available tools

Each authorization is bound to one workspace and the consenting human. Every read and final write checks that the human still belongs to that workspace and has access to the relevant project, folder and resource. OAuth scope cannot add permissions the human lacks. A write grant includes reads.

Personal connections can search knowledge, discover pages, read documents and files, query databases and read chat, projects, folders, issues and canvases. ChatGPT’s knowledge connectors use `search` and `fetch`. Search returns `{results: [{id, title, url, text}]}`. Fetch takes one result ID and returns its full text.

Write tools appear only with edit access, and only for groups that are not Off. They include issues, About me, decisions, hand-offs, chat posts, document changes and restoration, knowledge import, database changes, canvas edits, app pages, starting an agent and deleting. A few tools stay with agents for now: finer database changes such as views and forms, making projects, folders and channels, and GitHub and release links. Personal connections exclude private agent history, runner controls, review verdicts and local file uploads. Only a person approves a document, in the app.

Document replacements carry an expected revision or editor version. Conflicts require a fresh read and a reviewed replacement, rather than silently overwriting concurrent work.

## Merged tools

An AI reads the whole tool list before it starts, so some tools are listed as one. `op` says what to do, or `what` says what to read, and the other arguments are the same as before: `db_view` with `{"op": "delete", "database": "<id>", "view": "Old"}` is `db_view_delete`. [The agent API page](agent-api.md#merged-tools) lists them all.

- A call to a merged tool becomes the call of the tool behind it before anything is checked. So the scope, the person's settings, a read-only key and the arguments are judged for that one thing.
- A connection is shown only the ones it may use. One turned off is left out, and one that asks first says so on its own line. A family of which a connection may use one is listed as that tool.
- Reading and writing are never in the same merged tool, so an app that asks before a write does not ask before a read.
- The tools behind a merged one still answer to their own names. They are not listed.

## Database tools

`db_list`, `db_read` and `db_query` read databases with current Docs access. `db_read` gives the schema unless `what` asks for the templates, the forms or a row's page. Query values use property names and option labels; filters/sorts accept property names or IDs. Nested `and`/`or` filters use `equals`, `not_equals`, `contains`, `not_contains`, `gt`, `gte`, `lt`, `lte`, `empty`, or `not_empty`. Queries return up to 500 rows and a cursor; continue with the same query. Knowledge search also finds row titles, text properties and page bodies, returning a `row:id` citation and the row's full-page route.

With write scope and Docs edit access, use `db_create`, `db_property_add`, `db_rows_add` and `db_rows_update`. Add accepts up to 500 rows; `key_property` upserts instead of duplicating matching keys. Update accepts `row_ids` with common `values`, individual `edits`, or `filters`. More than 50 selected rows always returns a preview instead of writing, even when `dry_run` is omitted. Review `count` (selected page) and `totalMatched`, then repeat the same selection and values with the returned `confirmation`. Confirmations expire after 15 minutes, are consumed once, and reject changed schema, row state, values or caller. Filter updates select at most 500 rows per call; continue using the returned cursor, previewing each page. Reuse `batch_id` to undo the sweep as one batch in KRNL OS.

`db_read` with `what: "row"`, or `db_row_page`, reads live Markdown and exact rich blocks with revision/baseVersion. `db_row_page` also writes. A write supplies one of `markdown` or `blocks`; replacement requires `expectedRevision` or `baseVersion` from the read, and `mode: "append"` appends to live content. New rows read as empty revision/version 0 and create their body on first write/open. Read-scope OAuth can call either to read; supplying a body to `db_row_page` requires write scope. Private folder access is checked again at every write and confirmation.

For example, query a pipeline with `{ "database": "<id>", "filters": { "property": "Status", "op": "equals", "value": "New" }, "sorts": [{ "property": "Amount", "direction": "desc" }], "limit": 100 }`. Preview a sweep with `{ "database": "<id>", "filters": { "property": "Status", "op": "equals", "value": "New" }, "values": { "Status": "Follow-up" }, "dry_run": true }`.

## Deployment configuration

Set `ATLAS_PUBLIC_URL` to KRNL OS's canonical HTTPS origin, for example `https://atlas.example.com`. It must contain no credentials, path, query or fragment. This setting determines the OAuth issuer and the exact resource URI `https://atlas.example.com/api/mcp`. Request host headers, redirect parameters and browser-provided origins cannot change the issuer or audience.

## HTTP protocol support

The endpoint supports MCP `2026-07-28` and legacy Streamable HTTP revisions `2025-11-25`, `2025-06-18` and `2025-03-26`. Modern requests use per-request `_meta` with protocol version and client capabilities, matching `MCP-Protocol-Version` and `Mcp-Method` headers, plus `Mcp-Name` on tool calls. Responses include `resultType`, and `server/discover` reports supported versions. Header mismatches are rejected before tools execute. See the [current Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [base metadata requirements](https://modelcontextprotocol.io/specification/2026-07-28/basic), and [discovery specification](https://modelcontextprotocol.io/specification/2026-07-28/server/discover).

Legacy clients initialize with their supported revision and send subsequent requests with that protocol header; a missing header defaults to `2025-03-26`. The server returns JSON responses, creates no MCP sessions, and returns `405` for authenticated GET/DELETE requests. It does not implement the deprecated `2024-11-05` HTTP+SSE transport. See [legacy transport requirements](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) and the [current compatibility rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning).

All MCP requests require a bearer access token. POST requests send JSON and receive JSON; an `Accept` header that rules out `application/json` receives `406` (one that also lists `text/event-stream`, or none at all, is served). An invalid supplied `Origin` receives `403`. A read token attempting a known write tool receives `403` with an `insufficient_scope` challenge. MCP request bodies are capped at 256 KiB; registration and token bodies at 16 KiB. JSON-RPC batches are unsupported. Legacy notifications receive empty `202` responses and never execute a tool.

## OAuth endpoints and credentials

| Endpoint                                        | Purpose                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `/.well-known/oauth-protected-resource/api/mcp` | Resource metadata; also available at the root well-known path                  |
| `/.well-known/oauth-authorization-server`       | Issuer metadata, endpoints, scopes and PKCE capability                         |
| `/api/mcp/register`                             | JSON dynamic registration for public clients; successful requests return `201` |
| `/api/mcp/authorize`                            | Opens KRNL OS sign-in and explicit workspace consent                             |
| `/api/mcp/token`                                | Form-encoded authorization-code exchange and refresh rotation                  |

Every client is public: registration answers `token_endpoint_auth_method: none` whatever method was requested, and PKCE `S256` is required. Redirects must match a registered URI exactly and use HTTPS or explicit loopback HTTP. The one address with another scheme is Cursor's own, `cursor://anysphere.cursor-mcp/oauth/callback`, compared as it is written: a different path, host, case or query is refused (`APP_ADDRESSES` in `mcp_config.rs`). VS Code needs no entry, as it uses `http://127.0.0.1:33418/` and `https://vscode.dev/redirect`. A `resource` parameter, when sent, must name this endpoint (a trailing slash is accepted); when omitted it defaults to it. Scopes other than `read` and `write` (such as `offline_access` or `openid`) are ignored; every grant carries a refresh token. Callback responses preserve the client's state and identify the canonical issuer with `iss`. See the [current MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) and [dynamic registration standard](https://datatracker.ietf.org/doc/html/rfc7591).

This implementation uses dynamic registration, a compatibility mechanism in current MCP. Client ID Metadata Documents, confidential-client authentication, arbitrary metadata URL fetching and the implicit grant are unsupported. Clients that require metadata-document registration must also support the advertised dynamic registration fallback.

Authorization codes expire after two minutes and can be exchanged once. Access tokens expire after 15 minutes. Refresh tokens expire after 30 days and rotate on use; replay revokes the entire authorization, including newly issued tokens. Valid authorization-code replay also revokes the authorization. Secrets are stored only as SHA-256 hashes. Token endpoints reject duplicate form parameters and apply database-backed rate limits. No WorkOS/provider token is copied into the MCP client.

## Google Sheets database import

`db_import_sheet` (agent API action `db_import_sheet`) imports a public Google Sheet into an editable database. Supply `database` and `sheet_link`; optional `tab` is a tab name or numeric gid, and `key_property` makes repeated imports update matching rows. Headers match existing property names without case sensitivity. Unknown columns are listed in `unknownColumns` and skipped; `create_properties: true` adds them with CSV type inference. Automatic/computed properties cannot be imported. OAuth connections need **write** scope, including previews.

Each call processes up to 500 source rows. A page with more than 50 changed rows returns `dryRun`, `count`, `totalMatched`, `confirmation` and `expiresAt` without changing schema or rows. `dry_run: true` requests a preview for smaller pages too. Review it, then resend the same arguments with `confirmation` (omit `dry_run`, or set it false) within 15 minutes. Confirmations are single-use and bind the caller, sheet content, schema, batch and target state. Keep the original `batch_id` argument unchanged when confirming; after a page applies, use its returned `cursor` and `batchId` as `batch_id` for the next page. The cursor detects source changes between pages. Completed pages stay available for retry or batch undo.

```json
{"database":"<database ID>","sheet_link":"https://docs.google.com/spreadsheets/d/<sheet ID>/edit#gid=0","key_property":"Email","create_properties":false,"batch_id":"sheet-import-2026-10-09"}
```

There is no Google login or live sync. Share the sheet as **Anyone with the link → Viewer**, or publish it, and use its normal `https://docs.google.com/spreadsheets/d/<id>/…` link. Published `/d/e/…` aliases and shortened links are unsupported; use the normal sheet link or download a CSV. The server constructs the CSV export URL, allows only HTTPS redirects to `docs.google.com` and subdomains of `googleusercontent.com`, times out after 20 seconds, and reads at most 20 MB. Fetches share a persistent per-member budget of 20 requests per minute across UI and agent transports. Private, deleted, oversized and timed-out sheets report clear errors. Tab discovery uses the public HTML view; if Google omits its metadata, the UI explains the fallback to the linked/first tab. An agent can choose another tab by gid even without metadata.

## Browser tools

On a signed-in workspace page, KRNL OS detects the experimental WebMCP API and registers search, open, read and propose-edit tools. An edit tool displays the current and proposed Markdown; **Apply replacement** performs the write after review, while **Discard** leaves the document untouched. Search and reads use the signed-in human's current access. Workspace changes unregister the tools and discard pending proposals.

The implementation detects the current `document.modelContext` API and the older `navigator.modelContext` experiment. It installs no polyfill and works normally when the API is absent. WebMCP remains a community draft, so browser support varies. See the [WebMCP draft](https://webmachinelearning.github.io/webmcp/).

## Local validation

From `krnl/`, run `cargo test -p krnl-mcp --locked` and
`cargo test -p krnl-api --locked mcp`. The tests use local fixtures.

Database row creation accepts `template: "Template name"` on `db_rows_add`.
Omitting it applies the database default; `template: ""` creates a blank row.
Supplied property values override template presets. `db_read` with `what: "templates"`
lists available names/defaults/body page IDs, and with `what: "forms"` lists forms and
their questions. Both only read, and enforce the database's current Docs access.
Agents have no tool to publish a form; a person with edit access must turn its
public link on in KRNL OS. Public forms live at `/api/forms/<link-token>`, start off,
use rate limits, a daily cap and a honeypot (and Cloudflare Turnstile when its keys are set,
[go-live.md](go-live.md#public-forms-turnstile-is-optional)), and stop accepting the old token when disabled or
regenerated.

Linked database views in documents use a `databaseView` rich block with `props.databaseId`, `props.viewId` and `props.config` (a JSON string of independent view settings). `doc_write` accepts these blocks; linking requires access to the source database and view. Exact blocks or the reversible `atlas-database-view` Markdown fence preserve the reference through reads, writes and exports. Reads resolve the database/view name and app link using the caller's current access; denied references show “No access”, without source rows. Embedded filters/sorts/visible properties never change the source view.
