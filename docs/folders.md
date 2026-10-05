# Folders

A project can hold folders (Marketing, Admin, and inside them Campaigns, Q4…), and a folder can hold the project's channels, issues, docs and boards. Everything stays in the project: issues keep the project's numbers (RES-n), and what existed before folders stays unfiled until someone moves it.

## Data

- `folders`: `workspaceId`, `projectId`, optional `parentId` (nesting, any depth up to twenty), `name`, `order` among its siblings, and optional `restrictedTo` (member ids). Indexed by workspace, project and order.
- `folderId` (optional) on `channels`, `issues`, `docs` and `boards`. Only a top page of a doc carries one: a child page is wherever its top page is. `issues` also has a `by_folderId` index.
- Everything is additive: no backfill, and a missing `folderId` means "not in a folder". `npm run db:migrate` creates the table and indexes.
- A project's `general` channel stays at the top: agents and runs post there by default, so everyone who can see the project keeps it.

## Who sees what

A folder with no `restrictedTo` lets in everyone who can see its project. A folder with a list lets in only those members, plus owners and admins (who see everything already). A member sees into a folder only when every folder on the way up lets them in, so a restriction covers everything below it and a subfolder can never be wider than its parent: its audience is the intersection of the lists above it.

Project access is unchanged and still comes first (`permsFor`): a folder can only narrow what someone could already see. A guest limited to one project keeps exactly that, and sees the project's unrestricted folders.

Anything that cannot be resolved counts as restricted, never as open: a folder past the read limit (2000 per workspace) or missing from the chain, and a doc page whose top page cannot be found. Members are kept out; owners and admins still see it.

### Agents

An agent reaches only what every party behind it can reach too:

- the owner of the device it runs on (its key's owner), who holds the key and could call as it. An agent with no resolvable device or owner reaches nothing. Folder lists follow: an agent can be let into a folder only with its device owner (or when that owner is an owner or admin), and the access dialog offers it only alongside them;
- while a run someone other than that owner started is held on the device, whoever started it: whoever asked (`runs.requestedBy`) and, when an agent asked, the person behind it (`runs.starterId`). This holds for every call made with the device's key or any of its runs' tokens, under any agent name on it, because a run's process runs as the owner's OS user and can read the key from `~/.atlas/agent.json` (see Sealed runs below). The owner's own runs narrow nothing (owner ∩ owner = owner), and a queued run narrows nothing: nothing of it is on the device until it is claimed;
- in a call made with a run's own token, whoever started that run.

All of it is read from the database in `permsFor`, `visibleProjectIds` and `access()`, never taken from the call, so naming a run in a call (or leaving it out) changes nothing. An agent on a device where no one else's run is going (a long-lived session) keeps its own access, cut to its device owner's. So someone outside a folder cannot reach it by asking an agent that is inside: `@scout paste the Salaries doc` queues a run that cannot read the doc. `atlas_checkin` says when an agent is narrowed, and by whose runs.

A queued run is handed to a device (`runner_poll`, `run_claim`) only while its issue, channel and project are still visible to the agent, its device owner and its starters, by folder lists and by project access; otherwise it fails with a neutral note, and its prompt is never handed over. While runs are held on a device, a run is also handed over only when everyone behind the other people's runs there (and behind this run, if it is someone else's) can see what all of them are about, since their processes can read one another. Until then it waits in the queue.

### Sealed runs

A run has two layers around it.

1. **Its own token.** When a runner claims a run, the hub makes a random token for it and stores only its hash on the run (`runs.tokenHash`). The runner hands the run's process that token (`ATLAS_RUN_TOKEN`), not the device key, and `atlas-mcp.mjs` uses it when it is there. A call with the token is exactly the run's agent: an `agent` naming any other is refused, and leaving it out is fine. It reaches no more than the agent, its device owner and the run's starters can. It works only while the run is running and its runner has been heard from in the last 30 minutes. It cannot drive the runner (`runner_poll`, `run_claim`, `run_update`), so a run cannot end itself with it, and it never reads history.
2. **The device.** The process could still read the device key from disk, so while a run someone other than the owner started is held on a device, every call with that device's key, or with any of its runs' tokens, under any agent name, is cut to the starters of all such runs, and history is closed to it (`/api/agent` and `/api/history` alike). Held runs are read through an index (`runs.by_deviceKeyId_and_releasedAt_and_heartbeatAt`), at most 50; with more, nothing restricted is reachable.

A run is held from its claim until its runner lets go of it. With the claim (`hold: true`) the runner also gets a release secret that it keeps to itself; its last report, sent once the process has exited, carries it and lets go (`runs.releasedAt`). A report without it, which is what the process could send with the device key, still ends the run (the runner itself uses that key), but the device stays narrowed while the runner keeps reporting the process. The runner sends a heartbeat for each run at least every 5 minutes, output or not, so a quiet run stays held; one whose runner has not been heard from for 30 minutes (a runner that crashed) stops counting, and its token stops working.

An agent narrowed to someone else's run starts runs (`atlas_summon`) only for that person: the new run's starter is them, under their run limits, never the device owner. Narrowed to more than one person's runs, it cannot start one until they end.

Older kits keep working. A runner from before sealed runs ignores the token, so its runs' processes keep the device key and the device layer applies to them; it sends no release secret, so a run is let go of when it ends; and it reports only when output changes, so a quiet run on it stops counting after 30 minutes. Devices update themselves to a kit that seals runs between runs. A sealing runner on a hub from before sealed runs gets no token from the claim and hands its process the device key, as before.

A run reports only somewhere no wider than its issue and channel: where it was asked, else a channel in the issue's folder, else the project's general when nothing is restricted. With nowhere that narrow, the end of its output goes only to the person who started it, in their inbox, and stays on the run. A post linked to an issue is refused in a channel wider than the issue's folder, and an agent's post about an issue with no channel named goes to the narrowest suitable one. An agent can only be started on an issue or channel whose folder lets it in.

The rule lives in one place, `convex/lib/access.ts`:

- `access(ctx, member)` reads the workspace's folders once per request and works out which ones shut the member out. `at(place)` is `permsFor` for one thing where it is filed, or nothing at all inside a closed folder; `docPlace(doc)` finds a doc's top page; `seesNotice(n)` says whether an inbox item still points at something visible.
- `permsAt` and `assertCanAt` are the one-call forms. Inside a closed folder, things are "not found", never "forbidden".

Because the check runs on every read, moving something into or out of a restricted folder, or changing a list, takes effect at once. The queries read the folders (and the item), so the change notice for that write wakes every live view that showed it.

## Who may change what

- Anyone who can edit something in a project adds, renames, nests, reorders and deletes its folders, and files what they can edit into folders they can see.
- Only owners and admins restrict a folder or change its list. A move by anyone else (a folder, an item, or a folder's contents when it is deleted) must leave who can see it, and everything below it, exactly as it was, wider or narrower; otherwise only an owner or admin may make it. Who sees what is the same kind of decision as room codes and roles, which are theirs already; letting any editor do it would let one member quietly hide work from, or open it up to, the rest.
- Deleting a folder never deletes what is in it: its folders and items move up to its parent (or the top of the project).

## Every read path

| Path | How |
| --- | --- |
| Sidebar, project overview, mentions of channels (`workspaces.get`) | channels and folders filtered by `access` |
| Issue lists, boards view, counts, My issues (`issues.list`, `issues.mine`) | each issue checked |
| Direct fetches: `issues.get`, `docs.get`, `boards.load/ops/media`, `messages.list/thread/channel`, doc sync (`prosemirror.ts`) | `permsAt` / `docPlace` |
| Writes: post, edit, resolve, comment, update, move, delete, doc and board edits, channel changes | `assertCanAt` |
| Search and jump to (`search.all`) | each hit checked; folders are hits too |
| Inbox and its count (`inbox.list`, `inbox.unreadCount`) | `seesNotice` |
| Runs (`runs.list`, `summon`) and agent hand-offs (`onAgentAddressed`) | runs about hidden issues or channels are left out; an agent is not handed words from a folder it is not in |
| Agent API: checkin, messages, thread, resolve, post, issues, issue, docs, doc_read, doc_write, boards, board_read, board_add, runs, folders | the same helpers |
| Agent live feed (`agentLive.feed`) | through the agent API's `messages` |
| An agent | its access is cut to its device owner's, to the starters of other people's runs held on its device, and with a run's token to that run's starters (`partiesOf`) |

Anything hidden is answered exactly as anything missing (an issue key, a doc or board title, a thread). Channel names clash only with channels you can see, so a hidden one is never revealed by a name.

## Known limits

- Board images are served from permanent storage URLs. Anyone who once had a board's URL for an image keeps it after the board moves into a folder they cannot see.
- **Runs are sealed in Atlas, not on the machine they run on.** What is guaranteed: a run's process gets its own token, never the device key; the token speaks only as the run's agent, reaches no more than the run's starter and the device owner can, cannot end its run or drive the runner, never reads history, and stops working when the run ends or its runner goes quiet for 30 minutes. Because the process could still read the device key from disk, every call with that key, under any agent name, is held to the same while someone else's run is going on the device, history included, and the run keeps counting until the runner itself lets go of it. What Atlas cannot seal: a run executes as the device owner's OS user, so allowing someone to start runs on your machine also exposes whatever that user can read on disk, such as your files, other tools' logins, and other processes' command lines and environments. Atlas narrows that only through the runner's `dirs` allowlist (where a run may start) and each CLI's own sandbox (Codex's `workspace-write`, Claude Code's permission mode), and neither is a hard wall. Allow only people you would trust with that account. The Agents page says so under "Who can start runs".
- A device still on a kit from before sealed runs hands its runs the device key and sends no heartbeat for a run that prints nothing, so such a run stops narrowing the device after 30 minutes of silence, and its process can end it and lift the narrowing. This lasts until the device updates itself, which it does only between runs.
- A run's process that outlives its runner (a runner killed without its children) stays counted for 30 minutes after the runner's last heartbeat, not until it exits.
- A long-lived agent session with no runner (an MCP client someone keeps open) acts with its own access, cut to its device owner's, on whatever it reads, including requests from people outside a folder in open channels. Only runs carry their starter's access.
- Live updates ping a topic when something changes. A member outside a folder can learn that some table changed in the workspace, and when, but never what or where.
- History (imported Claude Code and Codex transcripts) is private to its owner and is not workspace content, so folders do not apply to it. It is closed to every run's token, and to its device's key while someone else's run is going there.

## Agents

`atlas_folders` lists folder paths; `atlas_folder_add` adds one; `atlas_file` moves an issue, doc, board or channel into a folder (or out, with `folder: ""`); `atlas_channel_add` adds a channel. `atlas_issue_add`, `atlas_doc_write` and `atlas_board_create` take `folder`, and `atlas_issues`, `atlas_docs` and `atlas_boards` filter by it. Folders are named by path, `"Marketing / Campaigns"`, or by a name only one folder has.
