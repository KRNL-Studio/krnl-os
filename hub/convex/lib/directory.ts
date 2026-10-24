import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { FEATURES, permsFor, visibleProjectIds } from './access';

/** Projects a guest's directory is drawn from, at most this many. */
const GUEST_PROJECTS = 20;

async function reaches(ctx: QueryCtx, m: Doc<'members'>, projectId: Id<'projects'>) {
  const perms = await permsFor(ctx, m, projectId);
  return FEATURES.some((f) => perms[f] !== 'none');
}

/** Whether an agent was let into this project by name, and can still do something there.
 *
 *  An agent connected from a device holds a workspace-wide grant, so by effective access alone it
 *  "reaches" every project, and a guest would be shown every agent in the workspace, its device
 *  and the other projects and bots its name gives away (KOB-24). So for a guest, a workspace-wide
 *  grant does not count. The agent needs a grant for the project itself, and what it may do there,
 *  once cut to its device key, its device owner and the people behind its runs (`permsFor`), has to
 *  be more than nothing. */
export async function agentInProject(ctx: QueryCtx, agent: Doc<'members'>, projectId: Id<'projects'>) {
  const scoped = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', agent._id).eq('projectId', projectId))
    .unique();
  return !!scoped && FEATURES.some((f) => scoped.perms[f] !== 'none') && (await reaches(ctx, agent, projectId));
}

/** Whether `m` may be shown to a guest who sees these projects: a person who reaches one of them,
 *  or an agent let into one of them (`agentInProject`). */
export async function inGuestProjects(ctx: QueryCtx, m: Doc<'members'>, projects: Iterable<Id<'projects'>>) {
  for (const p of projects) if (m.kind === 'agent' ? await agentInProject(ctx, m, p) : await reaches(ctx, m, p)) return true;
  return false;
}

/** Who a member may see in the workspace's directory. A guest came in for a project, so they see
 *  only the people who can reach a project they are in and the agents let into one; everyone else
 *  sees the whole workspace. Null means everyone.
 *
 *  Every query that hands a browser a list of agents (the directory, the mention picker, a project's
 *  people, run availability, devices, who an issue can be given to) goes through this or through
 *  `inGuestProjects`, so a guest gets the same agents from all of them. */
export async function directoryOf(ctx: QueryCtx, me: Doc<'members'>) {
  if (me.role !== 'guest') return null;
  const mine = await visibleProjectIds(ctx, me);
  // A guest who still holds workspace-wide access sees every project, as a member would (docs/guests.md).
  if (mine === 'all') return null;
  const projects = [...mine].slice(0, GUEST_PROJECTS);
  return async (m: Doc<'members'>) => m._id === me._id || (await inGuestProjects(ctx, m, projects));
}
