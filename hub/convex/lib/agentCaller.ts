import { v } from 'convex/values';
import type { QueryCtx } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import { fail, REVOKED_CONNECTION } from './access';
import { agentGrantLive } from '../mcpOAuth';

/** Who an agent's call speaks for, in an action of several steps (GitHub, KOB-140; Releases, KOB-142). Each step
 *  reads it again, so a run's token is sealed in every query and mutation the action runs. */
export const caller = { tokenHash: v.string(), agent: v.string(), grantTokenHash: v.optional(v.string()) };
export type Caller = { tokenHash: string; agent: string; grantTokenHash?: string };

/** The agent a caller names, or undefined for no caller (a person in the browser). */
export async function agentMember(ctx: QueryCtx, c: Caller | undefined): Promise<Doc<'members'> | undefined> {
  if (!c) return undefined;
  if (c.grantTokenHash !== undefined && !(await agentGrantLive(ctx, c.grantTokenHash, c.tokenHash))) fail('forbidden', REVOKED_CONNECTION);
  // Loaded here, not at the top: agentApi imports the modules that import this one.
  const { callerFor } = await import('../agentApi');
  const { me } = await callerFor(ctx, c.tokenHash, c.agent);
  return me ?? fail('unauthorized', 'Check in first');
}

/** The caller an action passes on to each step: none for a person. */
export const passing = (c: Caller | undefined) => (c ? { caller: c } : {});
