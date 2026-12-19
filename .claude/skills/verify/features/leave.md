# Leave a workspace

Any person can leave a workspace except its only owner. Leaving (`members:leave`) and being removed
by an admin (`members:remove`) both end in `endMembership` (`krnl/crates/krnl-api/src/functions/members.rs`): the person is
marked removed, and their device keys (with the agents on them), unused pairing codes, room codes,
MCP connections and dev mode sign-ins are revoked. Runs they asked for that had not started fail.
What they wrote stays under their name.

## Sub-features

- `leave-sole-owner` the only owner sees "Leave workspace" disabled, and is told to make someone else an owner first.
- `leave` "Leave workspace" opens a confirm dialog ("Leave <workspace>?") that says what stops working; "Leave" leaves and goes to `/`.
- `remove` an admin's "Remove from workspace" in a person's Access dialog does the same to them.

## How to get to it (user POV)

- Settings, General tab (`/w/<ws>/settings`), the last section, "Leave workspace".

## Driving it with atlas-verify

Preconditions: `doctor` is healthy.

- **Journey.** `run ../.claude/skills/verify/journeys/leave.mjs` (and with `--phone`). It makes a workspace
  of its own with a message and a device key, checks the sole-owner state, adds "Verify Partner" as a
  co-owner, leaves through the dialog, and reads back through the API, as Verify Owner and as the partner,
  that Verify Owner is out, the key is revoked and the message is still there.
- **A second person.** The browser is always Verify Owner. `../as-person.mts <schema> <name> <kind> <fn> '<json>'`
  makes one API call as someone else, on the instance's schema (`state.schema`), through the app's own
  handler. The journey uses it to join with a room code and to read after Verify Owner has left.

## Gotchas

- Don't leave the seeded "Verify" workspace: other journeys need it. The journey leaves its own.
- An account can create 3 workspaces, and ones it left still count. The seed makes one and each run of
  the journey one more, so run it at most twice (desktop and phone) per `up`. After that, `down` and `up`.
- After leaving, the app goes to `/`, which opens the person's last workspace or the first one they are in.
