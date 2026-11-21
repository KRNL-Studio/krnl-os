# Changing several pages, databases, boards and archived things

Tick pages, databases or boards, or what is in an Archive, and act on them together with the same selection bar
every list uses (KOB-146). Each goes by its own rule: one that cannot is skipped, and the toast names it and says why.

## Sub-features

- `bulk-docs` Knowledge (a project's Tree view, the workspace list, a folder's page): tick pages and databases, then
  "Move to" a folder (in a project), "Archive", "Restore" (with Filters › Show archived) or "Delete forever".
  A subpage moves with its top page, and a database is not archived: both are skipped, saying why.
- `bulk-boards` Boards: tick boards, then "Move to", "Archive" or "Delete forever".
- `bulk-archive` A project's Archive (`<project>/archive`) and Settings › Archive: tick pages, boards, channels or
  projects, then "Restore" or "Delete forever". "Select all N" ticks everything shown.
- `bulk-rows` A database's table: "Duplicate" (values, page and files; Undo takes the copies away) and "Delete
  forever" (a row goes with its sub-items) beside Set and Archive.
- Delete forever for several asks for how many to be typed, not each name. It lists what goes, what stays and why.

## How to get to it (user POV)

- Hover a row (or, on a phone, look at its left edge) for its tick box; Shift ticks a range. The bar shows
  "N selected", the actions, "Select all N" and Clear; Esc clears too.

## Driving it with atlas-verify

`run .claude/skills/verify/features/bulk-knowledge/journey.mjs` (and `--phone`).

- **Setup.** A folder over `folders:create`, pages over `docs:create`, boards over `boards:create`, a database
  over `databases:create` with rows over `databases:rowsAdd`.
- **Handles.** Boxes are `Select <title>`. Bars are toolbars "Selected pages and databases", "Selected boards",
  "Selected archived things", "Selected archived projects and channels" and "Selected rows". A table's header box
  is "Select all loaded rows"; a phone shows rows as cards with a box each. The confirm is an `alertdialog`; its field
  is "Type N to confirm".
- **Proof.** `docs:get` `folderId` and `archived`, and null once deleted; `boards:archived`; `databases:get` `rowCount`.

## Gotchas

- The verify server has live updates (a stand-in for Realtime), but they land a moment after a change over `rpc`: wait for the change on the page, or reload it.
- A page in a folder leaves the project's Tree root, which lists only what is in no folder.
- A phone has no "Select all loaded rows": tick each card. Its row bar scrolls sideways within itself, so
  "Delete forever" may be past the right edge until scrolled to (Playwright scrolls it for you).
