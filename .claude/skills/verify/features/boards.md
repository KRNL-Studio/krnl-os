# Boards

A board is an infinite canvas of cards, arrows and images that can be presented step by step.

## Sub-features

- `board-list` boards are canvases in Docs, with everything else; New › "Canvas" makes one, blank or from a template.
- `board-rename` edits the name in the header.
- `board-canvas` places and moves cards (inside an iframe).
- `board-present` steps through it ("Present").
- `board-actions` holds the rest ("Board actions"): downloads, and Archive board for editors.
- `board-export` saves the board, or the selected cards, as a PNG or a PDF.
- `board-templates` starts a board from a template, or puts one on a board already open.
- `board-frames` names a group of cards with a frame, which Present shows as one stop.
- `board-comments` talks about a card in threads beside the board, without changing the card.

## How to get to it (user POV)

- A canvas in the project's Docs, or `/boards`, which opens Docs filtered to canvases.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; routes `boards` and `board`.

- **List.** `page.goto(url(state.routes.boards))`, `settle()`. It goes on to `docs?kind=canvas`: heading "Docs", a
  link "Launch map", and a "New" button whose menu has "Canvas".
- **Rename.** On `state.routes.board`, `getByRole('textbox', { name: 'Board name' })`,
  `fill('Launch map v2')`, `press('Enter')`.
- **Confirm.** `rpc('query', 'boards:list', { workspaceId: state.ids.workspaceId, projectId: state.ids.projectId })`
  has a board with the new name.
- **Proof.** `shot('board-renamed')` and the read-back.

## Two pages on one board

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-converge.mjs`
makes a board, opens it in two pages of one browser context (`page.context().newPage()`) and checks
what the canvas promises when two people edit at once: words added to one card's text in both pages
at once are all kept, three rounds running, in both pages and in a page opened afterwards (KOB-101);
words added at the start in one page and the end in the other both stay, and Undo in each page takes
out only its own; two "Note" cards made at once do not overlap; the "Add component" list has no
"HTML widget". The logic is in `hub/public/canvas/rebase.js` (the server's order wins; unconfirmed
changes go back on top; `mergeText` merges text written from the same starting point) and
`Atlas.receive` in `app.js`. A text edit carries `base`, the text its editor started from, and both
`OPS.patchComponent` and the server's copy (`krnl/crates/krnl-api/src/functions/board_ops.rs`, `textMerge.ts`) merge with
it. Undo only takes back the page's own changes; others' are marked `theirs` in `Atlas.log`, and the
History tab's revert still takes everyone's back. Unit tests: `hub/tests/canvasRebase.test.ts` and
`hub/tests/boardOpsParity.test.ts`. Reach the canvas of a page with `p.frames().find((f) => f.url().includes('/canvas/'))`
and read the model with `frame.evaluate(() => Atlas.component('cardA', 'k1').text)`. Long text wraps,
so jump with `Control+End` and `Control+Home`, not `End`.

`run .claude/skills/verify/journeys/board-window.mjs` checks that no change is lost or handed over twice: 300 single
edits, bursts larger than the window of changes a canvas asks for again (`hub/src/boards/opsWindow.ts`), and both
pages offline and back. It prints how much the watching page received.

## The look

A board has one look, the app's (KOB-112): Geist, the shadcn tokens, light and dark. There are no
themes. A card has three choices, all in the sidebar's Selection tab: Colour (six swatches, buttons
named White, Yellow, Green, Blue, Pink, Grey), a "Border" switch (`getByRole('switch', { name: 'Border' })`)
and Text size (buttons named Small, Medium, Large; on a selected part it sizes that part, on a card
every text part). The sidebar starts hidden: click `#toggleSide`. The tokens are copied into
`hub/public/canvas/style.css`; `hub/tests/canvas-look.test.ts` fails when a copy drifts from
`src/index.css`. The host pushes dark mode (`push('dark', …)`) and the fonts (`hello.fonts`) into the frame.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-look.mjs`
opens a board saved with a theme and typography of its own and checks it renders in the app's look
with those fields untouched, that each choice works and undoes, that `setTheme` still replays and
changes nothing, and that the board follows the app into dark mode live and after a reload.

## Shapes

The rail's "Shape" button (`#shapeBtn`, named "Add a shape", key S) opens a menu (`role="menu"`,
named "Shapes") with "Rectangle", "Ellipse" and "Diamond (decision)" (KOB-104). Arrow keys move
through it, Enter adds one, Esc closes it. A shape is a card with `chrome.shape` set: it has a fixed
size, its words sit in the middle with the caret in them, and it resizes, colours and connects like
any card. An ellipse or a diamond is drawn by an SVG behind its words (`svg.shapebg`); far out it is
its outline filled in. The inspector's Selection tab has a "Shape" row (buttons "Card", "Rectangle",
"Ellipse", "Diamond") for one card or several. Agents give `shape` in `board_add` and `board_edit`'s
`style` (`none` makes it a card again), and `board_read` returns it.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-shapes.mjs`
(and `--phone`) makes a diamond from the menu, labels, resizes and connects it, adds an ellipse
with S, turns a card into a rectangle in the inspector, and reads all of it back from the snapshot
and after a reload.

## The overview map

The view bar's "Overview map" button (key M, `aria-pressed` while open) shows `#overview` (a region
named "Overview map") above the view bar: a canvas (`#overviewMap`) with every top-level card as a
small box and the part of the board in view as a frame (KOB-110). A click or a drag on it puts that
point in the middle of the view; only the camera moves, and nothing is sent. It is drawn at most once
a frame, from `camera.apply` and `draw`. Opening the list of keys closes it. On a phone the − and +
zoom buttons are hidden (a pinch zooms) so the map's button and Find fit the view bar.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-overview.mjs`
(and `--phone`) opens it on a 2,000-card board, checks it draws the whole board, clicks the board's
far corner on it and drags back, and checks no card moved and no op was stored.

## Downloading a board

Board actions (shown to everyone who can open the board; Archive board only to editors) offers
"Download as PNG" and "Download as PDF", and with cards selected "Download selection as PNG" and
"Download selection as PDF" (KOB-108). `Atlas.exportScene(which)` in `app.js` readies the region: every
card mounted, none far (boxes), `body.exporting` hiding handles, outlines, image placeholders and faded
arrow lanes, and `#wires` sized to the region. `src/boards/boardExport.ts` clones `#viewport`, carries the
canvas's own stylesheets (rules for `html`, `body` and `:root` moved to `.x-html` and `.x-body`, media
queries settled as the canvas sees them), the fonts and same-origin images inlined, into an SVG that a
canvas draws; `pdf.ts` wraps the pixels in a one-page PDF (a board pixel is ¾ point, pages at most 200
inches). Twice the board's size, capped at 16 million pixels for phones: a 2,000-card board takes about
2.5 seconds. A link's preview picture from another site is left out, and a live widget is drawn as a box
saying "Live widget".

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-export.mjs`
(and `--phone`, `--dark`) downloads the whole board as a PNG and a PDF and the two selected cards as a
PNG, and opens each: its name, its shape against the region, the board's colour in every corner, the
uploaded picture's colours, ink where the far card and the arrow are, no selection outline, and for the
PDF `pdfinfo` (one page, the size, the title) and `pdftoppm`. The canvas must be as it was after each.

## Templates

New › "Canvas" in Docs opens a dialog, "New canvas", whose list "Ways to start" has a button for
"Blank canvas" and one per template: "Retrospective", "Project plan" and "Decision flow" (KOB-106), each
drawn as it opens (`BoardThumbnail` from `templatePreview`). A template is ordinary cards and arrows
(`src/boards/templates.ts`, fresh ids each time) sent to `boards.create` as the board's JSON, with the
template's name as the board's; it is laid out as drawn (`flow: false`). Board actions has "Insert
template" for editors: `MENU.insertTemplate` in `app.js` renames the ids, puts it right of the cards there
(or at the middle of the view on an empty board), applies it as one step ("Insert Retrospective") that one
Undo takes back, and selects it. On a board laid out along its arrows (the default for a new blank board)
the inserted decision flow is laid out with the rest, so it runs left to right. Editors can use both
New › "Canvas" and "Insert template" on a phone.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-templates.mjs`
(and `--phone`) checks the picker, makes a project plan (six cards, six arrows), edits it and reloads, then
inserts a retrospective beside it, undoes it in one step, and inserts a decision flow whose Yes and No
labels are drawn after a reload.

## Frames

A frame names a group of cards (KOB-105). Pick cards (click, shift-click) and press "Frame 2 cards" in the
bar over them ("Frame this card" for one): the cards are let go and the frame's name, "Frame 1", is a
focused field (textbox "Frame name") drawn where the frame is, zoomed close first when the board is far
out. Enter or leaving the field keeps it, Escape keeps the old name. The frame is drawn round its cards
(`#frames .frame` in `#viewport`, before `#wires`, padded, with room for the name above) wherever they go,
because it holds card ids, not a place: `board.frames = [{ id, name, members: [{ cardId }] }]`, changed
whole by the `setFrame` op (in the canvas's OPS and `krnl/crates/krnl-api/src/functions/board_ops.rs`, checked by
`tests/boardOpsParity.test.ts`). A press on its name picks its cards; a double press renames it. The
inspector's Board tab lists the frames ("Frames": a name field "Name of frame X", how many cards, "Show X",
"Remove frame X"), and the Selection tab has a switch "In X" per frame and "Frame these cards". Present
(`framed()` in `present.js`) makes the stops of a frame's cards one stop where the talk first reaches it,
framing the whole frame, with the frame's name in the bar (`.pframe`, hidden at phone width like the bar's
other notes; the name is on the canvas). Downloads take frames in, the selection only frames whose cards are
all selected. Fit takes the whole of each frame. Agents read frames in `board_read` (`frames: [{ id, name,
cards }]`) but cannot make them yet. Find and the overview map do not show frames.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-frames.mjs`
(and `--phone`) frames two cards (one at phone width), names the frame, checks the server's board and the
frame drawn round them, reloads, presents (the frame is one stop, under its name), then renames it in the
inspector and undoes that, puts a third card in with the switch, and removes it.

## Comments

Comments on cards (KOB-107) live in their own table, `boardComments` (`krnl/crates/krnl-api/src/functions/board_comments.rs`), never in
the board: a thread starts with a comment naming its card by id, so it stays on the card wherever it goes.
Select one card and press "Comment on this card" in the bar over it: the sheet (dialog "Comments on Scope",
right on a computer, from the bottom on a phone) has a box "Comment on this card" and the card's threads,
each an article named "Thread by <author>[ on <card>][, resolved]" with Reply (a box named "Reply"), Resolve
or Reopen, and "Remove comment" ("Remove thread" on a first comment with replies). A reply reopens a resolved
thread. A card with open threads wears a badge (`#talk .talk`, a button "1 open comment on Scope") over its top
right corner, the same size on screen at any zoom; pressing it opens that card's threads. Board actions >
Comments lists every thread, each with "On <card>". Who may comment is the `boards` permission at `comment`:
for someone who may comment but not edit, the board is view only, a press on a card selects it and a drag pans,
and the bar over one selected card holds just Comment and Zoom. Agents use `board_comments`, `board_comment`
and `board_comment_delete`. There are no notifications for comments yet.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-comments.mjs`
(and `--phone`) comments on a card, checks the server holds it on that card and the board is unchanged,
drags the card and reloads (the badge follows), then lets Bea in (`person('bea')`, a room code and `boards:
'comment'`): she replies, resolves, cannot move a card, and starts a thread of her own from the bar. The
owner's page also checks her changes after a reload, so they are shown to last, not only as they arrive.

## Who is here

People on the same board see each other (KOB-109). The header lists them once someone else is there (list
"On this board", you first as "Name (you)", each with their name for a screen reader and on hover, up to four
on a computer and two on a phone, then "+n"). On the canvas, each other person has a colour of their own: a
pointer with their name where their mouse is (`#people .person`, the same size at any zoom), and a ring round
the card they have selected (`#people .personring`), so a phone, which has no pointer, still shows where its
person is. A view-only board selects a card with a press or a tap too. All of it lives in the board's
presence room (`boardRoom` in `krnl/crates/krnl-api/src/functions/presence.rs`, `hub/src/boards/useBoardPresence.ts`): "here" on
arrival, every 15 seconds and to newcomers, "at" with the pointer and card, "bye" on leaving (also posted to
Realtime's broadcast endpoint as the page closes, so a closed tab goes at once). Each message carries a pass
the server signed for the sender's member id and name together, so nobody can pose as someone else. Nothing is
stored, and a page that goes silent is dropped after 40 seconds.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-presence.mjs`
(and `--phone`) opens one board as the owner and as Bea, checks both lists name both, the owner's pointer
on Bea's board (desktop), each one's selected card ringed on the other's, and that Bea is gone, ring and all,
once she leaves.

## The bar over the selection

Selecting a card, several cards or an arrow puts a toolbar just above it (`#selbar`, role
`toolbar`, named "Card", "3 cards" or "Arrow"; `.on` while shown). For cards it has the six
colours, "Border", a text size group ("Small text", "Medium text", "Large text"; named "Text size
of this part" while writing in one), "Connect in order" (several cards, joins each to the next
in reading order), "Duplicate card" / "Duplicate N cards", "Delete card" / "Delete N cards" and
"Open the inspector". For an arrow, "Reverse arrow" and "Delete arrow". It is outside `#stage`,
so drive it with `frame.locator('#selbar').getByRole('button', { name, exact: true })`. A press
keeps the caret in the text being written. It hides while the board scrolls or a card is
dragged, and never shows on a read-only board. The code is `hub/public/canvas/selbar.js`; the
choices it shares with the inspector are `setFill`, `toggleBorder` and `setTextSize` in `app.js`.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-selbar.mjs`
checks every button and its undo, the caret, following the camera, the keyboard and read-only.

## Dragging

A drag moves only the cards picked, and a dropped card stays where it was dropped (KOB-81, KOB-82).
Cards may overlap: only a card that grows pushes the ones under it down (`reflow`, `settleLoose`).
A board can turn on "Dragging pushes cards aside" in its settings (`push: true`). With the layout
on, dropping a connected card turns the layout off in the same undo step (`dropCards`), so nothing
jumps back. Double-click counts presses itself, because Chrome reports `detail` 0 on pointer events
(`pressCount`, KOB-79).

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/boards-drag.mjs`
drags with the mouse and reads back what the canvas saved: a drag over neighbours, a connected
card dropped with the layout on (and its undo), connecting two cards, and double-clicking a board
link. `board-bench.mjs` reports `createToCaretMs.failed`, which should be 0.

## Opening a board

A board opens in two steps (KOB-83). The board page has the board's snapshot before the canvas has
loaded, so it draws every card as a box (`BoardPreview`, `[data-board-preview]`) where the canvas will
put it, and takes it away when the canvas says it is ready. It reads the sizes the canvas measured
(`atlas.canvas.<boardId>.sizes.json` in local storage) and repeats the canvas's Fit, so nothing moves
when the canvas takes over. The canvas saves those sizes when the page goes (`pagehide`), not only
1.5 s after a change, or a quick reload measured every card again.

Below 20% zoom (`FAR_ZOOM`) the canvas draws each card as its box: `.card.far` skips laying out what
is inside (`content-visibility: hidden`), which was most of the cost of a big board, at its open and
while panning. The selected card, and cards with a picture or a title (`.showsfar`), are drawn whole.
Coming back in past 20%, cards get their contents 40 a frame, nearest the middle first (`setFar`).
Far-out boxes have square corners: five hundred rounded ones made each redraw miss frames.

Left alone the canvas is painted with the page. From the first sign of somebody at it (`inHand` in app.js: a pointer over
it, a wheel or a key) until 15 seconds after the last, it is a picture the browser moves (`#pan` and `#dots`,
`will-change: transform`), so its cards are not painted again at each step. The zoom the cards are drawn at is on
`#viewport`, inside `#pan`. With both on one element the browser keeps that picture at the size of 100% whatever the
zoom: 200 cards took 970 MB while they were panned in WebKit, and 2,000 cards moved at 7 to 18 frames a second in
Chrome. Mid-zoom the picture is stretched and shrunk, and drawn again only past 1.6 times from below 100%, or under
a quarter. What is `fixed` in the canvas's page has a picture of its own too, unless the body holds it
(`contain: layout paint` in `style.css`). `smooth.spec.ts` measures the layers.

While a wheel or a pinch zooms, cards stay as they are (`camera.zooming`). When the zoom has rested for 200 ms they
turn to boxes or back. The zoom buttons and Fit are single steps and do not use it.

A picture is asked for as large as it is seen, in steps of about 1.4 from its exact size at 100% (`sizePictures`), and
what is more than a window away is held at a quarter of that. The core makes the copies (`w` and `h` on a file's link,
krnl-api `pictures.rs`), for JPEG and PNG; a GIF, a WebP and a drawing are sent whole. The one on the canvas stays
until the next is ready to draw, so nothing blinks. Saving the canvas as a picture reads the files themselves.
Pages, chats, issues and gallery covers ask for the size of their frame (`src/lib/pictures.ts`), and a file that is
opened or downloaded is always whole.

`journeys/board-preview.mjs` (also `--phone`) checks the preview shows every card, sits within a pixel
and a half of each card the canvas draws, takes no clicks and goes. `board-bench.mjs` reports
`openWarmMs` (to the canvas's cards) and `firstViewWarmMs` (to the preview); time them on `up --built`.

`journeys/board-motion.mjs` is the frame-rate check (KOB-114, KOB-91): 500 cards and 300 arrows, three
5 s ctrl+wheel zooms from Fit and three at 100%, and three drags of a card with five arrows. Each run
fails on more than 1% of frames over 17.5 ms or any over 50 ms, and the drag on a card that leaves the
pointer or an arrow that stays behind. Run it on `up --built` with `run ... --gpu`: headless Chromium
draws in software, so without `--gpu` it prints the frame times and does not judge them.
Run it after any change to cards, the canvas's CSS or the camera. Comment badges took zoom at Fit from 60 to
40 fps through three merges without it (KOB-75): a custom property set on `#viewport` restyles every card,
so set one only on the small layer that needs it.

`journeys/board-walkthrough.mjs` is the ten-task walkthrough (KOB-75): it counts each task's steps as a
person takes them and records a video of the whole thing (`WALKTHROUGH_OUT`). It needs the dev `up`, not
`--built`, because the Realtime stand-in is what shows who's here. Run it with `--gpu`.
`board-bench.mjs` reports `fps` for pan and zoom, and for dragging, beside the frame counts.

## Editing, History and phones

- `board-editing.mjs`: bold, italic and underline that save (KOB-92), Undo and Redo on the view bar
  (KOB-95), connecting cards from the keyboard with C (KOB-98), a label on an arrow (KOB-103), zoom
  to the selection with Shift+2 (KOB-111), zoom buttons that turn off at their limits (KOB-113) and
  an SVG refused in plain words (KOB-99).
- `board-history.mjs`: History after three reloads, each row saying who and when (KOB-96), and a
  revert from History that a second page sees.
- `board-phone.mjs --phone`: the owner edits at 390 px (KOB-89). A tap selects a card, a tap on its
  text writes there, Note adds a card, and swipes and pinches move only the camera. It sends real
  touches through CDP (`Input.dispatchTouchEvent`), one or two fingers at a time. Every button on
  the bar over a selected card is on screen (it wraps at phone width, KOB-152). Tap "More to add" for
  Quote, Code, Toggle, Link and Link to another board.
- `board-find.mjs` (and `--phone`): Find on this board (KOB-102) on a 2,000-card board. The view
  bar's "Find on this board" button and Ctrl+F (⌘F on a Mac) open a box (`#find`, a combobox named
  "Find on this board" over a listbox of results). It searches the board's model, not the page, so
  it finds cards that are not mounted, cards inside cards, and words without their accents. The
  arrow keys move through the results, Enter goes to one (and again to the next), a click chooses
  one, Escape closes. Choosing selects the card and brings it in whole; on a phone the box closes.
  Start at 100% by the first card: a board opens fitted, and then every card is mounted.

## The usability fixes

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-fixes.mjs`
checks the fixes from the Boards audit (KOB-112), each as a person meets it: history and undo
after a reload (the page reads `boards:history`, the ops the snapshot already holds; a batch is
one step again, a change undone before the reload stays undone, and a removed text size comes off
again), undo through two people's edits in the server's order, a view-only
board (`setReadonly(true)`), a link part's address field and its ↗ anchor, the accordion body, a
fixed-height card's add row (`.cbody` clips, the card does not), the arrow panel's Reverse,
Enter on a focused button or tick, Enter splitting a list line at the caret, a highlighted word
surviving a redraw, dragging a part, resize undo, zoom out below 15%, Tidy undo, a tap on a
board link (`openTapped`), Layout with an arrow loop, and a group drag pushing a card aside.
`board-placement.mjs` covers where unplaced and growing cards go.

- A board link names the other board by its key (`boards:list` gives `key`), not its id.
- The connect dot sits on the middle of a card's right edge, over the resize handle: grab the
  handle above the dot (`fy` 0.15) to resize.
- Headless Chromium now and then drops a file chooser the page asked for properly, so
  `board-shortcuts` also accepts a file input click made with user activation.
- Wait for a snapshot by polling `boards:load` until it holds the change; it lands about 1.5 to
  3 seconds after the server confirms the last change.

## Agents on a board

Agents build and change boards through the MCP tools `board_create`, `board_add`, `board_edit`,
`board_read` and `board_image` (KOB-116). The server turns each call into the canvas's own ops
(`krnl/crates/krnl-api/src/functions/board_ops.rs`, a copy of `OPS` in `app.js` that `tests/boardOpsParity.test.ts`
keeps equal), checks every field (`krnl/crates/krnl-api/src/functions/agent_boards.rs`) and stores the ops of one call
under one group, so the History tab shows the call as one step. Cards without x and y are placed
by the canvas when it draws them. `krnl/crates/krnl-api/src/functions/agent_boards.rs` covers the tools.

`node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-agent.mjs`
runs the device kit's MCP server (`hub/public/agent/atlas-mcp.mjs`) as Claude Code does, builds a
plan board, opens it, edits it while it is open, and checks the canvas, a reload and `board_read`
agree. The agent's changes reach the open board through the verify server's Realtime stand-in; dispatching
`online` on the page still makes it refetch at once.

## Gotchas

- The canvas is an iframe: reach it with `page.frameLocator('iframe')`. Its handles are not
  mapped yet; snapshot it first (`frameLocator('iframe').locator('body').ariaSnapshot()`).
- The workspace's Docs lists the canvases of every project this person may see, the seeded one too.
