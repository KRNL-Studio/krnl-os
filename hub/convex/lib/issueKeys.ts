import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';

/** The issue a project's number names: the one filed there under it, or the one that has since moved to another
 *  project (KOB-52). A project never gives a number out twice, so this is one issue for good. */
export async function issueAt(ctx: QueryCtx, projectId: Id<'projects'>, number: number): Promise<Doc<'issues'> | null> {
  const here = await ctx.db
    .query('issues')
    .withIndex('by_projectId_and_number', (q) => q.eq('projectId', projectId).eq('number', number))
    .first();
  if (here) return here;
  const moved = await ctx.db
    .query('issueMoves')
    .withIndex('by_projectId_and_number', (q) => q.eq('projectId', projectId).eq('number', number))
    .first();
  return moved ? await ctx.db.get('issues', moved.issueId) : null;
}
