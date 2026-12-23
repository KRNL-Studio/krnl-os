# Dev mode

Dev mode puts a pencil on the apps a project builds (`docs/devmode.md`). Two places to check:
KRNL OS itself (the project's **Dev mode** page, the approval window, an issue's **Pinned in dev
mode** section) and an app with the snippet on it, which has to be a different site.

The journeys in `devmode/` serve a small test app on `http://localhost:47311` that loads the
snippet from this instance (`http://127.0.0.1:<port>`), so the frame really is cross-site. Each
finds or makes the project's site for that address first.

```
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/journey.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/edges.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/overlay.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/overlay.mjs --phone
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/phone.mjs --phone
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/phone.mjs --dark
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/test-panel.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/test-panel.mjs --phone
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/find.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/find.mjs --phone
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/pinned.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/open.mjs
DEVMODE_LOADER=hosted node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/open.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/snippet.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/snippet.mjs --phone
```

- `journey.mjs`: connect through the popup, pin Save, and read the issue back: title, `pin` label,
  redacted address and token, the failed request, both screenshots (saved to
  `.verify/evidence/devmode/`), the issue page, the mark after a reload, the sites page.
- `edges.mjs`: keys while typing in the app, a bare C reaching the app's own shortcut, Alt+Shift+P
  to start and stop pin mode, Escape at each stage, Cancel, a pencil click on a link, pin mode
  ending after a pin is filed (the next click is the app's), a page scrolled under a fixed header,
  the popover, hiding pins, a route change, status colours, close and Alt+Shift+K, disconnect.
- `overlay.mjs`: dev mode on KRNL OS itself, which registers its own address as a site with a
  default priority of High. A bare C opens New issue (the old overlay took it); Alt+Shift+P (or the
  pencil, on a phone) starts pin mode; a click on New issue is pinned, not the app's; the Title
  field previews the title the note would give; the pin is filed and pin mode ends. Then the API
  read-back (title from the first sentence, the whole note in the description, priority, `pin`
  label), an explicit title winning, Escape in the note ending pin mode, and the sites page showing
  and editing the priority.
- `phone.mjs`: the same by tapping at 390 wide, everything on screen, the project and name in the
  toolbar, pin mode off after a pin, taps kept from the app while a swipe still scrolls, no
  sideways scroll on the KRNL OS pages, a phone's page shot tall on the issue (at phone width and
  on a computer), the site form
  editing in place, and the theme recorded from the page.
- `find.mjs`: how a person finds dev mode. The **Dev mode** entry in the project's navigation (right
  under Releases; on a phone in the project's own menu), the sites page with
  each site's **Open with dev mode** link (address plus `#krnl`, new tab, noopener) and the shortcut
  (Option+Shift+K when `navigator.platform` says Mac), the read-only view when the sites list says
  `canManage: false` (stubbed: this instance has one user), and the **Pins** filter on the issues
  list (only the `pin` label, not a title that contains "pin"). On a phone **Pins** is inside the
  **Filter** sheet, so the journey opens the sheet, presses it and closes the sheet again.

- `pinned.mjs`: the released, pinned overlay (`/devmode/v/<version>/overlay.js`, newest version in
  `hub/src/devmode/releases.json`). The served file is the committed one with the year-long
  immutable cache; a test page that adds it with its hash, as the package's loader does, gets dev
  mode and connects; the same page with the wrong hash gets nothing and an integrity error; a config
  with a path in its origin does not start it; and the frame answers protocol 0 with "Update
  @krnl/devmode to keep using dev mode", 9 with "newer", and 1 and 2 normally.

- `open.mjs`: opening and closing dev mode (KOB-42), with the package's loader (`packages/devmode/src/script.ts`, bundled on the fly the way `npm run build` does and served by the test app) and the overlay from this instance, checked against the pinned hash. Each case is a fresh tab: a full load with `#krnl`; an async script; a hash-only move (and that nothing is on the page or sent to KRNL OS before it); a hash-only move after closing; the shortcut, and again to close; the shortcut while the page is still loading; the shortcut right after following a link; a redirect that drops the hash after the overlay arrived and before it; the shortcut on a page about to redirect; a page that takes dev mode's element out of the document (a framework rebuilding it), which the shortcut and the address both bring back; closing forgets it for the tab; a file that does not arrive, and one that does not match its hash (no run, forgotten, asking again works); and a test app with exactly the Content-Security-Policy the Dev mode page shows, taken through connecting and filing a pin with no violation. `DEVMODE_LOADER=hosted` runs the same cases against the hosted `/devmode.js`, which is how the failures were reproduced (the hash-only move after closing did nothing, and a file that did not arrive was remembered). The hosted loader has no hash to check, so there the case of a file that does not match its hash still fails.
- `snippet.mjs`: the Dev mode page's install instructions (desktop and `--phone`): the hosted snippet with the site's id; the policy card with its five directives; each copy button puts exactly what is shown on the clipboard; nothing runs off the screen or scrolls sideways.

- `test-panel.mjs`: the Test panel against the real `@krnl/devmode` (bundled from
  `packages/devmode/src` with the hub's esbuild and jose), mounted in the test app and checking this
  instance's passes: the pass's claims (with a `jti`), the same pass sent a second time answered with a 404, a new pass for every call the panel makes, signing in as New user (the app's header says so after the
  reload), a scenario (the app shows it after a reload), the access check finding the app's `/admin`
  bug as two mismatches, an app with nothing at its mount (`/elsewhere`, `data-mount="/nowhere"`),
  and disconnecting. With `--phone` it taps, and checks the panel is on screen with no sideways scroll.

Handles: the toolbar is `getByRole('toolbar', { name: 'KRNL OS dev mode' })`; the Connect button
is inside `frameLocator('iframe[title="KRNL OS dev mode"]')`; the pencil is
`getByRole('button', { name: 'Pin an element' })` and its state is `:host([data-pencil])` (the bar
reads "Pin mode on"); the note is `getByRole('textbox', { name: 'What is wrong here?' })` and the
optional title under it is `getByRole('textbox', { name: 'Title' })`; the Test panel is
`getByRole('dialog', { name: 'Test as' })`, opened by the toolbar's `Test as` button, with buttons
`Sign in as <identity>`, `Run <scenario>`, `Check access` and `Close`, the select
`Identity for scenarios`, and the table `Access by identity and page`; the approval window is a popup
(`waitForEvent('popup')`) with a **Connect** button. Marks and the popover have no roles of their
own: `krnl-devmode .mark[title^="LAU-7:"]` and `krnl-devmode .pop`.

Traps:

- Pins pile up across runs on the same rows. Find yours by its key from the "LAU-n added" toast,
  never `.mark` first.
- The test app needs `<meta name="viewport">`, or a phone lays it out 980 wide and nothing
  measures as on screen.
- A fresh browser context has no token, so every run connects again (a new connection each time;
  past 20 for a member, the oldest is revoked).
- Playwright's `tap()` needs `--phone`; `phone.mjs` clicks instead when there is no touch.
- Headless Chrome ignores `Input.synthesizeScrollGesture`: swipe with raw `Input.dispatchTouchEvent`.
- The verify proxy changes Host. Read the core's loopback issuer from `X-Verify-Issuer` on the verify
  instance's `/.well-known/devmode-jwks.json` response. Fetch the public keys from that same URL.
  Never take the expected issuer from a pass.
- Both dev and built preview serve pinned overlays with a year of immutable caching. A missing version
  returns 404. The overlay walk follows the desktop "Your AIs" link and goes back to Issues.
- At phone width the panel covers the page: close it with its Close button, not by clicking the page.
- Console errors from the test app (a 500, a logged token) are on purpose: the journey checks they
  were recorded and redacted.
