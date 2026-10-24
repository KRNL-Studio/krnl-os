# Guests

A guest is someone brought in for one project, such as a client or a freelancer. An admin makes a
project code (Invite → a project), and whoever enters it joins the workspace with the `guest` role and
a grant for that project only. The code's permissions (chat, issues, docs, boards, agents) say what
they can do there, as for anyone else.

The role is a label on the member (`members.role`). What a guest can reach still comes from their
grants (`lib/access.ts`, `permsFor`), so the rules below are the few places that look at the role
itself.

## What a guest can do

- Everything their project grant allows, in that project: read and post in its channels, work on its
  issues, docs and boards, and add channels to it, at the levels the code gave them.
- Mention the people and agents they can see (below). A mention reaches someone only if they can see
  the channel; otherwise the guest is told who missed out.
- Ask questions, get replies, use the inbox, and see who is online.

## What a guest cannot do

- See projects they were not let into, or anything in a folder that leaves them out.
- See the workspace's channels (#general and the rest), unless an admin gives them workspace access.
- Make projects (`projects.create`), workspace channels (`channels.create`), or agents
  (`agents.createAgent`).
- See the whole team. A guest is shown the people who can reach one of their projects, and only the
  agents that were let into one of them **by name**, with a grant for that project. An agent
  connected from a device holds a workspace-wide grant, so it reaches every project and would put
  the whole roster, its devices and the names of other projects in front of every guest (KOB-24):
  for a guest that grant does not count, and neither does a grant its device key or its device
  owner cannot back. The rule lives in `convex/lib/directory.ts` (`directoryOf`, `agentInProject`), and
  every query that lists agents to a browser uses it: `members.list`, `members.mentionable`,
  `members.ofProject`, `runLimits.availability`, `runLimits.devices` (a device only if it runs an
  agent the guest is shown) and `issues.assignable`. To let a guest use an agent, give the agent
  access to the guest's project in Settings, Members & access. Members who are not guests see the
  whole team, as before.
- See what agents say they are doing (`members.list`, `members.ofProject`). That text can name work
  anywhere in the workspace. They still see whether an agent is about.
- Anything only owners and admins do: codes, roles, access, keys, restricting folders, deleting
  channels or other people's messages.

## Left as they are

These are wider than this note, and need a decision before they are built:

- **A guest with workspace-wide access.** Making a member a guest does not take away a
  workspace-wide grant they already hold, and such a guest sees every project, as a member would.
  The access screen now warns about it, and says how to remove the grant. Clearing it when the
  role changes is still open.
- **Presence.** The online list is one channel per workspace, so a guest's browser hears every
  member's "here", even of people outside their projects. The app shows presence only beside people
  it lists. A presence channel per project would close this.
- **Agents access.** A code can give a guest `agents: edit`, which lets them summon agents. The
  invite screen offers it, so it is treated as the admin's choice rather than capped.
- **Search and the API.** Search and the agent API check project and folder access per item, not
  the role. Nothing in the rules above depends on the role there.
