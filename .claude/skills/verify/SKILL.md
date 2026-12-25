---
name: verify
description: Check a KRNL OS hub change the way a person would. Starts this checkout's app on a local Rust core, signed in and seeded, drives it in a real browser, and keeps screenshots as proof. Use it after any change to hub/ that a user can see or touch (pages, chat, issues, knowledge, boards, agents, sign-in), before calling the work done or opening a PR.
---

# Verify KRNL OS

Tests prove functions. This proves the feature: the real app, its real `/api`, a real browser,
and the same clicks a person makes. Everything goes through
`.claude/skills/verify/atlas-verify.mjs` (run from the repo root, or with its full path).

Each worktree gets its own port, encrypted database and dev user. Vite starts a local
`krnl-serve` on loopback. The core receives an allowlist of settings and synthetic keys.

## Launch

1. From the repo root run `(cd hub && npm ci && npm run build:test-core && npx playwright install --only-shell chromium)`.
   Rebuild after changing Rust code or building a binary without test identities.
2. `node .claude/skills/verify/atlas-verify.mjs up`
   - Opens `.verify/data`, starts Vite with `hub/vite.verify.config.ts`, and
     waits for the page and `/api/health`.
   - Seeds a workspace "Verify" with a project "Launch" (key `LAU`): channel `#launch` with one
     message, issue `LAU-1`, doc "Launch plan" and board "Launch map". Verify Owner, and every
     `person()`, has already agreed to the Terms; to see the Terms gate, sign in as a new person.
   - Prints the state: URL, ids and named routes. `info` prints it again later.
3. `up --preview` instead runs `npm run preview:design`'s sample data with no backend. Use it for
   pure layout checks; nothing saves there.
4. `up --built` is the real app and `/api` as above, built first and served by `vite preview`: the
   bundles a person downloads, not the dev server's hundreds of separate modules. Time page loads
   here (`board-bench.mjs`); on the dev server about 700ms of every load is Vite. It builds to
   `.verify/dist` in a few seconds, and serves what was built: after changing the app, `down` and
   `up --built` again. `/api` uses the local binary.
5. `run <journey> --gpu` drives the installed Chrome in a window, drawing on the graphics card
   (on Linux, on the Wayland desktop). Headless Chromium draws in software, so check frame rates
   (`board-motion.mjs`) this way, on `up --built`.
6. `run .claude/skills/verify/journeys/speed.mjs`, on `up --built`, goes round the main screens as a person does
   and prints a table: frames a second, the slowest frame, freezes and how soon a key shows. `SPEED_SLOW=4` slows
   the processor four times, and a `SLOW` line says what each frame over 100 ms was busy with.
   `theme-speed.mjs` does the same for themes: how long each takes to go on, the largest allowed too, and a drag in the maker.

The local sign-in in `hub/verify/authkit.tsx` sends a dev marker. Vite exchanges it for
the local launch token on the loopback connection. The user is "Verify Owner".

## Repeatable dogfood journey

`node .claude/skills/verify/atlas-verify.mjs dogfood` starts a fresh seeded instance, runs
`journeys/dogfood.mjs`, then stops its server and removes its database even if the journey fails.
If cleanup itself fails, the command fails and keeps its state for a later `down` retry.
Run again with `--phone` for 390px. It refuses a running instance or a design preview.
Use `ATLAS_VERIFY_OUT` for evidence on a large data disk. Where other agents share the computer, start
it with `node krnl/tools/heavy.mjs`. If Vite reports `EMFILE` on this host, set `CHOKIDAR_USEPOLLING=true`
and `CHOKIDAR_INTERVAL=1000` for this command rather than changing system limits.

The journey checks modal and input-method shortcut safety; creates and triages an issue; creates
a named agent; queues a run, claims it exactly once and records a synthetic completion; sends
chat; and checks the disconnected GitHub changelog. Every saved action has an API read-back or
reload check. Its disposable local device key stays in memory and is revoked in `finally`.
Console and page errors fail this journey. The server inherits only an allowlist of runtime
settings, so new service credentials such as GitHub or what changed? keys cannot leak into it.
Both verification and design-preview configs disable Vite's env-file loading, which would
otherwise load client `VITE_*` values after the config callback and could redirect the API.
The runner calls the real local API but never launches a CLI, model or child task. GitHub and
what changed? publication are outside this journey. The local core rejects the old
companion fixture settings. Use the corresponding Rust integration tests for those services.

## Live updates

The core sends live changes and presence over its realtime websocket. The Vite proxy
forwards upgrades to that same core. Use `person('bea')` for a second member.

## Content-Security-Policy

The dev server applies `hub/shared/securityHeaders.ts` in `hub/scripts/vite.ts`.
A request blocked by the policy shows a console error here
too. `run .claude/skills/verify/journeys/csp.mjs` (also with `--phone`) visits every named route, the
editor's menus, the board canvas, the sign-in pages and the agent join page, and fails on any policy
violation or Permissions-Policy warning. Run it after changing the policy or adding a dependency that
loads from outside. The one inline script the dev server allows is React's refresh preamble, by hash.

## Themes

`run .claude/skills/verify/journeys/themes.mjs`, and again with `--phone`, after a change to the maker, the theme engine or
the print. It makes a theme, takes steps back, and measures every word on the page against what is drawn behind it, over
prints and pictures that make it as hard as they can. On a desktop it also gives the theme to a second person as a file and
through the workspace, with files that must be refused, and checks that nothing is asked for from outside.

## Accessibility

`run .claude/skills/verify/journeys/a11y.mjs`, and again with `--phone`, after changing a shared component,
a colour token, focus styles, the shell or anything that scrolls. On the inbox, an issue, a page and chat (and,
as information, the other main pages, a page in a folder and Settings), in light and dark, it checks:
axe-core (WCAG 2.0 to 2.2 A and AA); no repeated button names, and no two links of one name to different
pages unless where they sit says which; the first Tab is "Skip to content", it focuses main, and the next Tab is
in the page; a focus ring of 3:1 or more on every Tab stop, read after its transition (a page's editor
shows its caret instead); the issue title is the h1; at 390px, no tap target under 24px; and smooth
scrolling that respects reduced motion. Each run seeds more rows into the instance, so it can run again.

Two traps it has caught:
- `scrollIntoView` makes the element where the next Tab starts (Chrome). A page that shows its own place
  in the navigation (the Settings tab bar, a sidebar row) must use `reveal()` from `hub/src/lib/reveal.ts`.
- On a phone the header's buttons have no shadow, so their ring is an outline (`hub/src/mobile.css`).

## Doctor

`node .claude/skills/verify/atlas-verify.mjs doctor` before driving, and again whenever
something looks wrong. Healthy means: the process is alive, the page and API answer, the API
signs us in as Verify Owner, and the seeded workspace is there (which proves the port is this
checkout's instance). Not healthy: read the server log it names, then `down` and `up`.

## Drive

Pick the feature from `features/README.md` and follow its file: it says how a person gets
there, the handles to use, and the traps. Then either:

- **One page:** `shot <route>` where `<route>` is a named route (`inbox`, `project`, `issues`,
  `chat`, `knowledge`, `doc`, `boards`, `board`, `agents`, `history`, `settings`) or a path.
  Add `--phone` (390 wide, touch) or `--dark`, and `--signed-out` for the sign-in pages.
- **A journey:** write a small script in your scratchpad and `run` it:

  ```js
  // journey.mjs: send a chat message and prove it was saved
  export default async ({ page, url, state, settle, shot, rpc }) => {
    await page.goto(url(state.routes.chat));
    await settle();
    const box = page.getByRole('textbox', { name: 'Message #launch' });
    await box.fill('Venue shortlist is in LAU-2.');
    await box.press('Enter');
    await page.getByText('Venue shortlist is in LAU-2.').first().waitFor();
    await shot('chat-sent');
    const feed = await rpc('query', 'messages:list', { channelId: state.ids.channelId, paginationOpts: { numItems: 10, cursor: null } });
    if (!feed.page.some((m) => m.message.body.includes('LAU-2'))) throw new Error('not saved');
  };
  ```

  `page` is Playwright's. `settle()` waits for the network and for "Loading…" and
  "Opening …" to go. `shot(name)` saves a screenshot (`shot(name, tab)` of another tab a journey opened). `rpc(kind, fn, args)` calls `/api` as
  Verify Owner. `person('bea')` gives a second person, Bea, signed in with a browser of her own:
  `{ page, rpc, shot }`. She is in no workspace until the journey lets her in (`rooms:createCode` as the
  owner, `rooms:enter` as her, then `members:setAccess`); `journeys/board-comments.mjs` shows how. A throw
  fails the run and saves a failure screenshot.
- **The API alone:** `rpc query issues:list '{"projectId":"…"}'` for setup or a read-back.

Drive it like a person: use roles and accessible names (`getByRole('button', { name: 'New issue' })`),
not CSS classes. If a control has no usable name, that is a finding about the app.

A check passes only when a second, independent view agrees: the UI shows it **and** the API
returns it, or it survives a reload. A toast alone proves nothing.

Check at phone width (`--phone`) too whenever a change touches layout.

## Evidence

Screenshots go to `.verify/evidence/` (or `ATLAS_VERIFY_OUT`), named with a timestamp. `run`
prints the files it made and any console errors as JSON; console errors are findings unless you
can say why they are expected. Look at every screenshot you cite (Read the file) before you say
what it shows. Attach the ones that prove the change to the PR or report.

## Cleanup

`node .claude/skills/verify/atlas-verify.mjs down` stops only the process group this skill
started and removes its local data. Evidence stays. `down --keep-data` keeps the database
and its key for local inspection. Always run `down` before removing a worktree.

## When the app changes

The feature map goes stale as the UI moves. When a handle in `features/` no longer matches,
fix that file in the same PR. `/pstack:maintain-verification-skill` audits the whole skill
against the code.
