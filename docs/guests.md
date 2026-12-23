# Guests and sharing

A guest is someone brought in for one or more projects, such as a client or a freelancer. They join the
workspace with the `guest` role and one grant for each project shared with them. Nothing else in the
workspace is theirs to see.

## Sharing a project

Sharing gives one person one project at one level:

| Level | What they can do in the project |
| --- | --- |
| **View** | Read its chat, issues, docs and boards |
| **Comment** | Also post in chat, comment and review |
| **Edit** | Also make and change issues, docs, boards, databases, folders and channels |

The level is View until someone picks another. One word sets chat, issues, docs and boards together.
The finer settings per area (`members:setAccess`) still work, and a mixed set reads as `custom`.

Seeing the project's agents follows the project. Starting them is its own setting, off until an owner or
admin turns it on. A restricted folder inside the project stays closed at every level, unless the person is
named on it.

The functions are in `krnl/crates/krnl-api/src/functions/sharing.rs`:

- `sharing:project` gives the Share window all it draws: who is in the project and at what level, the open
  invitations, the link, the levels this server takes and the guests used.
- `sharing:share` shares with an email address. Someone already in the workspace gets the project at once.
  Anyone else gets a code for that address, which works once and ends in 14 days. Sharing again never lowers
  what someone has.
- `sharing:setLevel` changes a level, and never lets anybody back in.
- `sharing:stop` takes the project away. A guest left with no project leaves the workspace.
- `sharing:setLink` turns the project's link on at a level, or off. People who used it stay.
- `sharing:setProjects` sets all of a guest's projects at once.

These grants are the only record of what a guest may do, on KRNL Cloud too. Cloud decides who may sign in
and how many guests there are. See [KRNL Cloud](cloud.md).

## Who may share

Owners and admins. An owner or admin can also let members share the projects they can edit, in
**Settings > People > Members can share projects** (`workspaces.membersCanShare`, off by default). A member
can then invite guests, change a guest's level and stop sharing, in a project they can edit in every area.
They cannot let a guest start agents, and cannot change another member. What they sent stops working if they
may no longer share.

A guest can never share, invite, make a code or change anyone's level. Nor can an AI connected as a guest.

## What a guest cannot do

- See projects they were not let into, or anything in a folder that leaves them out. Search, lists, counts,
  exports, files, linked pages, relations between databases, runs and notifications leave it out as well. A
  link to something hidden is a bare link: it opens nothing and shows no title.
- See the workspace's channels (#general and the rest).
- Make projects, workspace channels, agents or device keys.
- See the whole team. A guest is shown the people who can reach one of their projects, and only the agents
  that were let into one of them **by name**, with a grant for that project. An agent connected from a
  device holds a grant for the whole workspace, which would put the whole roster, its devices and the names of
  other projects in front of every guest (KOB-24). For a guest that grant does not count, and neither does a
  grant its device key or its device owner cannot back. The rule is `directory_of` in
  `krnl/crates/krnl-api/src/access/directory.rs`. To let a guest use an agent, give the agent access to the
  guest's project in Settings, Members.
- See what agents say they are doing. That text can name work anywhere in the workspace. They still see
  whether an agent is about.
- Hear that someone outside their projects is online. A guest's live connection carries the presence of the
  people in their projects only. On KRNL Cloud a guest's live connection carries no presence at all.
- Anything only owners and admins do: roles, access, keys, restricting folders, deleting channels or other
  people's messages.

## A guest's own AI

A guest can connect their own AI (Settings, Connections). It acts as the guest, so it reaches what the guest
reaches at the level they have now, whatever its settings allow. The Allow, Ask me and Off settings are the
guest's own, and only the guest is asked.

An AI that works in [all of a person's spaces](spaces.md) enters this one the same way. It finds the projects the
guest was given, under **Shared with me**, and nothing else says the workspace exists. The workspace's owner or an
admin can keep members' and guests' own AIs out.

## When it ends

Stopping, lowering a level and making a member a guest all take effect at once. Open windows close their
live connection and ask again. When a guest leaves the workspace, their AI connections, sessions, waiting
requests and queued runs end in the same change. The addresses of attached files stop opening, and so
do links they had for adding a picture to a board. The link of a picture on a page or a board opens until
it expires, within ten minutes. What they wrote stays under their name.

Making a member a guest also takes away their access to the whole workspace and the invite codes they made.
The reply says what went. A guest cannot be given the whole workspace: make them a member instead.

A guest from before this rule who still has access to the whole workspace keeps it until someone removes it.
Settings, Members says so on that guest.

## On KRNL Cloud

Cloud sends the invitation and counts the guests: 5 on Solo and 50 on Team. A self-hosted or desktop
workspace has no limit. See [Team access](cloud.md#team-access).

A guest there cannot open History, export the workspace, or see its working rules, and leaves through Cloud.
Mentioning a guest never widens their access.

## Tests

`krnl/crates/krnl-api/src/functions/hub_contract_tests/guest_levels.rs` calls every public function as a guest
at each level, with something hidden in another project and in a restricted folder of the shared one. The table
beside it, `guest_levels.json`, says from which level each function gives a guest something. A function that is
not in the table fails the test.
