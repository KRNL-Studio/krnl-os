# Working rules (KOB-124)

Working rules say how the people in a workspace want agents to work: the review policy, how pull requests are
stacked, what to ask before doing. They live in KRNL OS, not in one session's chat, so a new session starts with
them.

## Where they are

- **The workspace's rules:** Settings → Working rules.
- **A project's rules:** `p/<project>/rules`, reached from that list or from the project's Settings dialog.

Anyone who can see a project's issues reads its rules. Only owners and admins change them, and only in the app:
an agent that tries (`project_update {rules}`) is refused with a message saying that people write them.

Each page holds at most 4,000 characters, because check-in carries them. Saving names the revision the editor
started from; if someone saved in between, the save is refused instead of overwriting their version.

## What agents get

- `checkin` returns `rules`: the workspace's, and those of each project the agent works in (projects of its open
  assigned issues and of issues in its inbox), each with its revision.
- Claiming an issue (`issue_update {claim: true}`) returns `rules` for the workspace and the issue's project.
- When a page changes, each live agent session that can read it gets one notice, "Working rules for … changed
  (revision N)", pushed through the KOB-15 route. The next check-in returns the new text.

The code is `convex/workingRules.ts`; `convex/workingRules.test.ts` covers who may write, the cap, stale
revisions, what check-in and claim return, and the push.
