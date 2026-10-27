import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

/** The most products one repository sends to in a workspace (KOB-44). Every change it sends is queued for all of
 *  them in one go. A repository and its link to a project can each go; what it sent to releases goes with them. */
export const FEEDS_PER_REPO = 50;
/** The most feeds a project has: one for each of its 20 repositories and its 20 products. */
const FEEDS_PER_PROJECT = 400;
/** The most changes one feed keeps on their way to what changed?, waiting and stopped together. */
export const QUEUE_MAX = 100;

/** The changes a feed has waiting, or stopped, at most QUEUE_MAX of each. */
export const queued = (ctx: QueryCtx, feedId: Id<'releaseFeeds'>, state: 'waiting' | 'stopped') =>
  ctx.db
    .query('releaseFeedQueue')
    .withIndex('by_feedId_and_state', (q) => q.eq('feedId', feedId).eq('state', state))
    .take(QUEUE_MAX);

/** How long after a try began it may still reach what changed?: its call gives up after 25 seconds. */
export const SENDING_MS = 60_000;

/** Whether a change is on its way to one of the project's products now. Unlinking would not stop it, and a project
 *  deleted after it was unlinked would still be sent it (KOB-35), so an unlink waits for it. */
export async function sending(ctx: QueryCtx, projectId: Id<'projects'>) {
  const since = Date.now() - SENDING_MS;
  for (const feed of await ctx.db
    .query('releaseFeeds')
    .withIndex('by_projectId_and_productId', (q) => q.eq('projectId', projectId))
    .take(FEEDS_PER_PROJECT))
    if ((await queued(ctx, feed._id, 'waiting')).some((row) => row.sentAt !== undefined && row.sentAt > since))
      return true;
  return false;
}

/** Stops one feed, with the changes it had on their way. */
export async function dropFeed(ctx: MutationCtx, feed: Doc<'releaseFeeds'>) {
  for (const state of ['waiting', 'stopped'] as const)
    for (const row of await queued(ctx, feed._id, state)) await ctx.db.delete('releaseFeedQueue', row._id);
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
