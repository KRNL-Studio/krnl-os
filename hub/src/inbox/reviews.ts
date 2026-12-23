import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { getFunctionName, type FunctionReturnType } from 'convex/server';
import { api, type Id } from '../../shared/api';
import type { Item } from './actions';

/* Finished work that waits for this person to look at it. The notice only says an issue is ready, so the issue is asked whether
   it still is. */

export type Issue = FunctionReturnType<typeof api.issues.get>;
const getIssue = getFunctionName(api.issues.get);

/** The issue a notice says is ready for its reviewer to look at (work_queue.rs writes the title). */
export const reviewOf = ({ n, older }: Item): Id<'issues'> | undefined =>
  !older && n.kind === 'comment' && n.title.endsWith(' ready for review') ? n.issueId : undefined;

/** Several issues, live. The list is as long as the reviews that wait, so it cannot be one hook for each. */
export function useIssues(ids: readonly Id<'issues'>[]): readonly (Issue | undefined)[] {
  const client = useConvex();
  const key = ids.join();
  const last = useRef<(Issue | undefined)[]>([]);
  const list = useMemo(() => (key ? (key.split(',') as Id<'issues'>[]) : []), [key]);
  const subscribe = useCallback(
    (changed: () => void) => {
      const stops = list.map((issueId) => client.subscribe(getIssue, { issueId }, changed));
      return () => stops.forEach((stop) => stop());
    },
    [client, list],
  );
  const read = useCallback(() => {
    const now = list.map((issueId) => {
      const { value, error, loaded } = client.current(getIssue, { issueId });
      // One that cannot be read is not theirs to review. It must not hold up the rest.
      return error || loaded ? ((value as Issue | undefined) ?? null) : undefined;
    });
    if (now.length !== last.current.length || now.some((issue, i) => issue !== last.current[i])) last.current = now;
    return last.current;
  }, [client, list]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Whether finished work waits for `me` to look at it. Nobody looks at their own. */
export const reviewWaits = ({ workQueue: job }: Pick<NonNullable<Issue>['issue'], 'workQueue'>, me: Id<'members'>) =>
  job?.state === 'in_review' && job.reviewerId === me && job.claimedBy !== me;

export type Review = { issueId: Id<'issues'>; projectId: Id<'projects'>; title: string } & Pick<
  NonNullable<NonNullable<Issue>['issue']['workQueue']>,
  'revision' | 'pullRequest' | 'evidenceUrl'
>;

/** The reviews `me` can still give, by the notice that asked for each. Work handed in twice is asked about once. */
export function reviewsOf(items: readonly Item[], issues: readonly (Issue | undefined)[], me: Id<'members'>): Map<string, Review> {
  const found = new Map<string, Review>();
  const asked = new Set<string>();
  for (const item of items) {
    const issueId = reviewOf(item);
    const data = issueId && issues.find((i) => i?.issue._id === issueId);
    const job = data && data.issue.workQueue;
    if (!data || !job || asked.has(issueId) || !data.canEdit || !reviewWaits(data.issue, me)) continue;
    asked.add(issueId);
    const { revision, pullRequest, evidenceUrl } = job;
    found.set(item.n._id, { issueId, projectId: data.issue.projectId, title: data.issue.title, revision, pullRequest, evidenceUrl });
  }
  return found;
}

/** The reviews that wait among these notices, or undefined until all of them are known. */
export function useReviews(items: readonly Item[] | undefined, me: Id<'members'>): Map<string, Review> | undefined {
  const ids = useMemo(() => [...new Set((items ?? []).flatMap((i) => reviewOf(i) ?? []))], [items]);
  const issues = useIssues(ids);
  return useMemo(() => (items && !issues.includes(undefined) ? reviewsOf(items, issues, me) : undefined), [items, issues, me]);
}
