# Issues

Issues are a project's work items: create one from the list, triage it (status, priority,
assignee) in place, and open it to read or comment.

## Sub-features

- `issue-create` makes an issue from the list, with the `C` shortcut or a status group's button.
- `issue-triage` changes status, priority and assignee from a row.
- `issue-filter` narrows the list by text, assignee, status, priority and label, orders it, and keeps
  views (the address holds the view; saved views are private to each person).
- `issue-views` switches between List and Board.
- `issue-open` opens the detail page at `/w/<ws>/p/<project>/issues/<id>`.
- `issue-bulk` ticks several issues on the list or board and changes them at once, or moves them to
  another project.

## How to get to it (user POV)

- Sidebar: open the project ("Launch"), then "Issues".
- "My issues" in the sidebar lists the ones assigned to you across projects.
- Press `C` on the issues page; `J`/`K` move, `Enter` opens, `/` filters.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `issues` from `info`.

- **Open the list.** `page.goto(url(state.routes.issues))`, then `settle()`. A heading "Issues"
  and a group named `LAU-1: Write the launch checklist`.
- **Create.** Click `getByRole('button', { name: /New issue/ })` (its name includes the shortcut
  hint, "New issue C"). Fill `getByPlaceholder('Issue title')` and press Enter. A toast says
  "LAU-2 created".
- **Confirm.** `rpc('query', 'issues:list', { projectId: state.ids.projectId })` contains the
  title, and the list shows a new row.
- **Triage.** In the row's group, buttons are named `Priority: High. Change priority`,
  `Status: Todo. Change status` and `Unassigned. Assign someone`.
- **Assigning an agent asks first.** Picking an agent (in a row, on the issue page, or New issue's
  Create) opens the dialog `Start a run?` with `Cancel` (`Back to issue` in New issue) and
  `Assign and start run` (`Create and start run`), plus the checkbox
  `Don’t ask again for this agent (<own name>)`. Nothing is saved until it is confirmed. It names
  where the agent runs (a named agent's host device, from `runLimits:availability`). It does not ask
  when nothing would start: a person, the assignee it already has, an agent with no runner (it only
  finds the issue in its inbox), a device that refuses you, or a project where you may not use agents.
  The work queue's **Add to queue** names its worker in its own form and starts no run, so it does
  not ask either. A dev mode site's **Assign to** does not ask; the site says each pin starts a run.
  `journeys/assign-confirm.mjs` (with and without `--phone`) drives all of it with a disposable
  device agent.
- **Filter.** `getByRole('textbox', { name: 'Filter issues' })`; assignee is the combobox
  `Assignee filter` (Everyone, Assigned to me, Assigned to agents, Unassigned).
- **Status, Priority, Label.** Menu buttons in `.issue-filters` named `Status`, `Priority` and `Label`
  (plus the chosen value, so match `/^Status/`). Their items are `menuitemcheckbox`: `Not done` (every
  status but Done and Canceled), then each status, priority or label. Several can be ticked: any of
  them within one menu, all of them across menus. Escape closes the menu; the address gains
  `?status=todo&priority=2&label=seo`.
- **Sort.** The `Sort` menu button (named `Sort: Title, A to Z` once chosen). Items are
  `menuitemradio`: Board order, Priority, Updated, Created, Due date, Title, then the direction
  (`A to Z`, `Highest first`, `Soonest first`...). Shown on the list only; the board keeps its order.
  The address gains `sort=title` and `dir=desc` for the second direction.
- **Views.** The `Views` button opens a popover (role `dialog`) with `Name for the view`, `Save`
  (`Replace` when the name exists), and for each saved view `Rename <name>` and `Delete <name>` then
  `Delete` to confirm. Read back with `rpc('query', 'issueViews:list', { projectId })`. Views are
  private: another person sees none of them.
- **Phone.** One `Filter` button (named `Filter, 3 on` when filters are set) opens the dialog
  `Filter and sort`: checkboxes for status, priority and label, `Pins`, the assignee select, two
  selects `Sort by` and `Sort order`, the saved views, and `Clear` and `Show N issues` pinned at the
  bottom. Tap with `.tap()`; a menu or the sheet needs Escape to close. The selects here and in `Move`,
  `Issue view` and the work queue are system Selects: click the `combobox`, then the `option` by its label.
- **Journey.** `features/issues/filters.mjs` (with and without `--phone`) drives all of the above and
  checks each result against the address and `issues:list` / `issueViews:list`.
- **Views.** Group `View` holds pressed-state buttons `List` and `Board`.
- **Proof.** `shot('issues-after')` and the `issues:list` read-back.
- **Change many at once.** On desktop each list row and board card has a checkbox
  `Select <KEY>`, shown on hover, on focus and once anything is ticked. Shift-click ticks a range; `X`
  ticks the row under the cursor and Escape clears them. On a phone, `Select` (then `Done`) turns the
  rows into checkboxes. The toolbar `Selected issues` says `3 selected` and holds `Status`,
  `Priority`, `Assignee`, `Due date`, `Labels` and `Move` (exact names: `Move them` is in its
  popover). A change toasts `Updated 3 issues` (`, skipped 1` with the keys and reasons) with an
  `Undo` that toasts `Undone.` and keeps anything changed since. `Labels` has the textbox `Label`
  (match with `getByLabel`, since its suggestions make it a combobox), `Add label` and
  `Take it off`. `Move` has the select `Project to move them to`, `Folder` when that project has
  folders, and `Move them`, which toasts `Moved 1 issue to Ops`; the issue gets a key there and its
  old key still finds it. Read back with `issues:get`. `features/issues/bulk.mjs` (with and without
  `--phone`) drives it.
  Past 500 issues (KOB-153), `Select all matching (620)` in the toolbar ticks every row shown, and a
  change goes on in the background: the bar becomes a status reading `Updating 500 of 620…`, the
  toast says `Updated 620 issues` (`, skipped 2 you can't edit`), and its `Undo` shows `Putting back …`
  and toasts `Undone. 1 later change kept.` `journeys/issues-background-bulk.mjs` drives it, with and
  without `--phone`. An open status lists 1,000 issues at most (`OPEN_MAX`).
- **Copy branch name.** On an issue's page, the header button `Copy branch name` (icon only, same
  name, on a phone) puts `<key>-<few words of the title>` on the clipboard, for example
  `lau-1-write-launch-checklist`, and toasts "Branch name copied". Grant the page
  `clipboard-read` and `clipboard-write` to read it back. An agent's `issue_update {claim: true}`
  returns the same string as `suggested_branch`.
- **Claims (KOB-14).** After an agent's `issue_update {claim: true}`, the properties show a `Claim`
  row under Assignee: `Session <handle>` (or the agent's name when it sent no session) and
  "lapses in 30 minutes". Another agent's status or assignee change is refused with a message
  naming the holder and the lapse time. To see "Claim lapsed" without waiting, move the session's
  `lastSeenAt`, the agent's `agentStatus.lastSeen` and the issue's `claim.at` back 31 minutes in
  this checkout's verify schema. An agent's change does not reach an open issue page live here:
  reload it.

## Gotchas

- The create toast is not proof; read the issue back through `issues:list`.
- Keys come from the project (`LAU-<n>`); the seed uses `LAU-1`, so a first new one is `LAU-2`.
- Press `C` with focus on the page, not in a textbox.
- After a filter menu closes the focus is on its button: `J`/`K` still move the cursor, but `Enter`
  acts on the button. Blur it (or click the page) before pressing `Enter` to open an issue.
- Filter icons are decorative inside the menus; match items by their words (`/^High$/`), not "High High".
- The router shows an address change a moment late. Wait for the list to change (poll the titles)
  before reading it; reading straight after a click sees the old order.
- Done and Canceled stay folded unless the status filter asks for them; then the group opens.

## Bounded work queue

- In `View`, choose `Work queue`. On a phone, choose `Work queue` from the `Issue view` combobox.
- `Queue issue` selects an existing Todo or Backlog issue. Choose `Queue worker` and a different
  `Queue reviewer`, then set `Minutes per attempt` (5–240) and `Attempt limit` (1–5).
- `Add to queue` freezes the issue scope. Optional dependency checkboxes only offer earlier queue
  jobs in the same folder. A dependency unlocks after its assigned human reviewer accepts it.
- Cards are regions named `<KEY>: <title>`. Ready jobs can be claimed by their assigned worker
  or, if unassigned, another editor. Reviewers cannot claim their own jobs.
- An agent reads `work_queue {project}`, claims with `issue_update {id,claim:true}`,
  then reads the new revision and submits with `work_result
  {id,revision,summary,pull_request,evidence_url}`. An active run token attaches its verified run.
  Device keys and OAuth agent connections use the same operations. The queue starts no runner.
- A worker sees `Submit for review`. The assigned human reviewer fills `Review note <KEY>` and
  chooses `Accept result` or `Request changes`. Other people cannot accept the result.
- Expired attempts refuse results. A human editor can recover one with a reason or cancel the job.
  Recovery does not reset the attempt counter. The time budget does not kill a device process.
- Prove blocked → claimed → needs review → accepted → dependency ready, then reload and read
  `workQueue:list` through `/api`. PR/evidence links are records for human inspection; KRNL OS does
  not fetch them, verify their contents, merge PRs or deploy anything.
- A project holds at most 100 open queue jobs (queued, working or in review); accepted and canceled
  jobs never use capacity, however many issues the project has. The list shows open jobs first, then
  the latest closed, 100 at most, and says when more exist. Closed jobs keep their result and review
  in issue activity. Open jobs, and issues an open job depends on, cannot move folder. A canceled job
  hands its issue back for editing; an accepted job keeps the title and description it was reviewed on.
