import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';

/** A repository and its link to a project can each go; what it sent to releases goes with them (KOB-44). */
const FEEDS_PER_REPO = 50;
/** The most changes one feed keeps on their way to what changed?, waiting and stopped together. */
export const QUEUE_MAX = 100;

/** The changes a feed has waiting, or stopped, at most QUEUE_MAX of each. */
export const queued = (ctx: QueryCtx, feedId: Id<'releaseFeeds'>, state: 'waiting' | 'stopped') =>
  ctx.db
    .query('releaseFeedQueue')
    .withIndex('by_feedId_and_state', (q) => q.eq('feedId', feedId).eq('state', state))
    .take(QUEUE_MAX);

/** Stops one feed, with the changes it had on their way. `repository` tells what changed? that its own webhook, if the
 *  repository still has one, captures again; there is no telling it once the product's link is gone. */
export async function dropFeed(ctx: MutationCtx, feed: Doc<'releaseFeeds'>, repository?: string) {
  for (const state of ['waiting', 'stopped'] as const)
    for (const row of await queued(ctx, feed._id, state)) await ctx.db.delete('releaseFeedQueue', row._id);
  await ctx.db.delete('releaseFeeds', feed._id);
  if (repository)
    await ctx.scheduler.runAfter(0, internal.releaseFeeds.announce, {
      projectId: feed.projectId,
      productId: feed.productId,
      repository,
      on: false,
      tries: 0,
    });
}

/** Disconnects a repository from its project, with what it sends to the project's products. */
export async function dropRepo(ctx: MutationCtx, id: Id<'githubRepos'>) {
  const repo = await ctx.db.get('githubRepos', id);
  for (const f of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', id))
    .take(FEEDS_PER_REPO))
    await dropFeed(ctx, f, repo?.fullName);
  await ctx.db.delete('githubRepos', id);
}

/** Stops every repository sending to a product the project no longer links. */
export async function dropProductFeeds(ctx: MutationCtx, projectId: Id<'projects'>, productId: string) {
  for (const f of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_projectId_and_productId', (q) => q.eq('projectId', projectId).eq('productId', productId))
    .take(FEEDS_PER_REPO))
    await dropFeed(ctx, f);
}
