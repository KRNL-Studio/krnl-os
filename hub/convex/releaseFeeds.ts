import { ConvexError, v } from 'convex/values';
import { internalAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { MutationCtx } from './_generated/server';
import { fail } from './lib/access';
import type { Digest } from './lib/github';
import { takeVisible } from './lib/scan';
import { remote, unseal } from './lib/whatChanged';
import { linksOf, rights } from './whatChanged';

/**
 * What the KRNL OS GitHub App sends to a linked what changed? product (KOB-44): per repository, merged pull requests
 * or pushes to its default branch. what changed? turns them into changes in its log through the same command its own
 * webhook uses, so a change that comes both ways lands once.
 */

const mode = v.union(v.literal('pulls'), v.literal('pushes'));
const last = v.object({ at: v.number(), ok: v.boolean(), message: v.string() });
/** A project has at most 20 repositories and 20 products; one push reaches at most this many of them. */
const FEEDS_PER_DELIVERY = 50;

/** Each repository of the project, and what it sends to this product. Null for someone who cannot reach the link. */
export const list = query({
  args: { projectId: v.id('projects'), productId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      canManage: v.boolean(),
      repos: v.array(
        v.object({
          githubRepoId: v.id('githubRepos'),
          fullName: v.string(),
          defaultBranch: v.string(),
          mode: v.union(v.literal('off'), mode),
          last: v.optional(last),
        }),
      ),
    }),
  ),
  handler: async (ctx, { projectId, productId }) => {
    const r = await rights(ctx, projectId).catch(() => null);
    if (!r || !linksOf(r.project).some((l) => l.productId === productId)) return null;
    const repos = await ctx.db
      .query('githubRepos')
      .withIndex('by_projectId', (q) => q.eq('projectId', projectId))
      .take(20);
    const out = [];
    for (const repo of repos) {
      const feed = await ctx.db
        .query('releaseFeeds')
        .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', repo._id).eq('productId', productId))
        .unique();
      out.push({
        githubRepoId: repo._id,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        mode: feed?.mode ?? ('off' as const),
        ...(feed?.last ? { last: feed.last } : {}),
      });
    }
    return { canManage: r.canManage, repos: out };
  },
});

/** Chooses what one repository sends to a linked product. Owners and admins only, like connecting the repository. */
export const set = mutation({
  args: {
    projectId: v.id('projects'),
    productId: v.string(),
    githubRepoId: v.id('githubRepos'),
    mode: v.union(v.literal('off'), mode),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const r = await rights(ctx, a.projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can choose what GitHub sends');
    if (!linksOf(r.project).some((l) => l.productId === a.productId))
      fail('not_found', 'This project is not linked to that product');
    const repo = await ctx.db.get('githubRepos', a.githubRepoId);
    if (!repo || repo.projectId !== a.projectId) fail('not_found', 'That repository is not connected to this project');
    const had = await ctx.db
      .query('releaseFeeds')
      .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', repo._id).eq('productId', a.productId))
      .unique();
    if (a.mode === 'off') {
      if (had) await ctx.db.delete('releaseFeeds', had._id);
    } else if (had) {
      if (had.mode !== a.mode) await ctx.db.patch('releaseFeeds', had._id, { mode: a.mode, last: undefined });
    } else {
      await ctx.db.insert('releaseFeeds', {
        workspaceId: r.project.workspaceId,
        projectId: a.projectId,
        productId: a.productId,
        githubRepoId: repo._id,
        repoId: repo.repoId,
        mode: a.mode,
        addedBy: r.member._id,
      });
    }
    return null;
  },
});

type Capture =
  | {
      repository: string;
      event: 'pull';
      pull: { number: number; title: string; body: string; url: string; mergedAt: number; author?: string };
    }
  | {
      repository: string;
      event: 'push';
      commits: { sha: string; message: string; url: string; at: number; author?: string }[];
      dropped: number;
    };

/** What a delivery gives a product, in what changed?'s capture shape, or null when it gives nothing. */
function captureOf(d: Extract<Digest, { kind: 'pull' | 'push' }>, defaultBranch: string): Capture | null {
  if (d.kind === 'pull') {
    if (d.action !== 'closed' || d.state !== 'merged') return null;
    return {
      repository: d.repo.fullName,
      event: 'pull',
      pull: {
        number: d.number,
        title: d.title,
        body: d.body,
        url: d.url,
        mergedAt: d.mergedAt ?? d.at,
        ...(d.author ? { author: d.author } : {}),
      },
    };
  }
  // A work branch is not a change yet: its commits arrive again when it is merged.
  if (!d.branch || d.branch !== defaultBranch || !d.commits.length) return null;
  // The digest keeps 100 commits and counts the rest, so what changed? can say some were left out.
  return { repository: d.repo.fullName, event: 'push', commits: d.commits, dropped: d.dropped ?? 0 };
}

/** Called from the App's webhook (github.ingest) for every pull request and push: queues a forward to each product
 *  that asked for this kind of change from this repository. */
export async function forwardToReleases(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' | 'push' }>) {
  const want = d.kind === 'pull' ? 'pulls' : 'pushes';
  const { rows } = await takeVisible(
    ctx.db.query('releaseFeeds').withIndex('by_repoId', (q) => q.eq('repoId', d.repo.id)),
    FEEDS_PER_DELIVERY,
    (f) => f.mode === want,
  );
  for (const feed of rows) {
    const repo = await ctx.db.get('githubRepos', feed.githubRepoId);
    // The same repository can be installed for two workspaces: only the installation that sent it counts.
    if (!repo || repo.installationId !== d.installationId || repo.repoId !== d.repo.id) continue;
    const capture = captureOf(d, repo.defaultBranch || d.repo.defaultBranch || '');
    if (capture) await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { feedId: feed._id, capture });
  }
}

/** Where a feed sends: the product's link and its sealed credential, read again when the forward runs. */
export const target = internalQuery({
  args: { feedId: v.id('releaseFeeds') },
  handler: async (ctx, { feedId }) => {
    const feed = await ctx.db.get('releaseFeeds', feedId);
    if (!feed) return null;
    const project = await ctx.db.get('projects', feed.projectId);
    const link = project && linksOf(project).find((l) => l.productId === feed.productId);
    return link
      ? { projectId: feed.projectId, productId: feed.productId, origin: link.origin, credential: link.credential }
      : null;
  },
});

export const forward = internalAction({
  // Built by captureOf above from a signed GitHub delivery.
  args: { feedId: v.id('releaseFeeds'), capture: v.any() },
  returns: v.null(),
  handler: async (ctx, { feedId, capture }) => {
    const t = await ctx.runQuery(internal.releaseFeeds.target, { feedId });
    if (!t) return null;
    let note: { ok: boolean; message: string };
    try {
      const result = await remote(t.origin, unseal(t.credential, t.projectId), {
        command: 'github.capture',
        args: { capture, productId: t.productId },
        productId: t.productId,
        maxRole: 'editor',
        actor: { id: 'github', name: 'GitHub' },
      });
      note = result.ok
        ? { ok: true, message: delivered(result.data) }
        : { ok: false, message: result.error?.message ?? 'what changed? refused it.' };
    } catch (e) {
      const said = e instanceof ConvexError ? (e.data as { message?: string })?.message : undefined;
      note = { ok: false, message: said ?? 'what changed? could not be reached.' };
    }
    await ctx.runMutation(internal.releaseFeeds.note, { feedId, at: Date.now(), ...note });
    return null;
  },
});

/** What changed? says what it did with a delivery; this puts it in a few words. */
function delivered(data: unknown) {
  const d = (data ?? {}) as { captured?: number; already?: number; bots?: number; skipped?: number };
  const parts = [`${d.captured ?? 0} captured`];
  if (d.already) parts.push(`${d.already} already in the log`);
  if (d.bots) parts.push(`${d.bots} by a bot left out`);
  if (d.skipped) parts.push(`${d.skipped} skipped`);
  return `${parts.join(', ')}.`;
}

export const note = internalMutation({
  args: { feedId: v.id('releaseFeeds'), at: v.number(), ok: v.boolean(), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { feedId, ...last }) => {
    const feed = await ctx.db.get('releaseFeeds', feedId);
    if (feed && (!feed.last || feed.last.at <= last.at))
      await ctx.db.patch('releaseFeeds', feedId, { last: { ...last, message: last.message.slice(0, 500) } });
    return null;
  },
});
