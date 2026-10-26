import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { fail } from './access';
import { workspaceProjects } from './projectKeys';

/** Whether docs, databases and boards are moving out of this project, or into it (moveKnowledge.ts, KOB-35). */
export async function movingThrough(ctx: QueryCtx, project: Doc<'projects'>) {
  if (project.moving) return true;
  return (await workspaceProjects(ctx, project.workspaceId)).some((p) => p.moving?.to === project._id);
}

/**
 * Refuses a change to a project's folders while a move goes through it. Each folder there has a copy on the
 * other side that lets in the same people; a folder made, moved, opened up or deleted half way would leave
 * what is still to move in the wrong one.
 */
export async function assertFoldersSettled(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (project && (await movingThrough(ctx, project)))
    fail(
      'conflict',
      'Docs, databases and boards are moving between projects here. Change its folders once they are there.',
    );
}
