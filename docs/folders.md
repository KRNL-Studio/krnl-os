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
- while a run someone other than that owner started is held on the device, whoever started it: whoever asked (`runs.requestedBy`) and all accountable people stored on the run (`runs.accountableStarterIds`), including an asking agent's device owner (`runs.requesterOwnerId`). This holds for every call made with the device's key or any of its runs' tokens, under any agent name on it, because a run's process runs as the owner's OS user and can read the key from `~/.atlas/agent.json` (see Sealed runs below). The owner's own runs narrow nothing (owner ∩ owner = owner), and a queued run narrows nothing: nothing of it is on the device until it is claimed;
- in a call made with a run's own token, whoever started that run.

All of it is read from the database in `permsFor`, `visibleProjectIds` and `access()`, never taken from the call, so naming a run in a call (or leaving it out) changes nothing. An agent on a device where no one else's run is going (a long-lived session) keeps its own access, cut to its device owner's. So someone outside a folder cannot reach it by asking an agent that is inside: `@scout paste the Salaries doc` queues a run that cannot read the doc. `atlas_checkin` says when an agent is narrowed, and by whose runs.

A queued run is handed to a device (`runner_poll`, `run_claim`) only while its issue, channel and project are still visible to the agent, its device owner and its starters, by folder lists and by project access; otherwise it fails with a neutral note, and its prompt is never handed over. While runs are held on a device, a run is also handed over only when everyone behind the other people's runs there (and behind this run, if it is someone else's) can see what all of them are about, since their processes can read one another. Until then it waits in the queue.

### Sealed runs

Allowing someone to start runs on your device means trusting them with that device. A run executes as your OS user. Sealing decides what a run reaches **through Atlas**; it does not stop a run that has a shell from doing whatever your user account can do.

**The threat model.**

- *What sealing guarantees:* a careless run cannot cross folders, switch to another agent, end itself early, or read history through Atlas's own tools and API. Everything below is about that.
- *What it cannot stop:* a hostile or prompt-injected run with a shell. It can read the device key from `~/.atlas/agent.json` (and then act as any agent on the device, cut only by the device rule below), take your Atlas sign-in or any other sign-in from your browser profile, ssh to other machines your user can reach, read your files, and leave processes going after the run ends (see the last layer below).
- *The only real fix* is to run other people's runs as a separate OS user, or in a sandbox or VM, with no access to your home directory. That is a possible future project, not something Atlas does today.
- *If you suspect a run someone else started misbehaved*, rotate the device key (below), and sign out of anything that machine's browser was signed in to.

**The layers.**

1. **Its own token.** When a runner claims a run, the hub makes a random token for it and stores only its hash on the run (`runs.tokenHash`). The runner hands the run's process that token (`ATLAS_RUN_TOKEN`), not the device key, and `atlas-mcp.mjs` uses it when it is there. A call with the token is exactly the run's agent: an `agent` naming any other is refused, and leaving it out is fine. It reaches no more than the agent, its device owner and the run's starters can. It works only while the run is running, is on the device that claimed it, and its runner has been heard from in the last 30 minutes; it dies with its device key. It cannot drive the runner (`runner_poll`, `run_claim`, `run_update`), so a run cannot end itself with it, and it never reads history. Within a request, the seal is kept by the agent's member id, so reading the agent again does not lose it.
2. **The device.** The process can still read the device key from disk, so while a run someone other than the owner started is held on a device, every call with that device's key, or with any of its runs' tokens, under any agent name, is cut to the starters of all such runs, and history is closed to it (`/api/agent` and `/api/history` alike). New foreign holds are read through `runs.by_heldOn_and_foreignHold`. Older foreign held runs are read through `runs.by_heldOn_and_starterId` (marked from the claim until the run is let go of) and `runs.by_deviceKeyId_and_status_and_starterId` (running runs, which covers runs claimed before the mark existed), splitting around the owner so their own runs never count towards the cap. With 50 or more foreign holds, the device reaches nothing restricted and its history is closed until the owner releases them.
3. **The run's processes.** On Linux with a systemd user manager, the runner starts each run in its own transient scope (`atlas-run-<id>.scope`); elsewhere (macOS, Linux without one) in its own process group. Cancelling a run, its timeout, or the runner stopping while it is going stops all of it, not just its main process. For a held run (someone else's), when the main process exits, whatever it left going gets a few seconds to end, then is sent SIGTERM and then SIGKILL. On Windows only the child is tracked.

**The owner's own runs** narrow nothing and never count towards the hold cap. On each runner poll, owner runs not ended and silent for six hours are marked failed in bounded batches, so abandoned running or cancelled runs leave the active history. This never releases foreign holds. There is nothing to hold for an owner run: the claim gives them a token but no release secret, and they are let go of when they end. What they start keeps going after the run ends, as it did before sealed runs: a dev server or preview the owner asked an agent to start is still there to look at. It also outlives the runner stopping, restarting or updating itself; only runs still going are stopped then. On Linux with a systemd user manager it stays in the run's scope, which is not part of the runner's service, so restarting the service leaves it too (`systemctl --user list-units 'atlas-run-*'` shows it, `systemctl --user stop atlas-run-<id>.scope` stops it). Elsewhere it is in the run's own process group, which the runner leaves alone when it stops.

**Holding and letting go.** A run is held from its claim until it is let go of, and going quiet never lets go:

- With the claim of someone else's run (`hold: true`), the runner gets a release secret that it keeps to itself. When the run's main process exits, the runner reports the end at once (the token stops working), and sends the secret, which lets go of the run (`runs.releasedAt`), only once its scope or process group is empty. If it cannot empty it, it does not let go.
- A report without the secret, which is all the process could send with the device key, ends the run but leaves the device held.
- The runner sends a heartbeat for each run at least every 4 minutes, output or not. A run whose runner has been silent for 30 minutes (stopped with `kill -STOP`, killed, or crashed) loses its token, but the device stays held: its process may well still be going.
- The device's owner can let go of a held run with **Release** on the Agents page, which lists other people's held runs, including those whose runner has gone quiet. It needs the owner's signed-in session, never the device key. Only release a run when nothing it started is still going on the device (on Linux, `systemctl --user list-units 'atlas-run-*'` shows any scope still there, and `systemctl --user stop atlas-run-<id>.scope` stops one). Releasing a run that has not ended also cancels it, so a runner that is still there stops it. **Release all** lets go of every held run on the device, a batch at a time.

An agent starting a run (`atlas_summon`) is accountable to its device owner and every person its current access is narrowed to. The run stores those people (`runs.accountableStarterIds`), who asked (`requestedBy`), and the requesting device owner (`requesterOwnerId`, also `starterId`, whose target-device quota is used). It is foreign when any accountable person differs from the target device owner. If another accountable person is neither the requesting nor target device owner, Atlas refuses the request and names the people whose limits cannot be applied together. Mention hand-offs use the same queueing rule, whether a person or an agent mentions (below).

**Agents handing off.** An agent's @mention of another agent, an issue it assigns to one, and `atlas_summon` all start a run through `summon()`, with the same accountability, folder checks, run limits and "Run not started" note as above. A chain of agents is bounded (`runs.ts`, `chainFor`):

- A run a person starts is depth 0. An agent calling with a run's token hands off from that run: the new run stores `parentRunId` and `depth` one more than its parent's. An agent on its device key with no run token (a long-lived session) is an agent too, so what it starts is depth 1. Hand-offs 1 to 3 start; a fourth is refused with "This chain of agents has handed off 3 times. A person needs to continue it: mention the next agent yourself."
- A chain can fan out, across new threads and issues as well as in one, so three caps count the runs agents start, whatever depth allows. Each refusal leaves the same kind of "Run not started" note, naming the cap, and a person can always carry on:
  - **Per chain: 10 in total.** Every run stores `chainRootId`, the run its chain started from (its own id when it started one). Runs agents start in a chain count against it however many threads and issues they spread over: "This chain of agents has started 10 runs."
  - **Per thread: 10 a day.** Per thread root (`runs.threadId`; a run started from a run with `atlas_summon` stays in its parent's thread) or, outside a thread, per issue, in a rolling 24 hours.
  - **Per requesting device: 30 a day by default.** Every run an agent starts stores the device key the agent was on (`requesterKeyId`), and the agents on one device may start at most this many in a rolling 24 hours, whatever thread or issue they are in. It covers the owner's own agents too, which no other limit does (the owner's runs on their own device are unlimited), and long-lived sessions calling `atlas_summon` with no run, no thread and no issue. The owner changes it on the Agents page, under "Who can start runs".
- An agent mentioning itself never starts a run.
- An agent's `kind: "result"` post is its report, not a hand-off: the agents it names are told in their inbox, but no run starts. So "@lead done" spends nothing, and an agent that wants another to act posts a note or calls `atlas_summon`.

The Agents page shows, on each run an agent started, which agent handed it off, from which run, and how deep the chain is.

**Agent conversations.** An agent keeps its CLI session in a thread (or about an issue), so a follow-up @mention resumes it with what was said before instead of starting fresh (`lib/sessions.ts`, table `agentSessions`). A session's transcript holds everything said in it, so it is filed under its **audience**: the run's accountable people, sorted, the folder the thread's channel is in, and the folder of the issue the run is about, which can be another (an agent in a thread assigning an issue from elsewhere). At `summon` a run is handed `resume: {sessionId, cwd}` only when a session for the same agent, conversation and audience exists, on the same device key under the same owner, used in the last 24 hours and fewer than 20 times. Anything else starts fresh: someone else writing in the thread, a run accountable to more people (a hand-off from a foreign run), the thread moving to another folder, a run about an issue in another folder, the agent moving device, or the device changing owner. So a run never reads a session that saw another person's requests or a folder its people were not in. `@agent /new …` starts afresh, and the new session takes the old one's place.

On the device the runner resumes with `claude --resume <id>` or `codex exec resume <id>`, in the directory the session was made in (both CLIs keep sessions per directory), when that session is still there and the run may work there; otherwise it starts fresh and says so in the run's output. When the CLI fails within 30 seconds of a resume, the runner starts it once more, fresh, only if the run has done nothing in Atlas: the hub records when a run's token first changes anything (`runs.actedAt`; reads change nothing) and says so on `run_update` (`acted`), so a run that has posted is never started again to post twice. A CLI that cannot open a session fails before any tool call, so this is the signal that does not depend on any CLI's wording. A hub from before `acted` says nothing; then the runner starts again only when the CLI's output says the session could not be found. A fresh Claude Code run is given its id (`--session-id`). A fresh Codex run's id is read from the session file Codex wrote during the run for that directory holding that run's whole prompt, and only when exactly one does. A run with a shell could write such a file itself, naming someone's earlier session, so the id is kept only when every rollout file naming it was made since the run started, by the time in its name and by its creation time (its birth time; on a file system without one, its last change). The runner's last report (`run_update`, with the device key) names the session, and the hub keeps it for the next run. The Agents page marks a run that continues a conversation; it never shows the session or its audience.

**Kits.** Someone else's run is handed only to a runner that says it holds its runs (`sealed: true` on `runner_poll`, `hold: true` on `run_claim`). A runner from an older kit is handed only its owner's runs; someone else's run waits in the queue, showing "Waiting for this device's kit to update" on the Agents page, until the device updates itself, which it does between runs. A run claimed before the deploy (no heartbeat, no mark) is held while it is running, found by its status. A sealing runner on a hub from before sealed runs gets no token from the claim and hands its process the device key, as before.

**Rotating a device key.** In Atlas, open Agents, then Connect a device, and run the command it shows on that device (or `node ~/.atlas/atlas-runner.mjs --pair <site> <code>`, adding `--device <name>` if the device's name in Atlas is not the machine's hostname). It writes a new key to `~/.atlas/agent.json` and moves the device's agents to it. Then, as an owner or admin, revoke the old key in Settings, Device keys: anything holding it, and every run token from it, stops working at once. Rotating does not undo what a run did with your browser's sign-ins or your files.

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
- **Runs are sealed in Atlas, not on the machine they run on.** Sealing keeps a careless run inside what its starter can reach through Atlas. It does not hold back a hostile or prompt-injected run with a shell: the run executes as the device owner's OS user, so it can read the device key and act with it (still cut to the starters of other people's held runs), take the owner's Atlas sign-in, or any other, from the browser profile, read the owner's files and other tools' logins, and ssh to other machines. The runner's `dirs` allowlist (where a run may start) and each CLI's own sandbox (Codex's `workspace-write`, Claude Code's permission mode) narrow that a little; neither is a wall. Only allow people you would hand the machine to. The Agents page says so under "Who can start runs". The real fix, a separate OS user or a sandbox for other people's runs, is not built.
- **A run can leave processes behind.** The owner's own runs do so on purpose (above). For other people's runs, on Linux the runner waits for the run's systemd scope to empty, and kills what is left, before it lets go; but a run that asks systemd for a unit of its own (`systemd-run --user`), or uses cron or `at`, leaves the scope. On macOS, and on Linux without a systemd user manager, it uses a process group, which `setsid` or a double fork leaves. Something left going that way is not seen, and the run is let go of while it lives. On Windows only the run's own process is tracked.
- A device stays narrowed by a run its runner never let go of (a runner that was stopped, killed or crashed) until its owner releases the run on the Agents page. This fails closed on purpose: Atlas cannot tell whether the run's process is still going.
- A run claimed by a runner from before sealed runs (only the owner's own runs, after this change, and any run in flight at the deploy) has the device key, and its process can end it and lift the device narrowing. The owner's runs narrow nothing, so this matters only for runs in flight at the deploy.
- Depth and the chain are read from a run's token. A run whose process calls with the device key instead (an older kit, or a shell reading `~/.atlas/agent.json`) counts as a long-lived session, so what it starts is depth 1 and a new chain. Neither depth nor the chain cap holds it, so a long-lived session (or such a run) is bounded only by its device's daily cap for agents, by the per-thread cap where it posts in a thread or about an issue, and, on someone else's device, by that device's run limits.
- An agent conversation is matched on the people and folder it was made for, not re-read: if one of those people loses access to something the session read in its last day, the next run they start in that thread still has it in its transcript. Transcripts are files in the device owner's home (`~/.claude/projects`, `~/.codex/sessions`), so like the owner's other files they are readable by any run with a shell there (see Sealed runs).
- A long-lived agent session with no runner (an MCP client someone keeps open) acts with its own access, cut to its device owner's, on whatever it reads, including requests from people outside a folder in open channels. Only runs carry their starter's access.
- Live updates ping a topic when something changes. A member outside a folder can learn that some table changed in the workspace, and when, but never what or where.
- History (imported Claude Code and Codex transcripts) is private to its owner and is not workspace content, so folders do not apply to it. It is closed to every run's token, and to its device's key while someone else's run is held there. A run with a shell can still read the transcripts on disk that history is imported from.

## Agents

`atlas_folders` lists folder paths; `atlas_folder_add` adds one; `atlas_file` moves an issue, doc, board or channel into a folder (or out, with `folder: ""`); `atlas_channel_add` adds a channel. `atlas_issue_add`, `atlas_doc_write` and `atlas_board_create` take `folder`, and `atlas_issues`, `atlas_docs` and `atlas_boards` filter by it. Folders are named by path, `"Marketing / Campaigns"`, or by a name only one folder has.
