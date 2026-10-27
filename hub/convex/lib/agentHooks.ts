import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { atLeast, foldersOf, lets, permsFor } from './access';
import { mentionIds, plain } from './mentions';
import { summon } from '../runs';
import { channelWithin } from '../folders';
import { notify } from './notify';
import { noteReply } from './threads';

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
      // Every issue reaches the run: with its title while they all fit in a prompt (runs.ts keeps 20,000 characters),
      // by key alone when they would not.
      const titled = a.batch.map((i) => `${project.key}-${i.number}: ${i.title}`).join('\n');
      said = titled.length <= BATCH_TEXT ? titled : a.batch.map((i) => `${project.key}-${i.number}`).join(', ');
      prompt = `${a.by.name} assigned you ${a.batch.length} issues in ${project.name}:\n\n${said}\n\nRead each with issue {id: "${key}"}, and work through them.`;
    } else {
      said = `${key}: ${issue.title}`;
      prompt = `${a.by.name} assigned you ${key}: ${issue.title}\n\n${issue.description ?? ''}`.trim();
    }
  }

  // One run at a time per agent per conversation. A mention while one waits to start joins it; one
  // while it is running waits for it, as a follow-up run. Either way, whoever mentioned it hears.
  const same = (r: Doc<'runs'>) => (a.issueId && r.issueId === a.issueId) || (a.rootId && (r.threadId === a.rootId || (r.channelId === a.channel?._id && r.prompt.includes(a.rootId))));
  const queued = (await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'queued')).take(50)).find(same);
  const running = (await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', a.agent._id).eq('status', 'running')).take(50)).find(same);
  const heard = (runId: Id<'runs'>, preview: string) =>
    notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id, title: `${a.agent.name} has your message`, preview, runId, issueId: a.issueId, channelId: a.channel?._id, messageId: a.messageId });
  if (queued) {
    // Issues added to a waiting run are named in it, so they decide who can see it too (access.ts, runVisible).
    const issueIds = a.batch ? [...new Set([...(queued.issueIds ?? (queued.issueId ? [queued.issueId] : [])), ...a.batch.map((i) => i._id)])] : queued.issueIds;
    if (said && !queued.prompt.endsWith(said)) await ctx.db.patch('runs', queued._id, { prompt: `${queued.prompt}\n\n${a.by.name} added:\n\n${said}`.slice(0, 40000), issueIds });
    await heard(queued._id, 'It was added to the run waiting to start.');
    return;
  }
  if (!prompt) return;
  const result = await summon(ctx, a.by, { agentId: a.agent._id, prompt, projectId, issueId: a.issueId, issueIds: a.batch?.map((i) => i._id), channelId: a.channel?._id, threadId: a.rootId, fresh, afterRunId: running?._id });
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

/** The most text a run for several issues gives their titles; above it, they are listed by key. */
const BATCH_TEXT = 15_000;

/** An agent was given several issues at once (KOB-52). It gets one run for the issues in each project and folder,
 *  listing them all, so a run never carries what one folder's audience can see into another's. Each run is about the
 *  first issue of its folder and names the rest, and only someone who can see every one of them can see the run, even
 *  after one moves. One issue alone is addressed as usual. */
export async function onAgentGivenIssues(ctx: MutationCtx, a: { agent: Doc<'members'>; by: Doc<'members'>; issues: Doc<'issues'>[] }) {
  const places = new Map<string, Doc<'issues'>[]>();
  for (const i of a.issues) {
    const place = `${i.projectId}/${i.folderId ?? ''}`;
    places.set(place, [...(places.get(place) ?? []), i]);
  }
  for (const issues of places.values())
    await onAgentAddressed(ctx, { agent: a.agent, by: a.by, issueId: issues[0]._id, batch: issues.length > 1 ? issues : undefined });
}
