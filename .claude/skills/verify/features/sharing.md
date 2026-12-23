# Sharing a project

One project shared with one person at View, Comment or Edit (`sharing:*`,
`krnl/crates/krnl-api/src/functions/sharing.rs`, and `docs/guests.md`). The Share window is `hub/src/share/`.

## Sub-features

- `share-invite` a name or an address, a level and one button. Someone here has the project at once. Anyone else gets a
  link to send, or an email from KRNL Cloud.
- `share-people` who is in and what each can do. Going down a level, and stopping, say what the person loses first.
- `share-link` the project's own link, off at first. KRNL Cloud has none.
- `share-places` how many guest places are left, where there is a limit.

## How to get to it (user POV)

- Settings, People, "Members can share projects": a switch, off at first. Not on a local or Solo workspace.
- A project's cover, "Share". On a phone it is in "More". The "Share" button in a project's Settings, Members, opens the same window.
- Settings, Members, "Actions for <name>", "Edit access": a guest's projects and the level of each.

## Driving it with atlas-verify

- **Journey.** `run ../.claude/skills/verify/journeys/sharing.mjs` (and with `--phone`). The owner
  shares Launch with Bea's address in the window. Bea opens the link in a browser of her own, answers two questions, sees
  only Launch, cannot post at View, posts at Edit without a reload, and loses the open page when sharing stops.

## Gotchas

- An invitation is for one address and works once. `person('bea')` signs in as `bea@atlas.test`.
- A person's name comes from their sign-in name, so look them up in `sharing:project` by name, not by email.
