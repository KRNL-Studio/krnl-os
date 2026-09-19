# Atlas

An infinite canvas for building a subject up in one place, then walking through it on camera.

Status: built and installed. `/Applications/Atlas.app`, library at `~/Atlas`.
Supersedes Vantage (rohit3a/rohit_brain PR #239), which is retired.

---

## 1. What this is for

Rohit records faceless explainer videos. The tools that exist force a choice between
something pleasant to build in and something good to watch. Canva makes presentations that
look dated and are not fun to author. Miro and Freeform are whiteboards with no camera.
Prezi had a camera and moved it on its own.

Atlas has to be good on both sides of the screen at once:

1. **For the author.** A single place to build up an entire subject: notes, screenshots,
   diagrams, links, half-formed thoughts. Calm and fast enough that it does not interrupt
   thinking. Notability's write-anywhere feel, Notion's structure, a mood board's freedom.
2. **For the viewer.** When the screen is recorded, the way the subject is broken down and
   moved through is itself attractive. Someone watching should feel this is a genuinely
   novel way to be shown an idea, and should understand it better than a slide deck would
   have let them.

The second point is the harder one and the reason the project exists.

**Present mode is not the product.** Three uses matter equally and none may be sacrificed
for another:

- **Brainstorming**, with no intention of recording anything. Must feel good on its own.
- **Recording without Present**, panning and zooming by hand while talking. Must look good
  under a manual camera, not only under an authored one.
- **Recording with Present**, walking an authored sequence.

This has a direct architectural consequence, recorded here because an early tuning pass got
it wrong: performance and visual fidelity targets apply to free manual navigation, not just
to authored glides. Any quality degradation used to buy frame rate must be invisible in all
three, not merely in Present. See `design/perf/RESULTS.md`.

### Non-goals

- **No recording.** Atlas does not capture video. Rohit records the screen with his own
  tools. Atlas's only job is to look extraordinary while that happens.
- **No handwriting or ink.** No pen, no stylus, no freehand strokes.
- **Not a browser.** A URL becomes a static link-preview card, fetched once. Local HTML
  widgets render live; arbitrary live websites do not.
- ~~No collaboration, no accounts, no server.~~ Reversed in `docs/WORKSPACE.md`: share links and a synced workspace log, still no accounts.
- **No mobile, no iPad.** macOS only.

---

## 2. Why v1 failed, as design constraints

Vantage was audited in full before this spec was written. It was not badly written code.
It failed for six structural reasons, and every one of them becomes a constraint here.

**2.1 Four competing identity systems.** A card's identity lived simultaneously in
`NodeKind`, `NodeStyle.type`, `CardPreset`, and `blocks[]`. Each feature had to be threaded
through all four, and they disagreed. This is the direct cause of "it kept adding new things
and breaking old things": an agent-made image card was offered font-size controls, and
touching the preset dropdown silently destroyed a `quote` card.

> **Constraint.** One object. A card is chrome plus an ordered list of components, plus
> optionally other cards. No kinds, no presets-as-identity, no type discrimination anywhere
> in the model.

**2.2 Two layout engines that disagreed.** The MCP server estimated text height in
JavaScript (`width / (fontSize * 0.53)` characters per line); the app measured with TextKit.
They never agreed. The app was then forbidden from correcting downward, so every
over-estimate was permanent. Result: a card reading `"Short."` was 100pt tall.

> **Constraint.** Exactly one layout engine, in the app. The agent never computes geometry.
> Boards can be written without geometry at all and laid out on load.

**2.3 Collision resolution called from 3 of 12 mutation sites.** Growing a card's font did
not push its neighbours. On a real board this drew the title straight through a body card.

> **Constraint.** All mutation flows through one applier. Geometry invariants are enforced
> there, once, and asserted in tests.

**2.4 O(n) work with full text layout per node, per frame.** `rebuild()` ran on every
`mouseDragged` and re-measured every card. Measured at 148ms per frame with 200 cards,
about 7fps.

> **Constraint.** Camera and drag must touch a bounded amount of work regardless of board
> size. Measurement is cached and invalidated by content, never by camera state.

**2.5 Snapshot undo that destroyed agent work.** The undo stack was not cleared when the
file changed underneath. Agent adds cards, user presses Cmd-Z, the pre-agent board is
restored and immediately saved. Separately, every click on a card pushed a snapshot, so the
stack filled with no-ops and undo appeared broken.

> **Constraint.** Undo is operation-based, not snapshot-based, and shares one history with
> external writes.

**2.6 Imperative control construction.** The inspector was a 130-line function that tore
down and rebuilt every view on selection change, with state smuggled through integer tags
and handlers hanging off a 2,216-line class. Adding one control meant editing the function
that draws all the others.

> **Constraint.** Controls are declared as data. A new control is a new descriptor and
> cannot touch the code of an existing one.

---

## 3. Stack

**A web canvas inside a native macOS shell.** The same architecture as Obsidian, Notion,
Figma and Linear: a real `.app` bundle with native menus, Dock icon, Spotlight indexing and
`.atlas` file association, whose content area is rendered by a browser engine.

This is a deliberate reversal of v1's hand-rolled AppKit and Core Animation. The reasons:

| Requirement | Native AppKit | Web canvas |
|---|---|---|
| Accordions, columns, nesting, auto-size-to-content | Hand-built layout engine, which is exactly what drifted in v1 | The platform's engine, one source of truth |
| Rich text editing | `NSTextView` floated over a zoomed canvas, v1's largest bug source | ProseMirror, a solved problem |
| Swappable themes, tokens in one place | Invent a token system and an interpreter | CSS custom properties |
| Local HTML widgets | `WKWebView` inside a scaled layer tree | Native |
| Iteration speed on controls | Build, launch, navigate to state | Instant |
| Verifiability | Blind offscreen PNGs | Live DOM, console, computed styles, real clicks |

The last two rows are the decisive ones. v1's failures were iteration and verification
failures, not rendering failures.

**Engine target: WebKit.** Both candidate shells (Tauri, or a small Swift + `WKWebView`
wrapper) use the system WebKit, so all development and verification runs against WebKit,
never Chrome-only. This prevents the "worked in the browser, broken in the shipped app"
class of bug.

**The shell decision is deliberately deferred.** Tauri versus Swift + `WKWebView` does not
touch a line of application code. It is a one-day, reversible choice made once the app
exists.

**No framework lock-in in the core.** The canvas, model and layout are plain TypeScript with
no framework dependency, so the renderer can be swapped (DOM to WebGL) if the perf gate ever
demands it without rewriting the model.

### 3.1 The performance gate

Before any feature work: **5,000 cards, 60fps sustained pan, zoom and drag, measured in
WebKit on this machine.** If that fails, the stack decision is revisited before anything
else is built. Two days at risk, not a rebuild.

---

## 4. The model

Everything on the canvas is a card. There is no other object.

A heading is a card whose only component is a heading with its chrome switched off. A bare
image is a card whose only component is an image. A group or frame is a card that contains
other cards. This is the single most important decision in the document, and it exists
because four overlapping identity systems is what broke v1.

```
Board
  id, name, revision
  cards      : Card[]        // top level; nesting lives on the card
  arrows     : Arrow[]
  sequences  : Sequence[]
  theme      : ThemeRef

Card
  id
  origin     : { x, y }
  size       : { width: Sizing, height: Sizing }
  chrome     : Chrome
  components : Component[]   // the card's own content
  children   : Card[]        // nested cards; a "frame" is just a card with children
  arrange    : Arrange       // how components and children lay out

Sizing  = { mode: "hug" | "fixed", value?: number }
Arrange = { kind: "stack", gap: Token }
        | { kind: "columns", weights: number[], gap: Token }
        | { kind: "free" }              // children positioned absolutely, for frames

Chrome
  background : boolean       // fill on or off
  border     : boolean       // border on or off
  fill       : Token         // palette reference, never a literal colour
  radius     : Token
  shadow     : Token
  padding    : Token

Component
  id
  kind : "text" | "heading" | "bullets" | "quote" | "code"
       | "image" | "video" | "widget" | "link" | "divider" | "accordion"
  ...kind-specific payload
  reveal? : RevealGroup      // which beat step makes this appear

Arrow
  id
  from  : Anchor
  to    : Anchor
  label?: string
  style : Token
Anchor = { cardId, componentId?, side?: "auto"|"top"|"right"|"bottom"|"left" }
```

Notes on specific decisions:

- **`hug` is the default for both axes.** A card is exactly as big as its content. Dragging
  a corner sets that axis to `fixed`. Height stays `hug` even after a width drag, which is
  the "still pretty smart" behaviour. If a user forces a fixed height smaller than the
  content, the card is never silently clipped: it shows a fade and a one-click "fit".
- **Chrome is per-card and orthogonal to content.** Any card can be a filled bordered box, a
  fill with no border, or naked text on the canvas. No card type governs this.
- **Nesting is unbounded** and children participate in the parent's `arrange`. A frame is a
  card with `arrange: free` and chrome switched on, so it gets a background, a title
  component and a border with no new concepts.
- **Arrows attach to a card or to a specific component inside it.** Anchors resolve at draw
  time, so moving or resizing anything reroutes correctly, and deleting a component
  gracefully degrades the anchor to the parent card rather than orphaning the arrow.
- **No literal colours or sizes anywhere in the model.** Only theme tokens.

---

## 5. Operations, undo and revisions

There is exactly one way to mutate a board: apply an `Op`. Controls emit ops. The agent
emits ops. Undo applies inverse ops. Nothing else writes to the model.

```
Op =
  | CreateCard   { id, parentId?, index, origin, card }
  | DeleteCard   { id }
  | MoveCard     { id, origin }
  | ResizeCard   { id, size }
  | ReparentCard { id, parentId?, index }
  | SetChrome    { id, patch }
  | SetArrange   { id, arrange }
  | AddComponent { cardId, index, component }
  | RemoveComponent { cardId, componentId }
  | MoveComponent   { cardId, componentId, toCardId, toIndex }
  | PatchComponent  { cardId, componentId, patch }
  | CreateArrow  { id, from, to } | DeleteArrow { id } | SetArrowAnchor { id, end, anchor }
  | SetSequence  { id, sequence } | DeleteSequence { id }
  | SetTheme     { theme }
```

Every op has a computable inverse, so undo needs no snapshots. Applying an op:

1. validates it against the current model,
2. mutates,
3. re-measures only what the op could have affected,
4. **enforces geometry invariants once, here** (no overlaps, no clipped content, arrows
   resolve, beats reference live objects),
5. appends to `ops.jsonl` with an incremented `revision`.

This single applier is what makes 2.3 structurally impossible: there is no mutation path
that skips collision resolution, because there is no other mutation path.

**Undo grouping.** Ops carry a `txn` id. A text edit session, a drag, a multi-select
restyle each form one transaction and undo as one step. A click that selects but changes
nothing produces no op, which fixes v1's stack-full-of-no-ops bug.

**External writes.** The app watches `ops.jsonl`. When an agent appends, the app replays the
new ops onto its model rather than reloading the file. Undo history stays valid because it
is a list of operations, not a snapshot of a world that no longer exists. This is the direct
fix for v1's "Cmd-Z deletes the agent's work".

---

## 6. Layout and sizing

One engine. It runs in the app, and the agent reaches it through the app rather than
reimplementing it.

**Intrinsic sizing.** A card's content height is whatever the browser lays out at the
card's content width. Because the browser does this, there is no second estimator to drift
out of sync, and 2.2 cannot recur.

**Overlap resolution.** After any geometry-changing op, cards are separated along the axis
of least overlap, seeded from the changed card, iterating to a fixed point. Nested children
resolve within their parent's coordinate space. This is asserted after every op in tests.

**Board auto-layout**, used when an agent creates a board or when the user asks to tidy a
region:

- Build the arrow graph, assign each card a longest-path depth.
- Pack depth-columns into a shape that tends toward **16:9 overall**, wrapping to a new row
  rather than growing rightward forever.
- Titles and orphans are placed relative to the cluster they belong to, not stacked at the
  origin.

v1 grew only rightward, one column per depth, which turned nine cards into a 3,160pt ribbon
that opened at 35% zoom. The output shape is the thing being optimised, because the output
is a 16:9 recording.

---

## 7. Rendering and performance

- One `#viewport` element carries the camera as a single `transform: translate() scale()`
  with `transform-origin: 0 0`. Cards are absolutely positioned in board coordinates and
  never move during a camera change. Camera cost is constant.
- **Virtualisation.** A uniform spatial hash (1,000pt cells) indexes cards. On camera change
  the visible cells plus a margin are queried and card elements are mounted or unmounted
  from a recycled pool. Off-screen cards cost nothing.
- **Measurement cache** keyed by (content hash, resolved width). A `ResizeObserver` updates
  intrinsic sizes when content genuinely changes. Camera changes never invalidate it.
- **Crispness.** During a gesture the viewport is promoted with `will-change: transform` and
  rasterised once, which is fast but soft at high zoom. On gesture end the promotion is
  dropped and the browser re-rasterises text at the final scale. Same trick v1 used with its
  zoom buckets, and the reason text stays sharp in a recording.
- **Budgets, enforced as tests.** Pan/zoom/drag frame under 16ms at 5,000 cards. Board open
  under 500ms at 1,000 cards. A regression fails the build.

---

## 8. Controls

Controls are the thing that broke repeatedly in v1, so they get an architecture rather than
a file.

**Controls are declared as data.** A registry holds descriptors:

```
ControlDescriptor
  id
  surface  : ("inspector" | "card" | "palette")[]
  group    : string
  kind     : toggle | segmented | select | stepper | swatch | button | list
  label, icon
  visible  : (Selection) => boolean
  value    : (Selection) => Value
  apply    : (Selection, Value) => Op[]
```

One renderer draws whatever the registry yields for the current selection. Three surfaces
consume the same registry:

1. **In-card controls.** Contextual affordances on the object itself: a `+` between
   components to insert, a drag handle per component, a small menu per component. Editing
   what is in a card happens on the card.
2. **The inspector.** Everything about the selected card as a whole: chrome, fill, arrange,
   sizing, arrows, beat membership.
3. **A command palette.** Every descriptor is reachable by name, which also makes the whole
   control surface testable without hit-testing pixels.

Consequences that matter:

- Adding a control is adding a descriptor. It cannot break another control, because it does
  not touch another control's code.
- Every control emits ops, the same ops the agent emits. **A control cannot do anything the
  agent cannot, and vice versa.** This is where lossless round-tripping comes from, rather
  than being a thing to remember to maintain.
- Control state is derived from the selection every render. There is no `tag`-smuggled state
  to fall out of sync, which is what produced v1's stale inspector.

The **layout and interaction design** of these three surfaces is deliberately not specified
here. It is being decided from three working demos (`design/demos/`), judged by use.

---

## 9. Sequences: beats, forks and Present

A **beat** frames a set of targets and optionally reveals content. Targets are cards or
components, not coordinates, so moving or rewriting anything reframes correctly.

```
Sequence { id, name, mode: "derived" | "authored", steps: Step[] }

Step =
  | Focus { targets: Ref[], reveal: RevealRef[] }
  | Fork  { at: Ref, branches: Branch[] }

Branch { label, steps: Step[] }
Ref    = { cardId, componentId? }
```

**Derived sequences.** With no authored sequence, the order comes from the arrow graph, and
from reading order where there are no arrows. Unlike v1, a title with no incoming arrows is
recognised as an opening card rather than being sorted to the end.

**Forks.** Where the graph branches, a `Fork` step is generated automatically:

1. The camera **pulls back** to frame the fork point together with all of its branches, so
   the viewer sees the shape of the choice before it is taken.
2. Each branch is walked in turn.
3. Between branches the camera **returns to the fork frame**, which is what makes going back
   legible rather than looking like a jump cut.

That pull-back and return is the rhythm Prezi got famous for and did badly. Here it is
generated from the graph rather than authored by hand.

**Live branch choice.** A `Fork` can also pause and offer its branches by label. Press 1..n
or click to take one. The same board therefore records as several different videos, and a
question mid-recording can be followed naturally.

**Reveal.** A step can reveal specific components, so bullets appear one at a time and
accordions open on cue, driven by the same arrow key that moves the camera. Components stay
genuinely interactive, so anything can also be opened by hand at any time and the sequence
picks back up from where the board actually is.

**Present mode emphasis**, all three requested:

- Everything not in the current beat **dims back** toward the canvas colour. This also fixes
  v1's habit of slicing a neighbouring card in half at the frame edge: neighbours fade
  instead of being cropped.
- The focused card **lifts**: deeper shadow, a small scale.
- New content **animates in** rather than appearing. Cards rise and settle; bullets stagger.

**The camera never traps you.** Pan or zoom at any moment and the glide cancels. Press the
arrow key again and it picks you back up. Chrome hides completely for recording.

---

## 10. Widgets, media and links

- **Local HTML widgets.** A card component pointing at `widgets/<id>/index.html` inside the
  package. Rendered in a sandboxed iframe with no network access, so a widget cannot phone
  out and cannot break mid-take. Live and interactive; charts and animated diagrams work.
- **Live web URLs are not embedded.** A pasted URL becomes a **link preview card**: title,
  description, image and favicon fetched once at add time and stored in the package.
  Deterministic, offline, and no cookie banners on camera.
- **Images and video** are imported into the package, named by content hash so duplicates
  deduplicate. Video rests as a poster frame and only instantiates a decoder when playing,
  with a small cap on live decoders. This part of v1 was correct and is kept.

---

## 11. Theme system

All design decisions live in one place and nowhere else. **Colour and typography
are one system**, not two: a theme defines both, and typography is addressed by
role rather than set per card.

### 11.1 Typography by role

A theme sets type for each role — title, headline, body text, bullet list, toggle
heading, quote, code. A board may override any role. A component stores **only
what it personally overrides**, so resolution is:

```
component override  →  board role override  →  theme role default
```

This is what makes "headings are handwritten" a single decision instead of a
property repeated on every card, and it is why changing a theme restyles work that
already exists rather than only affecting new cards. Components created before
this existed had the old defaults baked in; those exact values are shed on load,
because they were defaults rather than decisions.

Four fonts, one per job: serif, sans, handwritten, mono. Constraint is the
feature — a board cannot become a font sampler.

### 11.2 A theme is a file

Themes are JSON under `~/Atlas/.atlas/themes/`, one file each, seeded on first run
and never overwritten afterwards: an edited theme belongs to the user and a deleted
one stays deleted. Duplicating a file is how you try an idea; deleting it is how you
throw it away.

A theme carries more than colour, because colour is not what makes a canvas look
designed:

| | |
|---|---|
| `colors` | palette, including the card fills |
| `shape` | radius, border weight, card padding, the gap reflow preserves |
| `surface` | dots, graph, ruled or nothing |
| `grain` | paper noise, which survives video compression where shadows do not |
| `jitter` | degrees of tilt, so notes read as hand-placed |
| `shadow` | none, soft or hard |
| `arrows` | straight, smooth or sketch, and stroke weight |
| `motion` | durations and easing, so a theme has a tempo |
| `type` | the typography roles above |

**Brutalist is the default.** Not taste: YouTube's encoder mushes hairlines and
soft shadows, and a moving camera makes them shimmer. Heavy strokes, flat fills and
high contrast survive the medium the work is actually made for.

### 11.3 The rest

- A theme is a token document: palette, spacing scale, radii, shadows, borders, grid,
  motion curves and durations, plus the typography roles above.
- Tokens compile to CSS custom properties. Switching a theme is swapping one file, live, with
  no rebuild.
- **Nothing outside the token layer may name a literal colour, size, radius or duration.**
  Enforced by a lint rule in CI, because this is the sort of thing that erodes silently.
- Themes are selectable globally and overridable per board.

The visual language itself is **not decided in this document.** Multiple directions are
being built as working demos and chosen by use, then expressed as a theme.

---

## 12. Agent API

An MCP server, thin by design. It never computes geometry and never writes `board.json`
directly; it appends ops through the same applier the UI uses.

| Tool | Purpose |
|---|---|
| `atlas_list_boards` | Every board, card count, last modified |
| `atlas_read_board` | Full structured board plus its `revision` |
| `atlas_changes_since` | Ops applied since a given revision, so the agent sees what Rohit changed by hand |
| `atlas_apply` | Apply ops against a base revision; conflicts are reported, not silently overwritten |
| `atlas_create_board` | Convenience wrapper: cards and links in, composed board out |
| `atlas_layout` | Re-run auto-layout over the board or a region |
| `atlas_open_board` | Open in the app |

`atlas_changes_since` is what makes "tidy up the bit I just changed" work: the agent diffs
against the last revision it saw and knows exactly which cards are new or moved.

Because tools emit the same ops as the controls, anything the agent expresses can be edited
in the UI and read back identically. That property is covered by a round-trip test rather
than by discipline.

---

## 13. Storage and the library

The single rule: **files are the truth, anything fast is derived and disposable.**
Delete every derived artefact and nothing is lost. This is the only shape where the
app, Finder, backup, git and an agent can all work on the same data without a
server arbitrating between them.

### 13.1 Layout

```
~/Atlas/                                  the library, its own top-level folder
  Research/                               folders, nested to any depth
    Retrieval pipeline.atlas/
      board.json                          materialised current state
      history.jsonl                       append-only operation log
      media/<sha256>.png                  content-addressed, duplicates cost nothing
      widgets/<id>/index.html             local HTML widgets
      links/<sha1>.json                   cached link previews
      preview.png                         library thumbnail
  Videos/
    Why agents forget.atlas/
  .atlas/
    index.sqlite                          derived: search, recents, backlinks
    settings.json                         theme, preferences, window state
    trash/                                deleted boards, recoverable
```

A board is a folder. It can be moved in Finder, zipped, committed, or handed to
someone. Nothing about it requires Atlas to be running.

### 13.2 Identity

`board.json` carries a stable `id` (UUID) assigned at creation. **Links reference
that id, never a path**, so renaming a board or dragging it into another folder
never breaks anything pointing at it. The index maps id to current path; if the
index is missing it is rebuilt by walking the library.

### 13.3 History

`history.jsonl` is append-only, one operation per line, with a timestamp, the
operation, its inverse, and the actor (`user` or an agent name).

```jsonl
{"t":1765270440123,"by":"user","op":{"type":"patchComponent",...},"inv":{...},"label":"Edit text"}
```

- **Durable.** History survives quitting. The current in-memory approach loses it,
  which is a defect against the requirement, not a simplification.
- **Replayable.** Any prior state is reachable by applying inverses back down the
  log. The version list in the sidebar is a view of this file.
- **The agent's diff.** `changes_since(revision)` is a slice of this log. This is
  what makes "tidy up the bit I just changed" possible.
- **Compaction.** When the log passes 5,000 entries, everything older than the last
  200 is folded into a `snapshot` line holding the full board at that point. The log
  stays bounded, and history before the snapshot collapses to "restore to here"
  rather than per-operation. Compaction never runs while the app is mid-edit.

`board.json` is a materialised cache of replaying the log. If the two ever
disagree, the log wins and `board.json` is rewritten from it.

### 13.4 Concurrency with agents

The app watches `history.jsonl`. When an agent appends operations, the app applies
only the new lines to its in-memory board rather than reloading the file. Undo
stays valid because it is a list of operations rather than a snapshot of a world
that no longer exists. This is the direct fix for v1 destroying agent work on Cmd-Z.

Writes are append-only and line-atomic, so interleaving is safe without a lock.

### 13.5 The derived index

`index.sqlite` holds board metadata, full text of every component, and the link
graph. It powers search, recents and backlinks. It is **never authoritative**: it is
rebuilt by walking the library, and deleting it cannot lose work. Every write goes
to the files first and the index second.

### 13.6 Navigating the library

Two surfaces, because they serve different moments:

- **Sidebar** — recents and the folder tree, for jumping between boards without
  leaving what you are doing.
- **Library screen** — a full-window view of everything: folders, thumbnails,
  search, sort by recently changed, move, rename, duplicate, trash and restore.

### 13.7 Links between boards

A card can point at another board by id. The target board shows its backlinks, so a
folder of boards becomes one connected map rather than isolated files. Link
integrity is maintained by the index; a link to a trashed board degrades to a dead
reference that the UI shows plainly rather than hiding.

Atlas has **no dependency on the rohit_brain vault**. It is a self-contained
application with its own library.

### 13.8 Media

Imported images and video are hashed and stored as `media/<sha256>.<ext>`, so the
same screenshot dropped into ten cards is stored once. Media referenced by no
component is swept into the board's trash on close, never deleted outright.

---

## 14. Verification standard

v1's most expensive failure was not a bug, it was shipping six commits of bug fixes without
ever proving anything. Its only verification was rendering a blind offscreen PNG, which is
why a title drawn straight through a body card survived to the end.

Nothing here is "done" without all four of these.

1. **Golden images.** Fixture boards rendered across beats and themes to committed PNGs.
   Any visual diff fails the build. This is what catches "the fix broke the rendering".
2. **Invariants, fuzzed.** After every op on randomly generated boards: no overlaps, no
   clipped content, every arrow anchor resolves, every beat references a live object,
   `inverse(op)` restores the exact prior state, layout is deterministic.
3. **Performance budgets as tests.** The numbers in section 7, measured, failing the build on
   regression.
4. **Round-trip tests.** Everything the agent can express is opened, edited in the UI, read
   back, and compared. This kills the class of bug where v1 collapsed a `quote` card to
   plain body text the moment you touched a control.

Interaction is tested by driving real clicks and typing against the live DOM and asserting
on the resulting ops, not by looking at a screenshot and deciding it seems fine.

---

## 15. Phasing

Each phase ends with its tests green and something Rohit can actually use.

| Phase | Contents | Done when |
|---|---|---|
| **0** | Performance gate | **Done.** 50,000 cards, 0% dropped frames in WebKit |
| **1** | Model, ops, applier, undo, file format, durable history | **Done.** Every change is an op with an inverse, appended to `history.jsonl` |
| **2** | Canvas: camera, selection, drag, resize, reflow | **Done.** Growth pushes down by exactly `GAP`, never sideways |
| **3** | Cards and components: text, headings, bullets, quote, code, images, nesting, chrome, per-axis sizing, typography | **Done.** Eleven component kinds |
| **4** | Controls: sidebar with Selection, Board, Library and History, plus in-card composition | **Done.** |
| **5** | Arrows and anchors, auto-placement, arrange by arrows | **Done.** Agents submit no geometry; the app places |
| **6** | Sequences: derived beats, forks, live branch choice, reveal, Present mode | **Done.** `A → B → FORK[B+C+D] → C → E → BACK → D` |
| **7** | Widgets, link previews, board-to-board links, search, compaction | **Done.** |
| **8** | MCP: full editing, revisions, `changes_since` | **Done.** Model-agnostic, zero dependency |
| **9** | Native shell, icon, install | **Done.** `/Applications/Atlas.app` |
| **next** | Virtualisation in the app itself (proven in the gate, not yet wired into the shipping canvas); video components; a searchable SQLite index once scanning gets slow; golden-image tests | |

---

## 16. Retiring Vantage

Once phase 3 is usable:

- Close PR #239 with a pointer here.
- Archive the three v1 boards outside the library.
- Remove `vantage/` from `rohit_brain`, and the `vantage` MCP registration.
- Register Atlas in `rohit_brain`'s `wiki/org/registry.md` with an `HQ.md` bridge, per the
  org sovereignty rule: truth about Atlas lives in this repo.
