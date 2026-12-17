// Deleting an account (KOB-17). Anyone can, having signed in within 10 minutes and typed their email (with none, the
// words shown), unless they are the only owner of a workspace others are in. For 7 days the account reaches nothing
// (lib/access.ts memberOf and ownPerms) and signing in offers to cancel. Then: in workspaces shared with others the
// member becomes "Deleted user" and what they wrote stays; workspaces they were alone in go with them; their History,
// connections and the user row are purged; and their WorkOS login is deleted.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import {
  internalAction,
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import { currentMembers, currentUser, fail, requireUser } from './lib/access';
import { purge } from './lib/purge';
import { takeVisible } from './lib/scan';
import { requireRecentSignIn } from './lib/signIns';
import { endForDeletedAccount } from './members';
import { endRuns } from './workspaceDeletion';
import { ACCOUNT_GRACE_MS, deletionDay as day, NO_EMAIL_CONFIRM } from '../shared/deletion';

/** The most memberships one call settles; a call that stops short schedules the next. */
const BATCH = 20;
/** WorkOS refusing or unreachable: tried again this much later, this many times. */
const RETRY_MS = 60 * 60_000;
const TRIES = 24;

const place = v.object({ workspaceId: v.id('workspaces'), name: v.string() });

/** Each workspace I am in, and what deleting me does to it: nothing to settle, it goes with me (I am its only person),
 *  or it stops me (I am its only owner and others are in it). */
async function plan(ctx: QueryCtx, user: Doc<'users'>) {
  const places = new Map<Id<'members'>, Doc<'workspaces'>>();
  const { rows: mine } = await takeVisible(
    ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id))
      .filter((q) => q.neq(q.field('removed'), true)),
    200,
    async (m) => {
      const ws = await ctx.db.get('workspaces', m.workspaceId);
      if (ws) places.set(m._id, ws);
      return !!ws;
    },
  );
  const blockers: { workspaceId: Id<'workspaces'>; name: string }[] = [];
  const alone: { workspaceId: Id<'workspaces'>; name: string }[] = [];
  for (const m of mine) {
    const ws = places.get(m._id)!;
    const others = await currentMembers(ctx, ws._id, 'human')
      .filter((q) => q.neq(q.field('_id'), m._id))
      .first();
    if (!others) alone.push({ workspaceId: ws._id, name: ws.name });
    else if (m.role === 'owner') {
      const owner = await currentMembers(ctx, ws._id, 'human')
        .filter((q) => q.and(q.neq(q.field('_id'), m._id), q.eq(q.field('role'), 'owner')))
        .first();
      if (!owner) blockers.push({ workspaceId: ws._id, name: ws.name });
    }
  }
  return { mine, blockers, alone };
}

/** What deleting my account would do, for the dialog, and when it is going if it is. */
export const preview = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      email: v.string(),
      blockers: v.array(place),
      alone: v.array(place),
      deletion: v.optional(v.object({ at: v.number() })),
    }),
  ),
  handler: async (ctx) => {
    const user = await currentUser(ctx);
    if (!user) return null;
    const { blockers, alone } = await plan(ctx, user);
    return {
      email: user.email ?? '',
      blockers,
      alone,
      deletion: user.deletion ? { at: user.deletion.at } : undefined,
    };
  },
});

export const schedule = mutation({
  args: { confirm: v.string() },
  returns: v.object({ at: v.number() }),
  handler: async (ctx, { confirm }) => {
    const user = await requireUser(ctx);
    if (user.deletion) fail('bad_request', `Your account is being deleted already, on ${day(user.deletion.at)}`);
    // An account with no email address, as a sign-in that gives none leaves it, types the words instead.
    if (!user.email) {
      if (confirm.trim() !== NO_EMAIL_CONFIRM) fail('bad_request', `Type ${NO_EMAIL_CONFIRM} exactly as it is shown`);
    } else if (confirm.trim().toLowerCase() !== user.email.toLowerCase()) {
      fail('bad_request', 'Type your email address exactly as it is shown');
    }
    await requireRecentSignIn(ctx);
    const { blockers } = await plan(ctx, user);
    if (blockers.length)
      fail(
        'bad_request',
        `You are the only owner of ${blockers.map((b) => b.name).join(', ')}. Make someone else an owner there, or delete it, first.`,
      );
    const now = Date.now();
    const at = now + ACCOUNT_GRACE_MS;
    const job = await ctx.scheduler.runAt(at, internal.accountDeletion.due, { userId: user._id });
    await ctx.db.patch('users', user._id, { deletion: { at, requestedAt: now, job } });
    return { at };
  },
});

export const cancel = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    if (!user.deletion) return null;
    if (user.deletion.at <= Date.now()) fail('conflict', 'The cancellation period has ended');
    await ctx.scheduler.cancel(user.deletion.job);
    await ctx.db.patch('users', user._id, { deletion: undefined });
    return null;
  },
});

/** The day comes. Settles a batch of memberships at a time; once none is left, the login goes and then the account. */
export const due = internalMutation({
  args: { userId: v.id('users') },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get('users', userId);
    // Cancelled, or already gone.
    if (!user?.deletion || user.deletion.at > Date.now()) return null;
    const { mine, alone } = await plan(ctx, user);
    const goes = new Set(alone.map((a) => a.workspaceId));
    for (const m of mine.slice(0, BATCH)) await settle(ctx, m, goes.has(m.workspaceId), userId);
    if (mine.length > BATCH) {
      await ctx.scheduler.runAfter(0, internal.accountDeletion.due, { userId });
      return null;
    }
    const subject = user.tokenIdentifier?.split('|').slice(1).join('|');
    if (subject) await ctx.scheduler.runAfter(0, internal.accountDeletion.deleteLogin, { subject, attempt: 1 });
    await purge(ctx, { kind: 'user', id: userId }, { by: userId });
    return null;
  },
});

/** One workspace: one they were alone in goes with them; in any other they become "Deleted user". */
async function settle(ctx: MutationCtx, m: Doc<'members'>, alone: boolean, userId: Id<'users'>) {
  if (alone) {
    // Ended first, so the next batch no longer counts it among their memberships.
    await endForDeletedAccount(ctx, m);
    await endRuns(ctx, m.workspaceId);
    await purge(ctx, { kind: 'workspace', id: m.workspaceId }, { by: userId });
  } else await endForDeletedAccount(ctx, m);
}

/** The WorkOS login, so the address can no longer sign in to this account. A WorkOS error is tried again later. */
export const deleteLogin = internalAction({
  args: { subject: v.string(), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { subject, attempt }) => {
    const apiKey = process.env.WORKOS_API_KEY;
    // Tests and local development have no WorkOS.
    if (!apiKey) return null;
    let ok = false;
    try {
      const res = await fetch(`https://api.workos.com/user_management/users/${encodeURIComponent(subject)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${apiKey}` },
      });
      // Gone already counts as done.
      ok = res.ok || res.status === 404;
    } catch {
      ok = false;
    }
    if (!ok && attempt < TRIES)
      await ctx.scheduler.runAfter(RETRY_MS, internal.accountDeletion.deleteLogin, { subject, attempt: attempt + 1 });
    if (!ok && attempt >= TRIES) console.error('[accounts] could not delete a WorkOS login after', TRIES, 'tries');
    return null;
  },
});
