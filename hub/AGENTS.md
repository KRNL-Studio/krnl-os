# KRNL OS hub

- The same Rust API serves the web app, desktop and local tests. Change the handler and its
  tests in `../krnl/crates/krnl-api`. Update `shared/api.ts` for every change to the contract.
  The registry test checks RPC names and kinds. For each new handler add a case to
  `../krnl/crates/krnl-api/src/functions/hub_contract_tests/isolation.json`.
  Test arguments and results through the core. The typecheck includes
  `tests/core-contract.test.ts`.
- Use `npm ci`, then `npm run build:test-core` and `npm run dev`. Vite starts a local core
  and forwards API and live update requests. The development sign-in stays on loopback.
  Plain `npm run preview` serves the hosted bundle without a local core.
  Use the verify skill with `up --built` to preview with local sign-in.
  Release builds refuse `test-identities`. Never deploy a debug build.
- `npm run build:test-core` takes a core another checkout built from the same source, if there is one
  (`scripts/test-core.mjs`, kept in `~/.cache/krnl-test-core`). Don't copy one by hand: nothing checks
  that it matches. `KRNL_TEST_CORE_CACHE=off` always builds.
- `npm test` builds the test binary and runs Vitest. For one file after that build, use
  `npx vitest run <file>`. Integration tests use disposable encrypted databases.
- Use the verify skill in `../.claude/skills/verify/` for a seeded local browser and
  screenshots. `npm run test:screens` runs the main journeys in Chromium.
- The browser client is `src/backend/`: `convex/react`'s interface on `/api`, aliased in
  `vite.config.ts` (so libraries written for Convex keep working).
  `npm run preview:design` runs the app on sample data (`preview/`), with no backend or sign-in.
- The device kit (runner, MCP server, history import) is `public/agent/`; `docs/folders.md`
  explains run access and sealed runs.
- Operations (deploys, secrets, devices, recovery, R2): `../docs/go-live.md`.

## The name

The product is **KRNL OS** (it was Atlas), at `os.krnl.studio`, and the repo is
`KRNL-Studio/krnl-os`. Use that name in anything a person or agent reads. The MCP server is `krnl-os`
and its tools have no prefix (`issue`, `checkin`, `doc_read`), so Claude shows "krnl-os: issue".
The old `atlas_*` tool names remain hidden aliases until 2027-01-31 (approved by the owner).
Internal names keep `atlas`. That includes `ATLAS_*` variables, `atlas.*` local storage keys,
the device kit's `atlas-*.mjs` files and `~/.atlas`, the `X-Atlas-Agent` header, the Vault OS
project and the `atlas-krnl` GitHub App. The mark lives in `src/shell/mark.ts`. After changing it,
run `npx tsx scripts/brand-assets.ts --og <preview URL>` to redraw the icons and the social image.

## House style

- Copy and comments: plain British English, short sentences, no em dashes.
- UI: shadcn/ui components and the existing tokens; no decorative shadows or coloured left
  accent bars. Check new screens at phone width too (`src/mobile.css`).
- The look is "Tighten + texture", and `../docs/design/kernel-ui-spec.md` is its contract: read it before
  changing a screen, and use its nearest rule rather than a new value. Dark is the hero and a new device follows
  the system theme. One sidebar on the chrome and one inset panel a step lighter, Geist and Geist Mono only,
  hairlines instead of shadows. Grey does the hierarchy through four text levels (`text-foreground`,
  `text-muted-foreground`, `text-subtle-foreground`, `text-faint-foreground`); hover is `bg-fill-hover` and
  selection `bg-fill-selected`. Primary buttons are ink; orange is only for what waits on you (the waiting
  dot, the Inbox count, `variant="attention"`). Radii are 4, 6, 8 and 12, heights sit on the grid in
  `src/index.css` (`--h-*`), motion uses the `--dur-*` and `--ease-*` tokens, and `transition-all` is out.
  People and agents keep a muted identity hue (`src/lib/identity.ts`). Boxes are `Card`, rows of facts are
  `Table`, questions before an irreversible action are `ConfirmDialog` or `confirmAction`.
- Before a PR: `npm run lint` (it typechecks), `npm test` and `npm run build`. Don't run
  `npm run format` over the repo; format only the files you touch.
- `npm run lint` runs eslint on two threads, each with a heap of up to 4 GB, and uses about 6 GB of memory at
  its peak. Its type-aware rules passed the 2 GB Node allows on CI's runner (KOB-60), and eslint prints
  nothing until it ends, so it looked like the typecheck failing.

## Design system

Start with values, then semantic tokens, shared components and finally screens.
Keep shipped theme values in `src/theme/builtins.ts`. The compatibility variables
come from `src/theme/variables.ts`. Tailwind aliases and fixed tokens live in the
token blocks of `src/index.css`. Shared components read tokens.
Screens compose those components and use token utilities. Do not add a private colour,
an off-scale size or a hand-built control.
If a token or variant is missing, ask in the PR. Name the use, show both themes and
explain why the nearest token or variant does not fit. Agree the shared change first.

Run `npm run lint:design -- --list` to see findings. It also runs in `npm run lint`.
Lower the file and rule count in `scripts/design-baseline.json` when you remove a finding.
Delete zero counts and empty rows. Never raise a count or move it to a different file.
For data such as a chosen colour or measured geometry, add the exact expression once
per use to `scripts/design-data.json` with its file, rule and reason. Lint counts these
uses and rejects stale entries. A missing variant is never data.

## Rules and what enforces them

Each rule is here because the mistake shipped more than once. When a correction repeats a rule
that nothing enforces, enforce it in the same change, as high up this list as works:
structure, types, lint, test, and only then words.

| Rule | Why | Enforced by |
|---|---|---|
| Enter never commits while an input method is composing (`composing(e)` from `src/lib/keys.ts`) | Found in the shortcut audit: twelve handlers sent or saved a half-typed word when Enter accepted it in an input method (Hindi, Japanese, Chinese) | `atlas/enter-while-composing` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Keep the UI security headers in `shared/securityHeaders.ts` and avoid inline scripts | Pages must work with the core policy | `tests/security-headers.test.ts` and the CSP journey |
| Shortcuts go through `src/lib/keys.ts`: ⌘ on a Mac, never while typing or inside an open dialog, never twice | Found in the shortcut audit: ⌘B collapsed the sidebar instead of bolding, Enter on a button opened an issue, Escape threw away a description; the sidebar still collapsed behind New issue | Private modifier primitive, shared `modifierShortcut` and `shellShortcut` gates, `tests/keys.test.ts`, and `atlas-verify.mjs dogfood` on desktop and phone |
| KRNL OS is source available under the Functional Source License 1.1, not open source: nothing a visitor reads says open source, free software, MIT or another licence, or that it runs anywhere, and a page that mentions a licence or links the source code names the Functional Source License | The landing page promised an open source release that was never made (KOB-27). The code is readable now, and free for any use except a competing product or service | `tests/public-copy.test.ts` |
| An animation from script is `animate(element, frames, options)` (`src/lib/animate.ts`), never `element.animate(…)` | Safari and the Mac app keep one, and the element it moved, for as long as it has a timeline: eight were left behind by each round of the sidebar | `atlas/no-raw-animate` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Font sizes come from the type scale in `src/index.css`: `text-2xs` to `text-2xl` in class names, never `text-[Npx]`; `var(--text-*)`, `em`, `%` or `inherit` in CSS files and inline styles; 11, 12, 13, 15, 17, 20 or 28 for an SVG's `fontSize` | Pages had drifted to 26 sizes (KOB-166), so no two screens set the same line the same way; the database and editor stylesheets then wrote 12.5, 14, 22 and 51 px by hand | `atlas/type-scale` (`eslint/atlas.js`) reads class strings, `style={{ fontSize }}` and SVG `fontSize` in `src/**/*.{ts,tsx}`, tested in `tests/lint-rules.test.ts`; `tests/css-type-scale.test.ts` reads every `src/**/*.css` (the landing page and the iOS 16px field rule are allowed) |
| A line height is one of six names in `src/index.css` (`var(--leading-tight)`, `leading-tight`), or is left out: the text size brings its own. `inherit` and a control's own height (`var(--h-20)`) also pass. Never a number | Sizes were paired with lines in pixels, so a button with larger words kept the smaller size's line and stood a fraction of a pixel off the words beside it. It was put right by hand in four places before the cause was | the `leading` rule of `scripts/design-system.mjs` (`npm run lint:design`), tested in `tests/design-system.test.ts`; `tests/screens/lines.spec.ts` measures the words on every page, on a computer and a phone. A new page goes in its list |
| Colours in class names and inline styles are tokens from `src/index.css` (`var(--…)`), never a Tailwind palette colour (`text-orange-500`) or a literal (`bg-[#…]`, `style={{ color: '#fff' }}`). CSS files use the tokens too | A palette class or a hex has one value for both themes and no contrast check; the releases pages wrote one orange six ways (KOB-166) | `atlas/token-colours` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts`. `scripts/check-design.mjs` covers CSS and `tests/contrast-tokens.test.ts` checks the tokens |
| A choice is the system Select: `OptionSelect` (`src/components/OptionSelect.tsx`) for a short list, or `Select` from `@/components/ui/select`, never a native `<select>` (nor one made with `createElement`). A date is `DateField` (`src/components/DateField.tsx`), never a native date or time input | The browser's own menu takes none of the tokens, looks different on every system and has no phone sheet; NativeSelect and two ChoiceSelects had drifted apart (KOB-166). An empty native date showed today's date in Safari, and a native time read 12:00 AM under a field that read 00:00 | `atlas/system-select` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Ask before an irreversible action with `confirmAction` (`src/lib/confirm.ts`) or `<ConfirmDialog>`, never `window.confirm`; a dialog is `Dialog`, `AlertDialog` or `Sheet`, never a hand-made `role="dialog"` | A native confirm blocks the page, cannot be styled, and some embedded views skip it and answer no at once; a hand-made dialog traps no focus and has no Escape | `no-alert` in `eslint.config.js`, and `atlas/system-dialog` (`eslint/atlas.js`) for `confirm(…)`, `window.confirm` and `role="dialog"`, tested in `tests/lint-rules.test.ts` (dev mode's embed and the landing page are exempt) |
| Classes stay on the tokens: no `transition-all`, no `font-bold`, `font-extrabold` or `font-black`, no `rounded-sm`, no `hover:bg-muted/N`, `dark:bg-white` or `text-white`, no hand-written `tracking-[…]`, `rounded-[…]` or `h-`, `w-`, `size-`, `min-` or `max-[Npx]`, and no second focus ring (`focus-visible:ring-*`, `focus-within:ring-*`, `focus-visible:outline-none`) | Screens had drifted to their own tracking, radii and heights, so no two rows or headers lined up, and `transition-all` animated layout with colour (spec 2.6 to 2.8, 2.12) | `atlas/class-discipline` (`eslint/atlas.js`) on every file in `src/`, `desktop/` and `preview/` (the landing page is out of scope), tested in `tests/lint-rules.test.ts` |
| CSS weights are 400, 500 or 600, and CSS radii are `var(--radius-*)`, `9999px`, `50%` or `0`, in `src/**/*.css` and `public/canvas/*.css`; control and row heights in `src/**/*.css` are on the grid; a focus state draws the outline, never a border colour or a shadow ring | 650 and 700 had crept into the stylesheets, and the board canvas had 1, 2, 3, 9, 10 and 13 px corners beside the tokens' 4, 6 and 8 (spec 2.6, 2.8) | `tests/css-type-scale.test.ts`, which names each exception and why (the landing page, the phone touch face, the canvas's rectangle shape and comment bubble) |
| A page's own style sheet sets its sizes on the page (`.now`, `.share`), never on `:root`. It works its type out from `--text-root`, as `--text-base` is larger inside the shell on a phone. Sizes several pages share go in `src/krnl-ui.css` | The sheet arrives while another page is open, and a new value on the root styles every element of that page again: six sheets each held a slow computer up for 40 to 166 ms | `tests/late-styles.test.ts` |
| Orange fills only what waits on you: `bg-primary-fill` lives in `button.tsx` (the attention button) and `sidebar.tsx` (the Inbox count) only, and `variant="attention"` only on a screen where something waits on the viewer | Every primary button was orange, so nothing stood out (spec 2.4) | `atlas/no-primary-fill` and `atlas/attention-variant` (`eslint/atlas.js`); the attention allow-list is `inbox/Answers.tsx`, `today/Asks.tsx` and `agents/Runs.tsx` in `eslint.config.js`; tested in `tests/lint-rules.test.ts` |
| An icon button's name shows in a `Hint` (`src/components/Hint.tsx`), never a `title=` on something you click | A browser tooltip is slow, unstyled and never shows on touch (spec 3.12) | `atlas/no-interactive-title` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Something a person cannot use here stays in its place, greyed out, and says why: `why` on a menu row, a `Button` or a `Switch`. One that saves at once takes `requiresServer`, which greys it out while there is no connection (a submit button has it already; `requiresServer={false}` where nothing leaves the device) | A press that does nothing, or a form refused at the end, leaves people lost | review, `journeys/dead-ends.mjs` |
| Screens build from the primitives: no raw `<button>`, `<input>` or `<textarea>` outside `src/components/`; a field framed by its box is `Textarea variant="bare"` inside a `data-field-frame` box | A hand-made control has none of the heights, focus ring or 44 px phone targets; the sidebar's workspace, account and home triggers each drew their own | `atlas/no-raw-controls` (`eslint/atlas.js`); a bare `render={<button type="button" />}` with no class of its own only names the element a primitive renders; tested in `tests/lint-rules.test.ts` |
| Loading is the real header and a skeleton in the final layout (`QueryState`, `ListSkeleton`, `PageSkeleton`), never "Loading…" or "Opening…" | Pages flashed a word, then jumped to a different layout (spec 3.13) | `atlas/no-loading-text` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| The new names only: Button `primary`, `secondary`, `danger` (not `default`, `outline`, `destructive`); Avatar `xs` to `lg` (not pixels); `Empty` from `@/components/ui/empty` (not `LegacyEmpty`); a dialog's `size` (400, 520, 640) and a menu's `width` (192, 240, 320), never a width class | The overhaul's shims let old callers run while screens moved; wave 5 removed them, and the old names would bring back orange buttons, drifting avatars and odd widths (spec 8) | The shims are gone, so types refuse most old names; `atlas/no-old-names` (`eslint/atlas.js`) catches the rest, tested in `tests/lint-rules.test.ts`, which also checks that `eslint.config.js` turns every overhaul rule on for every folder |
| Code that nothing uses is deleted: a file, an export, a type or a dependency. Something loaded by name, not imported, is an `entry` in `knip.json` | The old server's half of `shared/` stayed after the Rust core took over, and read as if it still ran | `npm run lint:unused` (knip), part of `npm run lint` |
| Plain British English, no em dashes, in copy and comments | House style | Review only |
| MCP tools have bare names (`issue`, `doc_read`) on the `krnl-os` server; the old `atlas_` names are hidden aliases only | Claude shows "server: tool", so a prefix says the name twice, and the product is no longer Atlas (KOB-49) | `tests/tool-names.test.ts` fails if a page, message, prompt or doc names an old tool |
