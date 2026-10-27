import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/** A line to write on an issue's activity: a comment, or a change made by a person or by GitHub. */
export type ActivityLine = Pick<Doc<'issueActivity'>, 'kind' | 'body' | 'authorId' | 'github'>;

/**
 * The one way to write on an issue's activity. It also stamps the issue as updated now, so "sort by
 * updated" agrees with the "Updated" line on the issue's page, which is its latest activity, and counts the
 * line, which a time cannot do for two lines in the same millisecond (Undo, issueBulk.ts).
 * tests/issue-activity-gate.test.ts fails when another file writes the activity directly.
 */
export async function addActivity(ctx: MutationCtx, issueId: Id<'issues'>, line: ActivityLine) {
  await ctx.db.insert('issueActivity', { issueId, ...line });
  const issue = await ctx.db.get('issues', issueId);
  await ctx.db.patch('issues', issueId, { updatedAt: Date.now(), activityCount: (issue?.activityCount ?? 0) + 1 });
}
