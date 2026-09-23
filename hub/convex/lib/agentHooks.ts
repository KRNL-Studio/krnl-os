import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

/** An agent was mentioned or assigned something. Filled in with the agents work:
 *  a local agent gets a queued run for its device's runner, a cloud agent is
 *  scheduled to think. Until then the inbox notification is the whole hand-off. */
export async function onAgentAddressed(
  _ctx: MutationCtx,
  _a: { agent: Doc<'members'>; by: Doc<'members'>; messageId?: Id<'messages'>; channel?: Doc<'channels'>; rootId?: Id<'messages'>; issueId?: Id<'issues'> },
) {}
