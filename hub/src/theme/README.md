# KRNL OS themes

The version 2 format is a JSON object. See [the shipped themes](builtins.ts) for
examples and [the contract](contract.ts) for the fields. Run `isTheme` on parsed
data to test either version. Use `readTheme` to validate and upgrade in one step.
It returns null for invalid data. The Rust core checks the same shared fixtures
and limits each stored theme to 16 KiB of compact JSON.

- `version` is 2. `id` and the optional opposite appearance `pair` are lower-case
  letters, digits and hyphens, up to 64 characters. Start with a letter or digit.
  `system` is reserved. A theme cannot pair with itself.
- `name` is a display label of up to 80 characters. `appearance` is light or dark.
  It drives native controls, the dark class and the desktop window.
- `values.frame` and `values.page` each contain surfaces, text, controls,
  actions, feedback and data. Use the same roles on both. The frame covers
  window chrome and navigation. The page covers content and is the default
  outside a marked region. A nested `data-surface="page"` resets a frame.
- Colours are six-digit hex with a leading hash, or `rgb(R G B / A)` with
  decimal integer channels from 0 to 255. Alpha is 0, 1 or a fraction with
  a leading zero and up to four decimal places. Base grounds are opaque.
  Opacities and identity components range from 0 to 1.
- `values.shape` holds radii in pixels from 0 to 32. `values.type` holds Geist
  or Geist Mono and sizes from 8 to 64 in pixels at the default root size.
  The renderer converts type sizes to rem. Fixed line heights, tracking,
  weights, easing and layers stay in the design system.
- `values.space` gives the density and its spacing scale, row heights and control
  heights. Use `spaceFor` to make the exact compact, regular or comfortable set.
  The renderer converts these steps to rem. Phone controls keep their touch floor.
- `values.depth.frame` and `values.depth.page` each hold six shadow layers.
  Each has a colour and numeric geometry in pixels. Offsets and spread run
  from -64 to 64. Blur runs from 0 to 128. A null `shadow` omits the second
  layer on raised controls.
- `values.motion.tempo` scales the 100, 150 and 200 ms durations by 0.5 to 1.5.
  Each result stops at 250 ms. Two longer ones, for a thing that leaves or glides
  (350 ms, at most 450) and for a cover that folds (550 ms, at most 700), scale too. `distance` scales the 4 and 40 px travel and the
  0.02 pop offset by 0 to 1.5. Zero leaves only the fade. The pulse and glyph
  step keep their timing. Either `still` or reduced motion in the operating
  system turns off travel, transitions, animation and smooth scrolling.
- `art` says how expressive the theme is. It is optional, and a theme without it
  reads as Quiet. `print` is `full` (under every page, and drifting), `quiet`
  (only where it is a part of the page, and still until someone does something)
  or `off` (no canvas at all). `colours` says how strongly a project's own colour
  takes over the window: `loud`, `quiet` or `off`. `drawing` names what is drawn.
  There is only `krnl` so far. [The world README](../world/README.md) says what a
  page does at each level.
- `own` is what a person added in the maker. See [below](#themes-people-make).
- Only the renderer supplies CSS syntax, units and font stacks. A missing field
  fails validation, and so does an unknown one inside `values`. The app passes
  over an unknown field beside them, or in `own`, as a later version may have
  added it. The core refuses one, so it is never stored by an older core.

Version 1 reads as regular density and standard motion (both factors 1,
`still` false). It keeps its shadow colours and uses the old geometry for its
appearance. Light and Dark keep their original values. Mixed uses the dark
frame and the light page.

## Where a choice comes from

Register a shipped theme in `shipped.themes`. The default and the two ids for
system appearance live alongside it. The resolver starts with the shipped
default, then takes the workspace default, personal choice and device override
in order. Each choice holds the theme id, mode and density. It can include a
custom theme, a motion override and an `art` override: `print`, `colours` or both.
System follows the operating system.
A missing opposite appearance falls back to the shipped theme for that mode.

The personal choice and private library belong to one account on its home.
Workspace credentials cannot read them. Only an owner or admin can set or clear
the workspace default. Clearing a choice restores inheritance. An existing
`atlas.theme` choice counts as a device override until it is switched off.

The blocking `theme-init.js` bundle and React use the same resolver. Startup
reads the last effective account choice for the workspace and the device
override. It checks custom values and looks up built-ins in the current bundle.
Matching CSS stays in place when the account answers. Signing out clears the
account cache and any custom device theme.
The Tailwind plugin supplies the built-ins to pages that load only the stylesheet.
Keep compatibility names in [variables.ts](variables.ts). A non-CSS consumer
reads `activeTheme()` and calls `subscribeTheme(listener)` to receive changes.
Call the returned function on disposal.

Text size, corners, and the side and words of the sidebar are not in a theme or
an account. They fit one screen, so [the device keeps them](look.ts). They go on
last, over the colours, and are set on the page itself: a slider can move them
without a colour being worked out or a style sheet written again.

## Themes people make

**Make a theme** opens the maker in the Make it yours panel, with the app itself
as the preview. Five colours give all the roles ([make.ts](made/make.ts)). A role
that someone sets by hand is in `own.made.kept` and stays. The rest is worked out
again with each change, and every ink moves until it has its contrast: the
person's colour stays, and the panel says in one line what moved. A theme can hold
its own print, drawing, picture, letters and styling in `own`. An app from before
the maker shows the theme without them.

- `wearing` in [resolver.ts](resolver.ts) says what the app wears. `tryOn` in
  [wear.ts](made/wear.ts) shows a theme that nothing remembers, and `tryOn(null)`
  puts the chosen one back.
- All of it loads for the first theme that has an `own`, or when the panel opens.
  [worn.ts](worn.ts) is the only part in `theme-init.js`: it puts the last style
  sheets back in the first frame of the next visit. `npm run build` stops when that
  script weighs more than `HEAD` in `scripts/startBudget.ts`.
- `isOwn` in [own.ts](made/own.ts) and `own.rs` in the core hold the same limits,
  checked with the same fixture, `tests/fixtures/theme-own.json`. The verify
  journey `theme-speed.mjs` times a theme that is as large as they allow.

**What may be in someone else's theme.** Never free CSS. The maker's own CSS stays
in their account. What travels is a list of rules: a selector of plain parts and
properties from the table in `own.ts`, each with a check of its value. Nothing in
it can load, move, hide or cover anything, or write words. `fromElsewhere` in
[share.ts](made/share.ts) looks at every theme from a file or an offer again, and
the core does too before it is stored. Add a property to both tables, with cases
in the fixture of what it refuses.

**Guarded places.** Put `data-guard` on every place that asks for something that
matters: signing in, what an AI asks to do, who may see or do what, invites,
paying and deleting. A `ListRow` takes `guard`. While one is on the page, someone's
own CSS is off. Rules never reach into it. `tests/guarded-places.test.ts` finds
these places by what they ask the core to do, and fails for one without a guard.

## Inside a project

[world.ts](world.ts) turns the resolved theme into the project's: the same record
with a new frame, and new action and focus colours on the page. It is worked out
from the project's own colour, so nothing is stored. Every ink is moved until it
has its contrast. `tests/project-worlds.test.ts` checks every shipped theme over
the whole colour wheel, greys, near-black and near-white.

## Contrast

Run `checkContrast(theme)` for both regions or pass one surface. Each failure
names the pair and gives its measured ratio and minimum. Alpha colours are
composited over the ground first. Text needs 4.5:1. Large text, icons, focus
and control edges need 3:1. The known shortfalls on each background are
`faint`, `line`, `border` and `input`. Keep the fixture from e6dfcd5c independent
of the renderer.

## App pages and widgets

Native blocks inherit the page surface. Use the same utilities as the rest of
the hub. A sandboxed widget receives the resolved **page** values on its own
root before its markup runs. CSS updates in place. The sandbox can use local
fonts and system fallbacks. It cannot fetch the hub's font files.

| Use       | CSS variables available in protocol 1                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Grounds   | `--background`, `--paper`, `--card`, `--muted`, `--raised`, `--popover`, `--accent`                                                                    |
| Text      | `--foreground`, `--card-foreground`, `--muted-foreground`, `--subtle-foreground`, `--faint-foreground`, `--accent-foreground`                          |
| Controls  | `--border`, `--border-strong`, `--input`, `--ring`, `--selection`, `--fill-hover`, `--fill-selected`, `--fill-pressed`                                 |
| Actions   | `--primary`, `--primary-fill`, `--primary-foreground`, `--brand`, `--accent-50`, `--accent-500`                                                        |
| Feedback  | `--success-fg`, `--success-bg`, plus the same pair for `warning`, `danger` and `info`                                                                  |
| Data      | `--chart-1` to `--chart-5`, `--ink-50` and `--ink-100` to `--ink-900` in steps of 100                                                                  |
| Type      | `--font-sans`, `--font-mono`, `--text-3xs`, `--text-2xs`, `--text-xs`, `--text-sm`, `--text-base`, `--text-md`, `--text-lg`, `--text-xl`, `--text-2xl` |
| Geometry  | `--spacing` (one grid step), `--h-28`, `--radius-xs`, `--radius-md`, `--radius-lg`, `--radius-xl`, `--radius-2xl`                                      |
| Elevation | `--elev-raised`, `--elev-panel`, `--elev-float`                                                                                                        |

Use `gap: calc(3 * var(--spacing))` for a three-step gap. Protocol 1 keeps
the original widget corners for controls and large cards. A square theme
also squares those corners. For canvas drawing, read the computed variables
on first paint and redraw in `krnlWidget.onTheme(({ mode, tokens }) => …)`.
The callback can fire twice with the same mode and different values. It
does not reset the widget or its data. An author's own CSS can override
the defaults.

## Checking theme changes

Run the verify journey `theme-reach.mjs` against the development server,
then repeat with `--phone` on a fresh verify instance. It switches themes
without navigating between shots of the same view. Mixed uses a dark frame
and light page when it is absent from the registry. Loud uses the bundled
mono face, square corners, a green frame and a pink page. Neither fixture
adds a choice to the shipped registry.

## First paint outside the hub

Run `npx tsx scripts/serverThemes.ts` from `hub` after changing the built-ins.
It writes the shared CSS tokens and native frame colours. The core can then
build with Cargo alone. The hub checks both files against the registry.

The desktop profile remembers the resolved theme and whether it came from
a device override. A new port can reuse the last paint without turning an
account or workspace choice into a device override.
On the web, a host-only cookie mirrors the built-in id for pages whose policy
blocks scripts. Its name includes the port. Custom colours use numeric
channels only. The cookie contains no private ids or names. System follows
the device through CSS. Without cookies these pages also follow the device.
