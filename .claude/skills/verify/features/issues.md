# Issues

Issues are a project's work items: create one from the list, triage it (status, priority,
assignee) in place, and open it to read or comment.

An issue opens on a sheet over the list, and the list stays where it was. Its status, priority, assignee and due date
are one sentence under the title, and each underlined part is the control that changes it.

On a phone, press and hold a row, or swipe it to the left, for its actions. Select ticks it; then tap rows to
tick more. The cross at the top clears them. A tablet has Select in the same menu.

## Sub-features

- `issue-create` makes an issue from the list, with the `C` shortcut or a status group's button.
- `issue-triage` changes status, priority and assignee from a row.
- `issue-filter` narrows the list by text, assignee, status, priority and label, orders it, and keeps
  views (the address holds the view; saved views are private to each person).
- `issue-views` switches between List and Board.
- `issue-open` opens the issue over the list at `/w/<ws>/p/<project>/issues/<id>`. The address keeps the list's filters.
- `issue-bulk` ticks several issues on the list or board and changes them at once, or moves them to
  another project.

## How to get to it (user POV)

- Open Launch in the sidebar, or on a phone from Projects in the bar. Choose Issues in the section menu.
- "Issues" in the sidebar lists the ones assigned to you across projects.
- Press `C` on the issues page; `J`/`K` move, `Enter` opens, `/` filters.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `issues` from `info`.

- **Helper.** `issuesOf(ctx)` in `journeys/issues-list.mjs` finds the list, a row by its title and the sheet, opens and
  closes an issue, points at a row (its controls show then), and picks from its menu at both sizes.
- **Open the list.** `page.goto(url(state.routes.issues))`, then `settle()`. The group `Issues`
  has a list item with the key `LAU-1` and the link `Write the launch checklist`. Each status is a region.
- **Create.** Click `getByRole('button', { name: 'New issue', exact: true })`. Fill `getByPlaceholder('Issue title')` and press Enter. A toast says
  "LAU-2 created".
- **Confirm.** `rpc('query', 'issues:list', { projectId: state.ids.projectId })` contains the
  title, and the list shows a new row.
- **Triage.** On desktop point at a row, then choose its dots, its priority or its name. S and P open the first two for
  the keyboard's row, and I gives it to you. The row menu offers them too. In an open issue use its sentence.
  Close issue or Escape goes back to the list, with the keyboard on the row it came from.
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
- **Filter.** Press `/` or open Filter beside the heading. The button reports how many filters
  are set. Choose a field and its values. The chips below the heading let you edit or
  clear them. Check the address after changing status, priority or label.
- **Display.** Open Display (on a phone it is in Filter). The View control beside it switches between List and
  Board. Work queue is a switch in Display, and joins the View control once an issue is queued. In the list, use Order by and Order direction to sort. Show done and canceled opens
  both groups. The board keeps its own order.
- **Saved views.** In Display, fill Name for the view. Choose Save or Replace. More actions for
  each saved view offers Rename and Delete. Read back with
  `rpc('query', 'issueViews:list', { projectId })`. Each person has their own views.
- **Phone.** Use the same menus. Tap an issue to read it, then Close issue to return.
- **Proof.** `shot('issues-after')` and the `issues:list` read-back.
- **Change many at once.** Each list row and board card has a checkbox, shown on hover, on focus and once anything is ticked. Shift-click ticks a range; `X`
  ticks the row under the cursor and Escape clears them. On a phone use Choose in a row's menu, then tap rows. The toolbar `Selected issues` says `3 selected` and holds `Status`,
  `Priority`, `Assignee`, `Due date`, `Labels` and `Move` (exact names: `Move them` is in its
  popover). A change toasts `Updated 3 issues` (`, skipped 1` with the keys and reasons) with an
  `Undo` that toasts `Undone.` and keeps anything changed since. `Labels` has the textbox `Label`
  (match with `getByLabel`, since its suggestions make it a combobox), `Add label` and
  `Take it off`. `Move` has the select `Project to move them to`, `Folder` when that project has
  folders, and `Move them`, which toasts `Moved 1 issue to Ops`; the issue gets a key there and its
  old key still finds it. Read back with `issues:get`. `features/issues/bulk.mjs` (with and without
  `--phone`) drives it.
  Past 500 issues (KOB-153), `Select all (620)` in the toolbar ticks every row shown, and a
  change goes on in the background: the bar becomes a status reading `Updating 500 of 620…`, the
  toast says `Updated 620 issues` (`, skipped 2 you can't edit`), and its `Undo` shows `Putting back …`
  and toasts `Undone. 1 later change kept.` `journeys/issues-background-bulk.mjs` drives it, with and
  without `--phone`. An open status lists 1,000 issues at most (`OPEN_MAX`).
- **Copy branch name.** In an issue's More actions, `Copy branch name` puts `<key>-<few words of the title>` on the clipboard, for example
  `lau-1-write-launch-checklist`, and toasts "Branch name copied". Grant the page
  `clipboard-read` and `clipboard-write` to read it back. An agent's `issue_update {claim: true}`
  returns the same string as `suggested_branch`.
- **Claims (KOB-14).** After an agent's `issue_update {claim: true}`, a line under the sentence says who holds it
  and when that lapses. Another agent's status or assignee change is refused with a message
  naming the holder and the lapse time. To see "Claim lapsed" without waiting, move the session's
  `lastSeenAt`, the agent's `agentStatus.lastSeen` and the issue's `claim.at` back 31 minutes in
  this checkout's verify schema. An agent's change does not reach an open issue page live here:
  reload it.

## Gotchas

- The create toast is not proof; read the issue back through `issues:list`.
- Keys come from the project (`LAU-<n>`); the seed uses `LAU-1`, so a first new one is `LAU-2`.
- Press `C` with focus on the page, not in a textbox.
- Only the rows near the screen are in the page. Scroll to a row, filter for it or open its address.
- The app says "To do" wherever it names the status; the data, the history lines and the AIs say "Todo".
- Filter icons are decorative inside the menus; match items by their words (`/^High$/`), not "High High".
- The router shows an address change a moment late. Wait for the list to change (poll the titles)
  before reading it; reading straight after a click sees the old order.
- Done and Canceled stay folded unless the status filter asks for them; then the group opens.

## Bounded work queue

- Turn on `Work queue` in Display. Once an issue is queued, a wide window has it in `View` too.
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
