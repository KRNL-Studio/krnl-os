# Atlas feature map

One file per feature a person uses. Each says what the feature covers, how a person reaches it,
how to drive it with `atlas-verify.mjs`, and what trips a check up. Handles are accessible names
taken from the running app; when one stops matching, fix the file.

| Feature | File | Named route | Journey proven |
|---|---|---|---|
| The front door: sign in, first run, first day, New project, Projects, lost pages | [front-door.md](front-door.md) | `/signin`, `/w/<ws>/projects/new`, `/w/<ws>/projects` | Three questions by keyboard; an AI really signs in; the first day's steps go when done; a second project; desktop and phone |
| Today: what waits on you, and the day so far | [today.md](today.md) | `/w/<ws>/today` | Answer, undo, snooze, review; a running AI's cursor; back through the day by keyboard and by hand; desktop and phone |
| A project's cover, tabs and first page | [project.md](project.md) | `project` | Poster and band; tabs, number keys and More; Share; the description; a finished issue counted live; desktop and phone |
| Product releases | [releases.md](releases.md) | project `/releases` | Link, capture, draft, approve, send, receipts |
| Issues: create, triage, open, filter, sort, saved views, bulk changes | [issues.md](issues.md) | `issues` | Create from the list; filters, sort and saved views (`issues/filters.mjs`, desktop and phone); changing many at once (`issues/bulk.mjs`, desktop and phone) |
| Project chat | [chat.md](chat.md) | `chat` | Send a message; delete several at once (`chat/delete-many.mjs`, desktop and phone); a long channel stays where the reader put it (`journeys/chat-feed.mjs`, desktop and phone); talk to an AI without tagging it again (`journeys/talk-to-an-ai.mjs`, desktop and phone) |
| Docs: the library and a page | [knowledge.md](knowledge.md) | `knowledge`, `doc` | Edit a page body; mentions (`journeys/doc-mentions.mjs`) |
| About me and Decisions | [memory.md](memory.md) | `/w/<ws>/about`, project `/decided` | Lines written by a person and an AI, both at once, offline, asked first, shared and not; a decision changed; desktop and phone |
| Boards | [boards.md](boards.md) | `boards`, `board` | Rename a board |
| Inbox | [inbox.md](inbox.md) | `inbox` | Grouped by source, badge counts rows; group Mark done and Undo; snooze and bring back; Older; Mark all with its count and Undo; "No one mentioned"; phone |
| Your AIs | [agents.md](agents.md) | `agents` | Renders (empty state) |
| Error reports | [errors.md](errors.md) | `inbox` (made to fail) | Boundary shown, reported, row read back, recovers |
| Dev mode: pencil, pins, issue screenshots | [devmode.md](devmode.md) | project `/devmode` | Connect cross-site, pin, read back; edges; phone and dark |
| Export: workspace and personal ZIP | [export.md](export.md) | `settings` + `/export` | Workspace and personal ZIP, unzipped and checked; cancel; reload and resume; phone |
| History | [history.md](history.md) | `history` | Setup until the watcher reports; Claude's labels found by the filters; "Labelled by your Claude" and "Checked by Jev"; phone |
| Leave a workspace | [leave.md](leave.md) | `settings` | Sole owner stopped; co-owner added; leave through the dialog; key revoked and message kept, read back as both people; phone |
| Sharing a project | [sharing.md](sharing.md) | `project`, `settings` | The Share window; View, Edit and stop seen live by the guest; nothing of another project; who may share; phone |
| Workspace API keys | [workspace-keys.md](workspace-keys.md) | `settings` + `/agents` | Make a read-only key, shown once; its agent reads Launch only and its write is refused; People; revoke; phone |
| Changing several members, keys, connections and runs | [bulk-people.md](bulk-people.md) | `settings`, `agents` | Role and remove (a person and agents, one skipped); stop runs; revoke MCP connections and keys; desktop and phone |
| Changing several pages, tables, canvases and archived things | [bulk-knowledge.md](bulk-knowledge.md) | `project` docs and archive | Move to a folder, archive, restore, delete forever with a typed count, Select all; desktop and phone |

`atlas-verify.mjs dogfood [--phone]` runs the checked-in issue, named agent/run, chat and
disconnected changelog journey on a fresh schema, with API read-backs and cleanup. The script
is in `../journeys/dogfood.mjs`.

Seed data from `up` (ids and routes are in `info`):

- Workspace "Verify", project "Launch" with issue key prefix `LAU`.
- `#launch` channel in the project, with one message from Verify Owner.
- Issue `LAU-1` "Write the launch checklist" (High, Todo, unassigned).
- Doc "Launch plan" (Note, Draft) and board "Launch map", both in the project.

Shared traps:

- Project content lives under `/w/<ws>/p/<project>/…`. A project channel, doc or board opened
  on its workspace path (`/w/<ws>/chat/<id>`, `/w/<ws>/boards`) redirects to the inbox or shows
  only workspace-level items.
- Pages mount behind a lazy chunk and a first query. Call `settle()` after every `goto`.
- The workspace switcher, `Find` (⌘K) and sidebar links are outside `main`;
  scope page handles to `page.getByRole('main')` when a name could repeat.
