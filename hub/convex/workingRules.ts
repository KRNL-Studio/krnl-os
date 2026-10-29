import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import {
  access,
  atLeast,
  currentMembers,
  fail,
  isAdmin,
  liveProject,
  memberOf,
  permsFor,
  requireMember,
} from './lib/access';
import { notify } from './lib/notify';
import { CLAIM_LAPSE_MS } from '../shared/claims';
import { cleanReviewRules, REVIEW_DEFAULTS } from './reviews';

/*
 * Working rules (KOB-124): how the people in a workspace, or in one project, want agents to work there. People write
 * them; agents receive them on check-in and when they claim an issue, and each live session hears once when they change.
 * They live in the hub, not in one session's chat, so a new session starts with them.
 */

/** Rules are read on every check-in, so a page stays short. */
export const RULES_MAX = 4000;
/** The live sessions told about a change; more than this in one workspace hear at their next check-in. */
const SESSIONS_TOLD = 200;

export const AGENTS_CANNOT_WRITE =
  "Working rules are written by people, so an agent can't change the rules it works under. Ask an owner or admin to change them.";

/** A workspace's own rules (no project) or a project's, if anyone has written them. */
export async function rulesOf(ctx: QueryCtx, workspaceId: Id<'workspaces'>, projectId?: Id<'projects'>) {
  return await ctx.db
    .query('workingRules')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
    .unique();
}

/** What an agent is given: the text and its revision, or nothing when the page is empty. */
export function rulesOut(r: Doc<'workingRules'> | null) {
  return r && r.text ? { text: r.text, revision: r.revision } : undefined;
}

/** Who may read a project's rules: anyone who can see its issues. */
async function canRead(ctx: QueryCtx, me: Doc<'members'>, projectId: Id<'projects'>) {
  return atLeast((await access(ctx, me).perms(projectId)).issues, 'view');
}

/** The project, when it is in this workspace and still here. */
async function projectIn(ctx: QueryCtx, workspaceId: Id<'workspaces'>, projectId: Id<'projects'> | undefined) {
  if (!projectId) return null;
  const project = await liveProject(ctx, projectId);
  if (!project || project.workspaceId !== workspaceId) fail('not_found', 'No such project');
  return project;
}

const rulesView = v.object({
  text: v.string(),
  revision: v.number(),
  updatedAt: v.optional(v.number()),
  updatedBy: v.optional(v.string()),
  canEdit: v.boolean(),
  // A project's limit on review rounds and which findings block (KOB-125); `custom` once someone has set them.
  review: v.optional(v.object({ maxRounds: v.number(), blocking: v.array(v.string()), custom: v.boolean() })),
});

/** The rules page: its text and revision (0 before anyone writes it), and whether this person may change it. */
export const get = query({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')) },
  returns: v.union(v.null(), rulesView),
  handler: async (ctx, { workspaceId, projectId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return null;
    if (projectId) {
      const project = await liveProject(ctx, projectId);
      if (!project || project.workspaceId !== workspaceId || !(await canRead(ctx, me, projectId))) return null;
    }
    const r = await rulesOf(ctx, workspaceId, projectId);
    const by = r ? await ctx.db.get('members', r.updatedBy) : null;
    return {
      text: r?.text ?? '',
      revision: r?.revision ?? 0,
      updatedAt: r?.updatedAt,
      updatedBy: by?.name,
      canEdit: me.kind === 'human' && isAdmin(me),
      ...(projectId ? { review: { ...(r?.review ?? REVIEW_DEFAULTS), custom: !!r?.review } } : {}),
    };
  },
});

/** Saves the rules, if nobody has changed them since `expectedRevision`, and tells each live session that can read them. */
export const save = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    text: v.string(),
    expectedRevision: v.number(),
  },
  returns: v.number(),
  handler: async (ctx, a) => {
    const me = await requireMember(ctx, a.workspaceId);
    return await saveRules(ctx, me, a);
  },
});

export async function saveRules(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'>; text: string; expectedRevision: number },
) {
  if (me.kind === 'agent') fail('forbidden', AGENTS_CANNOT_WRITE);
  if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can change the working rules');
  const project = await projectIn(ctx, a.workspaceId, a.projectId);
  const text = a.text.trim();
  if (text.length > RULES_MAX)
    fail(
      'bad_request',
      `Working rules can be at most ${RULES_MAX.toLocaleString('en-GB')} characters, to keep check-in short`,
    );
  const had = await rulesOf(ctx, a.workspaceId, a.projectId);
  if ((had?.revision ?? 0) !== a.expectedRevision)
    fail('conflict', 'Someone changed these rules after you opened them. Reload to see their version.');
  if (had?.text === text) return had.revision;
  const revision = (had?.revision ?? 0) + 1;
  const row = { text, revision, updatedBy: me._id, updatedAt: Date.now() };
  if (had) await ctx.db.patch('workingRules', had._id, row);
  else await ctx.db.insert('workingRules', { workspaceId: a.workspaceId, projectId: a.projectId, ...row });
  await tellSessions(ctx, me, a.workspaceId, project, revision);
  return revision;
}

/** Saves a project's limit on review rounds and which findings block (KOB-125). They are part of its working rules, so
 *  this raises the same revision, and live sessions hear of it the same way. */
export const saveReview = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    maxRounds: v.number(),
    blocking: v.array(v.string()),
    expectedRevision: v.number(),
  },
  returns: v.number(),
  handler: async (ctx, a) => {
    const me = await requireMember(ctx, a.workspaceId);
    if (me.kind === 'agent') fail('forbidden', AGENTS_CANNOT_WRITE);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can change the working rules');
    const project = await projectIn(ctx, a.workspaceId, a.projectId);
    const review = cleanReviewRules(a);
    const had = await rulesOf(ctx, a.workspaceId, a.projectId);
    if ((had?.revision ?? 0) !== a.expectedRevision)
      fail('conflict', 'Someone changed these rules after you opened them. Reload to see their version.');
    const revision = (had?.revision ?? 0) + 1;
    const row = { review, revision, updatedBy: me._id, updatedAt: Date.now() };
    if (had) await ctx.db.patch('workingRules', had._id, row);
    else await ctx.db.insert('workingRules', { workspaceId: a.workspaceId, projectId: a.projectId, text: '', ...row });
    await tellSessions(ctx, me, a.workspaceId, project, revision);
    return revision;
  },
});

/** One notice for each live agent session in the workspace that can read these rules (KOB-15 pushes it). */
async function tellSessions(
  ctx: MutationCtx,
  me: Doc<'members'>,
  workspaceId: Id<'workspaces'>,
  project: Doc<'projects'> | null,
  revision: number,
) {
  const since = Date.now() - CLAIM_LAPSE_MS;
  const where = project ? `${project.name} (${project.key})` : 'the workspace';
  let told = 0;
  // Sessions are found through the people whose devices run them: each owner's recent ones.
  for await (const owner of currentMembers(ctx, workspaceId, 'human')) {
    const sessions = ctx.db
      .query('liveSessions')
      .withIndex('by_ownerId_and_lastSeenAt', (q) => q.eq('ownerId', owner._id).gte('lastSeenAt', since));
    for await (const s of sessions) {
      if (s.endedAt !== undefined || s.workspaceId !== workspaceId) continue;
      const agent = await ctx.db.get('members', s.agentId);
      if (!agent || agent.removed || agent.archivedAt) continue;
      if (project && !atLeast((await permsFor(ctx, agent, project._id)).issues, 'view')) continue;
      await notify(ctx, agent._id, {
        workspaceId,
        kind: 'rules',
        actorId: me._id,
        title: `Working rules for ${where} changed (revision ${revision})`,
        preview: `${me.name} changed them. Check in to read them: checkin returns the current rules.`,
        sessionId: s._id,
      });
      if (++told >= SESSIONS_TOLD) return;
    }
  }
}
