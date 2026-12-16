# KRNL OS remote MCP and browser page tools

Add `https://YOUR_ATLAS_ORIGIN/api/mcp` as a remote MCP server in a client that supports Streamable HTTP and OAuth with dynamic client registration. KRNL OS opens its existing WorkOS sign-in and then asks you to choose a workspace and approve access. KRNL OS asks clients to request both read and write; the consent page then lets you choose read only (preselected) or read and edit. A client that requests only read is offered read only.

## Connect an assistant

Use the server URL `https://YOUR_ATLAS_ORIGIN/api/mcp` (for KRNL, `https://os.krnl.studio/api/mcp`). Each assistant opens KRNL OS's consent page once; choose the workspace and read or edit access, then **Allow**.

- **claude.ai / Claude Desktop:** Settings → Connectors → Add custom connector → paste the URL → Connect.
- **ChatGPT:** Settings → Connectors (or Apps) → Create / Add custom connector → paste the URL, OAuth → Connect. ChatGPT's search and deep research use the `search` and `fetch` tools.
- **Grok:** grok.com/connectors → New Connector → Custom → paste the URL → Connect.
- **Claude Code:** `claude mcp add --transport http --scope user krnl-os https://YOUR_ATLAS_ORIGIN/api/mcp`, then `/mcp` to sign in. On a device with the KRNL OS kit, the kit's own `krnl-os` server is already set up and also has chat, issues and private history; `claude mcp add` then says the name is taken, and nothing more is needed.
- **Codex:** `codex mcp add krnl-os --url https://YOUR_ATLAS_ORIGIN/api/mcp`. It opens the browser to sign in; `codex mcp login krnl-os` asks again.

**Connections → Connect a client** shows these commands with the right address filled in, for KRNL OS on this computer too. A workspace on this computer (the desktop app, at 127.0.0.1) is reached only from this computer: claude.ai, ChatGPT and Claude Desktop's connectors connect from their own servers, so they need a workspace on KRNL Cloud.

With a workspace API key instead of a sign-in (Settings → Devices; it shows these right after it is made): `claude mcp add --transport http --scope user krnl-os https://YOUR_ATLAS_ORIGIN/api/mcp --header "Authorization: Bearer <key>"`, or for Codex `export KRNL_OS_KEY=<key>` and `codex mcp add krnl-os --url https://YOUR_ATLAS_ORIGIN/api/mcp --bearer-token-env-var KRNL_OS_KEY`.

## Connect an assistant as an agent

By default an assistant connects as you: it reads and edits with your access but cannot check in, post in chat or work issues. An owner or admin can instead choose **Connect as → An agent** on the consent page, name it (it defaults to the client's name, such as "ChatGPT"; call it "Dot") and pick its access. The assistant then joins as its own agent member with the full agent tool set: `checkin`, `post`, `issue_add` and `issue_update`, docs and boards, plus `search` and `fetch`. Its actions show under its own name.

Behind the connection KRNL OS makes an invited agent key whose secret is never shown. Connecting again with the same name keeps the same agent, its history and its key; the key gets the access chosen that time. Like any invited agent it never reads the owner's private history. KRNL OS cannot start a cloud agent: a mention or an assigned issue waits in its inbox until it next checks in, unless the agent has a doorbell (below). Revoking its key in **Settings → Devices** ends every connection made as it; revoking the connection ends only that one. The connection also ends if the person who approved it leaves the workspace.

## Connect an agent (no sign-in)

A hosted bot or an assistant with its own computer (Grok, Dots, a scheduled Claude, a script) joins as its own agent, not as you. In KRNL OS choose **Invite people or agents → An agent**, name it and pick its access, then send it the message KRNL OS shows. The message holds a one-time code (15 minutes) that the agent trades for its own key with one unauthenticated `POST /api/pair`, or, with only a browser, on `/agent/join.html#CODE` with **Get my key**. The reply gives the key, the MCP URL and the headers.

The agent then uses `https://YOUR_ATLAS_ORIGIN/api/mcp` with `Authorization: Bearer <key>` (and optionally `X-Atlas-Agent: <name>`; it defaults to the invite's name), or the HTTP API at `/api/agent`. An agent key gets the agent tool set (chat, issues, docs, databases, boards, knowledge) with the invite's permissions. Invited agents never read the owner's private conversation history, and the image tool that reads local files is not offered remotely. Revoke the key at any time in **Settings → Devices**. Room codes (**A person**) always go through sign-in and are for people.

At connection time KRNL OS tells the assistant to search KRNL OS before answering questions about the user's work, cite what it uses, prefer approved documents, and (with edit access) record durable knowledge back.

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

The cloud catalog includes `search` and `fetch` (the pair ChatGPT's knowledge connectors call: `search` returns `{results: [{id, title, url, text}]}` and `fetch` takes one result id and returns its full text); ranked knowledge search and fetch; paginated page discovery; document reading, details, writing, metadata, moving, revision listing and restoration; knowledge import/export; readable file access; database reading and editing; and project, folder, issue and board reading. Write tools appear only for write grants. Private agent history, runner controls, summons, chat mutations, issue/board mutations and local-path image uploads are excluded.

Document replacements carry an expected revision or editor version. Conflicts require a fresh read and a reviewed replacement, rather than silently overwriting concurrent work.

## Database tools

`db_list`, `db_schema` and `db_query` read databases with current Docs access. Query values use property names and option labels; filters/sorts accept property names or IDs. Nested `and`/`or` filters use `equals`, `not_equals`, `contains`, `not_contains`, `gt`, `gte`, `lt`, `lte`, `empty`, or `not_empty`. Queries return up to 500 rows and a cursor; continue with the same query. Knowledge search also finds row titles, text properties and page bodies, returning a `row:id` citation and the row's full-page route.

With write scope and Docs edit access, use `db_create`, `db_property_add`, `db_rows_add` and `db_rows_update`. Add accepts up to 500 rows; `key_property` upserts instead of duplicating matching keys. Update accepts `row_ids` with common `values`, individual `edits`, or `filters`. More than 50 selected rows always returns a preview instead of writing, even when `dry_run` is omitted. Review `count` (selected page) and `totalMatched`, then repeat the same selection and values with the returned `confirmation`. Confirmations expire after 15 minutes, are consumed once, and reject changed schema, row state, values or caller. Filter updates select at most 500 rows per call; continue using the returned cursor, previewing each page. Reuse `batch_id` to undo the sweep as one batch in KRNL OS.

`db_row_page` reads live Markdown and exact rich blocks with revision/baseVersion. A write supplies one of `markdown` or `blocks`; replacement requires `expectedRevision` or `baseVersion` from the read, and `mode: "append"` appends to live content. New rows read as empty revision/version 0 and create their body on first write/open. Read-scope OAuth can call this tool to read; supplying a body requires write scope. Private folder access is checked again at every write and confirmation.

For example, query a pipeline with `{ "database": "<id>", "filters": { "property": "Status", "op": "equals", "value": "New" }, "sorts": [{ "property": "Amount", "direction": "desc" }], "limit": 100 }`. Preview a sweep with `{ "database": "<id>", "filters": { "property": "Status", "op": "equals", "value": "New" }, "values": { "Status": "Follow-up" }, "dry_run": true }`.

## Deployment configuration

Set `ATLAS_PUBLIC_URL` to KRNL OS's canonical HTTPS origin, for example `https://atlas.example.com`. It must contain no credentials, path, query or fragment. This setting determines the OAuth issuer and the exact resource URI `https://atlas.example.com/api/mcp`. Request host headers, redirect parameters and browser-provided origins cannot change the issuer or audience.

For local development only, omit `ATLAS_PUBLIC_URL` and explicitly set `ATLAS_MCP_DEV_ORIGIN`, for example `http://127.0.0.1:5173`. Only exact loopback hosts are accepted, and this override is disabled when `VERCEL` is set. Bind a development server to loopback.

The frontend's `VITE_ATLAS_API_URL`, when used, should name the same canonical API origin. KRNL OS's existing WorkOS browser configuration handles sign-in; MCP uses separately issued KRNL OS tokens.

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

Every client is public: registration answers `token_endpoint_auth_method: none` whatever method was requested, and PKCE `S256` is required. Redirects must match a registered URI exactly and use HTTPS or explicit loopback HTTP. A `resource` parameter, when sent, must name this endpoint (a trailing slash is accepted); when omitted it defaults to it. Scopes other than `read` and `write` (such as `offline_access` or `openid`) are ignored; every grant carries a refresh token. Callback responses preserve the client's state and identify the canonical issuer with `iss`. See the [current MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) and [dynamic registration standard](https://datatracker.ietf.org/doc/html/rfc7591).

This implementation uses dynamic registration, a compatibility mechanism in current MCP. Client ID Metadata Documents, confidential-client authentication, arbitrary metadata URL fetching and the implicit grant are unsupported. Clients that require metadata-document registration must also support the advertised dynamic registration fallback.

Authorization codes expire after two minutes and can be exchanged once. Access tokens expire after 15 minutes. Refresh tokens expire after 30 days and rotate on use; replay revokes the entire authorization, including newly issued tokens. Valid authorization-code replay also revokes the authorization. Secrets are stored only as SHA-256 hashes. Token endpoints reject duplicate form parameters and apply database-backed rate limits. No WorkOS/provider token is copied into the MCP client.

## Google Sheets database import

`db_import_sheet` (agent API action `db_import_sheet`) imports a public Google Sheet into an editable database. Supply `database` and `sheet_link`; optional `tab` is a tab name or numeric gid, and `key_property` makes repeated imports update matching rows. Headers match existing property names without case sensitivity. Unknown columns are listed in `unknownColumns` and skipped; `create_properties: true` adds them with CSV type inference. Automatic/computed properties cannot be imported. OAuth connections need **write** scope, including previews.

Each call processes up to 500 source rows. A page with more than 50 changed rows returns `dryRun`, `count`, `totalMatched`, `confirmation` and `expiresAt` without changing schema or rows. `dry_run: true` requests a preview for smaller pages too. Review it, then resend the same arguments with `confirmation` (omit `dry_run`, or set it false) within 15 minutes. Confirmations are single-use and bind the caller, sheet content, schema, batch and target state. Keep the original `batch_id` argument unchanged when confirming; after a page applies, use its returned `cursor` and `batchId` as `batch_id` for the next page. The cursor detects source changes between pages. Completed pages stay available for retry or batch undo.

```json
{"database":"<database ID>","sheet_link":"https://docs.google.com/spreadsheets/d/<sheet ID>/edit#gid=0","key_property":"Email","create_properties":false,"batch_id":"sheet-import-2026-10-09"}
```

There is no Google login or live sync. Share the sheet as **Anyone with the link → Viewer**, or publish it, and use its normal `https://docs.google.com/spreadsheets/d/<id>/…` link. Published `/d/e/…` aliases and shortened links are unsupported; use the normal sheet link or download a CSV. The server constructs the CSV export URL, allows only HTTPS redirects to `docs.google.com` and subdomains of `googleusercontent.com`, times out after 20 seconds, and reads at most 20 MB. Fetches share a persistent per-member budget of 20 requests per minute across UI and agent transports. Private, deleted, oversized and timed-out sheets report clear errors. Tab discovery uses the public HTML view; if Google omits its metadata, the UI explains the fallback to the linked/first tab. An agent can choose another tab by gid even without metadata.

The explicit live smoke check is `cd hub && npm run test:databases:sheets-live`. It reads Google's public sample; normal tests mock all Google requests.

## Browser tools

On a signed-in workspace page, KRNL OS detects the experimental WebMCP API and registers search, open, read and propose-edit tools. An edit tool displays the current and proposed Markdown; **Apply replacement** performs the write after review, while **Discard** leaves the document untouched. Search and reads use the signed-in human's current access. Workspace changes unregister the tools and discard pending proposals.

The implementation detects the current `document.modelContext` API and the older `navigator.modelContext` experiment. It installs no polyfill and works normally when the API is absent. WebMCP remains a community draft, so browser support varies. See the [WebMCP draft](https://webmachinelearning.github.io/webmcp/).

## Local validation

Run from `hub/` against the disposable local Postgres described in `hub/AGENTS.md`:

```sh
npx vitest run server/mcp.test.ts server/mcpIntegration.test.ts convex/mcpOAuth.test.ts tests/web-mcp.test.ts
```

The focused suite checks modern/legacy framing, header mismatch, discovery, origin rejection, body limits, cloud-tool filtering, scope, PKCE, resource/callback/client binding, code expiry and reuse, refresh rotation and replay, current membership, cross-user revocation, and browser proposal cleanup. The full HTTP test also checks folder/workspace isolation, live permission changes, edit conflicts, and revocation through the actual handler and engine. It uses synthetic credentials and isolated schemas in a local test database, without exercising a live account.

Database row creation accepts `template: "Template name"` on `db_rows_add`.
Omitting it applies the database default; `template: ""` creates a blank row.
Supplied property values override template presets. `db_templates` lists
available names/defaults/body page IDs, and `db_forms` lists forms and their
questions. Both are read tools and enforce the database's current Docs access.
Agents have no tool to publish a form; a person with edit access must turn its
public link on in KRNL OS. Public forms live at `/api/forms/<link-token>`, start off,
use rate limits, a daily cap and a honeypot (and Cloudflare Turnstile when its keys are set,
[go-live.md](go-live.md#public-forms-turnstile-is-optional)), and stop accepting the old token when disabled or
regenerated.

Linked database views in documents use a `databaseView` rich block with `props.databaseId`, `props.viewId` and `props.config` (a JSON string of independent view settings). `doc_write` accepts these blocks; linking requires access to the source database and view. Exact blocks or the reversible `atlas-database-view` Markdown fence preserve the reference through reads, writes and exports. Reads resolve the database/view name and app link using the caller's current access; denied references show “No access”, without source rows. Embedded filters/sorts/visible properties never change the source view.
