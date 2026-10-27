import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

/** The most products one repository sends to in a workspace (KOB-44). Every change it sends is queued for all of
 *  them in one go. A repository and its link to a project can each go; what it sent to releases goes with them. */
export const FEEDS_PER_REPO = 50;
/** The most changes one feed keeps on their way to what changed?, waiting and stopped together. */
export const QUEUE_MAX = 100;

/** The changes a feed has waiting, or stopped, at most QUEUE_MAX of each. */
export const queued = (ctx: QueryCtx, feedId: Id<'releaseFeeds'>, state: 'waiting' | 'stopped') =>
  ctx.db
    .query('releaseFeedQueue')
    .withIndex('by_feedId_and_state', (q) => q.eq('feedId', feedId).eq('state', state))
    .take(QUEUE_MAX);

/** How long after a try began it may still reach what changed? when nothing answered it. Our call gives up after 25
 *  seconds, but what changed?'s server goes on with it after that, for as long as its function may run. Its receiver
 *  sets no limit of its own, so its project's default applies, and Vercel allows that 800 seconds at most. */
export const SENDING_MS = 15 * 60_000;

/** Until when a change may still be on its way to one of the project's products (KOB-35): undefined once none can. */
export async function sending(ctx: QueryCtx, projectId: Id<'projects'>) {
  const now = Date.now();
  const last = await ctx.db
    .query('releaseSends')
    .withIndex('by_projectId_and_until', (q) => q.eq('projectId', projectId).gt('until', now))
    .order('desc')
    .first();
  return last?.until;
}

/** Stops one feed, with the changes it had on their way. */
export async function dropFeed(ctx: MutationCtx, feed: Doc<'releaseFeeds'>) {
  const waiting = await queued(ctx, feed._id, 'waiting');
  for (const row of [...waiting, ...(await queued(ctx, feed._id, 'stopped'))])
    await ctx.db.delete('releaseFeedQueue', row._id);
  // A waiting change may be on its way now. Its try has a record of its own unless an earlier version began it, so a
  // waiting change holds the project's deletion as long as a try would.
  if (waiting.length)
    await ctx.db.insert('releaseSends', {
      workspaceId: feed.workspaceId,
      projectId: feed.projectId,
      until: Date.now() + SENDING_MS,
    });
  await ctx.db.delete('releaseFeeds', feed._id);
}

/** Disconnects a repository from its project, with what it sends to the project's products. */
export async function dropRepo(ctx: MutationCtx, id: Id<'githubRepos'>) {
  for (const f of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', id))
    .take(FEEDS_PER_REPO))
    await dropFeed(ctx, f);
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
