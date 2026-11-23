import { ConvexError, v } from 'convex/values';
import { internalAction, internalMutation, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { fail, liveProject } from './lib/access';
import type { Digest } from './lib/github';
import { dropFeed, FEEDS_PER_REPO, QUEUE_MAX, queued, SENDING_MS } from './lib/releaseFeeds';
import { takeVisible } from './lib/scan';
import { remote, unseal } from './lib/whatChanged';
import { sha256 } from './keys';
import { linksOf, mustManage, rights } from './whatChanged';

/**
 * What the KRNL OS GitHub App sends to a linked what changed? product (KOB-44): per repository, merged pull requests
 * or pushes to its default branch. what changed? turns them into changes in its log through the same command its own
 * webhook uses, so a change that comes both ways lands once. A merged pull request carries the commit it left on the
 * default branch, so a squash merge that one way sends as a pull request and the other as a push lands once too.
 *
 * Each change waits in releaseFeedQueue until what changed? answers. While it cannot be reached the change is tried
 * again, five times over about ten hours; then it stops, and an owner or admin can send it again. A try lost with
 * the server that ran it is sent again by the sweep (`sweep`, from /api/jobs).
 */

const mode = v.union(v.literal('pulls'), v.literal('pushes'));
const last = v.object({ at: v.number(), ok: v.boolean(), message: v.string() });
/** How long one try may take before the sweep counts it lost: far beyond what changed?'s 25 seconds. */
const LEASE = 15 * 60_000;
/** Lost tries the sweep sends again at a time. */
const SWEPT = 50;
/** Finished tries the sweep forgets at a time: far more than five minutes of sending leaves. */
const SENDS_SWEPT = 1000;
/** How many times one change goes again because its product's token was being replaced. */
const RELINKS = 3;
/** How long to wait before each try after the first, while what changed? cannot be reached. */
const RETRIES = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 8 * 60 * 60_000];
const RETRY_WORDS = ['in a minute', 'in 5 minutes', 'in 30 minutes', 'in 2 hours', 'in 8 hours'];
/** What what changed? says when it may answer next time. Anything else it says is its answer. */
const AGAIN = new Set(['service_unreachable', 'internal', 'rate_limited']);
const UNKNOWN_SEND = 'The send outcome is unknown. Reconcile it before retrying.';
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
  handler: async (ctx, { projectId, productId }) => await feedsFor(ctx, projectId, productId),
});

/* The browser's calls and the agent API's (KOB-142) share these. `as` is an agent over the API. */
export async function feedsFor(ctx: QueryCtx, projectId: Id<'projects'>, productId: string, as?: Doc<'members'>) {
  const r = await rights(ctx, projectId, as).catch(() => null);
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
}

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
    await setFeedFor(ctx, a);
    return null;
  },
});

type FeedArgs = { projectId: Id<'projects'>; productId: string; githubRepoId: Id<'githubRepos'> };

export async function setFeedFor(ctx: MutationCtx, a: FeedArgs & { mode: 'off' | 'pulls' | 'pushes' }, as?: Doc<'members'>) {
  const r = await rights(ctx, a.projectId, as);
  await mustManage(ctx, r, 'Only an owner or admin can choose what GitHub sends');
  if (!linksOf(r.project).some((l) => l.productId === a.productId))
    fail('not_found', 'This project is not linked to that product');
  const repo = await ctx.db.get('githubRepos', a.githubRepoId);
  if (!repo || repo.projectId !== a.projectId) fail('not_found', 'That repository is not connected to this project');
  const had = await ctx.db
    .query('releaseFeeds')
    .withIndex('by_githubRepoId_and_productId', (q) => q.eq('githubRepoId', repo._id).eq('productId', a.productId))
    .unique();
  if (a.mode === 'off') {
    if (had) await dropFeed(ctx, had);
  } else if (had) {
    if (had.mode !== a.mode) await ctx.db.patch('releaseFeeds', had._id, { mode: a.mode, last: undefined });
  } else {
    // Every change is queued for all of a repository's products at once, so they are counted here.
    const { rows } = await takeVisible(
      ctx.db.query('releaseFeeds').withIndex('by_repoId', (q) => q.eq('repoId', repo.repoId)),
      FEEDS_PER_REPO,
      (f) => f.workspaceId === r.project.workspaceId,
    );
    if (rows.length >= FEEDS_PER_REPO)
      fail('bad_request', `${repo.fullName} already sends to ${FEEDS_PER_REPO} products. Turn one off first.`);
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
}

type Capture =
  | {
      repository: string;
      event: 'pull';
      pull: {
        number: number;
        title: string;
        body: string;
        url: string;
        mergedAt: number;
        author?: string;
        mergeSha?: string;
      };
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
        ...(d.mergeSha ? { mergeSha: d.mergeSha } : {}),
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

/** The queue and its semantic receipt are written by the same webhook mutation. */
export async function rememberGithubRelease(ctx: MutationCtx, workspaceId: Id<'workspaces'>, identity: unknown) {
  const key = await sha256(JSON.stringify(identity));
  const prior = await ctx.db.query('githubReleaseReceipts').withIndex('by_workspaceId_and_key',
    (q) => q.eq('workspaceId', workspaceId).eq('key', key)).first();
  if (prior) return false;
  await ctx.db.insert('githubReleaseReceipts', { workspaceId, key });
  return true;
}

/** Called from the App's webhook (github.ingest) for every pull request and push: queues the change for each product
 *  that asked for this kind of change from this repository. */
export async function forwardToReleases(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' | 'push' }>) {
  // The default branch GitHub signed into this delivery, which already follows a rename. The one saved here is
  // updated only after this delivery (github.onPush), so it is the fallback.
  let branch = d.repo.defaultBranch;
  if (!branch && d.kind === 'push') {
    // Saved by the installation that sent it, for a project still here: one being deleted is no longer kept current.
    const { rows } = await takeVisible(
      ctx.db.query('githubRepos').withIndex('by_repoId', (q) => q.eq('repoId', d.repo.id)),
      1,
      async (r) => r.installationId === d.installationId && !!(await liveProject(ctx, r.projectId)),
    );
    branch = rows[0]?.defaultBranch;
  }
  const capture = captureOf(d, branch ?? '');
  if (capture)
    await queueFeeds(ctx, {
      installationId: d.installationId,
      repoId: d.repo.id,
      want: d.kind === 'pull' ? 'pulls' : 'pushes',
      source: d.kind === 'pull'
        ? ['pull', d.number]
        : ['push', d.branch, d.after ?? [d.commits.map((commit) => commit.sha), d.dropped ?? 0, d.capped ?? false]],
      capture,
    });
}

type Batch = { installationId: number; repoId: number; want: 'pulls' | 'pushes'; source: unknown; capture: Capture };

/** Queues `capture` for each feed of the repository that wants it: at most FEEDS_PER_REPO, which `set` keeps to. */
async function queueFeeds(ctx: MutationCtx, a: Batch) {
  const { rows, truncated } = await takeVisible(
    ctx.db.query('releaseFeeds').withIndex('by_repoId', (q) => q.eq('repoId', a.repoId)),
    FEEDS_PER_REPO,
    async (feed) => {
      if (feed.mode !== a.want) return false;
      // A project being deleted for good takes nothing more (KOB-35).
      if (!(await liveProject(ctx, feed.projectId))) return false;
      // The same repository can be installed for two workspaces: only the installation that sent it counts.
      const repo = await ctx.db.get('githubRepos', feed.githubRepoId);
      return !!repo && repo.installationId === a.installationId && repo.repoId === a.repoId;
    },
  );
  if (truncated) console.error(`[releaseFeeds] repository ${a.repoId} sends to more than ${FEEDS_PER_REPO} products`);
  const now = Date.now();
  for (const feed of rows) {
    const held = (await queued(ctx, feed._id, 'waiting')).length + (await queued(ctx, feed._id, 'stopped')).length;
    if (held >= QUEUE_MAX) {
      await note(ctx, feed._id, {
        at: now,
        ok: false,
        message: `${QUEUE_MAX} changes are already waiting for what changed?, so this one was not sent. Import it from GitHub in what changed?.`,
      });
      continue;
    }
    const project = await ctx.db.get('projects', feed.projectId);
    const origin = project && linksOf(project).find((link) => link.productId === feed.productId)?.origin;
    if (!(await rememberGithubRelease(ctx, feed.workspaceId, ['capture', a.repoId, origin, feed.productId, a.source]))) continue;
    const queueId = await ctx.db.insert('releaseFeedQueue', {
      workspaceId: feed.workspaceId,
      projectId: feed.projectId,
      feedId: feed._id,
      capture: a.capture,
      state: 'waiting',
      tries: 0,
      due: now + LEASE,
    });
    await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { queueId });
  }
}

type Link = { projectId: Id<'projects'>; productId: string; origin: string; credential: string };

/**
 * Record the send before contacting the product. A worker that finds an unresolved send cannot take it again.
 * A try stays on its way until answered so the project is not deleted while it may still arrive.
 */
export const begin = internalMutation({
  args: { queueId: v.id('releaseFeedQueue') },
  handler: async (ctx, { queueId }) => {
    const row = await ctx.db.get('releaseFeedQueue', queueId);
    if (!row || row.state !== 'waiting' || row.sendId) return null;
    const feed = await ctx.db.get('releaseFeeds', row.feedId);
    // A project being deleted sends nothing more: its changes are forgotten with it (KOB-35).
    const project = feed && (await liveProject(ctx, feed.projectId));
    const link = project && linksOf(project).find((l) => l.productId === feed.productId);
    if (!feed || !link) return { gone: true as const };
    const now = Date.now();
    const sendId = await ctx.db.insert('releaseSends', {
      workspaceId: row.workspaceId,
      projectId: feed.projectId,
      until: now + SENDING_MS,
    });
    await ctx.db.patch('releaseFeedQueue', row._id, { due: now + LEASE, sendId });
    const to: Link = {
      projectId: feed.projectId,
      productId: feed.productId,
      origin: link.origin,
      credential: link.credential,
    };
    return { link: to, capture: row.capture as Capture, sendId };
  },
});

type Said = { ok: true; data: unknown } | { ok: false; again: boolean; message: string; uncertain?: true };

/** The product's token, or why it cannot be read: the encryption key is missing or was changed, or the credential is
 *  sealed for another project. */
function opened(credential: string, projectId: string): { token: string } | { message: string } {
  try {
    return { token: unseal(credential, projectId) };
  } catch (e) {
    const said = e instanceof ConvexError ? (e.data as { message?: string }) : undefined;
    return { message: said?.message ?? 'KRNL OS could not read its link to what changed?. Link the product again.' };
  }
}

/** Where a try went, as one hash of the product's address and token. */
const destination = (origin: string, token: string) => sha256(`${origin}\n${token}`);

/** One command to the product's what changed?, as GitHub, and what it said. */
async function call(t: Link, token: string, command: string, args: Record<string, unknown>): Promise<Said> {
  try {
    const result = await remote(t.origin, token, {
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
  } catch {
    return { ok: false, again: false, message: UNKNOWN_SEND, uncertain: true };
  }
}

export const forward = internalAction({
  args: { queueId: v.id('releaseFeedQueue') },
  returns: v.null(),
  handler: async (ctx, { queueId }) => {
    const t = await ctx.runMutation(internal.releaseFeeds.begin, { queueId });
    if (!t) return null;
    if ('gone' in t) {
      await ctx.runMutation(internal.releaseFeeds.forget, { queueId });
      return null;
    }
    // A token that cannot be read is not sent, and nothing left waiting would read it any better.
    const open = opened(t.link.credential, t.link.projectId);
    const said: Said =
      'token' in open
        ? await call(t.link, open.token, 'github.capture', { capture: t.capture })
        : { ok: false, again: false, message: open.message };
    await ctx.runMutation(internal.releaseFeeds.answered, {
      queueId,
      sendId: t.sendId,
      // Where it went, so a refusal from a link since replaced is sent again with the new one.
      used: 'token' in open ? await destination(t.link.origin, open.token) : '',
      at: Date.now(),
      ...(said.ok
        ? { ok: true, message: delivered(said.data), again: false }
        : { ok: false, message: said.message, again: said.again, uncertain: said.uncertain }),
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
  args: {
    queueId: v.id('releaseFeedQueue'),
    sendId: v.id('releaseSends'),
    used: v.string(),
    at: v.number(),
    ok: v.boolean(),
    message: v.string(),
    again: v.boolean(),
    uncertain: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    if (a.uncertain) {
      const row = await ctx.db.get('releaseFeedQueue', a.queueId);
      if (row?.state === 'waiting' && row.sendId === a.sendId) await stopUncertain(ctx, row, a.at);
      return null;
    }
    // Keep legacy holds for retryable refusals until SENDING_MS has passed.
    if ((a.ok || !a.again) && (await ctx.db.get('releaseSends', a.sendId)))
      await ctx.db.delete('releaseSends', a.sendId);
    const row = await ctx.db.get('releaseFeedQueue', a.queueId);
    if (!row) return null;
    // A change that got there is done with, whichever try took it, even after a newer try's refusal stopped it.
    if (a.ok) {
      await ctx.db.delete('releaseFeedQueue', row._id);
      await note(ctx, row.feedId, { at: a.at, ok: true, message: a.message });
      return null;
    }
    if (row.state !== 'waiting') return null;
    // A legacy overlapping try can answer after a newer one. The newer try's answer decides.
    if (row.sendId && row.sendId !== a.sendId) return null;
    await ctx.db.patch('releaseFeedQueue', row._id, { sendId: undefined });
    let message = a.message;
    const relinks = row.relinks ?? 0;
    const changing = a.again ? undefined : await linkChanging(ctx, row.feedId, a.used);
    if (changing && changing.change === row.relinkedFor) {
      // Another try refused during a change to the link it already goes again for, such as a late job begun after the
      // sweep's: that change counts once, and it still goes again once the change is done.
      await ctx.db.patch('releaseFeedQueue', row._id, { due: Date.now() + changing.wait + LEASE });
      message = `${a.message} Its link to what changed? was changing, so it goes again with the new one.`;
    } else if (changing && relinks < RELINKS) {
      // Refused while its product's token was being replaced, or with a token since replaced: re-enabling a product
      // revokes its old token before saving the new one. It goes again with the new one and counts as no try.
      await ctx.db.patch('releaseFeedQueue', row._id, {
        due: Date.now() + changing.wait + LEASE,
        relinks: relinks + 1,
        relinkedFor: changing.change,
      });
      await ctx.scheduler.runAfter(changing.wait, internal.releaseFeeds.forward, { queueId: row._id });
      message = `${a.message} Its link to what changed? was changing, so it goes again with the new one.`;
    } else if (a.again && row.tries < RETRIES.length) {
      await ctx.db.patch('releaseFeedQueue', row._id, {
        tries: row.tries + 1,
        due: Date.now() + RETRIES[row.tries] + LEASE,
      });
      await ctx.scheduler.runAfter(RETRIES[row.tries], internal.releaseFeeds.forward, { queueId: row._id });
      message = `${a.message} Trying again ${RETRY_WORDS[row.tries]}.`;
    } else await ctx.db.patch('releaseFeedQueue', row._id, { state: 'stopped' });
    await note(ctx, row.feedId, { at: a.at, ok: false, message });
    return null;
  },
});

/** How long until a change can go again with its product's link as it now is, when that link is being replaced or
 *  was replaced after the try began, and which change to the link that is: until the change is done, or now.
 *  Undefined when it is the same link, or one that cannot be read. */
async function linkChanging(
  ctx: MutationCtx,
  feedId: Id<'releaseFeeds'>,
  used: string,
): Promise<{ wait: number; change: string } | undefined> {
  const feed = await ctx.db.get('releaseFeeds', feedId);
  const project = feed && (await liveProject(ctx, feed.projectId));
  if (!feed || !project) return undefined;
  // A lease names the product whose link it changes. One that names none may still replace this one's: an enable that
  // finds the product by its address, or one an earlier version began.
  const held = project.whatChangedLease;
  if (held && held.until > Date.now() && (!held.productId || held.productId === feed.productId))
    return { wait: held.until - Date.now(), change: held.id };
  const link = linksOf(project).find((l) => l.productId === feed.productId);
  const open = link && opened(link.credential, project._id);
  if (!open || !('token' in open)) return undefined;
  const now = await destination(link.origin, open.token);
  // A saved link is named by the change that saved it, as that change was named while it went on, so the two are one
  // change, and a link back to an earlier address is a new one. A link saved before changes were named goes by where
  // it goes.
  return now !== used ? { wait: 0, change: link.change ?? `link ${now}` } : undefined;
}

/** Sends again every change a repository stopped trying to send to the product. Owners and admins only. */
export const retry = mutation({
  args: { projectId: v.id('projects'), productId: v.string(), githubRepoId: v.id('githubRepos') },
  returns: v.number(),
  handler: async (ctx, a) => await retryFeedFor(ctx, a),
});

export async function retryFeedFor(ctx: MutationCtx, a: FeedArgs, as?: Doc<'members'>) {
  const r = await rights(ctx, a.projectId, as);
  await mustManage(ctx, r, 'Only an owner or admin can send changes again');
  const feed = await ctx.db
    .query('releaseFeeds')
    .withIndex('by_githubRepoId_and_productId', (q) =>
      q.eq('githubRepoId', a.githubRepoId).eq('productId', a.productId),
    )
    .unique();
  if (!feed || feed.projectId !== a.projectId) fail('not_found', 'That repository sends nothing to this product');
  const rows = await queued(ctx, feed._id, 'stopped');
  let retried = 0;
  for (const row of rows) {
    if (row.sendId) continue;
    retried++;
    await ctx.db.patch('releaseFeedQueue', row._id, {
      state: 'waiting',
      tries: 0,
      relinks: 0,
      relinkedFor: undefined,
      due: Date.now() + LEASE,
    });
    await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { queueId: row._id });
  }
  return retried;
}

async function stopUncertain(ctx: MutationCtx, row: Doc<'releaseFeedQueue'>, at: number) {
  await ctx.db.patch('releaseFeedQueue', row._id, { state: 'stopped' });
  await note(ctx, row.feedId, { at, ok: false, message: UNKNOWN_SEND });
}

/** Reschedule abandoned jobs that had yet to record a send. Keep unresolved sends stopped. */
export const sweep = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = Date.now();
    const lost = await ctx.db
      .query('releaseFeedQueue')
      .withIndex('by_state_and_due', (q) => q.eq('state', 'waiting').lt('due', now))
      .take(SWEPT);
    let scheduled = 0;
    for (const row of lost) {
      if (row.sendId) {
        await stopUncertain(ctx, row, now);
        continue;
      }
      scheduled++;
      await ctx.db.patch('releaseFeedQueue', row._id, { due: now + LEASE });
      await ctx.scheduler.runAfter(0, internal.releaseFeeds.forward, { queueId: row._id });
    }
    for (const send of await ctx.db
      .query('releaseSends')
      .withIndex('by_until', (q) => q.lt('until', now))
      .take(SENDS_SWEPT))
      await ctx.db.delete('releaseSends', send._id);
    return scheduled;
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
