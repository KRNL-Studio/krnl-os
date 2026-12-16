# KRNL OS hub: how the backend works

KRNL OS's server functions live in `convex/` and are written with Convex's function API
(`query`, `mutation`, `action`, `ctx.db`, `v` validators). They do **not** run on Convex.
`server/engine/` runs them on Postgres (Supabase, schema `atlas`), and `server/handler.ts`
serves them at `/api` from one Vercel function (`api/handler.js`, bundled by
`scripts/build-server.mjs`). Live updates go out on Supabase Realtime, on private channels.

- Write functions as Convex documents them. `convex/_generated/ai/guidelines.md` still
  describes the API correctly: indexes rather than filters, validators on arguments and
  returns, no unbounded `.collect()`.
- A listing that a check can refuse rows from (access, folders, status) walks with
  `takeVisible()` from `convex/lib/scan.ts`. Never `.take(n)` or `.paginate()` and then filter.
- Never run `npx convex` (`dev`, `deploy`, codegen): there is no Convex deployment. After
  adding, renaming or removing a file in `convex/`, run `npm run codegen` (it updates
  `convex/_generated/api.d.ts` and `server/modules.ts`; a test fails if they drift).
- Every app table is stored as jsonb rows of one `documents` table, so new tables and
  optional fields in `convex/schema.ts` need no migration. New indexes do: `npm run db:migrate`
  creates them (needs `ATLAS_DATABASE_URL`), and `npm run deploy` runs it before deploying.
  The engine's own SQL tables (file storage, upload sessions, quotas) and special indexes
  are in `server/engine/sql.ts`.
- Files: metadata is on `_storage` documents; the bytes go to Cloudflare R2 when the `R2_*`
  variables are set and to Postgres otherwise (`server/files.ts`, `server/blobs.ts`).
  Tests use Postgres, or the stand-in in `server/fake-r2.ts`.
- Tests run the functions on the real engine against a real Postgres. Start one with
  `docker run -d --name atlas-test-pg -p 54329:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine`,
  then `npm test` (it uses that database unless `ATLAS_TEST_DATABASE_URL` names another;
  `npx vitest run <file>` runs one file). The `*.performance.test.ts` files and the long
  revision tests time out or miss their budgets on a busy machine; rerun them alone before
  calling them broken.
- The browser client is `src/backend/`: `convex/react`'s interface on `/api`, aliased in
  `vite.config.ts` (so libraries written for Convex keep working).
  `npm run preview:design` runs the app on sample data (`preview/`), with no backend or sign-in.
- To check a change in a real browser, use the `verify` skill (`../.claude/skills/verify/`): it
  runs this checkout's app on the test Postgres, signed in and seeded, and keeps screenshots.
- The device kit (runner, MCP server, history import) is `public/agent/`; `docs/folders.md`
  explains run access and sealed runs.
- Operations (deploys, secrets, devices, recovery, R2): `../docs/go-live.md`.

## The name

The product is **KRNL OS** (it was Atlas), at `os.krnl.studio`, and the repo is
`KRNL-Studio/krnl-os`. Use that name in anything a person or agent reads. The MCP server is `krnl-os`
and its tools have no prefix (`issue`, `checkin`, `doc_read`), so Claude shows "krnl-os: issue".
The old `atlas_*` tool names still work as hidden aliases (`aliases` in `public/agent/atlas-tools.mjs`
and `server/mcp.ts`), listed nowhere, until 2027-01-31 (approved by Rohit); delete them then.
Internal names keep `atlas`, because renaming them would break what already depends on them: the
Postgres schema `atlas`, `ATLAS_*` variables, `atlas.*` local storage keys, the device kit's
`atlas-*.mjs` files and `~/.atlas`, the `X-Atlas-Agent` header, the Vercel project, the Vault OS
project and the `atlas-krnl` GitHub App. The mark lives in `src/shell/mark.ts`; after changing it,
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
- `npm run lint` gives eslint a 4 GB heap. Its type-aware rules passed the 2 GB Node allows on CI's runner
  (KOB-60), and eslint prints nothing until it ends, so it looked like the typecheck failing.

## Rules and what enforces them

Each rule is here because the mistake shipped more than once. When a correction repeats a rule
that nothing enforces, enforce it in the same change, as high up this list as works:
structure, types, lint, test, and only then words.

| Rule | Why | Enforced by |
|---|---|---|
| Filter while walking (`takeVisible`), never after `.take()` or `.paginate()` | Refused rows used up the limit and visible ones went missing: SEC-13 (twice), ISSUE-5, ISSUE-6, AG-11, the library listing | `atlas/filter-after-limit` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Enter never commits while an input method is composing (`composing(e)` from `src/lib/keys.ts`) | Found in the shortcut audit: twelve handlers sent or saved a half-typed word when Enter accepted it in an input method (Hindi, Japanese, Chinese) | `atlas/enter-while-composing` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Security header values live in `shared/securityHeaders.ts`; `vercel.json` holds a copy, and no page needs an inline script | A Content-Security-Policy that allows inline scripts protects nothing, and two copies of a header drift apart | `tests/security-headers.test.ts` (copy matches, no inline script in the three HTML pages, dev server sends the same) and `atlas-verify.mjs run journeys/csp.mjs` |
| Shortcuts go through `src/lib/keys.ts`: ⌘ on a Mac, never while typing or inside an open dialog, never twice | Found in the shortcut audit: ⌘B collapsed the sidebar instead of bolding, Enter on a button opened an issue, Escape threw away a description; the sidebar still collapsed behind New issue | Private modifier primitive, shared `modifierShortcut` and `shellShortcut` gates, `tests/keys.test.ts`, and `atlas-verify.mjs dogfood` on desktop and phone |
| History is reached from a device key only through `historyOwner` (`convex/history.ts`) | Found in the security review (KOB-26): an invited agent's key resolved to the admin who sent the invite and read and wrote their private history through `/api/history` | One gate for runs, invited keys and foreign starters; `tests/history-gate.test.ts` fails when another file reads the history tables |
| Every transaction the engine opens starts with `transact()` (`server/engine/runtime.ts`), which sets `extra_float_digits = 3`; nothing else in that file calls `sql.begin` | Supabase sets `extra_float_digits = 0`, so Postgres printed creation times with 15 digits and cursors repeated or skipped rows (KOB-61) | `server/engine/floatDigits.test.ts` pages a database set to 0 and fails on any other `begin` in `runtime.ts` |
| Every project is made by `insertProject` (`convex/lib/projectKeys.ts`), and its key is changed only by `projects.update` | An issue key such as KS-12 must name one issue. The importer set keys itself and production holds two projects keyed KS (KOB-54) | `tests/project-gate.test.ts` fails when another file inserts a project or patches its key; `convex/projectKeys.test.ts` |
| Nothing `npm run typecheck` reads lives outside `hub/` | Vercel uploads `hub/` without `.claude/` and typechecks first, so an import of the verify skill passed CI and failed the deploy (hub-deploy-8, a test helper importing the what changed? stand-in) | `tests/build-inputs.test.ts` lists every file each build project reads |
| Write on an issue's activity only through `addActivity` (`convex/lib/issueActivity.ts`) | An issue's page says "Updated" from its latest activity and the issues list sorts on `updatedAt`; a second way to write the activity would leave the sort behind (KOB-20) | `tests/issue-activity-gate.test.ts` fails when another file inserts into `issueActivity` |
| Every table says what an export does with it (`export` in the cascade map, `convex/lib/purge.ts`): whose export carries its rows, and which fields never leave the server | An export is the one place a whole workspace leaves at once, and a hash or sealed credential in it stays out of our hands for good (KOB-17) | `tests/purge-map.test.ts` fails on a table that is not carried or left out with a reason, and on a secret-named field that is neither removed nor listed as harmless; `convex/exports.test.ts` seeds a value in every secret field and looks for it in a whole export |
| A person is marked removed only by `endMembership` (`convex/members.ts`), for leaving and for being removed alike | Removing someone left their device keys working, and a person let back in with a room code got their old keys, MCP connections and dev mode sign-ins back (KOB-17) | `tests/membership-gate.test.ts` fails when another file marks a member removed; `convex/leave.test.ts` |
| Generated API and module list match `convex/` | New functions were left out of the generated types (c2f005b) | A test fails on drift; `npm run codegen` fixes it |
| KRNL OS is source available under the PolyForm Noncommercial License 1.0.0, not open source: nothing a visitor reads says open source, free software, MIT or another licence, free commercial use, or that it runs anywhere, and a page that mentions a licence or links the source code names PolyForm Noncommercial | The landing page promised an open source release that was never made (KOB-27). The code is readable now, but anyone who uses it commercially needs a licence from Rohit | `tests/public-copy.test.ts` |
| Font sizes come from the type scale in `src/index.css`: `text-2xs` to `text-2xl` in class names, never `text-[Npx]`; `var(--text-*)`, `em`, `%` or `inherit` in CSS files and inline styles; 11, 12, 13, 15, 17, 20 or 28 for an SVG's `fontSize` | Pages had drifted to 26 sizes (KOB-166), so no two screens set the same line the same way; the database and editor stylesheets then wrote 12.5, 14, 22 and 51 px by hand | `atlas/type-scale` (`eslint/atlas.js`) reads class strings, `style={{ fontSize }}` and SVG `fontSize` in `src/**/*.{ts,tsx}`, tested in `tests/lint-rules.test.ts`; `tests/css-type-scale.test.ts` reads every `src/**/*.css` (the landing page and the iOS 16px field rule are allowed) |
| Colours in class names and inline styles are tokens from `src/index.css` (`var(--…)`), never a Tailwind palette colour (`text-orange-500`) or a literal (`bg-[#…]`, `style={{ color: '#fff' }}`). CSS files use the tokens too, unchecked | A palette class or a hex has one value for both themes and no contrast check; the releases pages wrote one orange six ways (KOB-166) | `atlas/token-colours` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts`; `tests/contrast-tokens.test.ts` checks the tokens |
| A choice is the system Select: `OptionSelect` (`src/components/OptionSelect.tsx`) for a short list, or `Select` from `@/components/ui/select`, never a native `<select>` (nor one made with `createElement`). A date is `DateField` (`src/components/DateField.tsx`), never a native date or time input | The browser's own menu takes none of the tokens, looks different on every system and has no phone sheet; NativeSelect and two ChoiceSelects had drifted apart (KOB-166). An empty native date showed today's date in Safari, and a native time read 12:00 AM under a field that read 00:00 | `atlas/system-select` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Ask before an irreversible action with `confirmAction` (`src/lib/confirm.ts`) or `<ConfirmDialog>`, never `window.confirm`; a dialog is `Dialog`, `AlertDialog` or `Sheet`, never a hand-made `role="dialog"` | A native confirm blocks the page, cannot be styled, and some embedded views skip it and answer no at once; a hand-made dialog traps no focus and has no Escape | `no-alert` in `eslint.config.js`, and `atlas/system-dialog` (`eslint/atlas.js`) for `confirm(…)`, `window.confirm` and `role="dialog"`, tested in `tests/lint-rules.test.ts` (dev mode's embed and the landing page are exempt) |
| Classes stay on the tokens: no `transition-all`, no `font-bold`, `font-extrabold` or `font-black`, no `rounded-sm`, no `hover:bg-muted/N`, `dark:bg-white` or `text-white`, no hand-written `tracking-[…]`, `rounded-[…]` or `h-`, `w-`, `size-`, `min-` or `max-[Npx]`, and no second focus ring (`focus-visible:ring-*`, `focus-within:ring-*`, `focus-visible:outline-none`) | Screens had drifted to their own tracking, radii and heights, so no two rows or headers lined up, and `transition-all` animated layout with colour (spec 2.6 to 2.8, 2.12) | `atlas/class-discipline` (`eslint/atlas.js`) on every file in `src/`, `desktop/` and `preview/` (the landing page is out of scope), tested in `tests/lint-rules.test.ts` |
| CSS weights are 400, 500 or 600, and CSS radii are `var(--radius-*)`, `9999px`, `50%` or `0`, in `src/**/*.css` and `public/canvas/*.css`; control and row heights in `src/**/*.css` are on the grid; a focus state draws the outline, never a border colour or a shadow ring | 650 and 700 had crept into the stylesheets, and the board canvas had 1, 2, 3, 9, 10 and 13 px corners beside the tokens' 4, 6 and 8 (spec 2.6, 2.8) | `tests/css-type-scale.test.ts`, which names each exception and why (the landing page, the phone touch face, the canvas's rectangle shape and comment bubble) |
| Orange fills only what waits on you: `bg-primary-fill` lives in `button.tsx` (the attention button) and `sidebar.tsx` (the Inbox count) only, and `variant="attention"` only on a screen where something waits on the viewer | Every primary button was orange, so nothing stood out (spec 2.4) | `atlas/no-primary-fill` and `atlas/attention-variant` (`eslint/atlas.js`); the attention allow-list is `inbox/Rows.tsx` and `agents/AgentsPage.tsx` in `eslint.config.js`; tested in `tests/lint-rules.test.ts` |
| An icon button's name shows in a `Hint` (`src/components/Hint.tsx`), never a `title=` on something you click | A browser tooltip is slow, unstyled and never shows on touch (spec 3.12) | `atlas/no-interactive-title` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| Screens build from the primitives: no raw `<button>`, `<input>` or `<textarea>` outside `src/components/`; a field framed by its box is `Textarea variant="bare"` inside a `data-field-frame` box | A hand-made control has none of the heights, focus ring or 44 px phone targets; the sidebar's workspace, account and home triggers each drew their own | `atlas/no-raw-controls` (`eslint/atlas.js`); a bare `render={<button type="button" />}` with no class of its own only names the element a primitive renders; tested in `tests/lint-rules.test.ts` |
| Loading is the real header and a skeleton in the final layout (`QueryState`, `ListSkeleton`, `PageSkeleton`), never "Loading…" or "Opening…" | Pages flashed a word, then jumped to a different layout (spec 3.13) | `atlas/no-loading-text` (`eslint/atlas.js`), tested in `tests/lint-rules.test.ts` |
| The new names only: Button `primary`, `secondary`, `danger` (not `default`, `outline`, `destructive`); Avatar `xs` to `lg` (not pixels); `Empty` from `@/components/ui/empty` (not `LegacyEmpty`); a dialog's `size` (400, 520, 640) and a menu's `width` (192, 240, 320), never a width class | The overhaul's shims let old callers run while screens moved; wave 5 removed them, and the old names would bring back orange buttons, drifting avatars and odd widths (spec 8) | The shims are gone, so types refuse most old names; `atlas/no-old-names` (`eslint/atlas.js`) catches the rest, tested in `tests/lint-rules.test.ts`, which also checks that `eslint.config.js` turns every overhaul rule on for every folder |
| Plain British English, no em dashes, in copy and comments | House style | Review only |
| MCP tools have bare names (`issue`, `doc_read`) on the `krnl-os` server; the old `atlas_` names are hidden aliases only | Claude shows "server: tool", so a prefix says the name twice, and the product is no longer Atlas (KOB-49) | `tests/tool-names.test.ts` fails if a page, message, prompt or doc names an old tool |

The 46 places that filtered after a limit when the rule arrived have been fixed, and
`eslint-suppressions.json` is empty: keep it that way. An exception goes on its line, with a
reason, an end date and who approved it:
`// eslint-disable-next-line atlas/filter-after-limit -- every row is read: the cap is the only limit (until 2027-01-31, approved by Rohit)`.
