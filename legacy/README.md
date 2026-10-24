# Atlas

An infinite canvas for building a subject up in one place and then walking
through it on camera. Made for recording explainers: you assemble the whole
argument as cards and arrows, then Present flies the camera along it, pulling
back at each fork so a branch reads as a branch rather than a jump cut.

Since September 2026 Atlas is also the workspace around the canvas: **Home**, **notes**
(Markdown files), **projects and tasks**, a **message board** shared by you, your
agents and your team, **share links**, and a **runner** that starts an agent on
any of your devices. It opens on Home; ⌘K goes anywhere; ⌃⌥Space captures from
any app. `docs/WORKSPACE.md` is the design; `app/mcp/README.md` and
`app/runner/README.md` cover putting agents on another device; `share/README.md`
covers the hosted piece.

Everything is a card. A card holds components — a heading, text, a list, a
checklist, a toggle, a picture, a code block — and can hold other cards. Whether it shows a
background or a border is just a property, so a card can be a solid block or
bare text sitting on the canvas.

It is a native macOS app: a Swift shell around a web canvas, the same shape as
Obsidian or Figma. The shell owns the filesystem; the canvas never touches disk.

## What you need

- **macOS 14 or later on Apple Silicon.** The build targets `arm64` — on an
  Intel Mac, change `-target arm64-apple-macos14.0` in `app/build.sh`.
- **Xcode Command Line Tools**, for `swiftc`: `xcode-select --install`
- **Node 18+**, only if you want the agent API. The app itself does not need it.

No package manager, no dependencies, nothing to install. The MCP server is a
single zero-dependency file.

## Build it

```
git clone https://github.com/rohit3a/krnl-os.git
cd krnl-os/legacy/app
./build.sh install
```

That compiles the app, puts it in `/Applications`, and launches it. Run
`./build.sh` alone to build into `app/build.noindex/` without installing.

Installing updates the bundle in place rather than replacing it, so macOS keeps
recognising it as the same app and the Dock does not collect duplicates.

## Where your work lives

`~/Atlas/`, as ordinary folders you can open in Finder:

```
~/Atlas/
  Some board.atlas/
    board.json        the board
    history.jsonl     every operation ever, append-only
    media/            pictures, named by content hash
  .atlas/
    themes/           one JSON file per theme, yours to edit
```

Files are the truth. The app is a viewer over them: delete the app and your
boards are still there, and an editor writing to `board.json` is picked up live.

## Themes

A theme is one JSON file holding colour, shape, surface, motion and typography
together — not a palette. Four ship: **brutalist** (flat and heavy, the
default), **paper** (warm, hand-placed), **editorial** (hairlines and
whitespace), **marker** (drawn rather than printed).

They are seeded into `~/Atlas/.atlas/themes/` on first run and never
overwritten. Duplicate one to try something, delete one to throw it away.

## Letting an agent build boards

`app/mcp/server.mjs` is an MCP server over stdio. MCP is an open protocol and
this speaks plain JSON-RPC with no dependencies, so any client can drive it —
Claude Code, Codex, Cursor, Zed, or something you write. `build.sh install`
copies it to `~/Library/Application Support/Atlas/mcp/server.mjs`.

Register it, then ask for a board:

```
claude mcp add atlas -- node "$HOME/Library/Application Support/Atlas/mcp/server.mjs"
```

Tools: `atlas_create_board`, `atlas_add_cards`, `atlas_add_image`,
`atlas_read_board`, `atlas_changes_since`, `atlas_edit`, `atlas_list_boards`,
`atlas_open_board`.

An agent never computes geometry. It describes cards and how they link, submits
them with no coordinates, and the app places them — only the browser can measure
text, and a second layout estimator living outside it is exactly what broke the
first version of this.

## Getting around

| | |
|---|---|
| Drag a card | grab it anywhere, including its text |
| Connect two cards | drag from a dot on the edge of a selected card |
| Edit text | click a card to select it, then click the text |
| Checklist | click a box to tick it; `Enter` adds a line, `Backspace` on an empty one removes it |
| Present | `⇧⌘P`, then arrow keys; `1`–`9` pick a branch at a fork |
| Layout on / off | `⌥⌘L` |
| Tidy once | `⇧⌘T` |
| Fit the board | `⌘0` |

With the layout on, connected cards hold their place: following an arrow moves
you right, a fork drops into its own lane, and a long chain wraps to a band
below. A card with no arrows on it is furniture — it stays exactly where you put
it and the layout goes around it. Turn the layout off and nothing moves on its
own.

## Reading the code

`SPEC.md` is the architecture, and its second section is the useful one: it
lists the ways the previous attempt failed and the constraint each failure
turned into. Most of the design follows from that list.
