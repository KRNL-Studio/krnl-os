# Inbox

The inbox collects what needs you: mentions, questions from agents, assignments and finished runs.

## Sub-features

- `inbox-open` lists open items; `inbox-done` lists the ones dealt with.
- `inbox-item` opens the message, issue or run an item points to.

## How to get to it (user POV)

- Sidebar "Inbox"; a workspace's root URL redirects there.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `inbox`.

- **Open.** `page.goto(url(state.routes.inbox))`, `settle()`. A greeting ("Good evening, Verify"),
  "Open" and "Done", and the empty state "Nothing needs you".
- **Proof.** `shot inbox` from the CLI.

## Gotchas

- The seed creates nothing for the inbox. Filling it (a second member or an agent mentioning
  Verify Owner) is not mapped yet.
- A route the app does not know can land on the inbox. Landing here after a `goto` to somewhere
  else usually means the route was wrong.
