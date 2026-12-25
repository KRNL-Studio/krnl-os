# KRNL OS UI spec: Tighten + texture

Status: ready for wave 1. Owner: design lead. Date: 4 December 2026 (revised after the design and engineering
reviews; section 10 records the calls made).
Inputs: `../AUDIT.md`, `../notes/01` to `04`, `../reference/`, `../screens/`, `hub/src/index.css`,
`hub/AGENTS.md`, `docs/ui-directions/BRIEF.md`.
In the repository this file is `docs/design/kernel-ui-spec.md`. Paths starting `../` (the audit, its notes, reference
pictures and baseline screens) point into the audit folder of 4 December 2026, which is kept outside the repository.

This spec is the contract for every agent in the overhaul. If a screen needs something this spec does not
cover, the agent uses the nearest rule here and writes the question in its PR. It does not invent a new value.

Fixed decisions (not reopened here): direction "Tighten + texture"; Geist and Geist Mono; type scale 11, 12,
13, 15, 17, 20, 28 (plus 10 for initials); one sidebar and one inset panel; dark designed first; orange only
for what waits on you; one original texture (None, Dither, Grain) on home, first run and empty states only;
a local workspace is single-user; the work lands in waves on one integration branch.

Words used below:
- **Local workspace**: the desktop window on its own core with the Local home active. `useLocality()` returns
  `'local'`. Everything else (a remote home in the desktop window, VPS, Cloud, os.krnl.studio) is **hosted**.
- **Desktop window**: the Tauri window, whatever home is active (remote homes are proxied through the window's
  own loopback origin, so `__KRNL_LOCAL__` is present in both cases). Title bar rules key off the window,
  locality rules key off the home.
- **Working screen**: any signed-in page that shows records (lists, records, settings). Not first run, not
  auth, not an empty state.
- **Chrome**: the window ground the sidebar sits on. **Panel**: the inset work surface.
- **Waiting item**: something only the viewer can move: an agent question to them, a review asked of them, an
  invitation for them, an issue in Triage assigned to them. Mentions, finished runs and new comments are not.

---

## 1. Principles

1. **Subtract first.** Every control on a working screen earns its place every day.
   So we put nine filters into one Filter control with chips (`14-project-issues-*`), not nine 32 px boxes.
2. **Two planes, no boxes in boxes.** Chrome and panel are told apart by lightness, not lines.
   So lists sit straight on the panel, not in a bordered card inside the panel (`12-my-issues-*`, `16-knowledge-*`).
   The one exception: settings groups are hairline cards on the panel, because each groups unrelated controls.
3. **Orange means "your move".** It marks only waiting items, in one shape: a 6 px dot in the row's left gutter.
   So "New issue" is a quiet ghost button with a key hint, not an orange slab on every page (`13`, `18`, `20`).
4. **Grey does the hierarchy.** Size jumps are for page and record titles only.
   So a row is 13 px text-1 with 12 px text-3 metadata, not three lines with two chips (`16-knowledge-*`).
5. **One density per list type.** Rows sit on the height grid with one hover fill.
   So every issue, doc and folder row is 36 px, not 28 to 60 px with six hover strengths.
6. **Nothing leads nowhere.** A link exists only if its page can do something here.
   So Releases, Changelog, Product docs and Dev mode are absent from every working screen until set up (`25` to `28`).
7. **Quiet copy.** A working screen does not explain itself; one muted line at most.
   So the issue page drops the review-rules sentence (`15-issue-detail-*`), and History drops shell commands (`23`).
8. **Every state is designed.** Loading is a skeleton in the final layout; missing is a real not-found.
   So we never show a bare "Loading…" (`65-loading-navigate-*`) or silently land on the Inbox (`48-not-found-*`).
9. **A desktop app, not a web page in a frame.** Own title bar, overlay scrollbars, no blue selection, no
   rubber band, no marketing furniture.
   So first run has no Refunds, DPA or Pricing footer (`01`, `02`, `47`), and resizing never flashes white.
10. **Cells are ours.** KRNL's signature is the fingerprint drawn in 3 px cells: as a faint field on home, first
    run and empty states (the texture), and as a 14 px live glyph wherever an agent is working (5.7).
    So an agent at work looks like KRNL, not like a spinner, and the field never sits behind a list or a form.

---

## 2. Tokens

All tokens live in `hub/src/index.css`, inside the existing `@theme inline`, `:root` and `.dark` blocks (never
a second `:root` or `.dark` block: the tests read the first one only). Colour values are hex or `rgb()` (the
contrast test parses only those). Light is `:root`, dark is `.dark`.

### 2.1 Surfaces and ink ramp

Dark moves the chrome and panel a step darker so the panel reads as one lift, as in Capy (`#09090a` /
`#121213`) and Linear (`#08090a` / `#0f1011`), while keeping KRNL's warm graphite. Light keeps white work on a
grey chrome and changes only the three greys whose contrast fails.

| Token | Role | Dark now | **Dark new** | Light now | **Light new** |
|---|---|---|---|---|---|
| `--sidebar` | chrome (window, sidebar, title bar) | `#0d0d0c` | **`#0b0b0a`** | `var(--ink-50)` | unchanged (`#f3f3f1`) |
| `--paper`, `--background` | panel | `#161615` | **`#141413`** | `#ffffff` | unchanged |
| `--white`, `--card` | card, input ground | `#1a1a19` | **`#181817`** | `#ffffff` | unchanged |
| `--raised` | code block, group band, offline bar | `#1c1c1b` | **`var(--ink-50)`** | `#f8f8f6` | unchanged |
| `--popover` | menus, palette, dialogs, toasts | `#1e1e1d` | **`#1d1d1c`** | `var(--white)` | unchanged |
| `--muted`, `--secondary` | muted ground | `var(--ink-100)` | unchanged | `var(--ink-50)` | unchanged |
| `--accent` | shadcn and BlockNote solid highlight | `#252524` | **`#2a2a29`** | `#f0f0ee` | **`#ededeb`** |
| `--ink-50` | one step above the panel: light chrome, dark raised | `#1c1c1b` | **`#1a1a19`** | `#f3f3f1` | unchanged |
| `--ink-100` | muted fill | `#232322` | **`#222221`** | `#eeeeeb` | unchanged |
| `--ink-200` | | `#2c2c2a` | **`#2a2a28`** | `#e5e5e1` | unchanged |
| `--ink-300` | | `#3d3d3a` | **`#3a3a37`** | `#d4d4cf` | unchanged |
| `--ink-400` | text-4 | `#6f6f6a` | **`#6e6e69`** | `#b0b0aa` | **`#868680`** |
| `--ink-500` | text-3 | `#85857f` | **`#8e8e88`** | `#8f8f89` | **`#6b6b65`** |
| `--ink-600` | text-2 | `#a4a49f` | **`#a3a39e`** | `#5e5e59` | **`#5a5a55`** |
| `--ink-700` | focus ring | `#c4c4bf` | unchanged | `#474744` | unchanged |
| `--ink-800` | primary hover | `#dcdcd8` | unchanged | `#2e2e2c` | unchanged |
| `--ink-900` | text-1 | `#ededeb` | unchanged | `#1c1c1b` | unchanged |

Measured with the maths in `contrast-tokens.test.ts`:
- Light text-3 `#6b6b65`: 5.36 on white, 5.04 on raised, 4.80 on chrome, 4.83 on muted. It was 3.3:1 on white.
- Light text-4 `#868680`: 3.66 on white, 3.44 on raised, 3.29 on chrome. It was 2.2:1.
- Dark text-3 `#8e8e88`: 5.60 panel, 5.12 popover, 4.83 muted, 5.98 chrome.
- Dark text-4 `#6e6e69`: 3.60 panel, 3.29 popover, 3.11 muted.
- Dark `--accent` was about to equal the popover; `#2a2a29` is 1.17:1 above it, so BlockNote's slash menu,
  toolbar and stock shadcn highlights stay visible.

`hub/index.html` theme-color metas become the chrome colours: `#f3f3f1` (light) and `#0b0b0a` (dark).

### 2.2 Text levels

Four levels, no others. New Tailwind colours: `subtle-foreground`, `faint-foreground`.

| Level | Token | Use | Floor |
|---|---|---|---|
| text-1 | `--foreground` (`ink-900`) | titles, row titles, values, active nav | 4.5:1 on every ground and fill |
| text-2 | `--muted-foreground` (`ink-600`) | nav labels, secondary lines, descriptions | 4.5:1 on every ground and fill |
| text-3 | `--subtle-foreground` (`ink-500`) | metadata: times, counts, keys, crumb parents and separators, group labels; an empty value's words (No due date, Add description…) | 4.5:1 on every base ground |
| text-4 | `--faint-foreground` (`ink-400`) | icons at rest, a field's placeholder attribute, disabled | 3:1 (non-text) on every base ground |

Words are never text-4: a control that shows an empty value in words shows them in text-3 (`tests/text-levels.test.ts`).

**Lift rule.** Base grounds are chrome, panel, card, raised, popover and muted. Inside any row or item that
carries a fill (hover, keyboard current, selected, pressed, active nav), text-3 and text-4 lift to text-2, and
the row's icon lifts to text-1 when selected or active. ListRow, the sidebar nav, Menu and the command menu do
this; screens never do it by hand. So text-3 never needs to pass on a fill, and the test proves text-2 does.

Icons at rest are text-4 in both themes.

### 2.3 Borders and fills

| Token | Dark | Light | Use |
|---|---|---|---|
| `--border` | `rgb(237 237 235 / 0.08)` | `rgb(28 28 27 / 0.08)` | hairlines: header rule, card edge, settings row dividers |
| `--border-strong` (new) | `rgb(237 237 235 / 0.12)` | `rgb(28 28 27 / 0.12)` | secondary button ring, chip edge, table header rule |
| `--input` | `rgb(237 237 235 / 0.12)` | `rgb(28 28 27 / 0.14)` | input edge |
| `--fill-hover` (new) | `rgb(237 237 235 / 0.045)` | `rgb(28 28 27 / 0.04)` | hover on rows, ghost buttons, menu items |
| `--fill-selected` (new) | `rgb(237 237 235 / 0.075)` | `rgb(28 28 27 / 0.065)` | selected row, active nav, current item, open trigger |
| `--fill-pressed` (new) | `rgb(237 237 235 / 0.1)` | `rgb(28 28 27 / 0.09)` | pointer down |
| `--sidebar-accent` | `var(--fill-selected)` | `var(--fill-selected)` | |
| `--sidebar-foreground` | `var(--ink-600)` | `var(--ink-600)` | |
| `--sidebar-border` | `var(--border)` | `var(--border)` | |
| `--overlay` (new) | `rgb(0 0 0 / 0.55)` | `rgb(28 28 27 / 0.24)` | behind dialogs, palette, sheets. No blur |
| `--selection` (new) | `rgb(237 237 235 / 0.18)` | `rgb(28 28 27 / 0.12)` | `::selection` (4.6) |

Rule: hover is always `--fill-hover`, selection always `--fill-selected`. `hover:bg-muted/40`, `/45`, `/50`, `/60`
and `/70` are replaced; `dark:bg-white/...` literals are removed.

`@theme inline` gains aliases so nobody writes `bg-[var(...)]`: `--color-fill-hover`, `--color-fill-selected`,
`--color-fill-pressed`, `--color-border-strong`, `--color-subtle-foreground`, `--color-faint-foreground`,
`--color-overlay`.

### 2.4 Accent policy

Orange tokens keep their values (`--brand #ea4711`, `--primary-fill #d4420e`, `--accent-500` and friends).
Orange may appear **only** on:

1. **The waiting dot**: a 6 px `--brand` circle centred in the fixed 8 px left gutter of a row (ListRow, sidebar
   row, Inbox row) whose item is waiting on the viewer. This is the only orange dot in the product and the
   gutter holds nothing else.
2. **The Inbox count** in the sidebar, orange fill and white 11/500, only while at least one waiting item is
   open. Unread FYI items alone give a neutral count badge (3.15).
3. **One `attention` button** that answers a waiting item ("Answer", "Review", "Accept"): shown on the hovered
   or keyboard-current row only; other waiting rows show the dot alone. On a record page (an issue waiting on
   your review) the header may show it once.
4. **The brand mark** (`Logo`, cold start). Never the agent glyph.
5. **The signature print** (decision 14): the texture on the Inbox band, full-panel empties and the sidebar's
   foot is drawn in amber (`--texture-ink-accent`), as ink in the print at low opacity. Never as a fill, text,
   underline or icon. Sign-in and cold start keep the grey ink.
6. **User content**: charts (`--chart-1`), a database select option or board note the user chose as orange.

Everything else is neutral:
- `Button variant="primary"` (was `default`) is **ink**: fill `--foreground`, text `--background`, hover fill
  `--ink-800`. The orange look moves to `variant="attention"`.
- Creation actions on working screens ("New issue", "New", "New board", "New code") are `ghost` buttons with a
  16 px icon, a label and a Hint with the key. On phone, a 44 px icon button.
- Primary appears at most once per screen and only to submit a form or dialog, or as the single action of
  first run and auth.
- Focus, links, switches that are on, checked boxes and selection are ink, never orange.
- **Project colours never come near orange or red.** Marks render through `shell/projectColour.ts`
  (`markColour(stored)`), which maps any stored colour within OKLab ΔE 0.20 of `--brand` or `--danger-fg` to
  the nearest allowed hue. Today's list has three such colours: `#b45309` (h 49) shows as olive `#4d7c0f`,
  `#be123c` (h 17) as magenta `#a21caf`, `#9f1239` (h 14) as plum `#86198f`. The picker offers eight:
  `#4f46e5`, `#0e7490`, `#15803d`, `#7e22ce`, `#1d4ed8`, `#4d7c0f`, `#a21caf`, `#475569`. Stored values are
  not migrated (no backend change; the legacy `pickColor` may still store amber and it will display mapped).
  A unit test asserts every picker swatch and every mapped output is at least ΔE 0.20 from `--brand`.
- A screen with no waiting item shows **zero** orange pixels outside the mark and user content (checked by
  script, 9).

### 2.5 Status and identity colour

- Status hues appear only inside **glyphs** (14 px status ring, priority bars, the agent glyph when failed). A
  status is never a free-standing dot. In lists and cards, status is glyph + text-2 word, not a tinted pill.
  A soft tinted `Badge` is allowed only for the issue page's status trigger, database select options, and a
  destructive or warning notice.
- Dark status hues soften: `--warning-fg #dcb460`, `--status-review-fg #a99be6`, `--success-fg #7fbf96`,
  `--danger-fg #ec6a62`, `--info-fg #8db4ec` (unchanged). Light keeps today's values (`#8a5a00`, `#5f45c4`,
  `#23794a`, `#c4302a`, `#2a5fa8`). Each passes 4.5:1 on background, raised and popover and on its own `-bg`
  in both themes (dark measured: warning 8.63, review 6.84, success 7.87, danger 5.47 on the popover).
- Identity: `--id-c` dark `0.13 -> 0.08`, light `0.15 -> 0.10`; `--tint-c` dark `0.045 -> 0.03`. Avatars stay
  hue-coded but stop glowing pink (`13-project-overview-dark`).
- Project marks: an 8 px circle in `markFill(c)`, which is `color-mix(in oklab, markColour(c) 65%, var(--foreground))`:
  the hue stays and the lightness moves away from every ground (the chroma drops by a third), so a mark reaches 3:1 (WCAG 1.4.11) in
  both themes, on a hovered or selected row too. Mixed toward `--background` it was 1.1 to 2.3:1 in dark. A check drawn on a mark
  (the colour picker) is `--background`, the mark's own contrast. No 22 px
  coloured "W" tiles anywhere.
- Workspace tile: 20 px, `--radius-xs`, `--fill-selected` ground, text-1 initial 11/600 (an initials case,
  see 2.8). The workspace colour is not shown in chrome.
- Presence is a ring, not a dot: `box-shadow: 0 0 0 1px <ground>, 0 0 0 2.5px var(--success-fg)` round the avatar.
- Area tints (`--area-*`, `--room-*`) are deprecated outside the board canvas and charts. Knowledge icons are
  text-4, not green.
- **Colour budget.** A *hue family* is a 30° OKLCH hue bucket, counted only for pixels with chroma of at least
  0.04 in a connected area of at least 24 px². At 1440 x 900, scrolled to top, a screen shows at most **3**
  families, excluding avatars and user content (doc text, board cards, database options, charts).
  `hub/scripts/hue-budget.mjs` counts them on the verify screenshots (8, wave 2.0).

### 2.6 Radii

| Token | Now | **New** | Used by |
|---|---|---|---|
| `--radius-xs` | 4 | **4** | Kbd, checkbox, inline code, workspace tile, skeleton bar, segment, agent avatar |
| `--radius-sm` | 5 | **`var(--radius-xs)`** | alias only; no new uses (lint, wave 2) |
| `--radius-md` | 7 | **6** | buttons, inputs, selects, list rows, nav items, menu items, segmented track, chips, tooltip |
| `--radius-lg` | 8 | **8** | menus, popovers, cards, toasts, doc tables and images, composer, board cards |
| `--radius-xl` | 10 | **8** | (cards that used `rounded-xl` land on 8) |
| `--radius-2xl`, `3xl`, `4xl` | 12 | **12** | panel, dialogs, command menu, sheets (phone sheet top corners too) |
| `--radius` (shadcn base) | 0.625rem | **0.5rem** | BlockNote's shadcn classes |
| `rounded-full` | | | avatars, soft Badge, switch, project mark, count badge, waiting dot |

The panel moves from `rounded-xl` to `rounded-2xl` in `sidebar.tsx`. CSS may use only `var(--radius-*)`,
`9999px`, `50%` (circles) or `0`. `rounded-[...]` is banned. The board canvas is exempt for its shape radii
(ellipse `50%`, rectangle `2px`), listed by name in the test.

### 2.7 Spacing and height grid

- Unit 4 px. Every padding, gap and margin is a multiple of 4, except 2 px (icon-to-label nudges, chip and
  segment insets). Input padding is `0 12`, toast padding `12`.
- **Heights allowed on desktop**, and what each is for, nothing else:

| Height | For |
|---|---|
| 16 | count badge, checkbox, switch track height |
| 20 | Kbd, soft and outline Badge, Avatar sm |
| 24 | control xs: FilterChip, inline buttons, segment inside a 28 track |
| 28 | control sm: header and toolbar buttons, segmented track, menu rows, sidebar rows, tabs |
| 32 | control default: inputs, selects, dialog buttons; ListRow compact; group header; property rows |
| 36 | control lg (first run and auth); ListRow default; chips row; command menu footer |
| 40 | command menu row; board canvas toolbar; bulk selection bar |
| 44 | page header; phone touch floor |
| 48 | command menu input row |
| 52 | ListRow two-line; sidebar title row (desktop window on a Mac) |
| 56 | settings row with a description line |

  CSS files use `--h-16` to `--h-56` (new, in `@theme`); TSX uses Tailwind `h-*` steps of the same values.
- **Phone (below 768 px): face versus hit.** Every interactive element has a hit area of at least 44 x 44. Its
  visible face may be smaller (32 for a chip, 36 for a segment) only through the existing `.touch-face`
  pattern (transparent border that widens the hit area). The `mobile.css` base selector list gains
  `[role=radio]`, `[role=switch]`, `[role=checkbox]`, `[role=row]` and `[role=treeitem]`.

| Thing | Desktop | Phone |
|---|---|---|
| ListRow `compact` (menus in pages, settings toggles, devices) | 32 | 44 |
| ListRow `default` (issues, my issues, docs, folders, releases, rules, archive, channels) | 36 | 52 |
| ListRow `two-line` (inbox, runs, members, history sessions, search hits) | 52 | 60 |
| Group header in a list | 32 | 44 |
| Settings row: title 13/18 + 2 gap + description 12/16, padding 10 0 | 56 (32 without description) | 60 |
| Page header | 44 | 52 + safe area |
| Sidebar title row | 52 Mac desktop window, 44 elsewhere | n/a |
| Sidebar width | 240 (`15rem`) | sheet `min(340px, 100vw - 32px)` (today's value) |
| Panel inset | 8 top, right, bottom; 0 left | 0 |

**Page body widths** (`PageBody width=`):

| Width | Max | Used by |
|---|---|---|
| `narrow` | 400 | first run, welcome, sign-in, join, terms, account closing |
| `read` | 720 | issue main column, doc text column, rules, release detail, history session |
| `list` | 960 | inbox, my issues, knowledge, folders, boards list, releases list, agents, history, overview, connections, settings (its nav and content centred in it as a pair, 7) |
| `full` | none | project issues list and board, database, chat, board canvas, App Pages, database record (a body as wide as a `read` column's text and its 360 rail, centred) |

The max includes the body padding, so a `read` page holds 672 of text. Every page sits in a `PageBody`; the one
column that is not one is the doc page's, whose 672 of text has BlockNote's 54 px gutter each side (780), where its
drag handles sit.
`tests/page-layout.test.ts` refuses a hand-made centred column or a copy of the body padding.

Body padding 24 left and right (16 below 768), 24 top, 64 bottom. Alignment: the header trail starts at 24 px
from the panel edge. In `full` pages rows run edge to edge and their leading slot starts at 24 (16 padding + 8
gutter), so it lines up with the trail. In `list` and `read` pages rows bleed 12 px each side of the column
(`margin-inline: -12px`, padding-left 4 + 8 gutter) so the leading slot lines up with section titles and the
hover fill reaches past the text. Never a centred column with empty space on both sides wider than the column.

### 2.8 Type

Sizes do not change. `text-sm` is for rows and controls; `text-base` for prose and form text. Both are 13.
Letter-spacing is set per step as `--text-*--letter-spacing` in `@theme`, so nobody writes `tracking-[...]`.

| Step | Tailwind | Weights | Tracking | Use |
|---|---|---|---|---|
| 10 | `text-3xs` | 600 | 0 | initials in avatars 16 to 20 px |
| 11 | `text-2xs` | 400, 500 (600 initials only) | +0.01em | Kbd, count badges, workspace tile initial |
| 12 | `text-xs` | 400, 500 (600 initials only) | 0 | metadata, captions, badges, group labels, mono facts, initials in 24 and 32 px avatars |
| 13 | `text-sm`, `text-base` | 400, 500 | -0.01em | everything working, workspace name (500) |
| 15 | `text-md` | 500, 600 | -0.01em | section titles (500), dialog and phone header titles (600), doc body (400, relaxed) |
| 17 | `text-lg` | 400, 600 | -0.012em | serif doc prose (400) |
| 20 | `text-xl` | 600 | -0.018em | page and record titles |
| 28 | `text-2xl` | 600 | -0.024em | doc title, first-run heading only |

A line height is a share of the text size, never pixels. There are six, in the token block of `src/index.css`:

| Name | Line | Use |
|---|---|---|
| `poster` | 0.9 | a word or two as large as a cover |
| `none` | 1 | large titles, figures, anything that is only ever one line |
| `tight` | 1.15 | headings |
| `snug` | 1.3 | names and section titles that may wrap |
| `normal` | 1.45 | everything else: the page has it, and words that say nothing take it |
| `relaxed` | 1.55 | long words to be read: pages and code |

Each text size brings its own (`md` is snug, `xl` and `2xl` are tight, the rest are normal), so most words need none
written. With a line in pixels, a button whose words were made larger kept the smaller size's line, and its words
stood a little off the ones beside it.

- One group label style everywhere (lists, sidebar sections, menus, settings, the palette): **12/500 text-3,
  no tracking, sentence case** (`type-label`).
- New utilities: `type-title` (20/600), `type-display` (28/600), `type-section` (15/500), `type-label`
  (12/500 text-3), `type-doc` (15/400 sans, relaxed).
- Weights 400, 500 and 600 only; `font-bold`, `font-extrabold`, 650 and 700 go, CSS included.
- Dark gets `-webkit-font-smoothing: antialiased` and `-moz-osx-font-smoothing: grayscale` on `.dark body`.
  Wave 1 renders `14-project-issues-dark` at 400/500 and at 430/520 (Geist is variable) side by side and the
  coordinator picks one. If 430/520 wins it is set as `--font-weight-normal` and `--font-weight-medium` in
  `.dark` only, and the CSS weight test allows those two values in that block. Default: 400/500.
- Tabular numbers on for `font-mono` and in the primitives on every count, time and cost.
- No uppercase tracked labels ("ON THIS PAGE" becomes "On this page", `type-label`).
- Mono is for machine facts only: issue keys, ids, hashes, paths, costs, durations, code. Never placeholders.
- `font-feature-settings: 'ss01', 'cv11'` becomes `'ss01'` only, after a visual check.
- The Bricolage preload leaves `hub/index.html`. The landing page (`pages/Landing.tsx`, out of scope) has its
  own HTML file, `hub/home.html`, with its own cut of Geist inside it.

### 2.9 Icons

- lucide only. Global `.lucide { stroke-width: 1.75 }`.
- Sizes: 12 (chips, Kbd), 14 (inside 24 and 28 px controls, row metadata), 16 (default: nav, rows, 32 px
  buttons, menus), 20 (phone header and phone nav only). `size-[18px]` and `size-6` go.
- One icon per meaning. Releases (`Rocket`) and Changelog (`ScrollText`) stop sharing an icon.

### 2.10 Focus

One ring: `outline: 2px solid var(--ring); outline-offset: 2px`, keyboard focus only (an element a
pointer reached carries `data-pointed` and has none; nothing about it is ever set on `<html>`). Inset (`outline-offset: -2px`) for ListRow, menu and palette items, and for
`.touch-face` on phone (replacing `mobile.css:69-71`'s own outline). `--ring` is `ink-700` in both themes.
Inputs show the ring; their border does not also change colour. Delete `focus-visible:ring-2` and
`focus-visible:border-ring`.

### 2.11 Elevation and layers

- Panel: dark `0 0 0 1px rgb(237 237 235 / 0.05)`; light `0 0 0 1px rgb(28 28 27 / 0.07)` (`--elev-2`).
- `--elev-1` (selected segment, secondary button ring): dark `0 0 0 1px rgb(237 237 235 / 0.12)`; light
  `0 0 0 1px rgb(28 28 27 / 0.1), 0 1px 2px rgb(28 28 27 / 0.06)`.
- Cards and settings groups: 1px `--border`, no shadow.
- Floating layers only (menu, popover, tooltip, palette, dialog, sheet, toast, bulk bar) take `--elev-float`:
  - dark `0 0 0 1px rgb(237 237 235 / 0.08), 0 2px 6px rgb(0 0 0 / 0.3), 0 12px 32px rgb(0 0 0 / 0.45)`
  - light `0 0 0 1px rgb(28 28 27 / 0.08), 0 2px 6px rgb(28 28 27 / 0.05), 0 12px 32px -8px rgb(28 28 27 / 0.16)`
- z-index tokens: `--z-header 10`, `--z-sidebar 20`, `--z-layer 50` (menus, popovers, selects, dialogs, sheets,
  palette, bulk bar: all one value, stacked by portal order, which Base UI already uses), `--z-toast 80`,
  `--z-tooltip 90`. So a Select opened inside a dialog sits above it.

### 2.12 Motion

Tokens in `@theme`: `--ease-standard: cubic-bezier(0.4, 0, 0.2, 1)`, `--ease-out: cubic-bezier(0.23, 1, 0.32,
1)`, `--ease-in: cubic-bezier(0.4, 0, 1, 1)`, `--dur-fast: 100ms`, `--dur-base: 150ms`, `--dur-slow: 200ms`,
`--dur-pulse: 2000ms`.

| What | How |
|---|---|
| Hover fill on rows, buttons, menu items | in at once (`transition-duration` 0 on `:hover`), out over `--dur-fast` |
| Press | fill to `--fill-pressed`, 0 ms. No `translate-y` |
| Menus, popovers, tooltips, select | enter `--dur-base` `--ease-out`, opacity and scale 0.98 to 1 from the trigger side; exit `--dur-fast` `--ease-in`, opacity only |
| Dialog, palette, sheet | enter `--dur-slow` `--ease-out`, opacity plus 4 px rise (sheets slide); exit `--dur-fast` |
| Route change inside the panel | body crossfade `--dur-base` with the View Transitions API where present; the header does not animate |
| First load of a page | `animate-rise` once per route visit, 200 ms. Not on tab switch or refetch |
| List insert and remove | height and opacity `--dur-base` `--ease-standard` |
| Skeleton | opacity 1 to 0.5, `--dur-pulse`, ease-in-out, infinite |
| Segmented indicator | slides `--dur-base` `--ease-out` |
| Sidebar collapse | `--dur-slow` `--ease-standard` |
| Agent glyph | steps at 4 fps (5.7) |

Never animate: text size, row height on hover, panel layout, status glyph colours, other people's live edits,
anything longer than 200 ms except the skeleton, the texture and the agent glyph. No bounce, no spring
overshoot, no spinner where a skeleton fits. `transition-all` is banned. Reduced motion: the global clamp
stays; the texture and glyph render one still frame; the route crossfade is off.

Checked by `hub/tests/e2e/motion.spec.ts` (wave 2.0): reads computed `transition-duration` and
`transition-timing-function` on ListRow, Button and Menu content. Each wave records one 5 s video of the
issues list in the verify run.

---

## 3. Components

New files in `hub/src/components/ui/` unless noted. Every component: tokens only, 44 px hit areas below
768 px via the `mobile.css` base layer and `.touch-face`, one unit test, one gallery entry (8, wave 2.0).
Props types below are the contract the wave 2.0 stub PR makes real.

### 3.1 ListRow and List

Anatomy, left to right: [gutter 8: waiting dot] [checkbox 16, shown on hover, focus or when any row is
selected] [lead columns] [title] [inline meta, 12 text-3] [flex] [trailing columns, fixed widths, 12 text-3
tabular] [actions]. Gap 12 between slots, 8 between trailing items. Padding per 2.7.

`List` is `role="grid"`, each row `role="row"`; `aria-selected` lives on the row. A row with `href` renders a
stretched `<a>` over the title cell; checkbox, actions and menu are siblings above it, so nothing nests.

| State | Look |
|---|---|
| rest | no fill, no divider |
| hover | `--fill-hover`, lift rule (2.2) |
| keyboard current (`current`) | `--fill-selected`; inset ring only when the row has DOM focus |
| selected | `--fill-selected`, checkbox checked |
| active route | `--fill-selected`, title 500 |
| disabled | text-3, no hover. What cannot be used here stays and says why: `why` puts it under a menu row and in a button's hint, or under the button on touch. With no connection a tap says so, and nothing on the page moves |
| waiting | 6 px orange dot in the gutter; `attention` button only while hovered or current |

Heights per `density` in 2.7. Two-line rows: title on line one, `secondary` (12 text-2) on line two.

Phone: actions collapse into one always-visible 44 px "⋯" button; long-press opens the same menu (it is the
context menu). Hover-only affordances (the checkbox) are always visible on touch. Trailing keeps
its first column only.

Tree mode (Knowledge, folders): `depth` indents the lead by 20 px per level, a 16 px chevron toggles; `List
mode="tree"` switches roles to `tree`/`treeitem` with `aria-level` and `aria-expanded`; Left and Right
collapse and expand.

Drag: `dragData` sets `draggable` and puts the value on `dataTransfer` under `application/x-krnl-ref`;
`onDropRef` makes the row a target (sidebar project rows accept docs). Shift-click selects a range.

Virtualisation: `ListRow` forwards its ref and `style`, so a virtualiser can position it; `List` takes
`virtual` to opt out of `role=grid` arrow handling that assumes all rows are mounted (the virtualiser owns it).

Group header: 32 px, `type-label`, count text-3, collapse chevron; a `--raised` band in `full`
lists only. Right click opens the context menu built from the same `menu` items.

```tsx
type ListRowProps = {
  title: ReactNode; titleWeight?: 400 | 500; secondary?: ReactNode; meta?: ReactNode;
  lead?: ReactNode[];               // cells laid on List's `columns` template, e.g. priority, key, glyph
  trailing?: ReactNode[];           // cells laid on List's `trailingColumns`, e.g. ['56px','20px','64px']
  href?: string; onOpen?: () => void;
  current?: boolean; selected?: boolean; onSelectedChange?: (v: boolean, range: boolean) => void;
  waiting?: boolean; attention?: ReactNode;   // attention shows only when hovered or current
  persistentActions?: ReactNode;   // always visible (a role Select in Members)
  menu?: MenuItemSpec[];           // one source: hover "⋯", context menu, phone sheet
  depth?: number; expanded?: boolean; onExpandedChange?: (v: boolean) => void;
  dragData?: string; onDropRef?: (ref: string) => void;
  disabled?: boolean; style?: CSSProperties;
};
<List aria-label="Issues" density="default" columns={['16px','56px','16px']} trailingColumns={['20px','64px']}>
  <ListGroup label="In progress" count={2} collapsible />
  <ListRow href={to} current={i === cursor} selected={picked.has(id)} onSelectedChange={pick}
    lead={[<PriorityGlyph p={p}/>, <IssueKey k={key}/>, <StatusGlyph s="progress"/>]} title={title}
    trailing={[<Avatar size="sm" name={a}/>, <RelTime at={t}/>]} menu={issueMenu(issue)} />
</List>
```

### 3.2 Bulk selection bar

`SelectionBar` (existing `components/SelectionBar.tsx`, restyled; `ItemsBar` and `IssueBulkBar` adopt it):
floating 40 px bar, bottom centre 16 px above the panel edge, popover ground, radius 8, `--elev-float`,
padding 0 4 0 12: "3 selected" 13/500 text-1, then ghost sm actions with Hints, then a 28 px close. Esc
clears. Phone: full width minus 16, above the safe area, actions in a "⋯" past three.

### 3.3 PageHeader

The header is 44 px on desktop, on the panel ground. It has a 1 px `--border` below when the body scrolls
(`data-scrolled`). The **trail** sits on the left and `actions` on the right (3.5). The 16 px padding and the
first crumb's 8 px put its text at 24 px. Parents use 13/400 text-3, separators `/` text-3 and the last crumb
13/500 text-1. A project crumb carries its 8 px mark.

On a phone the header is 52 px below the safe area. The title is 15/600. Top-level pages start with the
sidebar button. A child page starts with a back arrow and, from 430 px, its parent's name. A project's tab
pages (4.2) keep the sidebar button and the project's name, with a channel switcher after a slash in chat.
The 44 px project tabs sit below the header with a hairline underneath. The chips row (3.5) comes last in
the sticky block.

```tsx
type Crumb = { label: string; href?: string; markColour?: string; icon?: LucideIcon };
type PageHeaderProps = { trail: Crumb[]; actions?: ReactNode; chips?: ReactNode; children?: ReactNode /* shim: = actions until wave 5 */ };
<PageHeader trail={[{ label: p.name, href: p.href, markColour: p.color }, { label: 'Issues' }]} actions={…} />
```

Drag region: the header element, its spacer and every non-interactive element of the trail carry
`data-tauri-drag-region` (4.1).

### 3.4 PageBody and PageSection

`PageBody width="narrow|read|list|full"` replaces the 20+ copied wrappers. `PageSection title count action`:
15/500 heading, optional text-3 count, one right-aligned ghost action, 32 px top margin, 12 px to content, no
description paragraph. A section with no items does not render (no "None yet" lines on working screens).

### 3.5 Toolbar, Filter and Display

**A page header shows at most four controls**. Filter comes first, then Display, the view SegmentedControl
and one creation action. Record pages may add a "⋯" menu. On a phone a list page may use the last of its
four places for a "⋯" menu. People with edit access to Agents get "New agent" in its header
and "Start a run" in that menu. Only admins get "Connect a device". The menu also lists History. If
History is the only action, show it directly. Connections keeps "Connect a client" and puts "Copy server
URL" in the menu. Both phone menus have rows at least 44 px tall. Search is not a box on list pages.
- **Filter** (28 px ghost, `ListFilter`, label "Filter" from 1024 px up): a Popover (not a Menu) holding the
  existing cmdk `Command`: a search field over the field list (Assignee, Folder, Status, Priority, Label,
  Pinned, Stale). Enter or click on a field opens its value page in the same popover; Backspace on an empty
  field goes back. Typing text that matches no field offers "Title contains '…'" as a text filter. `/` opens
  Filter with the field focused. Choosing a value adds a FilterChip.
- **Display** (28 px ghost, `SlidersHorizontal`): a 280 px popover with Group by, Sort, Show done and canceled,
  and Saved views. On phone it also holds the view switch.
- **Chips row**: only when a filter is set; 36 px, inside the sticky header, chips then "Clear" (ghost xs).
- Below 768 px: Filter and Display are icon buttons, the creation action a 44 px icon button, the view switch
  moves into Display, and the header carries no Search (the palette is in the sidebar title row and sheet).
  Below 430 px the back arrow loses its label. Project tab pages keep the project name (3.3). The header never wraps.

```tsx
type FilterField = { id: string; label: string; icon: LucideIcon; values: () => FilterValue[] | Promise<FilterValue[]> };
<FilterButton fields={fields} value={filters} onChange={setFilters} />  <DisplayButton>{…}</DisplayButton>
```

### 3.6 FilterChip

24 px, radius 6, 1px `--border-strong`, transparent. Segments split by 1px `--border`: field (12/400
text-3), operator (12/400 text-3: "is", "is not", "is any of"), value (12/500 text-1, up to 2 values then
"+n"), remove (14 px `X`, 24 px square). Hover a segment: `--fill-hover`; click opens that segment's picker.
Phone: 32 px face, 44 hit.

```tsx
<FilterChip field="Status" op="is any of" values={['Todo','In progress']} onEdit={(seg) => …} onRemove={drop} />
```

### 3.7 SegmentedControl, Tabs, Switch, Checkbox, Radio

- **SegmentedControl**: 28 px track, radius 6, ground `--fill-hover`, 2 px inset; segments 24 px, radius 4,
  13/500 text-2; selected segment ground `--card` (dark `--ink-200`), text-1, `--elev-1`; indicator slides.
  Icon-only segments 28 x 24 with a Hint. Two to five segments. `role="radiogroup"`, arrows move. Phone: 44 px
  track, segments fill the width. Replaces `.db-segmented`, the IssuesPage aria-pressed buttons, the Inbox
  Open/Done pill and the Knowledge switch.
- **Tabs** (page-level views: database views, settings on phone does not use tabs): 28 px items, 13/500
  text-2, active text-1 with a 2 px text-1 underline at the bottom of the 36 px bar, `--border` under the bar.
  On a phone a project's tabs (4.2) fill a 44 px row that scrolls sideways.
- **Switch**: 28 x 16 track, full radius; off `--faint-foreground` (text-4, the 3:1 level; `--ink-300` was 1.5:1),
  on `--foreground`; thumb 12 px, `--background`
  when on, `--card` when off (dark) or white (light). Disabled 0.45.
- **Checkbox**: 16 px, `--radius-xs`, 1px `--faint-foreground` (3:1; `--input` was about 1.4:1), hover
  `--subtle-foreground`; checked fill `--foreground`, 12 px check in
  `--background`. Indeterminate a 8 x 2 bar.
- **Radio**: 16 px circle, 1px `--faint-foreground`, hover `--subtle-foreground`; selected 6 px `--foreground` centre.

```tsx
<SegmentedControl value={view} onValueChange={setView} items={[{ value: 'list', icon: List, label: 'List' }]} iconOnly />
```

### 3.8 Button

| Variant | Rest | Hover | Use |
|---|---|---|---|
| `primary` (was `default`) | fill text-1, text panel | `--ink-800` | submit a dialog or form; first run |
| `attention` (new) | fill `--primary-fill`, white | 90% | answers a waiting item (2.4) |
| `secondary` | fill `--fill-hover` + `--elev-1` ring | `--fill-selected` | second action in a dialog; "Leave workspace" |
| `outline` | alias of `secondary` | | shim only |
| `ghost` | transparent, text-2 | `--fill-hover`, text-1 | header actions, row actions, Cancel |
| `danger` (was `destructive`) | fill `--danger-bg`, `--danger-fg` | 80% | delete confirm only |
| `link` | text-1, underline on hover | | inline |

Sizes: `xs` 24 (px 8, 12/400, 12 icon), `sm` 28 (px 8, 13/500, 14 icon), `default` 32 (px 12, 13/500, 16 icon),
`lg` 36 (px 16, 13/500; first run and auth only); icon sizes `icon-xs` 24, `icon-sm` 28, `icon` 32, `icon-lg`
36. Disabled: opacity 0.45 on the same variant. Loading: label stays, a 14 px spinner replaces the leading icon
(the only spinner allowed). Raw `<button>` outside `components/` is banned.

### 3.9 Input, Textarea, Select trigger

32 px, radius 6, ground `--card`, 1px `--input`, padding 0 12, 13/20 text-1, placeholder text-4 in the sans
face. Hover: border `--border-strong`. Focus: the one ring. Invalid: border `--danger-fg`, 12 px `--danger-fg`
message below. Phone: 44 px, 16 px text. Settings fields **save on blur and Enter**; no Save buttons beside
fields; "Saved" 12 text-3 shows 1.5 s right of the field.

### 3.10 Menu (DropdownMenu, ContextMenu, Select popup)

Popover ground, radius 8, `--elev-float`, padding 4. Rows 28 px, radius 6, padding 0 8, 16 px icon text-4
(lift rule), label 13 text-1, shortcut as Kbd right, 14 px check right for the chosen item. Group label
`type-label`, 28 px. Separator 1px `--border`, 4 px margin. Highlight `--fill-selected`. Widths `sm` 192,
`md` 240, `lg` 320 only. Danger item: `--danger-fg`. Phone: more than 6 items opens a bottom sheet, 52 px rows.

```tsx
type MenuItemSpec = { id: string; label: string; icon?: LucideIcon; shortcut?: ShortcutId; danger?: boolean; checked?: boolean; onSelect?: () => void; items?: MenuItemSpec[] } | { separator: true } | { group: string };
```

### 3.11 Dialog

Popover ground, radius 12, `--elev-float`, `--overlay` behind. Widths `sm` 400 (confirm), `md` 520 (forms,
new issue), `lg` 640 (shortcut sheet, import). Header: title 15/600, padding 20 20 0; close a 28 px ghost icon
top right. Body 16 20. Footer 16 20, right-aligned, Cancel (ghost) then the primary; no band colour.
Confirms: one sentence. Phone: bottom sheet, top radius 12 (`mobile.css` 20px becomes `var(--radius-2xl)`).

**Destructive actions:** a single record (issue, doc, board, message) is deleted or archived at once with a
Toast "Issue deleted" + "Undo" (8 s); Undo restores through the existing restore or archive mutation, so no
new backend function. A `sm` confirm only for bulk delete (`DeleteManyDialog`) and permanent delete from the
archive (`DeleteForeverDialog`). Type-to-confirm only for a workspace, a project or a database. Records
without a restore path keep the `sm` confirm and say so in the PR.

### 3.12 Hint and Kbd

`Hint` (`components/Hint.tsx`) wraps Tooltip: popover ground, radius 6, padding 4 8, 12 text-1, optional Kbd
group right, `--elev-float`; 500 ms delay, 0 ms between hints within 300 ms. One `TooltipProvider` at App
level (moved out of `Shell.tsx`), so first run and auth pages group too. Every icon-only button has a Hint.
Never on touch. `title=` on an interactive element is banned.

`Kbd`: 20 px, min 20 wide, `--radius-xs`, ground `--fill-selected` (`--fill-pressed` inside a Hint), 11/500
text-2, sans. A Mac shows ⌘ ⇧ ⌥ ⌃ ↵, elsewhere "Ctrl", "Shift", "Alt" (`isMac` from `lib/keys.ts`). A sequence
("G then I") shows two caps with "then" 11 text-3 between.

```tsx
<Hint label="New issue" shortcut="issue.new"><Button variant="ghost" size="icon-sm" aria-label="New issue"><Plus/></Button></Hint>
// lib/shortcuts.ts
type ShortcutId = 'issue.new' | 'go.inbox' | …;  { id: 'go.inbox', label: 'Go to Inbox', group: 'Navigation', keys: [['G'], ['I']] }
```

### 3.13 Skeleton and QueryState

- `Skeleton`: `--radius-xs`, ground `--fill-selected`, pulse `--dur-pulse`. Text bars 10 px for 13 px text,
  widths from 40, 55, 70, 85% by row index, never random.
- `ListSkeleton density rows` draws ListRow geometry. `PageSkeleton kind="list|record|doc|settings"` draws the
  body only; the real PageHeader is always rendered above it.
- `QueryState` shows the skeleton after **150 ms** (nothing before), renders children only with data, and
  shows `empty` only for a confirmed empty result. Errors are not its business: `convex/react` throws, and
  `PanelBoundary` catches.

```tsx
type QueryStateProps<T> = {
  data: T | undefined;                       // useQuery: undefined while loading
  status?: 'LoadingFirstPage' | 'CanLoadMore' | 'LoadingMore' | 'Exhausted'; // usePaginatedQuery
  isEmpty?: (d: T) => boolean;               // default: Array.isArray(d) && d.length === 0
  skeleton: ReactNode; empty: ReactNode; children: (d: T) => ReactNode;
};
// Loading = data === undefined || status === 'LoadingFirstPage'. Empty is never decided while loading.
```

- A header always renders at once with the trail known from the route. No "Loading…", "Opening…" or centred
  spinner, ever. The cold-start screen (5.7 b) is the only full-window loading state.

### 3.14 Empty

One line, 13/400 text-2, centred in the space the content would fill, 96 px from its top. At most one action
below: `ghost` sm, or `attention` if the thing waits on the viewer. Optional second line: a key hint ("Press C
to add one"). No title plus paragraph. The page's header, filters and view switch stay. The texture shows per
5.2 when the setting is not None.

```tsx
type EmptyProps = { line: string; hint?: ReactNode; action?: { label: string; onClick?: () => void; href?: string; variant?: 'ghost' | 'attention' }; texture?: boolean /* default true on full-panel empties, false inside a section */ };
```

The old `Empty` (title, children, action[]) stays exported from `shell/PageHeader.tsx` as `LegacyEmpty`
until wave 5.

### 3.15 Badge, count and glyphs

- `Badge soft`: 20 px, full radius, 12/500, tinted ground; uses in 2.5 only.
- `Badge outline`: 20 px, radius 4, 1px `--border-strong`, 12/400 text-2. Kinds and tags in detail views,
  never on every row of a list.
- `StatusGlyph`: 14 px ring or icon in the status hue. `PriorityGlyph`: three 2 px bars, text-3 with filled
  bars text-1; urgent a 14 px `--danger-fg` square glyph.
- Count badge: 16 px, full radius, 11/500 tabular, `--fill-selected`, text-2. Orange only per 2.4.

### 3.16 Avatar

Sizes `xs` 16, `sm` 20, `md` 24, `lg` 32. Full radius, `.id-tint`, initials 10/600 (xs, sm) or 12/600 (md,
lg). `xs` shows one initial: two 10 px capitals run past a 16 px circle. Presence ring per 2.5. Agent avatars: `--radius-xs` square. Stack: -4 px overlap, max 3 then "+n".
Old sizes map until wave 5: `2xs`, `xs` to `xs`; `sm` to `sm`; `md`, `default` to `md`; `lg`, `xl`, `2xl` to
`lg`.

### 3.17 Toast

sonner, bottom right 16 px from the panel edge (phone: bottom centre, 16 px above the safe area, and above
the composer when one is focused), 360 max, popover ground, radius 8, `--elev-float`, padding 12, 13/400
text-1, optional 16 px icon (success text-2 check, error `--danger-fg`), one optional ghost xs action ("Undo",
"Open"). 4 s, 8 s with an action. Several stack open, up to 3 whole toasts 14 px apart: a collapsed stack showed
the ones behind as empty bars. A phone shows one: a newer toast takes its place, and one that is still needed (it has
an action, or tells of something that goes on) waits behind it for its full time, under a "2 more" button on the top edge
of the one in front. A toast never covers what the reader is about to press: it rises above a box
marked `data-toast-clear` (a composer, a dialog's or sheet's footer) that it would cover, 8 px clear of it
(`shell/toastRoom.ts`). On a phone it also keeps above the keyboard and rises above a whole open dialog or sheet,
which leaves the toast room at the top of the screen.

### 3.18 Not found and the error panel

- **Not found** (`shell/NotFound.tsx`): a catch-all route in the workspace and in a project, and record pages
  when the record is missing. Trail: parent + "Not found"; Empty line "This page does not exist" (route) or
  "This issue does not exist or was deleted" (record); action "Go to Inbox" or the parent list. A workspace or a
  project says "does not exist, or it is not shared with you": a link opened with another account lands there too.
- **The record contract**, in the core: (1) the client checks the id's
  shape before calling (`lib/ids.ts looksLikeId`: 32 characters of Convex base32, which krnl's `new_id` also
  emits); a bad shape renders Not found without a call. (2) A `null` result renders Not found. (3) An error
  whose message contains `ArgumentValidationError` (krnl says so; legacy dev does) renders Not found.
  (4) Anything else goes to the error panel. The core tests cover unknown and malformed ids.
- **Databases and their rows** follow the contract with three additions (`databases/missing.tsx`).
  (a) The id check also reads which table the id was made for (`lib/ids.ts isIdOf`, as the core's argument
  check reads it), so a cut-off link, or the id of a row in place of a database (or the reverse), is Not found
  without a call. (b) The core answers a read of a database that is deleted or unknown with the error code
  `not_found`, not `null`, so that code renders Not found; any other error still goes to the error panel.
  (c) A row page whose database is there but whose row is not (deleted, of another database, or a bad row id)
  is the row's Not found. A database: trail Knowledge + "Not found", line "This database does not exist or was
  deleted", action "Go to Knowledge". A row: trail Knowledge, the database's name + "Not found", line "This row
  does not exist or was deleted", action "Go to" the database's name. In a project the trail starts with the
  project. The row's side peek keeps its short line, "Row unavailable", with the way back to the database.
- **Error panel** (`PanelBoundary`): header stays; line "This page could not load", a 12 mono text-3 line with
  the short code if any, ghost "Try again" and "Copy details". Raw "Server Error" never shows. Offline: "You
  are offline. Changes will sync when you reconnect." as a 32 px bar at the top of the panel, text-2 on
  `--raised`. In the desktop app's Local home the data is on this computer, so the bar says "You are offline.
  Your work here is saved on this computer." instead.

---

## 4. Shell

### 4.1 Desktop title bar

**macOS desktop window** (`krnl/crates/krnl-desktop/src/main.rs`, Tauri 2.12.5):
- Window builder: `.title_bar_style(TitleBarStyle::Overlay)`, `.hidden_title(true)`,
  `.traffic_light_position(...)` with y chosen from a screenshot so the lights' centre sits at 30 px (start
  from y = 23; the position is the buttons' top left, about 14 px tall), x = 18; `.background_color` set to the
  chrome colour of the saved theme, so the native strip and resizes never show white.
- Permissions: a runtime capability `window-drag` built like `window_theme.rs`: `.local(false)`,
  `.remote(format!("{origin}/*"))`, `.window("main-*")`, `core:window:allow-start-dragging` and
  `core:window:allow-internal-toggle-maximize` (double-click to zoom). A Rust unit test mirrors
  `theme_permission_is_only_for_the_main_windows_on_the_launched_origin`.
- Platform flag: the `__KRNL_LOCAL__` JSON in `main.rs`'s token script gains `platform` (`"macos"`, `"linux"`,
  `"windows"`); `theme-init.js` sets `data-platform` and `data-desktop` on `<html>` before paint.
- Title row: the top 52 px of the sidebar. 80 px reserved left for the lights (drag region), flex space (drag
  region), two 28 px ghost icons: Search (Hint "Search", ⌘K) and New issue (Hint, C). The panel header is the
  second drag region. Drag attributes go on the row, its spacer and every non-interactive descendant.
- Full screen: the lights disappear, so the reservation collapses to 0 and the row to 44, driven by the window's
  resize event checking `isFullscreen()`.
- Phone width on a Mac (below 768): a 28 px drag strip on chrome sits above the panel header for the lights;
  the header keeps its normal padding.

**Linux desktop**: keep system decorations; title row 44 px with the 16 px mark left; no drag attributes.
**Windows**: not a bundle target today; same as Linux, best effort, when it ships.
**Browser** (hosted, os.krnl.studio): as Linux.

### 4.2 Sidebar

240 px, chrome ground, no right border. Items inset 8 px; rows 28 px, radius 6, 16 px icon text-4, label 13/400
text-2; active row `--fill-selected`, icon and label text-1, label 500. Section labels `type-label`, 28 px,
with a "+" on hover (always on touch). From top:

1. **Title row** (4.1).
2. **Workspace switcher**: 28 px row: workspace tile + name 13/500 text-1 + chevron text-4. Menu `lg` holds, in this
   order: the open workspace on a 28 px tile, with what it is and where it runs under its name, and a check;
   hosted only, "Invite people"; **Switch to**, with every other place once, its name and a quiet word at the end
   of the row. In the desktop window that word is where it is (Cloud, "This Mac" or "This computer", or the
   server's name), and elsewhere what it is (Personal, Team). A home with no workspace to show is a row with its
   host icon. One that does not answer says "Not answering". Last, "Add…" opens "Create a workspace", in the
   desktop window "Add a remote home", and, hosted only, "Join with a code"; then, in the desktop window, "Manage
   homes". No green dots: that all is well needs no mark. Moving a home is in Settings, Your data.
3. **Personal nav**: five links: Inbox (count per 2.4), My issues, Chat (to #general; label "Chat"), Knowledge,
   Agents (icon becomes the running agent glyph while any run is live, 5.7). History is a "History" ghost button
   in the Agents header, and stays in the command menu (G H). 12 px gap below. (Decision 15.)
4. **Projects**: each project is one 28 px row: gutter, 8 px mark, name, with no chevron and no sub-links. The
   row opens Overview and stays active on every page of the project. A project's own pages are **tabs in its
   page header** (`shell/ProjectTabs.tsx`), after the project's name: Overview, Issues, Chat, Knowledge, Boards,
   Apps, as far as the person may see them; 13/400 text-3, the current one 13/500 text-1 with a 2 px ink line on
   the header's foot. Apps lists the project's App Pages and shows only when the connected core supports them, to whoever can read the project's knowledge (decision 16). The tabs show on those
   pages only (any chat channel counts as Chat); an issue, a doc, an open App Page or settings keep the trail
   alone. At every width a crumb that repeats a tab name is plain text for screen readers only. The tab
   provides the link. From 768 px only the project's crumb shows before the tabs, so they stay in place
   on every tab page. A channel's switcher follows the tabs after a slash. Below 768 px the same tabs sit
   under the header in a 44 px row (`PhoneProjectTabs`).
   The row scrolls sideways and fades at the edge that has more tabs. The header holds the sidebar button
   and the project's name. A channel's switcher follows the name after a slash. While a field has focus,
   hide the row if the keyboard shortens the visual viewport below 80% of the layout height before focus.
   Multiply the visual height by the zoom scale first. This works when both viewports shrink together and
   keeps the tabs visible on zoom alone. Reset the baseline on rotation. The row returns when the keyboard
   closes, even if the field keeps focus. Folders, Product docs,
   Releases, Dev mode, Changelog, Rules and Archive are not tabs. Set-up tools live in project settings > Tools,
   the project "⋯" menu and the command menu. Dropping a doc on a project row moves it out of its folder
   (`onDropRef`).
5. **Foot print**: the signature print (5.2) rises behind the bottom 224 px of the sidebar, under the projects
   and the footer.
6. **Footer**: one 32 px row: Avatar sm + name 13/500 text-2 + a 28 px Settings icon. Avatar menu `md`:
   Settings, Connections, Keyboard shortcuts (?), Theme (System, Light, Dark), Texture (None, Dither, Grain),
   hosted only Sign out.

**Local workspace** (decision 2) hides Invite (sidebar, project header, command menu), Join with a code,
invite codes (Welcome, menus, Settings tab), Members tab, guest roles and permissions editors, restricted
folders, presence avatars and Sign out. One hook: `useLocality(): 'local' | 'hosted'` in `shell/locality.ts`
from `__KRNL_LOCAL__` and the active home.  Agents are paired in a
local workspace through Settings > Devices > "Connect a device" (`agents/ConnectDevice.tsx`) and the Agents
empty state; neither uses Invite. In place of Members, a local workspace's Settings has a **Sharing** tab: one
card, "Just you, on this Mac" ("this computer" elsewhere), saying that only you can open it and that working
with others means adding a KRNL Cloud home and making a workspace there, with a "Set up KRNL Cloud" button that
opens Add Remote Home on KRNL Cloud. Nothing moves from a local workspace to Cloud, so the copy never says it
does.

### 4.3 The inset panel

Panel ground, radius 12, 8 px from the window's top, right and bottom, 0 from the sidebar, `--elev-2`. One
scroll container per page body; the header block is sticky inside it. Phone: full screen, no radius.

### 4.4 Breadcrumbs versus titles (one rule)

The trail always says where you are; its last crumb is the page's name. A page repeats its name as a body
heading **only** if the name is the record's own editable title: issue (20/600), doc (28/600), database
(20/600), release (20/600); a board has none. One named exception: the Inbox greeting (7), which is a
greeting, not the page name, and appears at full size only when nothing is open. Workspace-level trails start
with the page ("Knowledge", not "Northwind Studio / All knowledge").

### 4.5 Command menu

- 640 px wide (100vw - 32 below 680), top at 12vh (min 48), radius 12, popover ground, `--elev-float`,
  `--overlay`. Phone: full-screen sheet.
- Input row 48: 16 px search icon text-4, 15 px input, placeholder "Search or type a command…" (never clipped,
  no close "x", Esc closes). A removable context chip "in Website relaunch" when opened from a project.
- Empty query groups, in order: **Suggestions** (the current page's actions, max 4), then, when opened from a
  project, a group named for it with **every page of the project** the person may open (Overview, Issues, Chat,
  Knowledge, Boards, Apps, the set-up tools of 4.2 that are set up there and Project settings, less the page on
  screen; typing reaches every tool), **Actions** (New issue C,
  New doc, New board, New project, Toggle sidebar ⌘\, Switch theme, Texture), **Go to** (Inbox G I, My issues
  G M, Chat G C, Knowledge G K, Agents G A, History G H, Settings G S), **Projects**. Typing: records (issues,
  docs, boards, databases, channels, people when hosted) mixed with matching actions, settings and every page of
  every project, grouped by kind, max 6 records per group. A row is matched on its words, never on an id. On a phone the placeholder is cut to "Search…" only
  beside the project chip, and to "Choose…" in a step, where the row also holds Cancel.
- Rows 40, radius 6, 16 px icon, label 13 text-1, context 12 text-3 (lifts to text-2 on the selected row), Kbd
  right. Selected `--fill-selected`.
- Footer 36, `--border` top, 12 text-3: "↵ Open", "↑↓ Move", "⌘↵ Open in new window" (desktop window), "Esc Close".
- `?` outside a field opens the **shortcut sheet**: Dialog `lg`, groups General, Navigation, Lists, Issue,
  Editor; rows 32 (label text-2, Kbd right). Source of truth: `lib/shortcuts.ts`, read by the sheet, the palette,
  Menu and `Hint`. Bindings go through `lib/keys.ts`, which gains sequences (G then I, 1 s window) and the list
  keys J, K, E, H, X, Enter.

### 4.6 Desktop details

- **Scrollbars**: overlay style, 8 px, thumb `--fill-pressed` radius full, no track, visible while hovering or
  scrolling the container (`scrollbar-width: thin` plus `::-webkit-scrollbar` rules in `index.css`).
- **Selection**: `::selection { background: var(--selection); color: inherit }`. Never blue, never orange.
- **Cursor**: `cursor: default` on buttons, rows, nav and menu items in every context; `pointer` only on inline
  text links.
- **Selectable text**: `user-select: none` on the sidebar, page headers, buttons, row metadata, tabs and menus.
  Titles, bodies, messages and code stay selectable.
- **Overscroll**: `overscroll-behavior: none` on `html` and `body`; scroll containers use `contain`.
- **Window ground**: `html` background is `--sidebar`, and the Tauri window `background_color` matches, so a
  resize or a late paint never flashes white or grey.

---

## 5. The texture and the cell language

### 5.1 The look

A field of 3 px square cells drawing broken fingerprint ridges: concentric bands, about 26 px apart, that
bend round a point beyond the top right of the surface, pixelated and torn by low-frequency noise so no two
places look the same. Each cell is ink or nothing. It reads as a pressed print of the KRNL mark, not as a
halftone: lines, not dots. Lit cells differ from the ground by about 7 OKLCH L in dark and 5 in light. Grain
is the still, cell-less alternative: a fine static film.

### 5.2 Where

All texture fields share one composition: origin O beyond the top right of the panel body (or the window,
on chrome pages), the same ridge field and the same masks, so every appearance looks like the same print.

| Surface | Region | Mask (distances in CSS px) |
|---|---|---|
| Inbox greeting band | the band (144 or 200 px, 7), full panel width | opaque within 280 px of the band's top-right corner, clear beyond 640 px, and a linear fade to 0 over the band's last 64 px |
| Full-panel Empty | the panel body from its top edge to 160 px above the Empty line | as the Inbox band, plus a linear fade to 0 over the last 64 px above that limit |
| First run, Welcome, Terms, sign-in, Join, account closing, MCP review | the whole chrome-ground window | clear inside a 480 x 360 ellipse centred on the form, opaque beyond 760 x 560, linear between |
| Cold-start screen | full window | as first run |
| Sidebar foot | the bottom 224 px of the sidebar, full width, behind its content | clear at the top edge, rising linearly to opaque over the top two thirds; the field rings round a point beyond the bottom right, `(W + 40, H + 60)`, with reach `1.5 * max(W, H)` |

An `Empty` inside a section (a small empty list in a page that has other content) has no texture.
Never: behind a list row, table, form field, setting, menu, dialog, palette, toast, chat, doc text, issue
page, board canvas, header, or the sidebar above its foot; never below 768 px except first run (static there).
The Inbox band, full-panel empties and the sidebar foot print in amber (`--texture-ink-accent`, 2.4); the chrome
surfaces print in grey (`--texture-ink`).

### 5.3 Algorithm (original: a line screen on our own ridges)

`components/texture/ridge.ts` (pure, tested) and `components/texture/TextureField.tsx`. Canvas 2D.

1. **Device-exact cells.** `k = devicePixelRatio`; cell size in device px `cd = max(2, round(3 * k))`. Backing
   store `cols = ceil(w * k / cd)`, `rows = ceil(h * k / cd)`, one pixel per cell. The canvas's CSS size is
   `cols * cd / k` by `rows * cd / k`, placed at whole device pixels inside an `overflow: hidden` wrapper, with
   `image-rendering: pixelated`. Every cell is exactly `cd` device px at any scale (1.25, 1.5, 2).
2. **Coordinates.** Cell (i, j) centre in CSS px `x = (i + 0.5) * cd / k`, `y` likewise. Origin `O = (W + 120,
   -80)` where W is the composition's width.
3. **Ridge field.** `r = |(x, y) - O|`. Warp `r' = r + 18 * n(x, y, t)` where `n` is our own 3D value noise
   (hashed integer lattice, smoothstep) sampled **on a coarse grid every 4 cells and bilinearly interpolated**,
   at scale 1/220 px and `t * 0.05`.
4. **Line screen.** Phase `p = frac(r' / 26 - s)`, where `s` is the drift step (5.3.7). Band half-width
   `b = 0.5 * D * 0.35`, with density `D = E * mask`, `E = clamp(1 - r / (0.9 * max(W, H)), 0, 1)^1.5`.
   Jitter `j = (hash(i, j) - 0.5) * 0.16` (±0.08), constant per cell. The cell is ink if
   `|p - 0.5 + j| < b`. Result: broken ridge lines whose thickness falls off with distance and with the mask,
   with no fixed matrix, so no 4 or 8 cell repeat.
5. **Masks** are computed per cell in the same pass (cells with mask 0 are skipped, not painted and masked).
6. **Paint.** Ink cells get `--texture-ink` at alpha 255, others 0, in one reused `ImageData`, one
   `putImageData` per redraw. The canvas has `opacity: var(--texture-opacity)` on the panel or
   `var(--texture-opacity-chrome)` on chrome, blend `normal`.
7. **Motion: one cell step at a time.** The field drifts outwards by whole cells: `s` advances by
   `cd / k / 26` every 1.6 s, so each ridge moves one cell outwards per step and a full spacing in about 14 s.
   The noise `t` moves with it. Nothing changes between steps, so the loop redraws only when the step counter
   changes (well under 1 fps of actual work; frame callbacks are capped at 30 fps for the check).
8. **Colours** (tokens in the main `:root` and `.dark` blocks, added by wave 1):

| Token | Dark | Light |
|---|---|---|
| `--texture-ink` | `#b8b4aa` | `#6f6b62` |
| `--texture-opacity` (panel) | `0.10` (lit `#242422` on `#141413`, ΔL 6.9) | `0.12` (lit about `#eeedec` on white, ΔL 5.3) |
| `--texture-opacity-chrome` | `0.08` (lit about `#191918` on `#0b0b0a`, ΔL 6.2) | `0.12` (lit about `#e2e1de` on `#f3f3f1`) |
| `--grain-opacity` | `0.06` | `0.05` |

   The component reads them with `getComputedStyle` on mount and on theme change.
9. **Grain.** A 128 x 128 tile computed once from our own integer hash, each device pixel ink with
   probability 0.5 and alpha 0 to 255 by the hash, colour `--texture-ink`, drawn as a repeating pattern at
   1 device px per pixel (the canvas is sized in device px, so no moiré). Opacity `--grain-opacity`. The mask
   is applied by drawing a mask canvas with `globalCompositeOperation = 'destination-in'`. Static: no loop.

### 5.4 Pause rules

No redraws when: `document.hidden`; the element is not intersecting (IntersectionObserver); the window is
blurred; `prefers-reduced-motion: reduce` (one still frame); width below 768; setting None (not mounted).
Performance guard: `performance.now()` around compute plus `putImageData`; after 3 redraws over 4 ms the
field stays still for the session. Resize redraws once, debounced 100 ms.

### 5.5 The setting

Per device, `localStorage['atlas.texture']` = `none | dither | grain`, default `dither`. `theme-init.js`
(wave 1) reads it before paint and sets `data-texture` on `<html>`, so the cold-start screen can use it;
`lib/texture.ts` (2g) is the hook that reads, writes and listens to the `storage` event (synced across desktop
windows like `atlas.theme`). Changed in Settings > General > Appearance, the avatar menu and the command menu.

### 5.6 Limits

- `aria-hidden`, `pointer-events: none`, `role="presentation"`, `z-index: 0` under content at `1`.
- Masks keep text areas clear; text contrast never depends on the texture.
- Budget: a redraw under 4 ms on an M1 for the full first-run window at 1440 x 900 (about 230 k device-px
  cells at k = 2, 144 k cells, noise on 9 k coarse samples); under 40 KB of JS for the texture and glyph; no
  allocation per redraw.
- No network, no worker, no WebGL, no inline script: the CSP stays as it is.
- `ridge.test.ts`: for a fixed seed and size, (a) lit cells cluster on circles round O: the circular mean of
  `(r mod 26) / 26` over lit cells has resultant length above 0.6; (b) the lit mask has no exact period of 4
  or 8 cells in either axis; (c) zero lit cells where the mask is 0.

### 5.7 The cell language on working screens

The texture is fenced. Its cells are not: three small elements carry the same 3 px cell and ridge geometry
into the working product, so KRNL is recognisable outside home.

**(a) Agent glyph** (`components/texture/AgentGlyph.tsx`): a 14 px box holding a 4 x 4 grid of 3 px cells
with 0.67 px gaps (SVG, `shape-rendering: crispEdges`). Cell (i, j) has ring index `q = round(|(i, j) - (4,
-1)|)`, the same top-right origin as the field. States:

| State | Look |
|---|---|
| `running` | cells with `(q + phase) mod 3 == 0` lit, text-2; `phase` steps 0, 1, 2 at 4 fps (CSS `steps()` keyframes, no JS timer) |
| `waiting` | still frame (phase 0), text-1; the row also shows the orange waiting dot in its gutter |
| `done` | still frame, text-3 |
| `failed` | still frame, `--danger-fg` |

Never orange. Reduced motion: still frame. It appears on: issue rows with a live run (lead column, replacing
nothing: it sits after the status glyph), Inbox rows for active runs, Running rows on Agents, the Agents
sidebar icon while any run is live, and the chat typing line for agents ("Claude is working", 12 text-3, after
the glyph).

**(b) Cold start**: chrome ground, texture per setting, and the 32 px mark revealed through the same line
screen over 600 ms: the mark is rasterised to 3 px cells and each cell lights when the band's phase passes it,
from the top right; then the vector mark crossfades in over 150 ms. Reduced motion: the vector mark at once.

**(c) The gutter**: every row in the product keeps the fixed 8 px left gutter; the waiting dot is the only thing
ever drawn in it. Over time the dot in that slot is how people read "your move" at a glance.

---

## 6. Copy rules

1. **Working screens do not explain themselves.** Remove description paragraphs under section headings, the
   review-rules sentence on issues, "Kept on this device, so each of your devices can differ", Triage's
   three-line explanation, composer hint lines once the user has sent one message, "In progress for 2
   minutes", the "9 open" line, "Showing 1-7 of 7" when all rows show. A setting row keeps one description
   line of at most 80 characters, text-2.
2. **Help lives in Hints and the docs.** A complex setting gets a 14 px `CircleHelp` with a Hint.
3. **Empty states are one plain fact**, sentence case, no full stop: "No issues yet", "Nothing needs you",
   "No pages in this folder", "No runs yet". A key hint may follow.
4. **Not set up** appears only in project settings > Tools: "<Feature> is not set up" + "Set up <feature>".
   Never "isn't set up on this KRNL OS yet" or "on this server". A direct link to a page that is not set up
   shows the same Empty.
5. **Errors** say what happened and what to do, in one line: "This issue does not exist or was deleted",
   "Could not save. Try again". Never "Server Error", "Something went wrong" alone, or a stack.
6. **Local versus hosted**: in a local workspace never say "sign in", "sign out", "invite", "members", "room",
   "guest", "our servers". Say "on this Mac" when `isMac`, else "on this computer". Hosted keeps people words.
7. **Names**: "Releases", "Product docs", "Changelog". "what changed?" and "what's true?" never appear in UI.
   "Room code" becomes "invite code". The Devices tab is titled "Devices", not "Workspace API keys".
8. **Buttons are verbs**, two words at most: "New issue", "Set up releases", "Copy branch", "Assign agent".
9. **No marketing furniture**: no Privacy, Terms, Refunds, DPA, Pricing, Billing or Download footer on first run,
   Welcome, Terms or Connections. Terms and Privacy appear only as two inline links on the terms gate.
10. Plain British English, sentence case, no em dashes, no exclamation marks, no emoji.

---

## 7. Per-screen directives

Each block: **Remove**, **Restructure**, **Target**, **Beat** (baselines in `../screens/`, both themes). Every
screen also adopts PageHeader, PageBody, QueryState, ListRow, Hint, and moves its phone rules into its own
`mobile.css` section. Before and after are judged by the three counts in check 45.

**Inbox (home)**. Remove: the floating Open/Done pill, the two-line empty paragraph, any count sentence.
Restructure: header actions SegmentedControl Open/Done and a "Mark all done" ghost. A greeting band with
texture: **120 px** when items are open ("Good evening, Maya" 15/500 text-2, bottom-aligned 16 px above the
list); **200 px** only when Open is empty, where it is the empty state ("Good evening, Maya" 20/600 text-1, then
"Nothing needs you" 13 text-2). Target: `list` width; two-line ListRows (52): leading Avatar md, title 13/500,
secondary "WR-4 · Website relaunch" text-2, trailing time; waiting rows get the gutter dot, and the hovered or
current one shows its attention button; active runs show the agent glyph. Keys J/K, E done, H snooze, Enter
open. A new workspace's Get started card: three 32 px rows in one card, no orange. At 1440 x 900 with five
waiting items, the first row's top is at most 176 px below the panel top. Beat: `03-new-workspace-landing-*`,
`10-inbox-*`, `04-empty-inbox-*`.

**Chat (workspace and project)**. Remove: the second "# general" tab row, the "#x is quiet" title, the gap above
the first message, the composer hint line, member avatars in the header when local. Restructure: trail
"# general" for the workspace channel; a project channel is "Website relaunch / Chat", never a second
"# general". Header actions: Threads count; hosted only, member avatars (stack of 3). Target: `full` feed with a
720 px message column left-aligned at 24; messages: Avatar md, name 13/500, time 12 text-3, body 13/20; one
author within 5 minutes collapses. Composer: 44 px min, radius 8, card ground, send a 28 px ghost icon (ink
when text exists). Agent replies in progress show the agent glyph line. Thread panel 400 px. Empty: "No messages
yet". Attached files: a picture is framed like a file row (radius 6, 1px `--border`, 448 max) with its name, size
and Download under it; any other file is that row with a file icon. A sent message's files never show a "×":
the author or an admin takes one off from the message's "⋯" ("Remove" and the file's name, or "Remove a file" and a
list when there are several), after a ConfirmDialog. Beat: `11-chat-general-*`, `32-project-chat-*`, `59-chat-thread-*`.

**My issues**. Remove: the bordered card. Restructure: grouped by status, Project filter in Filter. Target:
`list` width, ListRow default: lead [priority, key 56 mono 12 text-3, status glyph], title, meta project mark +
name text-3, trailing avatar. Beat: `12-my-issues-*`, `04-empty-my-issues-*`.

**Project issues list and board**. Remove: the search box, Everyone, All folders, Pins, Stale, Status,
Priority, Label, Sort and Views buttons, the "9 open" line, the orange New issue, the first-row selected look on
load, the footer key strip. Restructure: header actions Filter, Display, SegmentedControl (List, Board, Queue;
icons), "New issue" ghost (Hint C). Target: `full`; group headers 32 on `--raised`; rows 36: gutter, checkbox,
priority 16, key 56 mono text-3, status glyph, agent glyph when live, title, labels as outline badges (max 2),
trailing avatar sm, updated 64 text-3. Bulk selection per 3.2. Board: columns 280, gap 8, column header 32
(glyph, name, count, hover +), cards `--card` radius 8 1px `--border`: key + title 13, one meta line (avatar
xs, priority glyph only when High or Urgent). Phone: rows 52, key and avatar only. Beat:
`14-project-issues-*` (incl. 1024 wrap), `56-issues-board-view-*`, `55-filter-menu-*`,
`57-issue-context-menu-*`, `58-issue-row-hover-*`.

**Issue detail**. Remove: the reviews rule sentence, "In progress for 2 minutes", comment cards, labelled "Copy
branch name" and "Hand to an agent" buttons, separate trash and close buttons, Sub-issues and Reviews headings
when empty. Restructure: trail "Website relaunch / Issues / WR-1"; actions: "1 / 9" stepper (↑↓, Hints), Copy
branch (icon), Assign agent (icon), "⋯" (delete with Undo toast, move, copy link, add sub-issue, request
review). Target: main column `read` 720 + 280 properties column with a hairline left border (below the title on
phone); title 20/600; description 13/20 text-1; Sub-issues and Reviews render only with items; activity as 13
text-2 lines with Avatar xs; comments as plain blocks (Avatar sm, name 13/500, time, body), their files as in chat, taken off from the
comment's own "⋯"; the issue's own files keep a "×" beside Download; composer as chat.
Properties: 32 px rows, label 12 text-3 (88 px), value 13 text-1 ghost trigger. A missing or malformed id
follows 3.18. Beat: `15-issue-detail-*`, `67-issue-status-picker-*`, `49-broken-issue-link-*` (Not found).

**New issue**. Dialog `md`. Title 15/500 borderless, description 13 borderless, property chips row (24 px
FilterChip-like triggers whose pickers open above the dialog, 2.11), footer: "Create more" switch left, primary
"Create issue" right with Kbd ⌘↵. Beat: `52-new-issue-dialog-*`.

**Knowledge list (workspace and project)**. Remove: "Note" and "Draft" chips on every row, the third line, the
card round the list, the search box. Restructure: header actions Filter (type, status, project, folder),
SegmentedControl "All" / "Collections", "New" ghost with a menu (Page, Database, Folder); Import in the
"⋯". Target: `list`, `List mode="tree"`: folders as expandable rows (the sidebar's folders moved here), doc
rows 36 with icon text-4, title, folder path text-3 inline, status outline badge only when not Draft, updated
right. Docs drag onto folders and onto sidebar project rows. Beat: `16-knowledge-*`, `17-project-docs-*`,
`04-empty-docs-*`.

**Doc page**. Remove: orange "Request review" (becomes a ghost in the header), the five-field property bar
(becomes a collapsed 28 px "Properties" disclosure under the title, open when any value is set), the uppercase
"ON THIS PAGE". Restructure: header actions: last edited text-3, Request review, Panel (icon), "⋯". Target:
text column 720 (BlockNote's 54 px gutter outside it), title 28/600, body `type-doc` 15/24 (serif pages 17/26),
headings 20/600, 17/600, 15/600; tables and images radius 8 with 1px `--border`; outline at right from 1280 px,
12 text-3, current text-1. Weights 650 and 700 in `docs/editor.css` go. BlockNote menus use `--accent` (2.1).
Beat: `18-doc-page-*`, `62-doc-slash-menu-*` (shortcuts as Kbd).

**Boards list and canvas**. Remove: share icon on thumbnails, "0 cards · Maya Chen · 44 seconds ago" meta,
orange New board. List: `list` grid of 240 px cards, 140 px thumbnail on `--raised` with the dot grid, name
13/500, one meta line "6 cards · 2h" text-3. Canvas (a vanilla app in an iframe): the vertical labelled toolbar
becomes a 40 px horizontal icon toolbar docked bottom centre, built in `public/canvas/chrome.css` with its own
hint labels; `BoardPage` overlays the React `Empty` "Double-click to add a card" over the iframe with
`pointer-events: none` while the board is empty; cards radius 8, 1px border, no shadow; the canvas copies
`--radius-*`, `--fill-*` and `--elev-float` into `style.css` (added to the canvas-look list). Beat: `19-boards-*`,
`20-board-canvas-*`, `68-board-with-cards-*`, `04-empty-boards-*`.

**Database table and other views** (wave 4). Remove: the frame round a one-column table, five outlined buttons,
orange New and its caret, "Showing 1-7 of 7", hairlines on every cell. Restructure: trail ends with the
database name; body title 20/600 with a 20 px icon; view tabs per 3.7; toolbar Filter, Display (sort and
properties inside), search icon, "New" ghost. Target: table fills `full`; header row 32, 12/500 text-3,
`--border-strong` bottom; rows 36 with a hairline between rows only; "+ New row" 32 row at the end and a "+"
column header. Other views use ListRow, Card and SegmentedControl; `.db-segmented` and `.db-view-tabs` go.
Beat: `21-database-table-*`, `69-database-properties-menu-*`.

**Agents**. Remove: "Start a run is unavailable" banner, the paragraphs, the MCP block (Connections has it), the
Devices section (Settings has it). Restructure: sections Waiting on you (gutter dot rows; Answer on the current
row), Running (two-line: agent glyph, agent, issue, step, elapsed mono), Queue, Recent; each only with items.
On a phone a waiting row gives the question up to two lines above the sender and place. Remove only whole
known names at the start. Keep uncertain handles and package names such as `@types/react`. After a quiet
week a question leaves the waiting count. Show the number of older questions under Waiting on you, even
if none still wait. The link opens "Older than a week" in the Inbox on each visit, including Back. A
person can collapse it during that visit. Ticking or expanding a group here leaves current questions
from the same source alone. With no agents, runs or questions show "No devices connected" and offer
"Connect a device" to admins only. Target: `list`. Beat: `22-agents-*`,
`04-empty-agents-*`, `44-settings-agents-*`.

**Dev mode**. Reachable from project settings > Tools and the command menu once set up. `read` width; sites as
ListRows; a direct link before set up shows Empty "Dev mode is not set up" + "Set up dev mode". Beat: `26-devmode-*`.

**History and history map**. Remove: setup card with shell commands and `~/.atlas` paths, duplicate import
links, the second empty paragraph. Restructure: actions Import (menu: claude.ai, ChatGPT, Claude Code), Map
(icon). Sessions as two-line rows (title; source, date, message count). Map: Empty "No history yet" with texture
until sessions exist. Target: `list`. Beat: `23-history-*`, `24-history-map-*`, `04-empty-history-*`.

**Releases and changelog**. Reachable from project settings > Tools, the project "⋯" menu and the command menu
once set up. Releases: ListRow default (version mono, title, date). Release detail: `read`, title 20/600, its
own sticky bar replaced by PageHeader. Changelog: grouped by week, 36 px rows. Before set up: Empty per copy 4.
Icons Rocket and ScrollText. Beat: `25-releases-*`, `27-changelog-*`.

**Product docs**. Same treatment; local `Section` and `Quiet` replaced by PageSection and Empty. Beat:
`28-product-docs-*`.

**Rules (project and workspace)**. Remove: per-block Save buttons, mono placeholders, long explanations.
Restructure: one textarea per rule group at `read` width, sans 13/20, autosave with "Saved"; project rules live
in project settings > Rules. Beat: `29-project-rules-*`, `42-settings-rules-*`.

**Folders**. Remove: the single small card on a big page, the "Pages and databases 1" label. Restructure: trail
"Project / Knowledge / Research", `list` ListRows, Empty "No pages in this folder" + "New page". Beat: `30-folder-*`.

**Settings**. Remove: per-field Save buttons, block explanations, the offset column. Restructure: settings nav
176 px (28 px rows, 13 text-2, active `--fill-selected`) + 32 gap + 640 content, the pair centred; phone: nav is
a list page and each tab its own page with a back arrow. Title 20/600 in content ("General"). Groups are the
principle 2 exception: hairline cards with 56 px rows (32 without description), control right. Tabs:
- *General*: Your name, Appearance (Theme System/Light/Dark, Texture None/Dither/Grain), Workspace name, Triage
  (switch), and a final "Danger" group with Leave workspace (hosted) or Delete workspace (`danger` sm).
- *Members* (hosted): two-line rows, role Select as `persistentActions`; Invite ghost in the header.
- *Working rules*: as Rules.
- *Invite codes* (hosted, was Room codes): compact rows (code mono, uses, expiry), "New code" ghost.
- *Devices*: compact rows (name, last seen text-3, "Online" text-2 word when live), "Connect a device" ghost;
  keys as a second group.
- *Archive*: rows with Restore and Delete forever in the row menu; Empty "Nothing archived".
- *Export*: one row "Export workspace" with a secondary button.
Beat: `40` to `46-settings-*` (incl. `40-settings-general-light-phone` tab overflow).

**Project settings**. A page at `p/:id/settings/:tab?` (the dialog becomes a link). Same layout. Tabs: General
(name, key, description, colour as the 8 swatches of 2.4), Tools (Releases, Changelog, Product docs, Dev mode,
GitHub: 56 px rows with state and "Set up" or "Manage"; the only place not-set-up rows appear), Rules, Members
(hosted), Archive, Danger. Beat: `61-project-settings-*`, `31-project-archive-*`.

**Project overview**. Remove: the 44 px "W" tile, the "Add a description…" placeholder, the card headers, bright
status pills, "1 online" + Settings + Invite buttons, Tools and Folders sections. Restructure: header actions
"⋯" (Settings, Invite when hosted, set-up tools that are set up); hosted only, presence avatars. Body `list`,
no cards, three parts: description (13 text-2, inline-editable; when empty nothing shows and "Add description"
is in "⋯"), Open issues (ListRows, max 5, "All issues" ghost), Activity (12 text-3 lines, max 8). Each part
renders only with content; an empty new project shows Empty "No issues yet" + "New issue". Beat:
`13-project-overview-*`.

**Welcome and first run**. Remove: marketing footer, grey bezel, the equal "I have a room code" button (hosted
only, a text link "Have an invite code?"), "Sign out" when local. Restructure: chrome ground, texture, mark 32,
heading 28/600 "Name your workspace", one 36 px input, primary lg "Create workspace" (0.45 when empty).
Under it, quiet links only: "Connect to a server" (desktop, Local home), "Import a workspace export" (where the core
can take one) and, hosted only, "Have an invite code?". There is no "MCP connections" link: before a workspace exists
there is nothing for a connection to reach, and Connections is in the avatar menu once one does. `narrow`. Beat: `01-first-run-*`, `02-welcome-*`, `03-new-workspace-landing-*`.

**Terms gate**. Same frame. "Before you go on" 28/600, one text-2 line with inline links Terms of Service and
Privacy Policy, primary lg "I agree" (min 160, not full width), "Sign out" text link. The mark sits on no
tile. Hosted and remote homes only: the desktop app's own Local home is no service and never shows it. Beat:
`01-first-run-*`.

**Sign-in and join** (hosted). Same frame. Sign-in: provider buttons secondary lg, full width of the 400 column;
email input + primary. Join: "Join with a code", one mono InputOTP with 6 slots, primary. Beat:
`02-welcome-light-phone`, plus a baseline taken in wave 3.

**Connect MCP and Connections**. Remove: marketing footer; leaving the shell. Restructure: Connections
(`/connections`, `McpConnectionsPage` in `agents/ConnectMcp.tsx`) renders inside the shell at `list` width:
ListRows (client name, scopes text-3, last used, Revoke in the row menu), Empty "No connections yet" + "Connect
a client". If copying the server URL fails, show the address in a read-only field and explain how to
copy it by hand. The MCP review (`/connect/mcp`, `ConnectMcp`) and `/connect/devmode` (`devmode/ConnectDevmode.tsx`)
keep the first-run frame with a 400 px card: client name, what it may do as three compact rows, primary
Allow, ghost Deny. Beat: `47-connections-*`.

**Command menu**. As 4.5. Beat: `50-command-menu-*`, `51-command-search-*`.

**Dialogs**. All per 3.11. Invite (hosted only): "Invite people" keeps today's invite-code flow restyled: Role
Select, primary "Create invite code", then the code in 20/500 mono with Copy; agent pairing stays as its second
mode. No email field (no backend sends invites). Deleting an issue: Undo toast (3.11). New project: `md`, name,
key (from the name, editable), colour swatches; no description. Workspace menu per 4.2. Beat:
`53-workspace-menu-*`, `54-invite-dialog-*`, `60-confirm-delete-*`, `63-new-project-dialog-*`, `66-toast-*`.

**Loading, not found, error**. Per 3.13, 3.18 and 5.7 b. Beat: `64-loading-cold-*`, `65-loading-navigate-*`,
`48-not-found-*`, `49-broken-issue-link-*`.

---

## 8. Wave plan and file ownership

Integration branch `ui/overhaul` from `main`. Each agent branches from its tip and opens a PR into it. Only the
coordinator merges `ui/overhaul` into `main`, after wave 5. Every PR: `npm run lint`, `npm test`, `npm run
build`, cargo checks if `krnl/` changed, and before and after pictures from the verify skill in both themes at
1440 and 390 for every screen it touched, plus `hue-budget.mjs` output.

A file has one owner per wave. A change in someone else's file goes in the PR description; the owner or the
coordinator makes it. Paths are under `hub/src/` unless they start with `hub/` or `krnl/`.

**Compatibility shims** (kept until wave 5, so no PR breaks callers it does not own): Button `default` aliases
`primary`, `destructive` aliases `danger`, `outline` aliases `secondary`; old Avatar sizes map (3.16); the old
`Empty` stays as `LegacyEmpty`; `PageHeader` accepts `children` as `actions`; old menu and dialog width names
map to the nearest of the new three. Wave 5 deletes each shim and adds a lint rule against the old name.

### Wave 1: tokens (one agent)
Owns `index.css`, `hub/index.html`, `hub/public/theme-init.js`, `lib/theme.tsx`, the `:root` and `:root.dark`
token blocks of `hub/public/canvas/style.css`, `hub/tests/canvas-look.test.ts`,
`components/ui/{button,badge,kbd,input,textarea,select,dropdown-menu,popover,dialog,alert-dialog,sheet,tooltip,
tabs,switch,checkbox,radio-group,card,separator,sonner,table}.tsx`, `shell/Avatar.tsx`, `shell/AppToaster.tsx`,
`components/ConfirmDialog.tsx`, `components/DeleteForeverDialog.tsx`, `components/DeleteManyDialog.tsx`,
`lib/confirm.ts`, `hub/tests/contrast-tokens.test.ts`, `hub/tests/css-type-scale.test.ts`.
Delivers: section 2 values and tokens (including texture tokens, `--h-*`, `--z-*`, aliases, letter-spacing);
theme default for a device with no saved choice moves from Light to System; `atlas.texture` read in
`theme-init.js`; the button split with shims (every orange button turns ink; only `SidebarMenuBadge` keeps
orange); Avatar sizes; widths; focus; 4.6 rules; theme-color metas; the weight side-by-side (2.8).
New contrast pairs, both themes: text-3 and text-4 on sidebar, background, card, popover, raised, muted;
text-1 and text-2 on `fill-hover`, `fill-selected` and `fill-pressed` over sidebar, background and popover;
the soft status hues on raised and popover; ring 3:1; and a step test that `--accent` differs from `--popover`
by at least 1.15:1.

### Wave 2.0: contracts (coordinator, one PR, before any wave 2 agent starts)
- Typed stubs for every name in the wave 3 gate list below, with the props types of section 3, rendering
  nothing or a plain fallback, so agents code against real imports.
- Integration slots in `Shell.tsx`: `<ShortcutSheet/>`, the `?` key, the Texture item in the avatar menu.
- `mobile.css` split into owned sections (`/* == owner: 2b == */` and so on), with the face-versus-hit rule,
  the extended base selector list and the values 2a must change (sheet radius, focus inset).
- `hub/preview/gallery/`: one file per primitive and a single registration, served by `preview:design`.
- `hub/scripts/hue-budget.mjs` (hue families and orange pixels on verify screenshots; the mark's box is read
  from `[data-krnl-mark]`), and `hub/tests/e2e/motion.spec.ts`.
- Lint rules of wave 5 enabled for an allow-list of migrated folders (empty at first), so drift is caught
  from day one.

### Wave 2: shell and primitives (two steps)
Step 2-i, in parallel:

| Agent | Owns |
|---|---|
| 2b ListRow | `components/ui/list-row.tsx`, `components/ui/context-menu.tsx`, `components/StatusGlyph.tsx`, `components/SelectionBar.tsx`, `components/ItemsBar.tsx`, `components/selection-bar.css`, its `mobile.css` section |
| 2d Hint | `components/Hint.tsx`, `components/ui/kbd.tsx` changes after wave 1, codemod in `hub/scripts/` (run per area in wave 3) |
| 2f Command | `shell/CommandMenu.tsx`, `components/ui/command.tsx`, `lib/shortcuts.ts`, `lib/keys.ts` (sequences, list keys) and `hub/tests/keys.test.ts`, `shell/ShortcutSheet.tsx` |
| 2g Texture | `components/texture/*` (TextureField, ridge.ts, grain, AgentGlyph, ColdStart), `lib/texture.ts` |

Step 2-ii, after 2-i merges, in parallel:

| Agent | Owns |
|---|---|
| 2a Shell | `shell/Shell.tsx` (all integration), `shell/PageHeader.tsx` (+ PageBody, PageSection, LegacyEmpty), `components/ui/sidebar.tsx`, `components/ui/breadcrumb.tsx`, `shell/projectPages.ts`, `shell/locality.ts`, `shell/NotFound.tsx`, `shell/PanelBoundary.tsx`, `shell/Loading.tsx`, `shell/ProjectsEmpty.tsx`, `shell/ProjectMark.tsx`, `shell/projectColour.ts`, `shell/Logo.tsx`, `homes/HomeSwitcher.tsx`, `homes/HomesRoot.tsx`, `folders/SidebarFolders.tsx`, `lib/ids.ts`, `components/ErrorBoundary.tsx`, its `mobile.css` section, `krnl/crates/krnl-desktop/src/main.rs` and a new `window_drag.rs` |
| 2c States | `components/ui/skeleton.tsx`, `shell/QueryState.tsx`, `components/ui/empty.tsx`, its `mobile.css` section |
| 2e Controls | `components/ui/segmented.tsx`, `components/ui/filter-chip.tsx`, `components/ui/toolbar.tsx` (FilterButton on 2f's `command.tsx`, DisplayButton), `components/OptionSelect.tsx`, `components/DateField.tsx`, its `mobile.css` section |

### Before a screen agent starts (gate for wave 3)
- Waves 1, 2.0 and 2 are merged; lint, tests and build pass on `ui/overhaul`.
- Exported and documented with the section 3 props: `PageHeader`, `PageBody`, `PageSection`, `ListRow`, `List`,
  `ListGroup`, `ContextMenu`, `SelectionBar`, `QueryState`, `Skeleton`, `ListSkeleton`, `PageSkeleton`, `Empty`,
  `Hint`, `Kbd`, `SegmentedControl`, `FilterChip`, `FilterButton`, `DisplayButton`, `NotFound`, `useLocality`,
  `markColour`, `looksLikeId`, `lib/shortcuts.ts`, `TextureField`, `AgentGlyph`.
- The screen's baselines exist in `../screens/` (or the agent takes them first on `ui/overhaul`).
- The agent has read sections 1 to 6 and its block in section 7.

### Wave 3: screens (ten agents) and wave 4: databases (alongside)
Routes: the coordinator owns `app/App.tsx` and the route table in `pages/Project.tsx` during waves 3 and 4;
agents ask for routes in their PR (project settings page, Connections in the shell, phone settings pages,
rules inside settings, catch-alls). Each wave 3 PR adds its folders to the lint allow-list.

| Agent | Owns |
|---|---|
| S1 Inbox | `inbox/*` |
| S2 Issues | `issues/*` (incl. `IssueBulkBar.tsx`) |
| S3 Knowledge | `docs/*` except `databaseBlock.tsx`, `knowledge/*`, `folders/*` except `SidebarFolders.tsx`, `docs/editor.css`, new `docs/blocknote.css` (BlockNote overrides moved out of `index.css`) |
| S4 Chat | `chat/*`, `components/intelligent-ui/*` |
| S5 Boards | `boards/*`, `hub/public/canvas/*` except wave 1's token blocks |
| S6 Agents | `agents/*` (incl. `ConnectMcp.tsx`, `ConnectDevice.tsx`), `devmode/*` except `devmode/embed/` |
| S7 History | `history/*` |
| S8 Releases | `releases/*`, `productDocs/*`, `github/*` |
| S9 Settings and project | `pages/Settings*.tsx`, `pages/SettingsSection.tsx`, `pages/Project.tsx` (overview body), `pages/ProjectArchive.tsx`, `rules/*`, `shell/ProjectSettingsDialog.tsx` (to page), `shell/InviteDialog.tsx`, `shell/NewProjectDialog.tsx`, `shell/PermsEditor.tsx`, `export/*` |
| S10 Signed out and first run | `pages/Welcome.tsx`, `pages/TermsGate.tsx`, `pages/SignIn.tsx`, `pages/Join.tsx`, `pages/AccountClosing.tsx`, `pages/Legal.tsx`, `shell/AuthFrame.tsx`, `shell/LegalLinks.tsx`, `homes/AddHomeDialog.tsx`, `homes/ManageHomesDialog.tsx`, `hub/desktop/authkit.tsx` |
| W4 Databases | `databases/*`, `docs/databaseBlock.tsx`. Target: `databases/*.css` under 900 lines, geometry from `--h-*` and `--radius-*`, no raw `<button>` or `<input>`, `presentation.ts` option hexes as tokens with dark values |

Out of scope: `pages/Landing.tsx` and `pages/landing/*`.

### Wave 5: enforce everywhere (one agent)
Owns `hub/eslint/atlas.js`, `hub/eslint.config.js`, `hub/tests/lint-rules.test.ts`,
`hub/tests/css-type-scale.test.ts`, the "Rules and what enforces them" table in `hub/AGENTS.md`. Turns the
wave 2.0 rules on for every folder, removes the shims, and adds: no `title=` on interactive elements; no raw
`<button>` or `<input>` outside `components/`; no `transition-all`; no `tracking-[`, `rounded-[`, `h-[`, `w-[`
with px; no `font-bold`/`font-extrabold`; no "Loading…"/"Opening…" in JSX; `variant="attention"` only in an
allow-list; no `bg-primary-fill` outside `button.tsx` and `sidebar.tsx`; no `rounded-sm`; no old Button,
Avatar or Empty names; CSS test extended to `font-weight` and `border-radius` (2.6), including
`public/canvas/*.css` with its named exemptions. `eslint-suppressions.json` stays empty.

---

## 9. Acceptance checklist

Against after-pictures (1440 light and dark, 1024, 390) and the code on `ui/overhaul`. Every answer is yes.

**Tokens and colour**
1. Dark chrome samples `#0b0b0a`, dark panel `#141413`; light chrome `#f3f3f1`, panel `#ffffff`.
2. `contrast-tokens.test.ts` has the wave 1 pairs (text-3, text-4 on six grounds; text-1, text-2 on three fills
   over three grounds; `--accent` step) in both themes, and passes.
3. `hue-budget.mjs` reports zero orange pixels outside the mark and user content on every screen seeded with
   nothing waiting.
4. On the Inbox with three waiting items, exactly one attention button is visible (on the current row) and
   three gutter dots.
5. `hue-budget.mjs` reports at most three hue families on every screen at 1440.
6. Grep finds no `dark:bg-white`, `hover:bg-muted/`, `font-bold`, `font-extrabold`, or weights 650 or 700 in CSS.
7. Every `border-radius` is 0, 4, 6, 8, 12, full or 50% (canvas exemptions named in the test).
8. Every element height measured in devtools on desktop is in the 2.7 list, and every interactive hit area
   below 768 px is at least 44 x 44.
9. Icons render at stroke 1.75 and sizes 12, 14, 16 or 20.
10. Tabbing through the issues page shows only the 2 px `--ring` outline.
11. No project mark in the seed data is orange or red (`markColour` test passes).

**Shell**
12. On a Mac desktop build, the traffic lights centre on y = 30 in the title row; in full screen the row has no
    empty reservation.
13. Dragging empty title row or header space moves the window; double-click zooms; buttons do not drag.
14. Linux, browser and full screen show no empty reservation; Linux and browser show the mark.
15. A project in the sidebar is one row with no sub-links; its page header shows the tabs Overview, Issues, Chat,
    Knowledge and Boards, and Apps on a backend with App Pages, as far as the person may see them (decisions 15
    and 16).
16. No working screen links to a "not set up" page; Releases and Changelog have different icons.
17. In a local workspace the words Invite, Members, room, guest and Sign out appear nowhere, and Devices >
    Connect a device pairs an agent.
18. On os.krnl.studio Invite, Members and Sign out still work, with no new legacy function.
19. `/w/<ws>/nowhere` shows Not found with a way back.
20. A malformed and an unknown issue id both show "This issue does not exist or was deleted" on krnl and on
    legacy, never "Server Error".
21. The header is 44 px on desktop and 52 px below the safe area on a phone. The phone's 44 px project tab
    row clears the keyboard (4.2). Only an issue, doc, database or release repeats its trail title in a body H1.
22. Text selection is grey, the cursor over buttons and rows is the arrow, scrolling past the end does not
    bounce, and resizing the desktop window shows no white.

**Components**
23. Issue, doc, folder and release rows are 36 px; inbox and run rows 52; no list has row dividers.
24. Row hover is `--fill-hover` and selection `--fill-selected`, and metadata on a hovered row is text-2
    (inspect three screens).
25. The project issues header has at most four controls and never wraps at 1024 or 380 px.
26. Two filters show two FilterChips in the sticky header with "Clear"; clearing removes the row.
27. Right click and the phone "⋯" on an issue row open the same menu.
28. Every icon-only button has a Hint; shortcuts show as Kbd in Hints, menus and the palette.
29. With every call held for 4 s, every screen shows its header at once and a skeleton in its final layout;
    no "Loading…" text.
30. Empty states are one line plus at most one action; filters and view controls stay visible.
31. Dialogs are 400, 520 or 640 wide; a Select opened in a dialog renders above it.
32. Deleting one issue shows an Undo toast and no dialog; Undo restores it.
33. Settings fields save without a Save button and show "Saved".

**Command menu**
34. ⌘K opens a 640 px menu with an unclipped placeholder and no close "x".
35. With an empty query it lists Actions (New issue first) and Go to, with Kbd and a footer of key hints.
36. `?` outside a field opens the shortcut sheet; its rows match `lib/shortcuts.ts`; G then I goes to Inbox.

**Texture and cells**
37. With Dither on, the texture is visible only on the Inbox band, first-run screens, full-panel empties and
    cold start.
38. A lit cell samples within ΔE 2 of `#242422` on the dark panel and `#eeedec` on white.
39. At devicePixelRatio 1.25 every lit cell in a zoomed screenshot is the same size.
40. With reduced motion, or the window hidden or blurred, two pictures 2 s apart match.
41. A redraw takes under 4 ms at 1440 x 900 in the performance panel; Grain has no frame loop; None removes the
    canvas.
42. `ridge.test.ts` passes (ridge clustering, no 4 or 8 cell period, masked cells empty).
43. A running agent shows the cell glyph on its issue row; a picture 1 s later differs only inside that 14 px box.
44. The setting survives a reload and syncs to a second desktop window; the key is `atlas.texture`.

**Copy and screens**
45. For every section 7 screen the coordinator compares before and after at 1440 in both themes and each of
    three counts goes down or stays at zero: controls in the header, words above the fold outside records,
    orange pixels with nothing waiting.
46. No working screen shows a paragraph under a section heading; setting descriptions are one line.
47. "what changed?", "what's true?", "room code", "Server Error" and "nothing is kept on our servers" appear
    nowhere; Chat shows "# general" once; History shows no shell commands.
48. No horizontal scroll at 380 or 390 px; inputs are 16 px there.
49. No copy or spec text in the diff contains an em dash.
50. `npm run lint`, `npm test` and `npm run build` pass on `ui/overhaul`; `eslint-suppressions.json` is empty;
    `atlas.theme` and every other storage key keep their names.

---

## 10. Decisions after review

1. **Character.** The design review was right that the first draft was a well-built Linear clone. Rather than
   loosen the texture fence (the owner's decision), the cells come into working screens as a glyph and a gutter
   (5.7). The texture itself stays where the owner put it.
2. **Threshold.** The 4 x 4 matrix was a transposed Bayer matrix. It is gone; the line screen on the ridge field
   is ours and is tested for it.
3. **Text-3 contrast.** The engineering review offered darker values or a rule. Darker values that pass on
   every fill collapse text-3 into text-2 (dark text-3 would need `#9a9a94` next to text-2 `#a3a39e`). So the
   values move moderately (light `#6b6b65`, dark `#8e8e88`) and the lift rule (2.2) handles fills, enforced by
   the primitives and proven by text-2 pairs on fills.
4. **Text-4.** Engineering's `#868680` over design's `#8a8a84`: it clears 3:1 on light chrome with margin
   (3.29). Light chrome stays `#f3f3f1` (= `--ink-50`), which keeps today's variable link.
5. **Heights.** Both reviews flagged 40 and 48. They are in the grid with named uses, and 56 is added for
   settings rows rather than shrinking the description's line height.
6. **Project colours.** `markColour` maps stored values for display without a migration.
7. **Invite.** Design-wise one email field is nicer, but no backend sends email invites. The invite-code flow
   is kept and restyled.
8. **Undo over confirm.** Design asked for Undo on single deletes; this only applies where a restore path
   already exists, so no backend work is needed. Records without one keep the `sm` confirm.
9. **Texture motion.** Engineering wanted a lower frame rate, design a whole-cell drift. Both are met: the field
   moves one cell per 1.6 s step and redraws only on a step, so the frame cap is a ceiling, not a target.
10. **Filter.** A Popover with cmdk, not a Menu, because Base UI's Menu fights a text field.
11. **Wave order.** A contracts PR (2.0) and two steps in wave 2 remove the hidden dependencies; lint rules start
    in 2.0 on an allow-list; databases run alongside screens.
12. **Inbox greeting.** Kept as the named exception to 4.4. Revised by decision 14: 144 px while there is work,
    with the day in an 11/500 mono label (text-3, never orange) over the greeting as a 20/600
    title; 200 px as the empty state, adding "Nothing needs you".
13. **Weights in dark.** Not decided from words: wave 1 renders both and the coordinator picks from the picture.
14. **Dither signature (8 Dec 2026).** From the design options, the owner picked look B: the print becomes the brand
    signature. It is amber in three places (the Inbox band, full-panel empties and the sidebar's foot, 2.4 and
    5.2), a little stronger than before, and the Inbox greeting grows a mono date line (12). Orange keeps its
    meaning everywhere else: the print is ink, never a fill, text or control. The darker canvas in the option's
    picture is not part of this change; the panel and chrome grounds stay as in 2.1.
15. **Project tabs (8 Dec 2026).** The owner picked sidebar option A: a project's Issues, Chat, Knowledge and Boards
    leave the sidebar and become tabs in the project's page header (4.2), so the sidebar holds five workspace
    links and one row per project. History moves into the Agents header. Local workspaces swap Members for a
    Sharing tab that points to KRNL Cloud (4.2, option B of the single-user choice).
16. **App Pages as a tab (8 Dec 2026).** The owner agreed that App Pages go in as a project tab, Apps, after Boards,
    not as a sidebar link. The tab lists the project's App Pages, pinned first, and each opens on its own route
    with the trail Project, Apps, page. App Pages that belong to no project are listed at the top of the
    workspace's Knowledge, since they have no tab.
