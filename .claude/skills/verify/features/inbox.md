# Inbox

The inbox collects what needs you: mentions, questions, assignments, form responses and finished runs.
Items from one source (a form, an issue, an agent, a thread, a channel, a page) are one row, and the
sidebar badge counts rows with something unread, by the same rule (`describe` in `hub/convex/inbox.ts`).
A question never shares a row. A question with no activity for a week moves to Older and leaves the
badge. Nothing is deleted.

## Sub-features

- `inbox-open` lists open items, grouped by source; a group shows its newest item and "+N more".
- `inbox-group` a group's Mark done and Snooze act on that group only, with Undo.
- `inbox-snooze` In 1 hour, Tomorrow morning or In a week: the item leaves the list and the badge, waits
  under the Snoozed tab (shown only when something is snoozed), and comes back unread by itself or with
  Bring back now.
- `inbox-older` questions nobody has touched for a week, under a collapsed Older section.
- `inbox-mark-all` Mark all as done confirms the count and moves exactly the rows on screen (not snoozed
  or Older ones), with Undo.
- `inbox-done` lists the ones dealt with; Move back to open returns one.
- `inbox-item` opens the message, issue, page or run an item points to. A mention in a page opens it at
  the block that names you (`?block=<id>`); `doc-mentions.mjs` in `knowledge.md` drives it.
- `no-one-asked` a question that mentions nobody who can see it reaches no inbox, and its chip in chat
  says "No one asked" instead of "Needs a reply".

## How to get to it (user POV)

- Sidebar "Inbox"; a workspace's root URL redirects there.
- On a phone a row's actions are one "Actions for <row>" menu.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `inbox`.

- **Journey.** `run ../.claude/skills/verify/journeys/inbox.mjs` (and with `--phone`). A second person,
  "Verify Partner" (`../as-person.mts`, joined as an admin), mentions Verify Owner three times in #general,
  asks them a question, asks one that mentions nobody, and assigns them an issue; a form Verify Owner
  publishes and watches gets three responses. It checks the server's rows and badge, then in the browser:
  the groups, a group's Mark done and Undo, snooze and Bring back now, Older, Mark all as done with its
  count and Undo, and the "No one asked" chip in chat. It starts and ends by moving the open list to Done,
  so it can run again on the same `up`.
- **Ageing a question.** Nothing in the API makes an item old, so the journey sets one notification's
  `creation_time` back eight days on the loopback test database. Only do this on the verify schema.
- **Proof.** Screenshots `inbox-grouped`, `inbox-group-open`, `inbox-snoozed`, `inbox-older`,
  `inbox-mark-all`, `inbox-caught-up` and `inbox-no-one-asked`, with `-phone` at 390px.

## Gotchas

- The seed creates nothing for the inbox: a second person has to act (as above).
- Form responses notify the people watching the database (`databaseForms:watch`), not whoever published it.
- On a phone the row's preview line is hidden; match rows by title or by their age ("8 days ago").
- A route the app does not know can land on the inbox. Landing here after a `goto` to somewhere
  else usually means the route was wrong.
