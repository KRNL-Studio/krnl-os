import type { Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';

/** Whether merging a pull request moves this project's issues: a repository is connected to it with moving issues on
 *  (KOB-128). Without one, an agent sets the status itself after the merge. */
export async function mergesMove(ctx: QueryCtx, projectId: Id<'projects'>) {
  const repos = await ctx.db
    .query('githubRepos')
    .withIndex('by_projectId', (q) => q.eq('projectId', projectId))
    .take(20);
  return repos.some((r) => r.automation);
}
