// Deleting a workspace (KOB-17). An owner asks, having signed in within 10 minutes and typed its name. For 14 days it
// is read-only for everyone (lib/access.ts permsFor), its device keys, MCP connections and room codes stop, and any
// owner can cancel. Then everything in it is purged (lib/purge.ts), files included.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation, mutation, type MutationCtx } from './_generated/server';
import { fail, requireMember, requireUser } from './lib/access';
import { notify } from './lib/notify';
import { purge } from './lib/purge';
import { takeVisible } from './lib/scan';
import { requireRecentSignIn } from './lib/signIns';
import { linksOf } from './whatChanged';
import { deletionDay as day, WORKSPACE_GRACE_MS } from '../shared/deletion';

const GONE = 'Not finished: the workspace was deleted.';

async function requireOwner(ctx: MutationCtx, workspaceId: Id<'workspaces'>) {
  const me = await requireMember(ctx, workspaceId);
  if (me.kind !== 'human' || me.role !== 'owner') fail('forbidden', 'Only an owner can delete a workspace');
  return me;
}

/** Every owner hears of it in their inbox, except whoever did it. */
async function tellOwners(
  ctx: MutationCtx,
  ws: Doc<'workspaces'>,
  actor: Doc<'members'>,
  title: string,
  preview: string,
) {
  const owners = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws._id).eq('kind', 'human'))
    .filter((q) => q.and(q.eq(q.field('role'), 'owner'), q.neq(q.field('removed'), true)))
    .take(50);
  for (const o of owners)
    await notify(ctx, o._id, { workspaceId: ws._id, kind: 'workspace', actorId: actor._id, title, preview });
}

export const schedule = mutation({
  args: { workspaceId: v.id('workspaces'), confirm: v.string() },
  returns: v.object({ at: v.number() }),
  handler: async (ctx, { workspaceId, confirm }) => {
    const me = await requireOwner(ctx, workspaceId);
    const ws = (await ctx.db.get('workspaces', workspaceId))!;
    if (ws.deletion) fail('bad_request', `It is being deleted already, on ${day(ws.deletion.at)}`);
    if (confirm.trim() !== ws.name.trim()) fail('bad_request', 'Type the workspace name exactly as it is shown');
    await requireRecentSignIn(ctx);
    // A what changed? link holds a token there, which only unlinking revokes (Releases page): unlinked first, as a
    // project's deletion asks (deleteForever.ts).
    const { rows: linked } = await takeVisible(
      ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspaceId)),
      1,
      (p) => linksOf(p).length > 0 || !!p.whatChangedOpen?.length,
    );
    if (linked[0] && !linksOf(linked[0]).length)
      fail(
        'bad_request',
        `An Enable releases in ${linked[0].name} did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later.`,
      );
    if (linked[0])
      fail(
        'bad_request',
        `Unlink ${linked[0].name}’s what changed? products first, on its Releases page, so their tokens are revoked`,
      );
    const docs = await ctx.db.query('whatsTrueLinks').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).first();
    if (docs)
      fail(
        'bad_request',
        `Unlink ${(await ctx.db.get('projects', docs.projectId))?.name ?? 'each project'}’s docs first, on its Docs page, so the token is revoked`,
      );
    const user = await requireUser(ctx);
    const now = Date.now();
    const at = now + WORKSPACE_GRACE_MS;
    const job = await ctx.scheduler.runAt(at, internal.workspaceDeletion.due, { workspaceId });
    await ctx.db.patch('workspaces', workspaceId, { deletion: { at, requestedAt: now, by: user._id, job } });
    await tellOwners(
      ctx,
      ws,
      me,
      `${me.name} asked to delete ${ws.name}`,
      `It will be deleted on ${day(at)}. Until then it is read-only, and any owner can cancel in Settings.`,
    );
    return { at };
  },
});

export const cancel = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireOwner(ctx, workspaceId);
    const ws = (await ctx.db.get('workspaces', workspaceId))!;
    if (!ws.deletion) return null;
    if (ws.deletion.at <= Date.now()) fail('conflict', 'The cancellation period has ended');
    await ctx.scheduler.cancel(ws.deletion.job);
    await ctx.db.patch('workspaces', workspaceId, { deletion: undefined });
    await tellOwners(
      ctx,
      ws,
      me,
      `${me.name} cancelled deleting ${ws.name}`,
      'It is no longer read-only. Device keys and MCP connections work again.',
    );
    return null;
  },
});

/** The day comes: runs left in it end, then the purge removes every row and file, a batch at a time. */
export const due = internalMutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    const ws = await ctx.db.get('workspaces', workspaceId);
    // Cancelled, or already gone.
    if (!ws?.deletion || ws.deletion.at > Date.now()) return null;
    await endRuns(ctx, workspaceId);
    await purge(ctx, { kind: 'workspace', id: workspaceId }, { by: ws.deletion.by });
    return null;
  },
});

/** A queued or running run has nothing left to report to: its device key stopped when deletion was asked for. */
export async function endRuns(ctx: MutationCtx, workspaceId: Id<'workspaces'>) {
  const now = Date.now();
  for (const status of ['queued', 'running'] as const) {
    for (;;) {
      const runs = await ctx.db
        .query('runs')
        .withIndex('by_workspaceId_and_status', (q) => q.eq('workspaceId', workspaceId).eq('status', status))
        .take(200);
      if (!runs.length) break;
      for (const run of runs) await ctx.db.patch('runs', run._id, { status: 'failed', endedAt: now, tail: GONE });
    }
  }
}
