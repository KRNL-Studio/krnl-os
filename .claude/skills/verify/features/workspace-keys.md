# Workspace API keys

An owner makes a key for one agent that runs off any device, such as a bot or a script (KOB-144). The key
reaches only the projects chosen, read only or read and write, and stops on the day it expires, a year at
most. `keys:createWorkspaceKey` makes the key and its agent together (`krnl/crates/krnl-api/src/functions/keys.rs`). The agent's
access is the key's scope alone (`ownPerms` and `ownProjects` in `krnl-api`). It has no
device (`findDevice` in `krnl/crates/krnl-api/src/functions/run_policy.rs`), so it makes no owner's decisions (`deciderFor`),
runs no work and reads no history. A read-only key's writes are refused in `agentDispatch.ts` before they
reach anything.

## Sub-features

- `make` "New key" opens "New workspace API key": Agent name, Projects (a checkbox per project), Access (Read only,
  Read and write) and "Expires after" (7, 30 or 90 days, or 1 year). "Make key" shows the key once, in the
  textbox "The new key", with Copy. Done closes it, and the key is not on the page again.
- `list` each key shows its name and last four characters, "Read only in Launch", "Expires on <day>" (or
  "Expired on", or "Revoked"), and when it was last used. Revoke asks first ("Revoke <name>?", an alert dialog),
  then stops it at once.
- `member` in Members & access the agent's row says "Workspace key · read only in Launch". Its Access dialog says
  what the key decides, with no grant editor, because grants do nothing for it.

## How to get to it (user POV)

- Settings, Devices tab (`/w/<ws>/settings/agents`), "Keys for bots and scripts". Owners only: an admin sees Device keys
  and not this section.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy.

- **Journey.** `run ../.claude/skills/verify/features/workspace-keys/owner.mjs` (and with `--phone`). It makes a
  read-only key for Launch through the dialog, reads it from "The new key", and calls `/api/agent` with it:
  check-in answers as the key's agent whatever name is sent, `projects` lists Launch only, `issues` reads, and
  `issue_add` comes back 403 with `level: this workspace API key is read-only`. It checks Members & access, then
  revokes the key (confirming in the alert dialog) and sees the next call come back 401.

## Gotchas

- Each run makes a key whose agent name is new (`release-bot-<time>`): the name of a member is taken for good, and
  a revoked key's agent stays in the workspace as a member.
- The list is the owner's view only. `keys:list` (Device keys) leaves workspace keys out.
