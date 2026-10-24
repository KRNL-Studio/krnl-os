# Issues

Issues are a project's work items: create one from the list, triage it (status, priority,
assignee) in place, and open it to read or comment.

## Sub-features

- `issue-create` makes an issue from the list, with the `C` shortcut or a status group's button.
- `issue-triage` changes status, priority and assignee from a row.
- `issue-filter` narrows the list by text and assignee.
- `issue-views` switches between List and Board.
- `issue-open` opens the detail page at `/w/<ws>/p/<project>/issues/<id>`.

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
- **Filter.** `getByRole('textbox', { name: 'Filter issues' })`; assignee is the combobox
  `Assignee filter` (Everyone, Assigned to me, Assigned to agents, Unassigned).
- **Views.** Group `View` holds pressed-state buttons `List` and `Board`.
- **Proof.** `shot('issues-after')` and the `issues:list` read-back.
- **Copy branch name.** On an issue's page, the header button `Copy branch name` (icon only, same
  name, on a phone) puts `<key>-<few words of the title>` on the clipboard, for example
  `lau-1-write-launch-checklist`, and toasts "Branch name copied". Grant the page
  `clipboard-read` and `clipboard-write` to read it back. An agent's `issue_update {claim: true}`
  returns the same string as `suggested_branch`.

## Gotchas

- The create toast is not proof; read the issue back through `issues:list`.
- Keys come from the project (`LAU-<n>`); the seed uses `LAU-1`, so a first new one is `LAU-2`.
- Press `C` with focus on the page, not in a textbox.

## Bounded work queue

- In `View`, choose `Work queue`. On a phone, choose `Work queue` from `Issue view`.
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
