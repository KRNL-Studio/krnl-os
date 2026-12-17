# Atlas feature map

One file per feature a person uses. Each says what the feature covers, how a person reaches it,
how to drive it with `atlas-verify.mjs`, and what trips a check up. Handles are accessible names
taken from the running app; when one stops matching, fix the file.

| Feature | File | Named route | Journey proven |
|---|---|---|---|
| Product releases | [releases.md](releases.md) | project `/releases` | Link, capture, draft, approve, send, receipts |
| Issues: create, triage, open, filter, sort, saved views, bulk changes | [issues.md](issues.md) | `issues` | Create from the list; filters, sort and saved views (`issues/filters.mjs`, desktop and phone); changing many at once (`issues/bulk.mjs`, desktop and phone) |
| Project chat | [chat.md](chat.md) | `chat` | Send a message; delete several at once (`chat/delete-many.mjs`, desktop and phone) |
| Knowledge pages | [knowledge.md](knowledge.md) | `knowledge`, `doc` | Edit a page body |
| Boards | [boards.md](boards.md) | `boards`, `board` | Rename a board |
| Inbox | [inbox.md](inbox.md) | `inbox` | Grouped by source, badge counts rows; group Mark done and Undo; snooze and bring back; Older; Mark all with its count and Undo; "No one mentioned"; phone |
| Agents and runs | [agents.md](agents.md) | `agents` | Renders (empty state) |
| Error reports | [errors.md](errors.md) | `inbox` (made to fail) | Boundary shown, reported, row read back, recovers |
| Dev mode: pencil, pins, issue screenshots | [devmode.md](devmode.md) | project `/devmode` | Connect cross-site, pin, read back; edges; phone and dark |
| Export: workspace and personal ZIP | [export.md](export.md) | `settings` + `/export` | Workspace and personal ZIP, unzipped and checked; cancel; reload and resume; phone |
| History | [history.md](history.md) | `history` | Setup until the watcher reports; Claude's labels found by the filters; "Labelled by your Claude" and "Checked by Jev"; phone |
| Leave a workspace | [leave.md](leave.md) | `settings` | Sole owner stopped; co-owner added; leave through the dialog; key revoked and message kept, read back as both people; phone |
| Workspace API keys | [workspace-keys.md](workspace-keys.md) | `settings` + `/agents` | Make a read-only key, shown once; its agent reads Launch only and its write is refused; Members & access; revoke; phone |
| Changing several members, keys, connections and runs | [bulk-people.md](bulk-people.md) | `settings`, `agents` | Role and remove (a person and agents, one skipped); stop runs; revoke MCP connections and keys; desktop and phone |
| Changing several pages, databases, boards and archived things | [bulk-knowledge.md](bulk-knowledge.md) | `project` docs and archive, `boards` | Move to a folder, archive, restore, delete forever with a typed count, Select all; desktop and phone |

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
- The workspace switcher, search (`Search or jump to… ⌘K`) and sidebar links are outside `main`;
  scope page handles to `page.getByRole('main')` when a name could repeat.
