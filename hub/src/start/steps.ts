import type { Id } from '../../shared/api';

/* First run is at most three questions: what to call you, what you are working on, and your AIs. Which are left is worked out from what
   the server knows and what this device kept, so a closed tab comes back to the same question. */

export type Step = 'name' | 'work' | 'ais';

/** What this device keeps between questions. The server keeps the rest. */
export type Kept = {
  named?: boolean;
  /** The project being named, before there is one. */
  work?: string;
  colour?: string;
  /** Question two is being answered: the workspace that turns up now is this one's. */
  making?: boolean;
  workspaceId?: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  /** Where an invited person was going. They are not asked what they are working on. */
  to?: string;
  /** The questions are over, and this is what opens. */
  over?: string;
};

type Workspace = { _id: Id<'workspaces'>; role: 'owner' | 'admin' | 'member' | 'guest' };
export type Start = {
  steps: readonly Step[];
  /** The first question without an answer. */
  at: Step;
  /** The workspace the answers go into. Without one, question two makes it. */
  workspaceId?: Id<'workspaces'>;
};

const OWN: readonly Step[] = ['name', 'work', 'ais'];
const INVITED: readonly Step[] = ['name', 'ais'];

/** The questions someone still has in front of them, or null once they have a workspace they have been in. `last` is the workspace they
 *  were in last: the server sets it on the first visit, so someone KRNL Cloud let in has none yet. */
export function startOf(
  workspaces: readonly Workspace[],
  last: Id<'workspaces'> | undefined,
  kept: Kept | null,
): Start | null {
  const begun = workspaces.find((w) => w._id === kept?.workspaceId) ?? (kept?.making ? workspaces[0] : undefined);
  const mine = begun ?? (last ? undefined : workspaces[0]);
  if (!mine && workspaces.length) return null;
  const invited = kept?.to ? !!begun : mine && !begun && mine.role !== 'owner';
  const steps = invited ? INVITED : OWN;
  const at = !kept?.named ? 'name' : invited || (begun && kept.projectId) ? 'ais' : 'work';
  return { steps, at, workspaceId: mine?._id };
}
