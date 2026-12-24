import { useMutation } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { STATUSES } from './meta';
import { checklistProgress } from './checklist';
import { normaliseLabels } from './edit';

type Patch = Partial<
  Pick<
    Doc<'issues'>,
    | 'status'
    | 'priority'
    | 'title'
    | 'labels'
    | 'rank'
    | 'assigneeId'
    | 'description'
    | 'dueDate'
    | 'folderId'
    | 'duplicateOf'
    | 'ticks'
  >
>;

const ORDER: readonly string[] = STATUSES;
const CLOSED: readonly string[] = ['done', 'canceled'];

type Row = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
/** The server hands rows back by status, then rank, with the latest closed first. */
const inOrder = (a: Row, b: Row) =>
  ORDER.indexOf(a.issue.status) - ORDER.indexOf(b.issue.status) ||
  (CLOSED.includes(a.issue.status) ? b.issue.rank - a.issue.rank : a.issue.rank - b.issue.rank);

const personOf = (store: OptimisticLocalStore, workspaceId: Id<'workspaces'>, id?: Id<'members'> | null) => {
  const person = id ? store.getQuery(api.members.mentionable, { workspaceId })?.find((p) => p.id === id) : undefined;
  return person && { ...person, _id: person.id };
};

/** Show a change to an issue at once, in the list and on its own page; the server's answer replaces it. */
function applyToIssue(store: OptimisticLocalStore, issueId: Id<'issues'>, patch: Patch) {
  const one = store.getQuery(api.issues.get, { issueId });
  // A row says only how far the "Done when" list is. The issue's own page has what that comes from.
  const listed: Patch & Pick<Row['issue'], 'checklist'> =
    one && ('ticks' in patch || 'description' in patch) ? { ...patch, checklist: checklistProgress({ ...one.issue, ...patch }) } : patch;
  const change = <T extends { issue: Doc<'issues'> }>(row: T, patch: Patch) => {
    const issue = { ...row.issue, ...patch };
    return 'assigneeId' in patch ? { ...row, issue, assignee: personOf(store, issue.workspaceId, patch.assigneeId) } : { ...row, issue };
  };
  for (const q of store.getAllQueries(api.issues.list)) {
    const rows = q.value?.rows;
    if (!rows?.some((r) => r.issue._id === issueId)) continue;
    store.setQuery(api.issues.list, q.args, { ...q.value!, rows: rows.map((r) => (r.issue._id === issueId ? change(r, listed) : r)).sort(inOrder) });
  }
  for (const q of store.getAllQueries(api.issues.mine)) {
    if (!q.value?.some((r) => r.issue._id === issueId)) continue;
    // One given to somebody else stays until the server answers, as its page may be open.
    store.setQuery(api.issues.mine, q.args, q.value.map((r) => (r.issue._id === issueId ? { ...r, issue: { ...r.issue, ...listed } } : r)));
  }
  if (one) store.setQuery(api.issues.get, { issueId }, change(one, patch));
}

function updateIssue(store: OptimisticLocalStore, a: FunctionArgs<typeof api.issues.update>) {
  const patch: Patch = {};
  if (a.assigneeId !== undefined) patch.assigneeId = a.assigneeId ?? undefined;
  if (a.dueDate !== undefined) patch.dueDate = a.dueDate ?? undefined;
  if (a.description !== undefined) patch.description = a.description;
  if (a.status !== undefined) patch.status = a.status;
  if (a.priority !== undefined) patch.priority = a.priority;
  if (a.title !== undefined) patch.title = a.title.trim();
  if (a.labels !== undefined) patch.labels = normaliseLabels(a.labels);
  if (Object.keys(patch).length) applyToIssue(store, a.issueId, patch);
}

/** One this moment made, that the server has yet to give an id. */
export const isNew = (id: string) => id.startsWith('new-');

/** The number a project's next issue gets. The project says it when it is read, and the core tells nobody as it moves on, so the
 *  issues here may know better. */
function nextNumber(store: OptimisticLocalStore, projectId: string, said: number) {
  let next = said;
  for (const q of store.getAllQueries(api.issues.list))
    if (q.args.projectId === projectId) for (const { issue } of q.value?.rows ?? []) next = Math.max(next, (issue.number ?? 0) + 1);
  return next;
}

/** A new issue is in its list at once, last of its status, under the number its project gives next. Nothing can be done to it there
 *  until the server's own row takes its place. */
export function addIssue(store: OptimisticLocalStore, a: FunctionArgs<typeof api.issues.create>) {
  const here = store.getAllQueries(api.workspaces.get).find((q) => q.value?.projects.some((p) => p.project._id === a.projectId))?.value;
  const project = here?.projects.find((p) => p.project._id === a.projectId)?.project;
  if (!project) return;
  const now = Date.now();
  const number = nextNumber(store, a.projectId, project.nextIssueNumber);
  const row: Row = {
    issue: {
      _id: `new-${a.projectId}-${now}` as Id<'issues'>,
      _creationTime: now,
      workspaceId: project.workspaceId,
      projectId: a.projectId,
      number,
      title: a.title.trim(),
      status: a.status ?? 'todo',
      priority: a.priority ?? 0,
      labels: normaliseLabels(a.labels ?? []),
      creatorId: here.me._id,
      assigneeId: a.assigneeId,
      dueDate: a.dueDate,
      folderId: a.folderId,
      parentId: a.parentId,
      children: undefined,
      rank: Number.MAX_SAFE_INTEGER,
    },
    assignee: personOf(store, project.workspaceId, a.assigneeId),
    key: `${project.key}-${number}`,
  };
  for (const q of store.getAllQueries(api.issues.list))
    if (q.args.projectId === a.projectId && !q.args.filter && q.value)
      store.setQuery(api.issues.list, q.args, { ...q.value, rows: [...q.value.rows, row].sort(inOrder) });
}

export function useCreateIssue() {
  return useMutation(api.issues.create).withOptimisticUpdate(addIssue);
}

/** An issue this browser has, and who is acting on it. */
function onIssue(store: OptimisticLocalStore, issueId: Id<'issues'>) {
  const data = store.getQuery(api.issues.get, { issueId });
  const workspaceId = data?.issue.workspaceId;
  const me = workspaceId && store.getQuery(api.workspaces.get, { workspaceId })?.me;
  return me ? { data, me, people: store.getQuery(api.members.mentionable, { workspaceId }) ?? [] } : undefined;
}

export function addComment(store: OptimisticLocalStore, { issueId, body }: FunctionArgs<typeof api.issues.comment>) {
  const on = onIssue(store, issueId);
  if (!on) return;
  const now = Date.now();
  const said = {
    entry: { _id: `new-${now}` as Id<'issueActivity'>, _creationTime: now, issueId, authorId: on.me._id, kind: 'comment' as const, body: body.trim() },
    author: personOf(store, on.data.issue.workspaceId, on.me._id),
    names: Object.fromEntries(on.people.map((p) => [p.id, p.name])),
  };
  // The newest page is where it lands.
  for (const q of store.getAllQueries(api.issues.activity))
    if (q.args.issueId === issueId && q.args.paginationOpts.cursor === null && q.value?.pageStatus === null)
      store.setQuery(api.issues.activity, q.args, { ...q.value, page: [said, ...q.value.page] });
}

export function useComment() {
  return useMutation(api.issues.comment).withOptimisticUpdate(addComment);
}

export function tickItem(store: OptimisticLocalStore, { issueId, text, done }: FunctionArgs<typeof api.issues.check>) {
  const on = onIssue(store, issueId);
  if (!on) return;
  const { data, me } = on;
  const others = (data.issue.ticks ?? []).filter((t) => t.text !== text);
  store.setQuery(api.issues.get, { issueId }, { ...data, tickers: { ...data.tickers, [me._id]: me.name } });
  applyToIssue(store, issueId, { ticks: done ? [...others, { text, at: Date.now(), by: me._id }] : others });
}

export function useTickItem() {
  return useMutation(api.issues.check).withOptimisticUpdate(tickItem);
}

export function useUpdateIssue() {
  return useMutation(api.issues.update).withOptimisticUpdate(updateIssue);
}

function moveIssue(store: OptimisticLocalStore, a: FunctionArgs<typeof api.issues.move>) {
  const rows = store.getAllQueries(api.issues.list).flatMap((q) => q.value?.rows ?? []);
  const rank = (id?: Id<'issues'>) => rows.find((r) => r.issue._id === id)?.issue.rank;
  const above = rank(a.before);
  const below = rank(a.after);
  const patch: Patch = { status: a.status };
  if (above !== undefined && below !== undefined) patch.rank = (above + below) / 2;
  else if (above !== undefined) patch.rank = above + 1024;
  else if (below !== undefined) patch.rank = below - 1024;
  applyToIssue(store, a.issueId, patch);
}

export function useMoveIssue() {
  return useMutation(api.issues.move).withOptimisticUpdate(moveIssue);
}

export function fileIssue(store: OptimisticLocalStore, a: FunctionArgs<typeof api.folders.file>) {
  if (a.kind === 'issue') applyToIssue(store, a.id as Id<'issues'>, { folderId: a.folderId ?? undefined });
}

function moveIssues(store: OptimisticLocalStore, a: FunctionArgs<typeof api.issueBulk.move>) {
  const ids = new Set(a.issueIds);
  for (const q of store.getAllQueries(api.issues.list)) {
    if (!q.value || !q.value.rows.some((r) => ids.has(r.issue._id))) continue;
    // Only the server can assign a new project key. Leave the destination to its answer.
    const rows =
      q.args.projectId === a.projectId
        ? q.value.rows.map((r) => (ids.has(r.issue._id) ? { ...r, issue: { ...r.issue, folderId: a.folderId } } : r))
        : q.value.rows.filter((r) => !ids.has(r.issue._id));
    store.setQuery(api.issues.list, q.args, { ...q.value, rows });
  }
}

function triageIssue(store: OptimisticLocalStore, a: FunctionArgs<typeof api.issues.triage>) {
  applyToIssue(store, a.issueId, {
    status: a.decision === 'accept' ? (a.status ?? 'backlog') : 'canceled',
    duplicateOf: a.duplicateOf,
  });
}

export function useMoveIssues() {
  return useMutation(api.issueBulk.move).withOptimisticUpdate(moveIssues);
}
export function useTriageIssue() {
  return useMutation(api.issues.triage).withOptimisticUpdate(triageIssue);
}
