# Inbox

The inbox collects what needs you: mentions, questions, assignments, form responses and finished runs.
Items from one source (a form, an issue, an agent, a thread, a channel, a page) are one row, and the
sidebar badge counts rows with something unread, by the same rule (`describe` in `krnl/crates/krnl-api/src/functions/inbox.rs`).
A question never shares a row. A question with no activity for a week moves to Older and leaves the
badge. Nothing is deleted.

## Sub-features

- `inbox-open` lists open items, grouped by source; a group shows its newest item and "+N more".
- `inbox-group` a group's Mark done and Snooze act on that group only, with Undo.
- `inbox-snooze` In 1 hour, Tomorrow morning or In a week: the item leaves the list and the badge, waits
  under the Snoozed tab (shown only when something is snoozed), and comes back unread by itself or with
  Bring back now.
- `inbox-older` questions nobody has touched for a week, under a collapsed Older section.
- `inbox-mark-all` Mark all as done confirms the count (an `alertdialog` named "Mark all as done?") and moves
  exactly the rows on screen (not snoozed or Older ones), with Undo.
- `inbox-done` lists the ones dealt with; Move back to open returns one.
- `inbox-select` a row's tick box (shown on hover, focus, once any row is ticked, and always on touch screens)
  ticks it; Shift ticks a range. A group is one row and its items go together. The "Selected inbox items" bar
  offers Mark done, Mark read (while one is unread) and Snooze on Open, Bring back now and Mark done on Snoozed,
  Move back to open on Done, and Select all N. Escape or Clear selection lets go, and so does changing tabs.
  Agents do the same through `done` with `ids` (and `done: false` to put them back).
- `inbox-item` opens the message, issue, page or run an item points to. A mention in a page opens it at
  the block that names you (`?block=<id>`); `doc-mentions.mjs` in `knowledge.md` drives it.
- `no-one-asked` a question that mentions nobody who can see it reaches no inbox, and its chip in chat
  says "No one mentioned" (or "No one can answer" when the people it mentions cannot see the channel)
  instead of "Needs a reply". The box says "No one mentioned" before it is sent.

## How to get to it (user POV)

- Sidebar "Inbox"; a workspace's root URL redirects there.
- On a phone a row's actions are one "Actions for <row>" menu.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `inbox`.

- Run the inbox screen test in `hub/tests/screens` for the basic journey.
- **Ticking rows.** `run ../.claude/skills/verify/journeys/inbox-select.mjs` (and with `--phone`). A second
  person mentions Verify Owner three times, asks a question and assigns an issue. It ticks the group and marks
  it read, ticks the group and the question and marks them done, lets go with Escape (Clear selection on a
  phone), snoozes from the bar and brings back from the Snoozed tab, moves a range of three back from Done,
  and uses Select all, reading each step back from `inbox:list` and `inbox:snoozed`.

## Gotchas

- The seed creates nothing for the inbox: a second person has to act (as above).
- Form responses notify the people watching the database (`databaseForms:watch`), not whoever published it.
- On a phone the row's preview line is hidden; match rows by title or by their age ("8 days ago").
- A route the app does not know can land on the inbox. Landing here after a `goto` to somewhere
  else usually means the route was wrong.
