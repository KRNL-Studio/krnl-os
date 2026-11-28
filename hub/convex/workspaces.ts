import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import schema from './schema';
import {
  access,
  assertOpen,
  fail,
  isAdmin,
  memberOf,
  permsFor,
  requireMember,
  requireUser,
  visibleProjectIds,
  currentUser,
} from './lib/access';
import { takeVisible } from './lib/scan';
import { pickColor } from './lib/colors';
import { perms as permsV } from './schema';
import { deciderFor } from './deleteForever';

/** Workspaces one account may create. Sign-up is open, and each workspace may store 5 GB, so this is
 *  the cost ceiling per account. `ATLAS_WORKSPACE_CAP` sets it (default 3); an unreadable value keeps
 *  the default. An account already over it keeps what it has: only creating another is refused. */
export const WORKSPACE_CAP = 3;
export function workspaceCap(env: string | undefined) {
  const n = env?.trim() ? Number(env) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : WORKSPACE_CAP;
}

export const create = mutation({
  args: { name: v.string() },
  returns: v.id('workspaces'),
  handler: async (ctx, { name }) => {
    const user = await requireUser(ctx);
    const clean = name.trim().slice(0, 60);
    if (!clean) fail('bad_request', 'Give the workspace a name');
    const cap = workspaceCap(process.env.ATLAS_WORKSPACE_CAP);
    const made = cap ? await ctx.db.query('workspaces').withIndex('by_createdBy', (q) => q.eq('createdBy', user._id)).take(cap) : [];
    if (made.length >= cap)
      fail(
        'limit_reached',
        cap
          ? `One account can create up to ${cap} ${cap === 1 ? 'workspace' : 'workspaces'}, and you have ${made.length === 1 ? 'one' : made.length}. To make room for another, email support@krnl.studio. You can still join any workspace you are invited to.`
          : 'Creating workspaces is closed right now. Email support@krnl.studio, or join a workspace you are invited to.',
      );
    const workspaceId = await ctx.db.insert('workspaces', { name: clean, color: pickColor(clean), createdBy: user._id });
    await ctx.db.insert('members', { workspaceId, kind: 'human', userId: user._id, name: user.name, role: 'owner' });
    await ctx.db.insert('channels', { workspaceId, name: 'general', topic: 'Everyone in the workspace' });
    await ctx.db.patch('users', user._id, { lastWorkspaceId: workspaceId });
    return workspaceId;
  },
});

/** Every workspace the signed-in user is in, for the switcher. */
export const mine = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('workspaces'),
      name: v.string(),
      color: v.string(),
      role: schema.tables.members.validator.fields.role,
    }),
  ),
  handler: async (ctx) => {
    const user = await currentUser(ctx);
    if (!user) return [];
    const rows = await ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id))
      .filter((q) => q.neq(q.field('removed'), true))
      .take(100);
    const out = [];
    for (const m of rows) {
      const w = await ctx.db.get('workspaces', m.workspaceId);
      if (w) out.push({ _id: w._id, name: w.name, color: w.color, role: m.role });
    }
    return out;
  },
});

/** A project as a browser is given it: without its what changed? link, which holds a sealed token (KOB-67). The
 *  Releases page asks `whatChanged.status` for what it shows. The engine refuses an answer with a field the
 *  validator does not list, so handing over the whole document fails here rather than leaking. */
const shownProject = schema.doc('projects').omit('whatChanged', 'whatChangedLease', 'whatChangedOpen', 'whatsTrueLease');
const shown = ({ whatChanged: _link, whatChangedLease: _lease, whatChangedOpen: _open, whatsTrueLease: _docsLease, ...project }: Doc<'projects'>) => project;

/** Everything the shell needs to draw a workspace: who I am here, what I can
 *  do, and the rooms I can see. */
export const get = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.union(
    v.null(),
    v.object({
      workspace: schema.doc('workspaces'),
      me: schema.doc('members'),
      perms: permsV,
      projects: v.array(v.object({ project: shownProject, perms: permsV })),
      channels: v.array(schema.doc('channels')),
      folders: v.array(schema.doc('folders')),
    }),
  ),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return null;
    const workspace = await ctx.db.get('workspaces', workspaceId);
    if (!workspace) return null;
    const visible = await visibleProjectIds(ctx, me);
    const { rows: readable } = await takeVisible(
      ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspaceId)),
      500,
      (p) => visible === 'all' || visible.has(p._id),
    );
    const projects = await Promise.all(readable.map(async (p) => ({ project: shown(p), perms: await permsFor(ctx, me, p._id) })));
    const wide = await permsFor(ctx, me);
    const ac = access(ctx, me);
    const { rows: channels } = await takeVisible(
      ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId)),
      1000,
      async (c) => {
        const p = c.projectId ? projects.find((x) => x.project._id === c.projectId)?.perms : wide;
        return !c.archivedAt && !!p && p.chat !== 'none' && (await ac.open(c.folderId));
      },
    );
    // The folders under each project in the sidebar: those in projects I can see, that let me in.
    const folders = [];
    for (const f of (await ac.folders()).values()) {
      if (projects.some((x) => x.project._id === f.projectId) && (await ac.open(f._id))) folders.push(f);
    }
    folders.sort((a, b) => a.order - b.order);
    return { workspace, me, perms: wide, projects, channels, folders };
  },
});

export const update = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.optional(v.string()), color: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { workspaceId, name, color }) => {
    await updateWorkspace(ctx, await requireMember(ctx, workspaceId), { name, color });
    return null;
  },
});

/** Turn Triage on or off for the workspace (KOB-162). A person's call: Triage is what holds agents back, so no agent
 *  tool reaches this. */
export const setAgentTriage = mutation({
  args: { workspaceId: v.id('workspaces'), on: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { workspaceId, on }) => {
    const me = await requireMember(ctx, workspaceId);
    if (me.kind === 'agent' || !isAdmin(me)) fail('forbidden', 'Only an owner or admin can change Triage');
    await assertOpen(ctx, workspaceId);
    await ctx.db.patch('workspaces', workspaceId, { agentTriage: on });
    return null;
  },
});

/** The workspace's longest name, once trimmed. */
export const WORKSPACE_NAME_MAX = 60;

/** Change the workspace's settings: the browser, and agents over the API. An agent decides as its device's owner,
 *  never in a run (deciderFor). */
export async function updateWorkspace(ctx: MutationCtx, me: Doc<'members'>, { name, color }: { name?: string; color?: string }) {
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can change the workspace');
  await assertOpen(ctx, me.workspaceId);
  const patch: { name?: string; color?: string } = {};
  if (name !== undefined) {
    const clean = name.trim().slice(0, WORKSPACE_NAME_MAX);
    if (!clean) fail('bad_request', 'Name cannot be empty');
    patch.name = clean;
  }
  if (color !== undefined) patch.color = color;
  await ctx.db.patch('workspaces', me.workspaceId, patch);
}

/** Remember where the user was, so the app reopens there. */
export const visit = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    // Only a real change writes: every write reloads the queries that read the user,
    // and this runs on every page load.
    const user = me.userId ? await ctx.db.get('users', me.userId) : null;
    if (user && user.lastWorkspaceId !== workspaceId) await ctx.db.patch('users', user._id, { lastWorkspaceId: workspaceId });
    return null;
  },
});
