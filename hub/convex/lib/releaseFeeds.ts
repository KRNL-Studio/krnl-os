import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';

/** A repository and its link to a project can each go; what it sent to releases goes with them (KOB-44). */
const FEEDS_PER_REPO = 50;

/** Disconnects a repository from its project, with what it sends to the project's products. */
export async function dropRepo(ctx: MutationCtx, id: Id<'githubRepos'>) {
  for (const f of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', id))
    .take(FEEDS_PER_REPO))
    await ctx.db.delete('releaseFeeds', f._id);
  await ctx.db.delete('githubRepos', id);
}

/** Stops every repository sending to a product the project no longer links. */
export async function dropProductFeeds(ctx: MutationCtx, projectId: Id<'projects'>, productId: string) {
  for (const f of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_projectId_and_productId', (q) => q.eq('projectId', projectId).eq('productId', productId))
    .take(FEEDS_PER_REPO))
    await ctx.db.delete('releaseFeeds', f._id);
}
