# Dev mode

Dev mode puts a pencil on the apps a project builds. A team member opens it on the app, points at an element, says what is wrong, and it becomes an issue in KRNL OS. The issue holds the element, two screenshots and what led up to it, so an agent can pick it up without anyone taking screenshots by hand. Pins show on the page afterwards, numbered, so everyone can see what is already reported.

## Setting it up

1. An owner or admin opens the project's settings and chooses **Set up dev mode** (`/w/<workspace>/p/<project>/devmode`).
2. **Add a site**: a name, the exact addresses it runs at (`https://app.example.com`, `http://localhost:5173`), and optionally a folder and an assignee for its pins. Pins go to the backlog when there is no folder.
3. Add the snippet to the app's pages:

   ```html
   <script
     src="https://os.krnl.studio/devmode.js"
     data-site="SITE_ID"
     async
   ></script>
   ```

   Add `data-build="<commit>"` to record which build a pin was left on. If the app sets a Content-Security-Policy, allow `https://os.krnl.studio` in `script-src` and `frame-src`.

The snippet does nothing until someone opens dev mode in that tab: `#krnl` at the end of the address, or Alt+Shift+K. It stays open for the tab until closed.

## Using it

- The first time, the toolbar shows **Connect to KRNL OS**. That opens a KRNL OS window that asks the member to approve this browser, for this site, on this address. It lasts 30 days.
- **C** (or the pencil button) starts pinning. Hover to see what will be picked, click it, write what is wrong, press Enter. Esc cancels. Clicks and taps while the pencil is out never reach the app; a finger still scrolls the page.
- Each pin is one new issue, labelled `pin`, with the note's first line as its title.
- Numbered marks show the page's pins: orange open, amber in progress, green done. A dashed mark could not find its element and sits where it was.
- **Open issues in KRNL OS** and **Disconnect this browser** are in the toolbar's menu.

## What a pin records

- **The element**: its tag, test id (`data-testid`, `data-test-id`, `data-test`, `data-cy`), id, role and accessible name, its text (never a form field's), CSS selectors from short to exact, and where it was clicked. `button "Save"` is how people and agents see it.
- **The page**: the address with secret-looking query values replaced by `redacted`, the title, the window size, scale and theme, and the browser.
- **Screenshots**: the visible page and the element, drawn from the page (modern-screenshot), so there is no permission prompt. What was typed into form fields is replaced by dots, and anything marked `data-krnl-mask` is blanked. They are drawn, not captured: canvas, video and some images from other sites may come out blank, and sticky headers sit where they started rather than where they stuck.
- **What led up to it**, recorded only while dev mode is open in the tab: the last console errors and warnings (with tokens and keys taken out), the page's requests (method, path without its query, status, time) and the steps taken (clicks, fields changed, pages visited). Never what was typed, never request or response bodies.

Agents get all of it from `atlas_issue`: `pins` (site, page, element, how to find it, viewport, build, console, requests, steps) and `screenshots` (signed links).

## How it stays safe

The app's own scripts never hold a KRNL OS credential.

- **The frame holds the token.** The overlay embeds `/api/devmode/frame?site=…`, a KRNL OS page. Its `frame-ancestors` lists only the site's addresses, so browsers refuse it anywhere else (`vercel.json` leaves this one path out of the site-wide `frame-ancestors 'self'`). The token lives in the frame's storage, which browsers keep apart for each site that embeds it, and the frame is the only thing that calls KRNL OS (`/api/devmode/call`).
- **Approval happens on KRNL OS.** The Connect button is inside the frame, and opens `/connect/devmode` as a top-level KRNL OS window, so it cannot be clickjacked. The window only hands a token to the frame that opened it (same origin, `/api/devmode/frame`), by `postMessage` to KRNL OS's own origin. If signing in elsewhere (Google, GitHub) breaks that link, it says so and the member presses Connect again.
- **A token is narrow.** It works for one member, one site and the one address it was approved on (the frame sends the parent page's origin, as the browser reports it), for 30 days. It can only say hello, list the page's pins, get an upload link for a screenshot and file a pin. Only its hash is stored (`siteConnections`). A member keeps at most 20 live connections to a site; connecting is limited to 10 a minute and filing to 30 a minute.
- **Access is checked on every call**, as it stands then: filing needs issues edit where the site files; seeing pins needs issues view and folder access, so pins on issues in a folder someone cannot open never show for them. Removing the member, the address or the site stops their tokens at once; losing edit access stops their filing.
- **Screenshots are bound.** An upload link from the frame is for that site and member only, single use, and a pin takes only images (PNG, JPEG, WebP up to 8 MB) uploaded for it within the hour and not claimed by anything else. Once filed they belong to the issue (`issueMedia`) and are served only to people who can see the issue.

**What it cannot stop.** Any script on an approved address, including injected ones, can ask the frame to do what a connected member can: file pins and read the titles of the site's pins. Approve only addresses whose scripts you trust as much as the team, and do not approve third-party preview hosts.

## Data

- `sites`: a project's sites (`name`, `origins`, optional `folderId` and `assigneeId`, `archived`). Index `by_projectId`.
- `siteConnections`: one approved browser (`siteId`, `memberId`, `origin`, `tokenHash`, `expiresAt`, `lastUsedAt`, `revokedAt`). Indexes `by_tokenHash`, `by_siteId_and_memberId`.
- `pins`: one per issue filed (`siteId`, `issueId`, `origin`, `route`, `url`, `target`, `page`, `build`, `evidence`). Indexes `by_siteId_and_route`, `by_issueId`.
- `issueMedia`: an issue's screenshots (`storageId`, `role` page or element). Indexes `by_issueId`, `by_storageId`. It is one of the media tables (`convex/lib/media.ts`): the nightly sweep keeps files they claim, and boards cannot take them. `tests/media-tables.test.ts` fails if a table holding a file is missing from that list.

The new indexes need `npm run db:migrate`.

## Code

- `hub/convex/devmode.ts`: sites, connecting, the frame's calls, filing, and an issue's pins. `hub/convex/lib/devmode.ts`: origin and address cleaning, limits, how an element is named.
- `hub/convex/http.ts`: `GET /api/devmode/frame` and `POST /api/devmode/call`.
- `hub/src/devmode/embed/`: the three scripts, built by `devmodeScripts()` in `hub/server/vite.ts` to `/devmode.js` (the loader apps include), `/devmode-overlay.js` (toolbar, pencil, pins, evidence, screenshots) and `/devmode-frame.js` (the frame).
- `hub/src/devmode/`: the approval window, the sites page and the issue's pins.
- Tests: `hub/convex/devmode.test.ts`, `hub/tests/media-tables.test.ts`, and the sweep in `hub/server/files-r2.test.ts`.
- In a real browser: `.claude/skills/verify/features/devmode.md` runs a cross-site test app through connecting, pinning, the edges, phone width and dark mode.

## Not yet

Attaching a pin to an existing issue, sending pins to an agent from the page, marking a fix as checked from the pin, auth checks and test accounts, and showing what changed? releases next to pins are planned, not built.
