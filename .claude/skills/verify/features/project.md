# A project's pages

A project stands under its cover: a poster on its first page, and a band with its tabs over the others
(`hub/src/shell/Cover.tsx`, `hub/src/pages/Now.tsx`).

## Sub-features

- `project-now` open work, who is at work right now, how the week went, what was decided and the latest edits. "Decided"
  is there only when something was.
- `project-tabs` Now, Issues, Chat and Docs, with the keys 1 to 4. What has no room, the set-up tools that are on, and
  Settings are behind "More". The open page is always in the row. Canvases, tables and app pages are in Docs.
- `project-fold` the poster folds to a band when a tab opens. The name in the band goes back to the first page. It folds
  too as the first page is scrolled, and opens again at the top. `.cover[data-raised]` says its words have folded; that
  comes a little after the scrolling starts, so wait for it.
- `project-share` Share opens the project's own window, see [sharing.md](sharing.md). On a phone it is in "More". A local
  workspace has none.

## How to get to it (user POV)

- A project's print in the sidebar, "All projects", or `/w/<ws>/p/<project>`.

- Choose More, Settings, Members. The People grid shows "Online now" or "Offline" on each person's row.
  `journeys/presence-leave.mjs` checks that closing the last tab changes the status within two seconds.
- To archive a project, choose More, Settings, Danger, Archive. In Archived projects, open
  "Actions for <name>" and choose "Delete forever". The dialog offers to move the project's pages first.

## Driving it with atlas-verify

- **Journey.** `run ../.claude/skills/verify/journeys/project-cover.mjs` (and with `--phone`).

## Traps

- An open issue, page or conversation fills a phone, so there is no band there. A channel has the same address as the list of
  channels, so project-cover.css hides the band when the page has "Back to list".
- The name is the page's `h1` on the poster and a link in the band, where the page has its own heading.
- The full stop after the name is drawn, and is hidden from a screen reader.
