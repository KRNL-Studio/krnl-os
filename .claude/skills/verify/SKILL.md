---
name: verify
description: Check a KRNL OS hub change the way a person would. Starts this checkout's app on a local Postgres, signed in and seeded, drives it in a real browser, and keeps screenshots as proof. Use it after any change to hub/ that a user can see or touch (pages, chat, issues, knowledge, boards, agents, sign-in), before calling the work done or opening a PR.
---

# Verify KRNL OS

Tests prove functions. This proves the feature: the real app, its real `/api`, a real browser,
and the same clicks a person makes. Everything goes through
`.claude/skills/verify/atlas-verify.mjs` (run from the repo root, or with its full path).

Each checkout (each worktree) gets its own port, Postgres schema and dev user, so two sessions
never drive each other's instance. Nothing touches production: only a loopback Postgres is
accepted, and the server never sees `hub/.env.local`, `R2_*`, `WORKOS_*` or `SUPABASE_*`.

## Launch

1. The test Postgres must be up (the same one `npm test` uses):
   `docker start atlas-test-pg`, or create it as `hub/AGENTS.md` says.
   `ATLAS_TEST_DATABASE_URL` points elsewhere if you need it to.
2. `node .claude/skills/verify/atlas-verify.mjs up`
   - Creates the schema `atlas_verify_<key>`, starts vite with `hub/vite.verify.config.ts`, and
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
   `up --built` again. `/api` still runs from source.
5. `run <journey> --gpu` drives the installed Chrome in a window, drawing on the graphics card
   (on Linux, on the Wayland desktop). Headless Chromium draws in software, so check frame rates
   (`board-motion.mjs`) this way, on `up --built`.

Sign-in is a stand-in (`hub/verify/authkit.tsx`) that sends the token `dev`, which the server
accepts only with `ATLAS_DEV_AS` set and never on Vercel. The user is "Verify Owner".

## Repeatable dogfood journey

`node .claude/skills/verify/atlas-verify.mjs dogfood` starts a fresh seeded instance, runs
`journeys/dogfood.mjs`, then stops its server and drops its schema even if the journey fails.
If the drop itself fails, the command fails and keeps its state for a later `down` retry.
Run again with `--phone` for 390px. It refuses a running instance or a design preview.
Use `ATLAS_VERIFY_OUT` for evidence on a large data disk. Run browser work under the workstation's
build lock where required. If Vite reports `EMFILE` on this host, set `CHOKIDAR_USEPOLLING=true`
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
what changed? publication are not exercised; use the release journey for those integrations.

The release journey may opt into its generated HTTPS fixture with both
`ATLAS_VERIFY_WHAT_CHANGED_ORIGIN=https://127.0.0.1:PORT` (3050..65535) and
`ATLAS_VERIFY_WHAT_CHANGED_CA=/absolute/path/synthetic-cert.pem`. The trust file must contain
exactly one current self-signed certificate whose SANs include IP 127.0.0.1 and optionally DNS
localhost, with no other names. The real local API gets this origin, the explicit trust path and
a derived synthetic 32-byte encryption key. Ordinary `WHAT_CHANGED_*`, `NODE_EXTRA_CA_CERTS` and
TLS bypass settings remain stripped. Preview ignores these fixture knobs. Never use service
credentials or a production CA bundle; the release driver creates and cleans up this fixture.

## Live updates

The verify server has a stand-in for Supabase Realtime (`hub/verify/realtimeStandin.ts`) on its own port. It
carries the server's change notices and the presence rooms between browsers, and admits a client only where
Realtime's policies would (`atlas_listen` and `atlas_presence` in `hub/supabase/atlas-provision.sql`), with
passes from `/api/realtime-token` signed with a synthetic key. So two pages, or two people (`person('bea')`),
see each other's changes and presence as they would on os.krnl.studio; `journeys/board-presence.mjs` relies
on it. It proves the app's side only: production's Realtime settings and delays are not exercised.

## Content-Security-Policy

The dev server sends the headers production sends (`hub/shared/securityHeaders.ts`, applied by
`hub/server/vite.ts`), so a page that loads something the policy forbids shows a console error here
too. `run .claude/skills/verify/journeys/csp.mjs` (also with `--phone`) visits every named route, the
editor's menus, the board canvas, the sign-in pages and the agent join page, and fails on any policy
violation or Permissions-Policy warning. Run it after changing the policy or adding a dependency that
loads from outside. The one inline script the dev server allows is React's refresh preamble, by hash.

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
started and drops the schema. Evidence stays. `down --keep-data` leaves the schema and its data
in Postgres for a look afterwards. Always `down` before you finish, and before removing a
worktree.

A failed schema-drop subprocess reports `schemaDropped: false`, exits unsuccessfully and keeps
`state.json` so `down` can retry. It never reports successful cleanup or forgets the schema on failure.

## When the app changes

The feature map goes stale as the UI moves. When a handle in `features/` no longer matches,
fix that file in the same PR. `/pstack:maintain-verification-skill` audits the whole skill
against the code.
