import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { atLeast, foldersOf, lets, permsFor } from './access';
import { plain } from './mentions';
import { summon } from '../runs';
import { channelWithin } from '../folders';
import { notify } from './notify';

/** An agent was mentioned or given an issue. Put it to work:
 *  - if its device runs a runner (for a named agent, the device of the agent
 *    it runs as), it gets a queued run;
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
  // An agent mentioning itself never starts a run. Another agent's mention does, as a hand-off,
  // and summon refuses a chain that has handed off too often (runs.ts, chainFor).
  if (a.by._id === a.agent._id) return;
  const issue = a.issueId ? await ctx.db.get('issues', a.issueId) : null;
  const projectId = a.channel?.projectId ?? issue?.projectId;
  if (!atLeast((await permsFor(ctx, a.by, projectId)).agents, 'edit')) return;
  // An agent that cannot see where it was addressed (a folder it is not in) is not handed the words.
  // Whoever addressed it is the run's starter, so the run reaches no more than they can (lib/access.ts).
  const place = a.channel ?? issue;
  if (place && !(await lets(ctx, await foldersOf(ctx, a.agent.workspaceId), place.folderId, a.agent))) return;

  const runsOn = a.agent.agent?.hostId ?? a.agent._id;
  const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', runsOn)).unique();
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
  if ([...live, ...running].some((r) => (a.issueId && r.issueId === a.issueId) || (a.rootId && (r.threadId === a.rootId || (r.channelId === a.channel?._id && r.prompt.includes(a.rootId)))))) return;

  let prompt = '';
  let fresh = false;
  if (a.messageId) {
    const m = await ctx.db.get('messages', a.messageId);
    const names = new Map<string, string>();
    for (const id of m?.mentions ?? []) {
      const x = await ctx.db.get('members', id);
      if (x) names.set(id, x.name);
    }
    // "@agent /new …" starts the agent's conversation in this thread afresh (lib/sessions.ts).
    const restart = new RegExp(`(<@${a.agent._id}>)\\s*/new\\b`);
    fresh = restart.test(m?.body ?? '');
    const body = (m?.body ?? '').replace(restart, '$1');
    prompt = `${a.by.name} wrote to you in #${a.channel?.name ?? 'chat'} (thread ${a.rootId}):\n\n${plain(body, names)}\n\nReply in that thread with atlas_post {reply_to: "${a.rootId}"}.`;
  } else if (issue) {
    const project = (await ctx.db.get('projects', issue.projectId))!;
    prompt = `${a.by.name} assigned you ${project.key}-${issue.number}: ${issue.title}\n\n${issue.description ?? ''}`.trim();
  }
  if (!prompt) return;
  const result = await summon(ctx, a.by, { agentId: a.agent._id, prompt, projectId, issueId: a.issueId, channelId: a.channel?._id, threadId: a.rootId, fresh });
  if (typeof result !== 'string') {
    // Never wider than the issue it is about (see folders.ts, channelWithin).
    const channelId = a.channel?._id ?? (await channelWithin(ctx, a.by.workspaceId, projectId, [issue?.folderId]));
    // A trusted system reply needs no posting grant on the target agent. The
    // person's original message has already passed the channel's access check.
    const messageId = channelId ? await ctx.db.insert('messages', {
      workspaceId: a.by.workspaceId, authorId: a.agent._id, mentions: [],
      channelId, parentId: a.rootId, kind: 'system', issueId: a.issueId,
      body: `Run not started: ${result.error.message}`,
    }) : undefined;
    if (a.rootId && messageId) {
      const root = await ctx.db.get('messages', a.rootId);
      if (root) await ctx.db.patch('messages', root._id, { replyCount: (root.replyCount ?? 0) + 1, lastReplyAt: Date.now() });
    }
    await notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id,
      title: `${a.agent.name} could not start`, preview: result.error.message, channelId, messageId, issueId: a.issueId });
  }
}
