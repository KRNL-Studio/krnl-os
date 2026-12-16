# Screen tests

End to end tests for the main screens of KRNL OS: inbox, chat, issues, knowledge docs, boards,
databases, agents, history and settings, plus the sidebar and project pages that join them.
Each test drives Chromium through what a person does on that screen, then checks through the
real `/api` that the change was saved.

They run against this checkout's app on the local test Postgres, started, signed in and seeded
by the verify skill (`.claude/skills/verify/atlas-verify.mjs`). The seeded workspace is
"Verify", with project "Launch" (LAU), channel #launch, issue LAU-1, doc "Launch plan" and board
"Launch map".

## Running them

You need the local test Postgres on 127.0.0.1:54329 (see the verify skill's `SKILL.md`) and
Chromium for Playwright:

```sh
npx playwright install --only-shell chromium
npm run test:screens
```

`npm run test:screens` starts an instance and stops it after the run. If one is already running
for this checkout (`atlas-verify.mjs up`), it uses that one and leaves it running.

| Variable | What it does |
|---|---|
| `SCREENS_BUILT=1` | Serves the built bundles (`up --built`), as CI does. Pages load faster than from the dev server |
| `SCREENS_KEEP=1` | Leaves the instance it started running after the run |
| `SCREENS_SHOTS=<folder>` | Also writes each test's screenshots there as PNG files |
| `SCREENS_WORKERS=<n>` | How many tests run at once (2 by default) |

A test fails on any console or page error, as the verify skill's dogfood journey does.

## Writing one

- Import `test`, `expect`, `settle` and `shot` from `./app`. The `app` fixture gives the
  instance's routes and ids, `rpc` as Verify Owner and `person(name)` for a second member.
- Find things the way a person does: by role and accessible name, or by visible text.
- Make what the test changes its own, with `app.stamp` in its title or text, so tests can run
  side by side and again on the same instance.
- Wait on what you expect (`expect(...).toBeVisible()`, `expect.poll`), never on a timer.

## In CI

The `test app` job in `.github/workflows/hub-ci.yml` runs them after the app's unit tests, on the
same Boat VM, so they add no VM start. They add about five minutes to that job: installing
Postgres and the Chromium shell, building the app and running the tests. A failed run keeps the
HTML report and traces as the `screens-report` artifact for seven days.
