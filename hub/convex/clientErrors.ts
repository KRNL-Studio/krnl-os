// Errors the app reports about itself (KOB-39). The server records them from two places: the
// browser's error boundaries, through POST /api/client-error, and an RPC call that failed with a server
// error. Both land here, so one error seen a hundred times is one row with a count.
import { v } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { memberOf } from './lib/access';
import { cleanMessage, cleanRoute, fingerprintOf } from './lib/clientErrors';
import { notify, PREVIEW_MAX } from './lib/notify';

/** A server function's path as the RPC router accepts it (server/handler.ts isPublic): module, a colon, a name. */
const FUNCTION_PATH = /^[A-Za-z0-9_/]+:[A-Za-z0-9_]+$/;

/** The most rows the table keeps. Which goes when a new one comes is up to `record`. */
export const MAX_CLIENT_ERRORS = 1000;

/** The digest goes out once a day, at the first job run after this hour in UTC (08:30 in India). */
export const DIGEST_HOUR_UTC = 3;
/** How many errors a digest names in its preview. Its title counts them all. */
export const DIGEST_NAMED = 3;
/** How many workspaces one run tells. When more have errors, the next runs that day tell the rest, five minutes apart. */
export const DIGEST_BATCH = 25;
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
      await ctx.db.patch('clientErrors', seen._id, { lastSeen: now, count: seen.count + count, told: false });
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
      told: false,
    });
    // A new row can only push the table one over, so this is one read of the cap and one delete. The row to go is
    // the oldest one a digest has told owners all of, so new errors push out ones nobody has heard of only when
    // every row in the table is waiting for a digest: a thousand new kinds of error in a day.
    const newest = await ctx.db
      .query('clientErrors')
      .withIndex('by_lastSeen')
      .order('desc')
      .take(MAX_CLIENT_ERRORS + 1);
    if (newest.length > MAX_CLIENT_ERRORS) {
      const told = await ctx.db
        .query('clientErrors')
        .withIndex('by_told_and_lastSeen', (q) => q.eq('told', true))
        .order('asc')
        .first();
      await ctx.db.delete('clientErrors', (told ?? newest[MAX_CLIENT_ERRORS])._id);
    }
    return null;
  },
});

type Digested = Pick<Doc<'clientErrors'>, 'workspaceId' | 'source' | 'route' | 'message' | 'count' | 'digested'>;

const SEPARATOR = ' · ';
const often = (n: number) => (n === 1 ? 'once' : `${n.toLocaleString('en-GB')} times`);

/** As much of `text` as fits in `units` UTF-16 units, ending in an ellipsis when cut, never half of an emoji. */
function clip(text: string, units: number) {
  if (text.length <= units) return text;
  let out = '';
  for (const character of text) {
    if (out.length + character.length > units - 1) break;
    out += character;
  }
  return `${out}…`;
}

/**
 * What a digest says about an error. One that named a workspace was reported by a member of it, and its owners
 * see the page or function and the message. One that named none may come from anyone, signed in or not, and both
 * its message and a page's address are theirs to write, so it shows only what the app names itself: the function,
 * for a server error, when its path is one the router accepts. The message of an error that named no workspace is
 * in the table, for whoever runs KRNL OS.
 */
const lineOf = (row: Digested): { key: string; head: string; message?: string } =>
  row.workspaceId
    ? { key: `${row.route}\n${row.message}`, head: row.route, message: row.message }
    : row.source === 'server' && FUNCTION_PATH.test(row.route)
      ? { key: `server\n${row.route}`, head: row.route }
      : row.source === 'server'
        ? { key: 'server', head: 'a server function' }
        : { key: 'page', head: 'a page outside a workspace' };

/** One workspace's inbox item: how many errors and how often, and the most frequent ones by name. */
export function digestItem(rows: Digested[]): { title: string; preview: string } {
  const lines = new Map<string, { head: string; message?: string; times: number }>();
  for (const row of rows) {
    const { key, head, message } = lineOf(row);
    const line = lines.get(key) ?? { head, message, times: 0 };
    line.times += row.count - (row.digested ?? 0);
    lines.set(key, line);
  }
  const sorted = [...lines.values()].sort((a, b) => b.times - a.times);
  const times = sorted.reduce((n, l) => n + l.times, 0);
  const title =
    rows.length === 1
      ? `The app hit an error ${often(times)}`
      : `The app hit ${rows.length.toLocaleString('en-GB')} errors, ${often(times)} in all`;
  // The preview keeps PREVIEW_MAX characters, shared between the errors it names, so a long message cannot push
  // out the others.
  const named = sorted.slice(0, DIGEST_NAMED);
  const rest = sorted.length - named.length ? `and ${(sorted.length - named.length).toLocaleString('en-GB')} more` : '';
  const room = PREVIEW_MAX - (rest ? rest.length + SEPARATOR.length : 0) - SEPARATOR.length * (named.length - 1);
  const each = Math.floor(room / named.length);
  const parts = named.map((l) =>
    clip(`${l.head} (${often(l.times)})${l.message === undefined ? '' : `: ${l.message}`}`, each),
  );
  return { title, preview: [...parts, ...(rest ? [rest] : [])].join(SEPARATOR) };
}

/** Where errors that name no workspace go: every server error, and a page outside a workspace. */
function unownedTo(ctx: MutationCtx): Id<'workspaces'> | null {
  const raw = process.env.ATLAS_ERRORS_WORKSPACE?.trim();
  return raw ? ctx.db.normalizeId('workspaces', raw) : null;
}

/** A workspace's owners who are people and still members: everyone a digest goes to, read by an index that
 *  holds nobody else, so the read is as long as the list of who hears. */
async function* ownersOf(ctx: MutationCtx, workspaceId: Id<'workspaces'>) {
  // A person let back in with a room code is marked `removed: false`; one who never left has no mark.
  for (const removed of [undefined, false]) {
    yield* ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_role_and_kind_and_removed', (q) =>
        q.eq('workspaceId', workspaceId).eq('role', 'owner').eq('kind', 'human').eq('removed', removed),
      );
  }
}

/**
 * Tell each workspace's owners about the errors the app hit since the last digest, in one inbox item:
 * each error (one fingerprint) once, with how often it happened since. Errors that name no workspace
 * go to the owners of ATLAS_ERRORS_WORKSPACE, when it is set, and are only in the table when it is not.
 * A day without new errors sends nothing.
 *
 * The job calls this every five minutes (/api/jobs). From the first call after DIGEST_HOUR_UTC each day,
 * each call tells up to DIGEST_BATCH workspaces that have errors waiting and have not been told today, and
 * the day's record keeps which have. Once a call finds none left beyond its batch, the day is done and calls
 * return null until the next day: a daily digest, so errors after that wait for tomorrow's. A workspace is
 * told at most once a day: errors it has after that wait for tomorrow's digest, whole.
 */
export const digest = internalMutation({
  args: {},
  returns: v.union(v.null(), v.object({ errors: v.number(), recipients: v.number(), finished: v.boolean() })),
  handler: async (ctx) => {
    const now = Date.now();
    if (new Date(now).getUTCHours() < DIGEST_HOUR_UTC) return null;
    const day = new Date(now).toISOString().slice(0, 10);
    const run = await ctx.db
      .query('errorDigests')
      .withIndex('by_day', (q) => q.eq('day', day))
      .first();
    if (run?.finishedAt !== undefined) return null;
    const toldToday = new Set(run?.told ?? []);

    // The errors with something untold: marked so since the digest began, and unmarked from before it. The table
    // never holds more than MAX_CLIENT_ERRORS rows, so this reads at most all of it.
    const fresh: Doc<'clientErrors'>[] = [];
    for (const told of [false, undefined]) {
      fresh.push(
        ...(await ctx.db
          .query('clientErrors')
          .withIndex('by_told_and_lastSeen', (q) => q.eq('told', told))
          .take(MAX_CLIENT_ERRORS)),
      );
    }
    const unowned = unownedTo(ctx);
    const waiting = new Map<Id<'workspaces'>, Doc<'clientErrors'>[]>();
    // With no one to tell, an error still counts as told, so setting ATLAS_ERRORS_WORKSPACE later does not
    // bring back months of old ones as if they were new.
    const told: Doc<'clientErrors'>[] = [];
    for (const row of fresh) {
      const to = row.workspaceId ?? unowned;
      if (!to) told.push(row);
      else if (!toldToday.has(to)) waiting.set(to, [...(waiting.get(to) ?? []), row]);
    }

    let recipients = 0;
    const batch = [...waiting].slice(0, DIGEST_BATCH);
    for (const [workspaceId, rows] of batch) {
      told.push(...rows);
      toldToday.add(workspaceId);
      if (!(await ctx.db.get('workspaces', workspaceId))) continue;
      const item = digestItem(rows);
      for await (const owner of ownersOf(ctx, workspaceId)) {
        await notify(ctx, owner._id, { workspaceId, kind: 'errors', ...item });
        recipients++;
      }
    }
    for (const row of told) await ctx.db.patch('clientErrors', row._id, { digested: row.count, told: true });

    const finished = waiting.size <= DIGEST_BATCH;
    const errors = (run?.errors ?? 0) + told.length;
    const state = { errors, told: [...toldToday], ...(finished ? { finishedAt: now } : {}) };
    if (run) await ctx.db.patch('errorDigests', run._id, state);
    else {
      await ctx.db.insert('errorDigests', { day, startedAt: now, ...state });
      const kept = new Date(now - DIGEST_KEPT_DAYS * 24 * 60 * 60_000).toISOString().slice(0, 10);
      const old = await ctx.db
        .query('errorDigests')
        .withIndex('by_day', (q) => q.lt('day', kept))
        .take(10);
      for (const row of old) await ctx.db.delete('errorDigests', row._id);
    }
    return { errors: told.length, recipients, finished };
  },
});
