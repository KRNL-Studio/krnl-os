import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { atLeast, permsFor } from './access';
import { plain } from './mentions';
import { summon } from '../runs';

/** An agent was mentioned or given an issue. Put it to work:
 *  - a cloud agent is scheduled to think and answer in place;
 *  - a local agent whose device runs a runner gets a queued run;
 *  - otherwise the inbox item is the hand-off, read at its next check-in.
 *  Only people who may use agents here can set one going. */
export async function onAgentAddressed(
  ctx: MutationCtx,
  a: {
    agent: Doc<'members'>;
    by: Doc<'members'>;
    messageId?: Id<'messages'>;
    channel?: Doc<'channels'>;
    rootId?: Id<'messages'>;
    issueId?: Id<'issues'>;
  },
) {
  if (a.by._id === a.agent._id) return;
  // Agents talking to agents would loop; a person has to be in the chain.
  if (a.by.kind === 'agent') return;
  const issue = a.issueId ? await ctx.db.get('issues', a.issueId) : null;
  const projectId = a.channel?.projectId ?? issue?.projectId;
  if (!atLeast((await permsFor(ctx, a.by, projectId)).agents, 'edit')) return;

  if (a.agent.agent?.runtime === 'cloud') {
    await ctx.scheduler.runAfter(0, internal.cloud.respond, {
      agentId: a.agent._id,
      byId: a.by._id,
      channelId: a.channel?._id,
      rootId: a.rootId,
      messageId: a.messageId,
      issueId: a.issueId,
    });
    return;
  }

  const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', a.agent._id)).unique();
  if (!status?.runner) return;

  // One live run per agent per conversation: a second mention adds to the thread, not the queue.
  const live = await ctx.db
    .query('runs')
    .withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'queued'))
    .take(50);
  const running = await ctx.db
    .query('runs')
    .withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'running'))
    .take(50);
  if ([...live, ...running].some((r) => (a.issueId && r.issueId === a.issueId) || (a.rootId && r.channelId === a.channel?._id && r.prompt.includes(a.rootId)))) return;

  let prompt = '';
  if (a.messageId) {
    const m = await ctx.db.get('messages', a.messageId);
    const names = new Map<string, string>();
    for (const id of m?.mentions ?? []) {
      const x = await ctx.db.get('members', id);
      if (x) names.set(id, x.name);
    }
    prompt = `${a.by.name} wrote to you in #${a.channel?.name ?? 'chat'} (thread ${a.rootId}):\n\n${plain(m?.body ?? '', names)}\n\nReply in that thread with atlas_post {reply_to: "${a.rootId}"}.`;
  } else if (issue) {
    const project = (await ctx.db.get('projects', issue.projectId))!;
    prompt = `${a.by.name} assigned you ${project.key}-${issue.number}: ${issue.title}\n\n${issue.description ?? ''}`.trim();
  }
  if (!prompt) return;
  await summon(ctx, a.by, { agentId: a.agent._id, prompt, projectId, issueId: a.issueId, channelId: a.channel?._id });
}
