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
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/phone.mjs --phone
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/devmode/phone.mjs --dark
```

- `journey.mjs`: connect through the popup, pin Save, and read the issue back: title, `pin` label,
  redacted address and token, the failed request, both screenshots (saved to
  `.verify/evidence/devmode/`), the issue page, the mark after a reload, the sites page.
- `edges.mjs`: keys while typing in the app, Escape at each stage, a pencil click on a link,
  picking again, a page scrolled under a fixed header, the popover, hiding pins, a route change,
  status colours, close and Alt+Shift+K, disconnect.
- `phone.mjs`: the same by tapping at 390 wide, everything on screen, the project and name in the
  toolbar, taps kept from the app while a swipe still scrolls, no sideways scroll on the KRNL OS
  pages, a phone's page shot tall on the issue (at phone width and on a computer), the site form
  editing in place, and the theme recorded from the page.

Handles: the toolbar is `getByRole('toolbar', { name: 'KRNL OS dev mode' })`; the Connect button
is inside `frameLocator('iframe[title="KRNL OS dev mode"]')`; the note is
`getByRole('textbox', { name: 'What is wrong here?' })`; the approval window is a popup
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
- Console errors from the test app (a 500, a logged token) are on purpose: the journey checks they
  were recorded and redacted.
