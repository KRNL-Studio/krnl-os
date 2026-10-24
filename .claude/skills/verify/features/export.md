# Export

Owners and admins take a ZIP of a workspace; anyone takes a ZIP of their own data. The browser
asks the server for one page of one table at a time (`exports:page`, `exports:personalPage`),
keeps the pages in IndexedDB with their cursors, fetches attachments through short-lived links
and builds the ZIP itself. The server keeps no job and no ZIP.

## Sub-features

- `export-workspace` "Export workspace" (owners and admins only): a JSON file per table, Markdown for pages, issues and channels, files, README.
- `export-mine` "Export my data" (everyone): profile, memberships, History, and what the person wrote.
- `export-cancel` "Cancel export" stops a run and forgets what it had fetched.
- `export-resume` after a reload, "Resume export" carries on from the saved cursor; "Start again" and "Discard" are the others.

## How to get to it (user POV)

- Settings, then the "Export" tab (`/w/<ws>/settings/export`). Everyone sees "Export my data";
  only owners and admins see "Export workspace".

## Driving it with atlas-verify

Preconditions: `doctor` is healthy.

- **Journey.** `run ../.claude/skills/verify/journeys/export.mjs` (and with `--phone`). It adds
  content through the API, takes both exports in the browser, unzips them, and checks the README,
  a page's Markdown, an issue, a channel month, the tables, an attachment's bytes and that no key
  is in the ZIPs. It also cancels one run and reloads the tab half way through another to resume.
  ZIPs and screenshots go to `ATLAS_VERIFY_OUT`.
- **By hand.** `page.goto(url(state.routes.settings + '/export'))`, `settle()`, then
  `getByRole('button', { name: 'Export workspace' })`. The download is a Playwright `download` event.

## Gotchas

- The journey slows `/api/rpc` by 80 ms a call (`page.route`) so a run lasts long enough to stop and reload.
- Each download is saved under its own number: both ZIPs are named by the day.
- The staging database is `krnl-os-export`; `runs` holds one row while an export is unfinished.
- Files are fetched on the page's own origin whatever address the link names, so the verify instance
  needs no `ATLAS_PUBLIC_URL`.
