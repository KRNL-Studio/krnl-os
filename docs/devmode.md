# Dev mode

Dev mode puts a pencil on the apps a project builds. A team member opens it on the app, points at an element, says what is wrong, and it becomes an issue in KRNL OS. The issue holds the element, two screenshots and what led up to it, so an agent can pick it up without anyone taking screenshots by hand. Pins show on the page afterwards, numbered, so everyone can see what is already reported.

## Setting it up

1. Open **Dev mode** in the project's navigation, under Releases (`/w/<workspace>/p/<project>/devmode`). Everyone who can see the project's issues can open it and see the connected sites; owners and admins also manage them. Admins can reach it from the project's settings too (**Set up dev mode**).
2. **Add a site**: a name, the exact addresses it runs at (`https://app.example.com`, `http://localhost:5173`), and optionally a folder and an assignee for its pins. Pins go to the backlog when there is no folder. When the assignee is an agent with a runner, each pin starts a run of it, as the person who adds the pin, and the overlay does not ask first (a released overlay cannot change), so the site says so on this page.
3. Add the snippet to the app's pages:

   ```html
   <script
     src="https://os.krnl.studio/devmode.js"
     data-site="SITE_ID"
     async
   ></script>
   ```

   Add `data-build="<commit>"` to record which build a pin was left on. If the app sets a Content-Security-Policy, it needs `script-src` for KRNL OS's origin on every page (the snippet's file, and the overlay it adds), and while dev mode is open `frame-src` for it too (the frame that holds the connection), `connect-src 'self'` (its own `/krnl-devmode` route, for the Test panel), `style-src 'unsafe-inline'` (the toolbar's own styles) and `img-src data:` (screenshots). The Dev mode page shows them (`src/devmode/install.ts`), and `features/devmode/open.mjs` runs a test app with exactly that policy through connecting and filing a pin, failing on any violation.

The snippet does nothing until someone opens dev mode in that tab: `#krnl` at the end of the address (on a full load, or when only the hash changes), or Alt+Shift+K (Option+Shift+K on a Mac). It reads nothing from the page and sends nothing before then. Each site on the Dev mode page has an **Open with dev mode** link that does the first, and shows the shortcut for the viewer's keyboard. Dev mode stays open for the tab, even across a redirect that drops the `#krnl`, until it is closed from its bar (or by the shortcut); closing it makes the tab forget it. An overlay file that does not arrive is forgotten too, and asking again tries again.

## Using it

- The first time, the toolbar shows **Connect to KRNL OS**. That opens a KRNL OS window that asks the member to approve this browser, for this site, on this address. It lasts 30 days.
- **Alt+Shift+P** (Option+Shift+P on a Mac), or the pencil button, starts pin mode: the bar says **Pin mode on** and outlines itself. Hover to see what will be picked, click it, write what is wrong, press Enter. Pin mode ends after each pin, and on Esc or Cancel, so the next click is the app's again. Clicks and taps while pin mode is on never reach the app; a finger still scrolls the page. Dev mode never takes a bare letter from the app: its own shortcuts all use Alt+Shift, so the app's single-key shortcuts keep working.
- Each pin is one new issue, labelled `pin`. Its title is what you type in **Title** (the field shows the fallback while it is empty), or else the note's first sentence: one line, at most 120 characters, cut between words. The whole note is in the description, followed by where the pin was left. The issue starts with the priority set on the site (**Edit** on the Dev mode page, owners and admins), which is none until someone sets one.
- Numbered marks show the page's pins: orange open, amber in progress, green done. A dashed mark could not find its element and sits where it was.
- **Open issues in KRNL OS** and **Disconnect this browser** are in the toolbar's menu.

## Testing as someone else

When the app mounts [`@krnl/devmode`](../packages/devmode/README.md), the toolbar's **Test as** button (the person icon) opens a panel with the app's own:

- **Identities**: **Sign in** signs this tab in as that test account and reloads the page as them.
- **Scenarios**: put one test account in a known state (pick which in **for**), then **Run**.
- **Access**: **Check access** tries every page the app lists as someone signed out and as each identity, and shows what did not match what the app expects, as a list and as a table.

The panel calls the app at `/krnl-devmode` on the page's own origin. An app that mounts the package elsewhere says so on the snippet: `data-mount="/dev/krnl"`. If nothing answers there, or the app does not accept the pass, the panel says how the package should be set up: this site's id, KRNL OS as the issuer and the page's exact origin.

### The pass

Every call the panel makes carries a pass: an ES256 JWT that KRNL OS signs for one member, one site and one exact origin, valid for 300 seconds. The overlay asks the frame for a new one (`pass`) for every call it makes to the app, because the app accepts each pass once.

| Claim | Value |
| --- | --- |
| `iss` | KRNL OS's address (`ATLAS_PUBLIC_URL`, `https://os.krnl.studio` in production) |
| `aud` | the origin this browser was approved on, exactly |
| `sub` | the member's id |
| `site` | the dev mode site's id |
| `scope` | `devmode` |
| `iat`, `exp` | 300 seconds apart |
| `jti` | a new random id for each pass (a UUID); the app refuses one it has already seen |

The header names the key (`kid`). Apps check passes against `GET /.well-known/devmode-jwks.json`, which holds only the public halves.

- **Each pass is used once.** The package's handler remembers every `jti` until its pass expires (at most 300 seconds) and answers a second use with the same 404 as no pass. The default store is the server's memory, bounded at 10 000 live passes (it refuses the next one when full, rather than forget one). An app on many serverless instances gives the handler a shared `replay` store; the package README says how. A pass without a `jti` is refused. `origin` takes a list, each matched exactly against `aud`.
- **Who gets one**: a connected browser's member, while they can still edit issues where the site files (the same check as filing a pin), for the origin they connected on. A member who can only view sees pins but not **Test as**. Removing the member, the address or the site, or moving the site's issues into a folder they cannot open, stops passes at once. At most 30 a minute per member, which is enough for a pass per call.
- **What it can do**: only what the app's own dev mode allows, at that one origin, for five minutes. It means nothing to KRNL OS, which never accepts one. Like the frame's other calls, any script on an approved address can ask for one, so the warning under **What it cannot stop** covers it too.
- **The keys**: `ATLAS_DEVMODE_KEYS` holds a JWK set of ES256 private keys, each with its own `kid`. The first one signs; all are published. Without it, KRNL OS issues no passes (the panel says so, and so does the Dev mode page: "Signing is not configured on this server") and the key set is empty. `npm run deploy` refuses to deploy when it is missing or has no keys. A set that is there but unusable makes the key set answer 503 and is logged, never printed. The value is in Vault OS (project Atlas).
- **The local app**: a desktop profile has nobody to set `ATLAS_DEVMODE_KEYS`, so its core makes its own ES256 key the first time a pass or the key set is asked for, and keeps it in the profile's encrypted database (`meta`, key `devmode_keys`). It never syncs to other devices, and a portable export leaves it out. A kept set that no longer signs is replaced with a new one. The issuer is the core's own address (`http://127.0.0.1:<port>`), so the snippet and the Test panel work only for apps that run on that computer and are opened in a browser there: the app's server fetches the key set from that address. The Dev mode page says so, and names the issuer to give `createDevmodeHandler`. If `ATLAS_DEVMODE_KEYS` is set, it wins. A hosted core never makes keys of its own. The approval popup opens in the browser the app runs in, which the desktop app never signs in, so it hands the request to the app's own window, as MCP connections do (`krnl/crates/krnl-api/src/mcp_handoff/devmode.rs`, `hub/src/devmode/handoff.ts`). The popup asks the core to show the request there (`POST /api/native/devmode-handoff`, from the core's own origin only) and polls with a capability of its own. The window, with its launch token, reads the request and approves or cancels it; approving makes the browser's token as the app's person, which the popup collects once, within a minute, and gives to the frame. One request waits at a time, for ten minutes. A core with no window (a server, or one started by hand) answers `no_window`, and the popup signs in as before: a core started by hand works when that browser has its launch token (`#krnl=<token>`).
- **Rotating**: make a new key, put it first, deploy. Apps that meet a pass with an unknown `kid` fetch the set again. Drop the old key once its last passes have run out and apps have refetched: ten minutes is plenty.

  ```sh
  node -e 'const k=require("node:crypto").generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"});process.stdout.write(JSON.stringify({...k,kid:"devmode-"+new Date().toISOString().slice(0,10),alg:"ES256",use:"sig"}))'
  ```

## What a pin records

- **The element**: its tag, test id (`data-testid`, `data-test-id`, `data-test`, `data-cy`), id, role and accessible name, its text (never a form field's), CSS selectors from short to exact, and where it was clicked. `button "Save"` is how people and agents see it.
- **The page**: the address with secret-looking query values replaced by `redacted`, the title, the window size, scale and theme, and the browser.
- **Screenshots**: the visible page and the element, drawn from the page (modern-screenshot), so there is no permission prompt. What was typed into form fields is replaced by dots, and anything marked `data-krnl-mask` is blanked. They are drawn, not captured: canvas, video and some images from other sites may come out blank, and sticky headers sit where they started rather than where they stuck.
- **What led up to it**, recorded only while dev mode is open in the tab: the last console errors and warnings (with tokens and keys taken out), the page's requests (method, path without its query, status, time) and the steps taken (clicks, fields changed, pages visited). Never what was typed, never request or response bodies.

Agents get all of it from `issue`: `pins` (site, page, element, how to find it, viewport, build, console, requests, steps) and `screenshots` (signed links).

## How it stays safe

The app's own scripts never hold a KRNL OS credential.

- **The frame holds the token.** The overlay embeds `/api/devmode/frame?site=…`, a KRNL OS page. Its `frame-ancestors` lists only the site's addresses, so browsers refuse it anywhere else (`vercel.json` leaves this one path out of the site-wide security headers, which would otherwise add a second policy with `frame-ancestors 'self'`; the frame sends its own and the baseline headers itself). The token lives in the frame's storage, which browsers keep apart for each site that embeds it, and the frame is the only thing that calls KRNL OS (`/api/devmode/call`).
- **Approval happens on KRNL OS.** The Connect button is inside the frame, and opens `/connect/devmode` as a top-level KRNL OS window, so it cannot be clickjacked. The window only hands a token to the frame that opened it (same origin, `/api/devmode/frame`), by `postMessage` to KRNL OS's own origin. If signing in elsewhere (Google, GitHub) breaks that link, it says so and the member presses Connect again.
- **A token is narrow.** It works for one member, one site and the one address it was approved on (the frame sends the parent page's origin, as the browser reports it), for 30 days. It can only say hello, list the page's pins, get an upload link for a screenshot and file a pin. Only its hash is stored (`siteConnections`). A member keeps at most 20 live connections to a site; connecting is limited to 10 a minute and filing to 30 a minute.
- **Access is checked on every call**, as it stands then: filing needs issues edit where the site files; seeing pins needs issues view and folder access, so pins on issues in a folder someone cannot open never show for them. Removing the member, the address or the site stops their tokens at once; losing edit access stops their filing.
- **Screenshots are bound.** An upload link from the frame is for that site and member only, single use, and a pin takes only images (PNG, JPEG, WebP up to 8 MB) uploaded for it within the hour and not claimed by anything else. Once filed they belong to the issue (`issueMedia`) and are served only to people who can see the issue.

- **The overlay is one fixed file per version.** Each version of `@krnl/devmode` names one file, `https://os.krnl.studio/devmode/v/<version>/overlay.js`. A release builds it once and commits it under `hub/public/devmode/v/<version>/`, with its sha384 hash in the manifest (`hub/src/devmode/releases.json`). Deploys serve that file as committed and never rebuild it, with `cache-control: public, max-age=31536000, immutable`. The package's loader adds it with `integrity` and `crossorigin="anonymous"`, so a file that changed in any way does not run. A bad deploy, or someone with access to our Vercel account, can stop dev mode loading but cannot change what runs on an app's pages. (The old unversioned `/devmode.js` and `/devmode-overlay.js` are still built on every deploy for the apps that have not moved yet.)
- **The file is self-contained.** No dynamic `import()`, no extra chunks, no `eval` or `new Function`, no worker, no script element and nothing fetched and run later. `tests/devmode-bundle.test.ts` fails on any of them in what the build makes, and the release refuses a bundle that has one.
- **What the frame sends the overlay is data, never code or markup.** The overlay writes markup only from fixed strings (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`); everything else it shows from the frame goes in as text. A link to KRNL OS built from a path the frame sent can only lead to KRNL OS's own origin, and the overlay starts only on a config (`site`, `base`) of the right shape. The same test fails on any markup built from something that is not a literal. The one other place in the bundle that writes markup is the screenshot library copying an SVG sprite the page itself links into a detached copy of the page; the test names it, so an upgrade that adds another is read first.
- **Messages carry a protocol version.** It is the value of the `krnl-devmode` key in every message (`PROTOCOL` in `src/devmode/embed/protocol.ts`; the unversioned overlay speaks 1, this one 2). The frame serves the current version and the one before it. An overlay older than that is answered with the error "Update @krnl/devmode to keep using dev mode", which its status line shows, not with a broken panel. Raising the number is how a change to the messages reaches overlays that can never change.

**What it cannot stop.** Any script on an approved address, including injected ones, can ask the frame to do what a connected member can: file pins and read the titles of the site's pins. Approve only addresses whose scripts you trust as much as the team, and do not approve third-party preview hosts.

## Releasing the overlay

A version of the overlay is released once and never touched again. From `hub/`, with the source you want to ship committed and the working tree clean:

```sh
npm run devmode:release -- 0.2.1
```

That builds the overlay, writes `public/devmode/v/0.2.1/overlay.js`, adds its sha384 hash and the commit to `src/devmode/releases.json`, writes the address and hash into the loader's constants (`packages/devmode/src/pinned.ts`) and sets the package's version to match. Commit those files together and open a PR. The script refuses a version that exists or that is not newer than the last, and a bundle that is not self-contained. It publishes nothing: the overlay is live on os.krnl.studio once the PR is deployed, and only then may the package version be published to npm, so that no app ever pins a file that is not served.

A change to the overlay's source, or to anything it imports, reaches apps only through a new release. The old file keeps working for as long as the frame serves its protocol.

## Data

- `sites`: a project's sites (`name`, `origins`, optional `folderId` and `assigneeId`, `archived`). Index `by_projectId`.
- `siteConnections`: one approved browser (`siteId`, `memberId`, `origin`, `tokenHash`, `expiresAt`, `lastUsedAt`, `revokedAt`). Indexes `by_tokenHash`, `by_siteId_and_memberId`.
- `pins`: one per issue filed (`siteId`, `issueId`, `origin`, `route`, `url`, `target`, `page`, `build`, `evidence`). Indexes `by_siteId_and_route`, `by_issueId`.
- `issueMedia`: an issue's screenshots (`storageId`, `role` page or element). Indexes `by_issueId`, `by_storageId`. It is one of the media tables (`convex/lib/media.ts`): the nightly sweep keeps files they claim, and boards cannot take them. `tests/media-tables.test.ts` fails if a table holding a file is missing from that list.

The new indexes need `npm run db:migrate`.

## Code

- `hub/convex/devmode.ts`: sites, connecting, the frame's calls, filing, and an issue's pins. `hub/convex/lib/devmode.ts`: origin and address cleaning, limits, how an element is named.
- `hub/convex/http.ts`: `GET /api/devmode/frame`, `POST /api/devmode/call` (signing passes after `devmode.framePass` checks the member) and `GET /.well-known/devmode-jwks.json`. `hub/convex/lib/devmodePass.ts`: the keys and minting.
- `hub/src/devmode/embed/`: the three scripts, built by `devmodeScripts()` in `hub/server/vite.ts` to `/devmode.js` (the loader apps include), `/devmode-overlay.js` (toolbar, pencil, pins, evidence, screenshots) and `/devmode-frame.js` (the frame). The overlay is also released as a pinned file (below).
- `packages/devmode/src/loader.ts` (`startDevmode`) and `script.ts` (the entry of the prebuilt `dist/devmode-loader.js`): the package's loader, which adds the pinned overlay with its hash. Apps include the hosted `/devmode.js` until the package is published. `pinned.ts` holds the overlay's address and hash, written by the release. `hub/src/devmode/install.ts`: the Content-Security-Policy the Dev mode page shows.
- `hub/public/devmode/v/<version>/overlay.js`: the released overlays, which never change. `hub/src/devmode/releases.json`: every released version with its hash and the commit it was built from. `hub/server/devmodeRelease.ts` and `hub/scripts/devmode-release.ts`: the release. `hub/server/devmodeBundle.ts` and `devmodeCheck.ts`: how the scripts are built, and what a bundle must not contain.
- `hub/src/devmode/embed/app.ts` and `panel.ts`: the Test panel, and its calls to the app's `@krnl/devmode`.
- `hub/src/devmode/`: the approval window, the sites page and the issue's pins.
- Tests: `hub/tests/devmode-bundle.test.ts` (the bundle is self-contained, markup comes only from fixed strings), `hub/tests/devmode-release.test.ts` (each listed file is there and matches its hash, the release script), `hub/tests/devmode-protocol.test.ts`, `hub/convex/devmode.test.ts`, `hub/tests/devmode-install.test.ts` (the policy the Dev mode page shows), `hub/tests/devmode-loader.test.ts` (when the hosted `/devmode.js` shows dev mode and forgets a file that failed), `packages/devmode/test/loader.test.ts` (when the loader opens, forgets and listens; what it may touch), `hub/tests/devmode-pass.test.ts` (the pass contract, against the package's own verifier), `hub/tests/devmode-panel.test.ts` (the panel's calls, against the real package), `hub/tests/media-tables.test.ts`, and the sweep in `hub/server/files-r2.test.ts`.
- In a real browser: `.claude/skills/verify/features/devmode.md` runs a cross-site test app through connecting, pinning, the edges, phone width, dark mode and the Test panel.

## Decided (19 October 2026, Rohit)

The open questions from dev mode's design, answered as Phase 0 built them. "Keep all":

- **Each pin is its own issue.** Pins are never folded into an existing issue on their own.
- **Pins go to the site's chosen folder**, or to the backlog when the site has none.
- **Only project members** use dev mode. There are no outside testers, so passes go only to connected members too.
- **Screenshots are taken on any approved address, production included**, with what was typed into form fields masked.
- **Passes need edit access** where the site files, the same as filing a pin, because signing in as test accounts and running scenarios change the app's data. Viewers see pins only.
- **Test as works on any approved address, production included.** The app's own `isTestAccount` guard is what keeps real accounts out of it.

## Not yet

Attaching a pin to an existing issue, sending pins to an agent from the page, marking a fix as checked from the pin, and showing what changed? releases next to pins are planned, not built.
