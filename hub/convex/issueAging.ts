// Issues that have gone stale (KOB-129): In review, or In progress with nothing on their activity, for more than three
// days, or waiting in Triage for more than two (KOB-126; shared/issueView.ts, staleSince). Once a day a workspace's owners hear which, in one inbox item per project,
// longest waiting first, with how long each has waited. Twelve issues sat In review for eleven days before this, with
// nothing to say so.
import { v } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { access } from './lib/access';
import { notify, ownersOf, PREVIEW_MAX } from './lib/notify';
import { DIGEST_HOUR_UTC } from './clientErrors';
import { staleSince } from '../shared/issueView';

const DAY_MS = 24 * 60 * 60_000;
/** How many workspaces one job run looks at. The rest wait for the next runs that day, five minutes apart. */
export const STALE_BATCH = 10;
/** The most issues of one status read in one project. */
const READ_MAX = 500;
/** How many issues one item links. Its title counts them all. */
const LINKED = 10;
/** How long the record of each day's digest is kept. */
const KEPT_DAYS = 30;
/** How many of an owner's open items are looked through for yesterday's digest of the same project. */
const EARLIER_LOOKED = 500;

/** Whole days waited, as the digest and the issue page say it. */
export const daysWaited = (since: number, now: number) => Math.floor((now - since) / DAY_MS);

type Stale = { issue: Doc<'issues'>; key: string; since: number };

function line({ issue, key, since }: Stale, now: number) {
  const days = daysWaited(since, now);
  if (issue.status === 'triage') return `${key} waiting for triage for ${days} days`;
  return issue.status === 'in_review'
    ? `${key} in review for ${days} days`
    : `${key} in progress, quiet for ${days} days`;
}

/** As many lines as fit in a preview, then how many more there are. */
function preview(stale: Stale[], now: number) {
  let text = '';
  for (const [i, s] of stale.entries()) {
    const rest = stale.length - i - 1;
    const next = `${text ? `${text} · ` : ''}${line(s, now)}`;
    const tail = rest ? ` · and ${rest} more` : '';
    if ((next + tail).length > PREVIEW_MAX)
      return text ? `${text} · and ${stale.length - i} more` : `${stale.length} issues`;
    text = next;
  }
  return text;
}

/** The day's digest replaces the one before, rather than stacking up: an owner's earlier ones are marked done, so a
 *  project with nothing stale today drops out of the inbox too. */
async function clearEarlier(ctx: MutationCtx, recipientId: Id<'members'>, now: number) {
  let looked = 0;
  for await (const n of ctx.db
    .query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined))) {
    if (++looked > EARLIER_LOOKED) return;
    if (n.kind === 'stale') await ctx.db.patch('notifications', n._id, { doneAt: now });
  }
}

/** A project's stale issues, longest waiting first. */
async function staleIn(ctx: MutationCtx, project: Doc<'projects'>, now: number) {
  const stale: Stale[] = [];
  for (const status of ['triage', 'in_review', 'in_progress'] as const) {
    const issues = await ctx.db
      .query('issues')
      .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', project._id).eq('status', status))
      .take(READ_MAX);
    for (const issue of issues) {
      const since = staleSince(issue, now);
      if (since !== null) stale.push({ issue, key: `${project.key}-${issue.number}`, since });
    }
  }
  return stale.sort((a, b) => a.since - b.since);
}

/** Tell one workspace's owners about each project's stale issues. Returns how many items it sent. */
async function tellWorkspace(ctx: MutationCtx, workspace: Doc<'workspaces'>, now: number) {
  const owners: Doc<'members'>[] = [];
  for await (const owner of ownersOf(ctx, workspace._id)) owners.push(owner);
  if (!owners.length) return 0;
  const projects: { project: Doc<'projects'>; stale: Stale[] }[] = [];
  for await (const project of ctx.db
    .query('projects')
    .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspace._id))) {
    if (project.status === 'archived' || project.status === 'done') continue;
    const stale = await staleIn(ctx, project, now);
    if (stale.length) projects.push({ project, stale });
  }
  let sent = 0;
  for (const owner of owners) {
    await clearEarlier(ctx, owner._id, now);
    const ac = access(ctx, owner);
    for (const { project, stale } of projects) {
      const seen: Stale[] = [];
      for (const s of stale)
        if (await ac.can({ projectId: project._id, folderId: s.issue.folderId }, 'issues', 'view')) seen.push(s);
      if (!seen.length) continue;
      await notify(ctx, owner._id, {
        workspaceId: workspace._id,
        kind: 'stale',
        title: seen.some((s) => s.issue.status === 'triage')
          ? `${project.name}: ${seen.length} ${seen.length === 1 ? 'issue has' : 'issues have'} waited too long`
          : `${project.name}: ${seen.length} ${seen.length === 1 ? 'issue has' : 'issues have'} gone quiet`,
        preview: preview(seen, now),
        issueIds: seen.slice(0, LINKED).map((s) => s.issue._id),
      });
      sent++;
    }
  }
  return sent;
}

/**
 * The daily digest of stale issues. The job calls this every five minutes (/api/jobs). From the first call after
 * DIGEST_HOUR_UTC each day, each call looks at the next STALE_BATCH workspaces, and the day's record keeps where it
 * got to. Once it has been through them all, calls return null until the next day.
 */
export const digest = internalMutation({
  args: {},
  returns: v.union(v.null(), v.object({ notices: v.number(), finished: v.boolean() })),
  handler: async (ctx) => {
    const now = Date.now();
    if (new Date(now).getUTCHours() < DIGEST_HOUR_UTC) return null;
    const day = new Date(now).toISOString().slice(0, 10);
    const run = await ctx.db
      .query('staleDigests')
      .withIndex('by_day', (q) => q.eq('day', day))
      .first();
    if (run?.finishedAt !== undefined) return null;

    // Every workspace in the page is looked at: nothing is filtered out of it.
    const page = await ctx.db.query('workspaces').paginate({ numItems: STALE_BATCH, cursor: run?.cursor ?? null });
    let notices = 0;
    for (const workspace of page.page) notices += await tellWorkspace(ctx, workspace, now);

    const state = {
      cursor: page.continueCursor,
      notices: (run?.notices ?? 0) + notices,
      ...(page.isDone ? { finishedAt: now } : {}),
    };
    if (run) await ctx.db.patch('staleDigests', run._id, state);
    else {
      await ctx.db.insert('staleDigests', { day, startedAt: now, ...state });
      const kept = new Date(now - KEPT_DAYS * DAY_MS).toISOString().slice(0, 10);
      const old = await ctx.db
        .query('staleDigests')
        .withIndex('by_day', (q) => q.lt('day', kept))
        .take(10);
      for (const row of old) await ctx.db.delete('staleDigests', row._id);
    }
    return { notices, finished: page.isDone };
  },
});
