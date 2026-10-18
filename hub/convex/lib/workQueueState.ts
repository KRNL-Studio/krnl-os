import type { Doc } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';

export const OPEN_JOB_STATES = ['queued', 'working', 'in_review'] as const;
const OPEN_JOBS = 100;

/** A job that still controls its issue. Accepted and canceled jobs hand the issue back. */
export function openQueueJob(issue: Pick<Doc<'issues'>, 'workQueue'>) {
  const state = issue.workQueue?.state;
  return state === 'queued' || state === 'working' || state === 'in_review';
}

/** Whether moving this issue out of its folder would strand queue work: its own open job, or an open job that depends on it. */
export async function queueHolds(ctx: QueryCtx, issue: Doc<'issues'>) {
  if (openQueueJob(issue)) return true;
  if (!issue.workQueue) return false;
  for (const state of OPEN_JOB_STATES) {
    const jobs = await ctx.db
      .query('issues')
      .withIndex('by_projectId_and_queueState', (q) => q.eq('projectId', issue.projectId).eq('workQueue.state', state))
      .take(OPEN_JOBS);
    if (jobs.some((j) => j.workQueue!.dependsOn.includes(issue._id))) return true;
  }
  return false;
}
