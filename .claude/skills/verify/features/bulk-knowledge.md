# Changing several pages, tables, canvases and archived things

Tick pages, tables or canvases in Docs, or what is in an Archive, and act on them together with the same selection bar
every list uses (KOB-146). Each goes by its own rule: one that cannot is skipped, and the toast names it and says why.

## Sub-features

- `bulk-docs` Docs (a project's, the workspace's, a folder's): tick pages, tables and canvases, then "Move to" a folder
  (in a project), "Archive", "Restore" (with Filter › Status › Archived) or "Delete forever". A subpage moves with its
  top page, and a table is not archived: both are skipped, saying why.
- `bulk-archive` A project's Archive (`<project>/archive`) and Settings › Archive: tick pages, boards, channels or
  projects, then "Restore" or "Delete forever". "Select all N" ticks everything shown.
- `bulk-rows` A database's table: "Duplicate" (values, page and files; Undo takes the copies away) and "Delete
  forever" (a row goes with its sub-items) beside Set and Archive.
- Delete forever for several asks for how many to be typed, not each name. It lists what goes, what stays and why.

## How to get to it (user POV)

- In Docs, hover a card for its tick box. On a phone, press and hold a card until its menu opens, then tap "Select":
  a tap ticks the next. In the other lists, hover a row, or on a phone look at its left edge. Shift ticks a range. The bar shows
  "N selected", the actions, "Select all N" and Clear; Esc clears too.

- To act on just one archived item, open "Actions for <name>" and choose "Restore" or "Delete forever".

## Driving it with atlas-verify

`run .claude/skills/verify/features/bulk-knowledge/journey.mjs` (and `--phone`).

- **Setup.** A folder over `folders:create`, pages over `docs:create`, boards over `boards:create`, a database
  over `databases:create` with rows over `databases:rowsAdd`.
- **Handles.** Boxes are `Select <title>`. Bars are toolbars "Selected docs", "Selected archived things", "Selected archived projects and channels" and "Selected rows". A table's header box
  is "Select all loaded rows"; a phone shows rows as cards with a box each. The confirm is an `alertdialog`; its field
  is "Type N to confirm".
- **Proof.** `docs:get` `folderId` and `archived`, and null once deleted; `boards:archived`; `databases:get` `rowCount`.

## Gotchas

- The verify server has live updates (a stand-in for Realtime), but they land a moment after a change over `rpc`: wait for the change on the page, or reload it.
- A page in a folder leaves the project's Docs, which lists its folders and then what is in none of them.
- A phone has no "Select all loaded rows": tick each card. Its row bar scrolls sideways within itself, so
  "Delete forever" may be past the right edge until scrolled to (Playwright scrolls it for you).
