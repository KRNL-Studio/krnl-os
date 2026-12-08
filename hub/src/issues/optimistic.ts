import { useMutation } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { STATUSES } from './meta';
import { normaliseLabels } from './edit';

type Patch = Partial<Pick<Doc<'issues'>, 'status' | 'priority' | 'title' | 'labels' | 'rank'>>;

const ORDER: readonly string[] = STATUSES;
const CLOSED: readonly string[] = ['done', 'canceled'];

/** Show a change to an issue at once, in the list and on its own page; the server's answer replaces it. */
function applyToIssue(store: OptimisticLocalStore, issueId: Id<'issues'>, patch: Patch) {
  for (const q of store.getAllQueries(api.issues.list)) {
    const rows = q.value?.rows;
    if (!rows?.some((r) => r.issue._id === issueId)) continue;
    const next = rows.map((r) => (r.issue._id === issueId ? { ...r, issue: { ...r.issue, ...patch } } : r));
    // The server hands rows back by status, then rank, with the latest closed first; keep that order.
    next.sort(
      (a, b) =>
        ORDER.indexOf(a.issue.status) - ORDER.indexOf(b.issue.status) ||
        (CLOSED.includes(a.issue.status) ? b.issue.rank - a.issue.rank : a.issue.rank - b.issue.rank),
    );
    store.setQuery(api.issues.list, q.args, { ...q.value!, rows: next });
  }
  const one = store.getQuery(api.issues.get, { issueId });
  if (one) store.setQuery(api.issues.get, { issueId }, { ...one, issue: { ...one.issue, ...patch } });
}

export function useUpdateIssue() {
  return useMutation(api.issues.update).withOptimisticUpdate((store, a) => {
    const patch: Patch = {};
    if (a.status !== undefined) patch.status = a.status;
    if (a.priority !== undefined) patch.priority = a.priority;
    if (a.title !== undefined) patch.title = a.title.trim();
    if (a.labels !== undefined) patch.labels = normaliseLabels(a.labels);
    if (Object.keys(patch).length) applyToIssue(store, a.issueId, patch);
  });
}

export function useMoveIssue() {
  return useMutation(api.issues.move).withOptimisticUpdate((store, a) => {
    const rows = store.getAllQueries(api.issues.list).flatMap((q) => q.value?.rows ?? []);
    const rank = (id?: Id<'issues'>) => rows.find((r) => r.issue._id === id)?.issue.rank;
    const above = rank(a.before);
    const below = rank(a.after);
    const patch: Patch = { status: a.status };
    if (above !== undefined && below !== undefined) patch.rank = (above + below) / 2;
    else if (above !== undefined) patch.rank = above + 1024;
    else if (below !== undefined) patch.rank = below - 1024;
    applyToIssue(store, a.issueId, patch);
  });
}
