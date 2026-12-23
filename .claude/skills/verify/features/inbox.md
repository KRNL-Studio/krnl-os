# Inbox

The inbox collects what needs you: mentions, questions, assignments, form responses and finished runs.
Items from one source (a form, an issue, an agent, a thread, a channel, a page) are one row, and the
sidebar badge counts rows with something unread, by the same rule (`describe` in `krnl/crates/krnl-api/src/functions/inbox.rs`).
A question never shares a row. A question with no activity for a week moves to Older and leaves the
badge. Nothing is deleted.

It is a list with one thing at a time beside it, large, with its answers under it. On a phone the thing
covers the list, and **Inbox** at its top goes back. What waits on you comes first ("Waiting on you": apps
that ask first, run requests, questions, reviews), then hand-offs, then updates.

On a phone, use Select in the heading, then tap rows. Cancel selection clears the ticks.
Swipe a row to the left or focus it and press Shift F10 for its actions.

## Sub-features

- `approvals.mjs` connects an app as Verify Owner, which files and comments on issues, then asks before it
  deletes. It answers No by hand, and Allow once and Always allow this with the 1 and 2 keys, and reads each
  result back over MCP and the API.
- `handoffs.mjs` leaves a personal MCP note, checks it comes after a run request, follows its page link, and
  closes it with what came of it.
- `owner-requests.mjs` has a second person ask for a run on this person's device: refused with a reason, then started.

- `spaces.mjs` gives Verify Owner a team's space and one project a client shared, answers what waits in each from the
  one Inbox, reads it back in the space that asked, and looks at the sidebar and Projects. `spaces-cloud.mjs` does it
  as on KRNL Cloud, with the control plane's answers played by the test: a slow space holds nothing back, and one that
  is asleep says so and is not asked. Run each on an instance of its own, since the rows are then not only the seed's.

- `inbox-open` lists open items, grouped by source; a group shows its newest item and "+N more".
- `inbox-group` "Done with" and "Remind me" on a group act on that group only, with Undo.
- `inbox-snooze` Remind me tomorrow, or at another time (In 1 hour, Tomorrow morning, In a week): the item
  leaves the list and the badge, waits under Snoozed in the view menu, and comes back unread by itself or with
  Bring it back.
- `inbox-older` questions nobody has touched for a week, under a collapsed Older section.
- `inbox-mark-all` Mark all done confirms the count (an `alertdialog` named "Mark all done?") and moves
  exactly the rows on screen (not snoozed or Older ones), with Undo.
- `inbox-done` lists the ones dealt with; Move back to open returns one.
- `inbox-select` a row's tick box (shown on hover, focus, once any row is ticked, and always on touch screens)
  ticks it; Shift ticks a range. A group is one row and its items go together. The "Selected inbox items" bar
  offers Mark done, Mark read (while one is unread) and Snooze on what is open, Bring back now and Mark done on Snoozed,
  Move back to open on Done, and Select all N. Escape or Clear selection lets go, and so does another view.
  Agents do the same through `done` with `ids` (and `done: false` to put them back).
- `inbox-item` shows the message, issue, page or run an item is about, with what came just before it. Its name links to
  the place. A mention in a page opens it at the block that names you (`?block=<id>`); `doc-mentions.mjs` in
  `knowledge.md` drives it. Reply there; R or Enter puts the keyboard in the box.
- `no-one-asked` a question that mentions nobody who can see it reaches no inbox, and its chip in chat
  says "No one mentioned" (or "No one can answer" when the people it mentions cannot see the channel)
  instead of "Needs a reply". The box says "No one mentioned" before it is sent.

## How to get to it (user POV)

- Pick Inbox in the rail or in the bottom bar on a phone. The workspace root redirects there.
- The button beside the heading (`Show: Everything`) changes what is listed: Everything, Waiting on you, Updates,
  Snoozed or Done. With nothing open a wide window has no list; Snoozed and Done are buttons on the page.
- Choose a row, or step with J and K. 1, 2 and 3 give the answers of what is open. E is done with it, H is remind me
  tomorrow, X ticks its row. After an answer the next one of the same kind comes in by itself, and takes
  no answer for a third of a second, so a key held or pressed twice answers one question.
- On desktop hover a row to reveal its tick. On a phone swipe left for Actions.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `inbox`.

- Run the inbox screen test in `hub/tests/screens` for the basic journey.
- `inboxOf(ctx)` in `journeys/inbox-one.mjs` finds the list, a row by its words and the sheet, and opens a row. Call its
  `landed()` before you answer what comes in after an answer.
- **Ticking rows.** `run ../.claude/skills/verify/journeys/inbox-select.mjs` (and with `--phone`). A second
  person mentions Verify Owner three times, asks a question and assigns an issue. It ticks the group and marks
  it read, ticks the group and the question and marks them done, lets go with Escape (Clear selection on a
  phone), snoozes from the bar and brings back from Snoozed, moves a range of three back from Done,
  and uses Select all, reading each step back from `inbox:list` and `inbox:snoozed`.

## Gotchas

- The seed creates nothing for the inbox: a second person has to act (as above).
- Form responses notify the people watching the database (`databaseForms:watch`), not whoever published it.
- Match rows by what was said: a row's title is the message or the thing it is about. The second line gives where and when.
- The page keeps "Nothing needs you" in a hidden heading while something is open. Look for the heading, not the text.
- A route the app does not know can land on the inbox. Landing here after a `goto` to somewhere
  else usually means the route was wrong.
