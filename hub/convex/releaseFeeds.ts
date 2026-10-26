import { ConvexError, v } from 'convex/values';
import { internalAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { fail } from './lib/access';
import type { Digest } from './lib/github';
import { dropFeed, QUEUE_MAX, queued } from './lib/releaseFeeds';
import { takeVisible } from './lib/scan';
import { remote, unseal } from './lib/whatChanged';
import { linksOf, rights } from './whatChanged';

/**
 * What the KRNL OS GitHub App sends to a linked what changed? product (KOB-44): per repository, merged pull requests
 * or pushes to its default branch. what changed? turns them into changes in its log through the same command its own
 * webhook uses, so a change that comes both ways lands once, and it is told which repositories come this way, so their
 * hand-made webhooks capture nothing more.
 *
 * Each change waits in releaseFeedQueue until what changed? answers. While it cannot be reached the change is tried
 * again, five times over about ten hours; then it stops, and an owner or admin can send it again.
 */

const mode = v.union(v.literal('pulls'), v.literal('pushes'));
const last = v.object({ at: v.number(), ok: v.boolean(), message: v.string() });
/** Feeds read in one go. A repository that sends to more has the rest queued by a job of its own. */
const FEEDS_PER_BATCH = 50;
/** How long to wait before each try after the first, while what changed? cannot be reached. */
const RETRIES = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 8 * 60 * 60_000];
const RETRY_WORDS = ['in a minute', 'in 5 minutes', 'in 30 minutes', 'in 2 hours', 'in 8 hours'];
/** What what changed? says when it may answer next time. Anything else it says is its answer. */
const AGAIN = new Set(['service_unreachable', 'internal', 'rate_limited']);
/** what changed? reads at most 256 KB in one request. A pull request fits well inside this (a title of 500 characters
 *  and a body of 20,000); a push's commit messages share what its other fields leave. */
const BODY_MAX = 200 * 1024;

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
          /** Changes on their way to what changed?, and changes it stopped trying to send (at most QUEUE_MAX each). */
          waiting: v.number(),
          stopped: v.number(),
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
        waiting: feed ? (await queued(ctx, feed._id, 'waiting')).length : 0,
        stopped: feed ? (await queued(ctx, feed._id, 'stopped')).length : 0,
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
      if (had) await dropFeed(ctx, had, repo.fullName);
    } else if (had) {
      if (had.mode !== a.mode) await ctx.db.patch('releaseFeeds', had._id, { mode: a.mode, last: undefined });
    } else {
      const feedId = await ctx.db.insert('releaseFeeds', {
        workspaceId: r.project.workspaceId,
        projectId: a.projectId,
        productId: a.productId,
        githubRepoId: repo._id,
        repoId: repo.repoId,
        mode: a.mode,
        addedBy: r.member._id,
      });
      // From now on what changed? leaves this repository's own webhook out, so nothing is captured twice.
      await ctx.scheduler.runAfter(0, internal.releaseFeeds.announce, {
        projectId: a.projectId,
        productId: a.productId,
        repository: repo.fullName,
        on: true,
        tries: 0,
        feedId,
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
      capped?: boolean;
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
  // The digest keeps 100 commits and counts the rest, so what changed? can say some were left out, and that GitHub
  // may have left out more.
  return fit({
    repository: d.repo.fullName,
    event: 'push',
    commits: d.commits,
    dropped: d.dropped ?? 0,
    ...(d.capped ? { capped: true } : {}),
  });
}

/** How many bytes `x` takes as JSON. */
const size = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;

/** A push that would take what changed? past BODY_MAX has each commit message cut to an even share of the room. */
function fit(capture: Extract<Capture, { event: 'push' }>): Capture {
  if (size(capture) <= BODY_MAX) return capture;
  const rest = size({ ...capture, commits: capture.commits.map((c) => ({ ...c, message: '' })) });
  const share = Math.max(200, Math.floor((BODY_MAX - rest) / capture.commits.length));
  return { ...capture, commits: capture.commits.map((c) => ({ ...c, message: cut(c.message, share) })) };
}

/** `text`, shortened until it takes at most `max` bytes in JSON. Never splits a character in two. */
function cut(text: string, max: number) {
  let t = text;
  while (t && size(t) > max) {
    t = t.slice(0, Math.floor((t.length * max) / size(t)));
    if (/[\uD800-\uDBFF]$/.test(t)) t = t.slice(0, -1);
  }
  return t;
}

/** Called from the App's webhook (github.ingest) for every pull request and push: queues the change for each product
 *  that asked for this kind of change from this repository. */
export async function forwardToReleases(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' | 'push' }>) {
  // The default branch GitHub signed into this delivery, which already follows a rename. The one saved here is
  // updated only after this delivery (github.onPush), so it is the fallback.
  let branch = d.repo.defaultBranch;
  if (!branch && d.kind === 'push')
    branch = (
      await ctx.db
        .query('githubRepos')
        .withIndex('by_repoId', (q) => q.eq('repoId', d.repo.id))
        .first()
    )?.defaultBranch;
  const capture = captureOf(d, branch ?? '');
  if (capture)
    await queueFeeds(ctx, {
      installationId: d.installationId,
      repoId: d.repo.id,
      want: d.kind === 'pull' ? 'pulls' : 'pushes',
      capture,
    });
}

type Batch = { installationId: number; repoId: number; want: 'pulls' | 'pushes'; capture: Capture; after?: number };

/** Queues `capture` for each feed of the repository that wants it, FEEDS_PER_BATCH at a time. */
async function queueFeeds(ctx: MutationCtx, a: Batch) {
  const { rows, truncated } = await takeVisible(
    ctx.db
      .query('releaseFeeds')
      .withIndex('by_repoId', (q) =>
        a.after === undefined ? q.eq('repoId', a.repoId) : q.eq('repoId', a.repoId).gt('_creationTime', a.after),
      ),
    FEEDS_PER_BATCH,
    async (feed) => {
      if (feed.mode !== a.want) return false;
      // The same repository can be installed for two workspaces: only the installation that sent it counts.
      const repo = await ctx.db.get('githubRepos', feed.githubRepoId);
      return !!repo && repo.installationId === a.installationId && repo.repoId === a.repoId;
    },
  );
  for (const feed of rows) {
    const held = (await queued(ctx, feed._id, 'waiting')).length + (await queued(ctx, feed._id, 'stopped')).length;
    if (held >= QUEUE_MAX) {
      await note(ctx, feed._id, {
        at: Date.now(),
        ok: false,
        message: `${QUEUE_MAX} changes are already waiting for what changed?, so this one was not sent. Import it from GitHub in what changed?.`,
      });
      continue;
    }
    const queueId = await ctx.db.insert('releaseFeedQueue', {
      workspaceId: feed.workspaceId,
      projectId: feed.projectId,
      feedId: feed._id,
      capture: a.capture,
      state: 'waiting',
      tries: 0,
    });
    await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { queueId });
  }
  if (truncated)
    await ctx.scheduler.runAfter(0, internal.releaseFeeds.queueRest, {
      ...a,
      after: rows[rows.length - 1]._creationTime,
    });
}

/** The feeds a repository sends to beyond the first FEEDS_PER_BATCH. */
export const queueRest = internalMutation({
  args: {
    installationId: v.number(),
    repoId: v.number(),
    want: mode,
    // Built by captureOf above from a signed GitHub delivery.
    capture: v.any(),
    after: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    await queueFeeds(ctx, a as Batch);
    return null;
  },
});

type Link = { projectId: Id<'projects'>; productId: string; origin: string; credential: string };

/** A product's link and its sealed credential, read again each time a change is sent. */
async function linkOf(ctx: QueryCtx, projectId: Id<'projects'>, productId: string): Promise<Link | null> {
  const project = await ctx.db.get('projects', projectId);
  const link = project && linksOf(project).find((l) => l.productId === productId);
  return link ? { projectId, productId, origin: link.origin, credential: link.credential } : null;
}

/** One queued change and where it goes: null once it is sent or stopped, `gone` when its feed or link went first. */
export const target = internalQuery({
  args: { queueId: v.id('releaseFeedQueue') },
  handler: async (ctx, { queueId }) => {
    const row = await ctx.db.get('releaseFeedQueue', queueId);
    if (!row || row.state !== 'waiting') return null;
    const feed = await ctx.db.get('releaseFeeds', row.feedId);
    const link = feed && (await linkOf(ctx, feed.projectId, feed.productId));
    return link ? { link, capture: row.capture as Capture } : { gone: true as const };
  },
});

export const link = internalQuery({
  args: { projectId: v.id('projects'), productId: v.string() },
  handler: (ctx, { projectId, productId }) => linkOf(ctx, projectId, productId),
});

type Said = { ok: true; data: unknown } | { ok: false; again: boolean; message: string };

/** One command to the product's what changed?, as GitHub, and what it said. */
async function call(t: Link, command: string, args: Record<string, unknown>): Promise<Said> {
  try {
    const result = await remote(t.origin, unseal(t.credential, t.projectId), {
      command,
      args: { ...args, productId: t.productId },
      productId: t.productId,
      maxRole: 'editor',
      actor: { id: 'github', name: 'GitHub' },
    });
    if (result.ok) return { ok: true, data: result.data };
    return {
      ok: false,
      again: AGAIN.has(result.error?.code ?? ''),
      message: result.error?.message ?? 'what changed? refused it.',
    };
  } catch (e) {
    const said = e instanceof ConvexError ? (e.data as { code?: string; message?: string }) : undefined;
    return {
      ok: false,
      again: AGAIN.has(said?.code ?? ''),
      message: said?.message ?? 'what changed? could not be reached.',
    };
  }
}

export const forward = internalAction({
  args: { queueId: v.id('releaseFeedQueue') },
  returns: v.null(),
  handler: async (ctx, { queueId }) => {
    const t = await ctx.runQuery(internal.releaseFeeds.target, { queueId });
    if (!t) return null;
    if ('gone' in t) {
      await ctx.runMutation(internal.releaseFeeds.forget, { queueId });
      return null;
    }
    const said = await call(t.link, 'github.capture', { capture: t.capture });
    await ctx.runMutation(internal.releaseFeeds.answered, {
      queueId,
      at: Date.now(),
      ...(said.ok
        ? { ok: true, message: delivered(said.data), again: false }
        : { ok: false, message: said.message, again: said.again }),
    });
    return null;
  },
});

export const forget = internalMutation({
  args: { queueId: v.id('releaseFeedQueue') },
  returns: v.null(),
  handler: async (ctx, { queueId }) => {
    if (await ctx.db.get('releaseFeedQueue', queueId)) await ctx.db.delete('releaseFeedQueue', queueId);
    return null;
  },
});

/** What what changed? said about one change: sent, tried again later, or stopped. */
export const answered = internalMutation({
  args: { queueId: v.id('releaseFeedQueue'), at: v.number(), ok: v.boolean(), message: v.string(), again: v.boolean() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get('releaseFeedQueue', a.queueId);
    if (!row || row.state !== 'waiting') return null;
    let message = a.message;
    if (a.ok) await ctx.db.delete('releaseFeedQueue', row._id);
    else if (a.again && row.tries < RETRIES.length) {
      await ctx.db.patch('releaseFeedQueue', row._id, { tries: row.tries + 1 });
      await ctx.scheduler.runAfter(RETRIES[row.tries], internal.releaseFeeds.forward, { queueId: row._id });
      message = `${a.message} Trying again ${RETRY_WORDS[row.tries]}.`;
    } else await ctx.db.patch('releaseFeedQueue', row._id, { state: 'stopped' });
    await note(ctx, row.feedId, { at: a.at, ok: a.ok, message });
    return null;
  },
});

/** Sends again every change a repository stopped trying to send to the product. Owners and admins only. */
export const retry = mutation({
  args: { projectId: v.id('projects'), productId: v.string(), githubRepoId: v.id('githubRepos') },
  returns: v.number(),
  handler: async (ctx, a) => {
    const r = await rights(ctx, a.projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can send changes again');
    const feed = await ctx.db
      .query('releaseFeeds')
      .withIndex('by_githubRepoId_and_productId', (q) =>
        q.eq('githubRepoId', a.githubRepoId).eq('productId', a.productId),
      )
      .unique();
    if (!feed || feed.projectId !== a.projectId) fail('not_found', 'That repository sends nothing to this product');
    const rows = await queued(ctx, feed._id, 'stopped');
    for (const row of rows) {
      await ctx.db.patch('releaseFeedQueue', row._id, { state: 'waiting', tries: 0 });
      await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { queueId: row._id });
    }
    return rows.length;
  },
});

/** Tells what changed? that a repository now comes through the App, or no longer does, so its own webhook captures
 *  nothing, or captures again. Tried again like a change while what changed? cannot be reached. */
export const announce = internalAction({
  args: {
    projectId: v.id('projects'),
    productId: v.string(),
    repository: v.string(),
    on: v.boolean(),
    tries: v.number(),
    feedId: v.optional(v.id('releaseFeeds')),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const t = await ctx.runQuery(internal.releaseFeeds.link, { projectId: a.projectId, productId: a.productId });
    if (!t) return null;
    const said = await call(t, 'github.feed', { repository: a.repository, on: a.on });
    if (said.ok) return null;
    if (said.again && a.tries < RETRIES.length)
      await ctx.scheduler.runAfter(RETRIES[a.tries], internal.releaseFeeds.announce, { ...a, tries: a.tries + 1 });
    else if (a.feedId)
      await ctx.runMutation(internal.releaseFeeds.noted, {
        feedId: a.feedId,
        at: Date.now(),
        ok: false,
        message: `what changed? was not told that ${a.repository} now comes through KRNL OS, so a webhook it still has may capture the same changes: ${said.message}`,
      });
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

/** Keeps the latest thing a feed's deliveries said. */
async function note(ctx: MutationCtx, feedId: Id<'releaseFeeds'>, said: { at: number; ok: boolean; message: string }) {
  const feed = await ctx.db.get('releaseFeeds', feedId);
  if (feed && (!feed.last || feed.last.at <= said.at))
    await ctx.db.patch('releaseFeeds', feedId, { last: { ...said, message: said.message.slice(0, 500) } });
}

export const noted = internalMutation({
  args: { feedId: v.id('releaseFeeds'), at: v.number(), ok: v.boolean(), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { feedId, ...said }) => {
    await note(ctx, feedId, said);
    return null;
  },
});
