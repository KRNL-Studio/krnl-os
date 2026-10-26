// Errors the app reports about itself (KOB-39). The server records them from two places: the
// browser's error boundaries, through POST /api/client-error, and an RPC call that failed with a server
// error. Both land here, so one error seen a hundred times is one row with a count.
import { v } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { memberOf } from './lib/access';
import { cleanMessage, cleanRoute, fingerprintOf } from './lib/clientErrors';
import { notify } from './lib/notify';
import { takeVisible } from './lib/scan';

/** Only the newest rows by last seen are kept. */
export const MAX_CLIENT_ERRORS = 1000;

/** The digest goes out once a day, at the first job run after this hour in UTC (08:30 in India). */
export const DIGEST_HOUR_UTC = 3;
/** How many errors a digest names in its preview. Its title counts them all. */
export const DIGEST_NAMED = 3;
/** The most owners of one workspace a digest goes to. */
const DIGEST_OWNERS = 50;
/** How long the record of each day's digest is kept. */
const DIGEST_KEPT_DAYS = 90;

/** The workspace, when the reporter is a member of it. A report never names a workspace its sender is not in. */
async function reporterWorkspace(ctx: MutationCtx, raw: string | undefined): Promise<Id<'workspaces'> | undefined> {
  const id = raw ? ctx.db.normalizeId('workspaces', raw) : null;
  return id && (await memberOf(ctx, id)) ? id : undefined;
}

export const record = internalMutation({
  args: {
    source: v.union(v.literal('browser'), v.literal('server')),
    message: v.string(),
    route: v.string(),
    workspaceId: v.optional(v.string()),
    commit: v.optional(v.string()),
    /** More than one when this instance held back repeats of a server error (server/clientErrors.ts). */
    count: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const message = cleanMessage(args.message);
    const route = cleanRoute(args.route);
    const workspaceId = await reporterWorkspace(ctx, args.workspaceId);
    const fingerprint = await fingerprintOf({ source: args.source, workspaceId, message, route });
    const count = Math.min(Math.max(Math.floor(args.count ?? 1), 1), 100_000);
    const now = Date.now();
    const seen = await ctx.db
      .query('clientErrors')
      .withIndex('by_fingerprint', (q) => q.eq('fingerprint', fingerprint))
      .first();
    if (seen) {
      await ctx.db.patch('clientErrors', seen._id, { lastSeen: now, count: seen.count + count });
      return null;
    }
    await ctx.db.insert('clientErrors', {
      ...(workspaceId ? { workspaceId } : {}),
      source: args.source,
      fingerprint,
      message,
      route,
      ...(args.commit ? { commit: args.commit.slice(0, 64) } : {}),
      firstSeen: now,
      lastSeen: now,
      count,
    });
    // A new row can only push the table one over, so this is one read of the cap and at most a few deletes.
    const newest = await ctx.db
      .query('clientErrors')
      .withIndex('by_lastSeen')
      .order('desc')
      .take(MAX_CLIENT_ERRORS + 1);
    for (const old of newest.slice(MAX_CLIENT_ERRORS)) await ctx.db.delete('clientErrors', old._id);
    return null;
  },
});

type Digested = Pick<Doc<'clientErrors'>, 'route' | 'message' | 'count' | 'digested'>;

/** One workspace's inbox item: how many errors and how often, and the most frequent ones by name. */
export function digestItem(rows: Digested[]): { title: string; preview: string } {
  const errors = rows
    .map((row) => ({ route: row.route, message: row.message, times: row.count - (row.digested ?? 0) }))
    .sort((a, b) => b.times - a.times);
  const times = errors.reduce((n, e) => n + e.times, 0);
  const often = (n: number) => (n === 1 ? 'once' : `${n.toLocaleString('en-GB')} times`);
  const title =
    errors.length === 1
      ? `The app hit an error ${often(times)}`
      : `The app hit ${errors.length.toLocaleString('en-GB')} errors, ${often(times)} in all`;
  const named = errors.slice(0, DIGEST_NAMED).map((e) => `${e.route} (${often(e.times)}): ${e.message}`);
  const rest = errors.length - named.length;
  return { title, preview: [...named, ...(rest ? [`and ${rest.toLocaleString('en-GB')} more`] : [])].join(' · ') };
}

/** Where errors that name no workspace go: every server error, and a page outside a workspace. */
function unownedTo(ctx: MutationCtx): Id<'workspaces'> | null {
  const raw = process.env.ATLAS_ERRORS_WORKSPACE?.trim();
  return raw ? ctx.db.normalizeId('workspaces', raw) : null;
}

/**
 * Tell each workspace's owners about the errors the app hit since the last digest, in one inbox item:
 * each error (one fingerprint) once, with how often it happened since. Errors that name no workspace
 * go to the owners of ATLAS_ERRORS_WORKSPACE, when it is set, and are only in the table when it is not.
 * A day without new errors sends nothing. The job calls this every five minutes (/api/jobs); it does
 * its work at the first call after DIGEST_HOUR_UTC each day, and returns null on every other.
 */
export const digest = internalMutation({
  args: {},
  returns: v.union(v.null(), v.object({ errors: v.number(), recipients: v.number() })),
  handler: async (ctx) => {
    const now = Date.now();
    if (new Date(now).getUTCHours() < DIGEST_HOUR_UTC) return null;
    const day = new Date(now).toISOString().slice(0, 10);
    if (
      await ctx.db
        .query('errorDigests')
        .withIndex('by_day', (q) => q.eq('day', day))
        .first()
    )
      return null;

    // The table never holds more than MAX_CLIENT_ERRORS rows, so this reads it whole, once a day.
    const { rows: fresh } = await takeVisible(
      ctx.db.query('clientErrors').withIndex('by_lastSeen').order('desc'),
      MAX_CLIENT_ERRORS,
      (row) => row.count > (row.digested ?? 0),
    );
    const unowned = unownedTo(ctx);
    const byWorkspace = new Map<Id<'workspaces'>, Doc<'clientErrors'>[]>();
    for (const row of fresh) {
      const to = row.workspaceId ?? unowned;
      if (to) byWorkspace.set(to, [...(byWorkspace.get(to) ?? []), row]);
    }

    let recipients = 0;
    for (const [workspaceId, rows] of byWorkspace) {
      if (!(await ctx.db.get('workspaces', workspaceId))) continue;
      const { rows: owners } = await takeVisible(
        ctx.db
          .query('members')
          .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'human')),
        DIGEST_OWNERS,
        (m) => m.role === 'owner' && !m.removed,
      );
      const item = digestItem(rows);
      for (const owner of owners) await notify(ctx, owner._id, { workspaceId, kind: 'errors', ...item });
      recipients += owners.length;
    }

    // Every error counts as told, sent or not, so setting ATLAS_ERRORS_WORKSPACE later does not bring
    // back months of old ones as if they were new.
    for (const row of fresh) await ctx.db.patch('clientErrors', row._id, { digested: row.count });
    await ctx.db.insert('errorDigests', { day, sentAt: now, errors: fresh.length });
    const kept = new Date(now - DIGEST_KEPT_DAYS * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const old = await ctx.db
      .query('errorDigests')
      .withIndex('by_day', (q) => q.lt('day', kept))
      .take(10);
    for (const row of old) await ctx.db.delete('errorDigests', row._id);
    return { errors: fresh.length, recipients };
  },
});
