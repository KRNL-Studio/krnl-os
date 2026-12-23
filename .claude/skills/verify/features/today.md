# Today

The first page of a workspace: how many things wait on you, the first three with their answers beside them, and the
day so far under them (`hub/src/today/`).

## Sub-features

- `today-asks` questions to you, work ready for your review, runs someone asks to start and hand-offs. Each is answered
  in its row. The rest are behind "N more in your Inbox". With none, the page says "Nothing needs you."
- `today-cursors` an AI that is running rides the print with its name and its issue's. With none running there are none.
- `today-strip` the day as a slider. Drag it, or use the arrow keys, Home, End and Escape. Page Down and "The day
  before" go a day back. The page takes the project's colour and says what had just happened.
- `today-first` someone new, with nothing waiting on them, is offered up to three things to start with instead. See
  [front-door.md](front-door.md).
- `today-plain` a theme without art has the same page on a sheet, with bars for the day.

## How to get to it (user POV)

- The first icon in the sidebar and in the phone's bar, the mark at the top of the sidebar, or `/w/<ws>`.

## Driving it with atlas-verify

- **Journey.** `run ../.claude/skills/verify/journeys/today.mjs` (and with `--phone`). A disposable device key asks a
  question, hands in work and starts a run. The journey answers, undoes, snoozes and accepts, reads each back from the
  core, then goes back through the day by keyboard and by hand.

## Traps

- The strip is there only when the core has `today:day`. An older core has the page without it.
- A run shows a cursor only when it is `running`: `run_claim` needs `hold`, `levels`, `authorize` and a `nonce`, and
  then `run_update` with `launch: true`.
- Chromium reports India's zone as `Asia/Calcutta`, not `Asia/Kolkata`.
