import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/** A line to write on an issue's activity: a comment, or a change made by a person, by GitHub or by a linked service. */
export type ActivityLine = Pick<Doc<'issueActivity'>, 'kind' | 'body' | 'authorId' | 'github' | 'source' | 'relatedIssueId'>;

/**
 * The one way to write on an issue's activity. It also stamps the issue as updated now, so "sort by
 * updated" agrees with the "Updated" line on the issue's page, which is its latest activity, and raises its
 * revision, which a time cannot do for two lines in the same millisecond (Undo, issueBulk.ts).
 * tests/issue-activity-gate.test.ts fails when another file writes the activity directly.
 */
export async function addActivity(ctx: MutationCtx, issueId: Id<'issues'>, line: ActivityLine) {
  await ctx.db.insert('issueActivity', { issueId, ...line });
  const issue = await ctx.db.get('issues', issueId);
  await ctx.db.patch('issues', issueId, { updatedAt: Date.now(), revision: (issue?.revision ?? 0) + 1 });
}

/** Someone changed an issue in a way its activity has no line for: filed it, or moved it in its column. Undo keeps an
 *  issue changed since, so this counts as a change as a line does. */
export async function touchIssue(ctx: MutationCtx, issueId: Id<'issues'>) {
  const issue = await ctx.db.get('issues', issueId);
  if (issue) await ctx.db.patch('issues', issueId, { revision: (issue.revision ?? 0) + 1 });
}
