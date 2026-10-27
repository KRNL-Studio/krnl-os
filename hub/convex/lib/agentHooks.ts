import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { atLeast, foldersOf, lets, permsFor } from './access';
import { mentionIds, plain } from './mentions';
import { summon } from '../runs';
import { channelWithin } from '../folders';
import { notify } from './notify';
import { noteReply } from './threads';
import { takeVisible } from './scan';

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
    /** The comment on the issue that mentioned it, when it was one. */
    comment?: string;
    /** Every issue it was given at once, in the issue's project and folder, the issue first (onAgentGivenIssues). */
    batch?: Doc<'issues'>[];
  },
) {
  // An agent mentioning itself never starts a run. Another agent's mention does, as a hand-off,
  // and summon refuses a chain that has handed off too often (runs.ts, chainFor).
  if (a.by._id === a.agent._id) return;
  // An archived agent hears nothing new and starts nothing, wherever its name still comes up.
  if (a.agent.archivedAt) return;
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

  // What was said, and the prompt a new run would get.
  let prompt = '';
  let said = '';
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
    said = plain((m?.body ?? '').replace(restart, '$1'), names);
    prompt = `${a.by.name} wrote to you in #${a.channel?.name ?? 'chat'} (thread ${a.rootId}):\n\n${said}\n\nReply in that thread with post {reply_to: "${a.rootId}"}.`;
  } else if (issue) {
    const project = (await ctx.db.get('projects', issue.projectId))!;
    const key = `${project.key}-${issue.number}`;
    if (a.comment !== undefined) {
      const names = new Map<string, string>();
      for (const raw of mentionIds(a.comment)) {
        const id = ctx.db.normalizeId('members', raw);
        const x = id ? await ctx.db.get('members', id) : null;
        if (x) names.set(raw, x.name);
      }
      said = plain(a.comment, names);
      prompt = `${a.by.name} mentioned you in a comment on ${key}: ${issue.title}\n\n${said}\n\nThe issue says:\n${issue.description ?? '(no description)'}\n\nReply with issue_comment {id: "${key}"}.`;
    } else if (a.batch) {
      // By key alone: the agent reads each with issue, which checks what it may see then. A title in the prompt would
      // stay there for anyone who can see the run, after its issue is moved somewhere they cannot see.
      said = a.batch.map((i) => `${project.key}-${i.number}`).join(', ');
      prompt = `${a.by.name} assigned you ${a.batch.length} issues in ${project.name}: ${said}.\n\nRead each with issue {id: "${key}"}, and work through them.`;
    } else {
      said = `${key}: ${issue.title}`;
      prompt = `${a.by.name} assigned you ${key}: ${issue.title}\n\n${issue.description ?? ''}`.trim();
    }
  }

  // One run at a time per agent per conversation. A mention while one waits to start joins it; one
  // while it is running waits for it, as a follow-up run. Either way, whoever mentioned it hears.
  const same = (r: Doc<'runs'>) => (a.issueId && r.issueId === a.issueId) || (a.rootId && (r.threadId === a.rootId || (r.channelId === a.channel?._id && r.prompt.includes(a.rootId))));
  // The newest, so a run made because one was too full to join is the one that grows next, and runs keep their order.
  const { rows: waiting } = await takeVisible(ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'queued')), 50, (r) => !!same(r), 50);
  const queued: Doc<'runs'> | undefined = waiting[waiting.length - 1];
  const running = (await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'running')).take(50)).find(same);
  const heard = (runId: Id<'runs'>, preview: string) =>
    notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id, title: `${a.agent.name} has your message`, preview, runId, issueId: a.issueId, channelId: a.channel?._id, messageId: a.messageId });
  // What a waiting run would say with this added. One too long for it gets a run of its own, so nothing is cut.
  const joined = queued && said && !queued.prompt.endsWith(said) ? `${queued.prompt}\n\n${a.by.name} added:\n\n${said}` : queued?.prompt;
  if (queued && joined !== undefined && joined.length <= JOINED_MAX) {
    if (joined !== queued.prompt) await ctx.db.patch('runs', queued._id, { prompt: joined });
    await heard(queued._id, 'It was added to the run waiting to start.');
    return;
  }
  if (!prompt) return;
  // It waits for the run before it in this conversation: the one too full to join, or the one running.
  const result = await summon(ctx, a.by, { agentId: a.agent._id, prompt, projectId, issueId: a.issueId, channelId: a.channel?._id, threadId: a.rootId, fresh, afterRunId: queued?._id ?? running?._id });
  if (running && typeof result === 'string') await heard(result, 'It is busy here, so it picks this up when its current run ends.');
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
      if (root) await noteReply(ctx, root, { authorId: a.agent._id, at: Date.now() });
    }
    await notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id,
      title: `${a.agent.name} could not start`, preview: result.error.message, channelId, messageId, issueId: a.issueId });
  }
}

/** The longest prompt a waiting run grows to as more is added to it. */
const JOINED_MAX = 40_000;

/** An agent was given several issues at once (KOB-52). It gets one run for the issues in each project and folder,
 *  naming them all by key, so a run never carries what one folder's audience can see into another's. Each run is
 *  about the first issue of its folder, which decides who can see the run. One issue alone is addressed as usual. */
export async function onAgentGivenIssues(ctx: MutationCtx, a: { agent: Doc<'members'>; by: Doc<'members'>; issues: Doc<'issues'>[] }) {
  const places = new Map<string, Doc<'issues'>[]>();
  for (const i of a.issues) {
    const place = `${i.projectId}/${i.folderId ?? ''}`;
    places.set(place, [...(places.get(place) ?? []), i]);
  }
  for (const issues of places.values())
    await onAgentAddressed(ctx, { agent: a.agent, by: a.by, issueId: issues[0]._id, batch: issues.length > 1 ? issues : undefined });
}
