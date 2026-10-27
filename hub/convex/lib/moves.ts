import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { fail } from './access';

/** Whether docs, databases and boards are moving out of this project, or into it (moveKnowledge.ts, KOB-35). */
export function movingThrough(project: Doc<'projects'>) {
  return !!(project.moving || project.movingIn);
}

/** Whether a job that was to carry on a batched move or deletion has stopped: it failed, was cancelled, or is gone. */
export async function stalled(ctx: QueryCtx, job: Id<'_scheduled_functions'> | undefined) {
  const state = job && (await ctx.db.system.get('_scheduled_functions', job))?.state.kind;
  return state !== 'pending' && state !== 'inProgress';
}

/**
 * Refuses a change to a project's folders while a move goes through it. Each folder there has a copy on the
 * other side that lets in the same people; a folder made, moved, opened up or deleted half way would leave
 * what is still to move in the wrong one.
 */
export async function assertFoldersSettled(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (project && movingThrough(project))
    fail(
      'conflict',
      'Docs, databases and boards are moving between projects here. Change its folders once they are there.',
    );
}
