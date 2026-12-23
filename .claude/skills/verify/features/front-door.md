# The front door

Everything a person meets before their first useful minute: sign in, the three questions of first run, their first day,
New project and the Projects page, and the pages for what is empty, lost or broken (`hub/src/start/`, `hub/src/shell/Front.tsx`,
`hub/src/today/FirstDay.tsx`, `hub/src/pages/{SignIn,Join,Projects}.tsx`).

## Sub-features

- `first-run` what to call you, what you are working on, and your AIs. Closing the tab comes back to the same question.
  Someone who was invited skips the second one and lands in the project they were let in to.
- `first-ais` a row says "Here" only once that AI has really signed in, by itself. A workspace on this computer lists only
  the AIs that can reach it.
- `first-day` up to three things on Today, each gone once it is done. "Hide" is for good, on this device.
- `project-new` a name, a colour and an issue key. The letter prints as you type, and Return makes it.
- `projects` each project as its own poster with one true line. Archived ones are behind their count.
- `lost` a page, a project or a workspace that is not there says so and has a way on.

## How to get to it (user POV)

- On `/home.html`, the Sign in link opens `/signin`. Activating it loads the app. Hover and focus leave the home page alone.
- First run: sign in with an account that has no workspace. `/welcome` makes another workspace.
- New project: the plus in the sidebar, the Projects page, or Command K.

## Driving it with atlas-verify

- **Journey.** `run ../.claude/skills/verify/journeys/front-door.mjs` (and with `--phone`). A new person answers the three
  questions by keyboard, connects an AI through the real sign-in, does what Today offers, makes a second project and
  gets lost.

## Traps

- `/` is the public home page for someone signed out, so a new person starts at `/signin`.
- On a server with one workspace `/` opens the app's own sign-in, with that workspace's name.
- `person(name)` is past the Terms. A journey about the Terms needs an account that has not agreed.
- The rest of the page is hidden from screen readers while a window is open, so wait for the window to close before you
  wait for a row to go.
