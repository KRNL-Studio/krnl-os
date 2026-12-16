import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { access, atLeast, foldersOf, lets, permsFor, sealedRun } from './access';
import { BULK_MAX } from '../../shared/bulk';
import { mentionIds, plain } from './mentions';
import { comesBefore, orderOf, summon } from '../runs';
import { notify, runsBehind } from './notify';
import { noteReply } from './threads';
import { takeVisible } from './scan';
import { deviceFor } from './runPolicy';
import { directoryOf } from './directory';
import { mayPush, recordedFrom } from './sessionRoute';
import { RESUME_QUIET_MS } from './sessions';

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
    /** The session the mention named, `@claude-code@rog#7f3a` (KOB-15). */
    session?: Id<'liveSessions'>;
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

  // A named session that may still be open hears it there, pushed or at its next check-in, when its owner lets this
  // sender push into it (lib/sessionRoute.ts): a run as well would do the same work twice. One that has ended is
  // resumed by the run (runs.ts summon), for its owner only.
  if (a.session) {
    const s = await ctx.db.get('liveSessions', a.session);
    const device = s && s.agentId === a.agent._id ? await deviceFor(ctx, a.agent) : null;
    // Issue comments already resolved the claim session with the inbox's liveness window.
    const there = a.comment !== undefined || (!!s && s.endedAt === undefined && Date.now() - s.lastSeenAt < RESUME_QUIET_MS);
    if (there && s && device && (a.comment === undefined || s.keyId === device.key._id) && (await pushesHere(ctx, device.key, a.by, a.messageId))) return;
  }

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
      // Named as the comment's inbox items name them (issues.ts, commentOn): members of this workspace the writer
      // may see. Any other id stays an id.
      const names = new Map<string, string>();
      const directory = await directoryOf(ctx, a.by);
      for (const raw of mentionIds(a.comment)) {
        const id = ctx.db.normalizeId('members', raw);
        const x = id ? await ctx.db.get('members', id) : null;
        if (x && x.workspaceId === a.agent.workspaceId && (!directory || (await directory(x)))) names.set(raw, x.name);
      }
      said = plain(a.comment, names);
      prompt = `${a.by.name} mentioned you in a comment on ${key}: ${issue.title}\n\n${said}\n\nThe issue says:\n${issue.description ?? '(no description)'}\n\nReply with issue_comment {id: "${key}"}.`;
    } else if (a.batch) {
      // By key and ID alone: the agent reads each with issue, which checks what it may see then. A title in the prompt
      // would stay there for anyone who can see the run, after its issue is moved somewhere they cannot see. It works
      // from the ID, since a key names another issue once its project's key is given to another project.
      said = a.batch.map((i) => `${project.key}-${i.number}`).join(', ');
      const list = a.batch.map((i) => `${project.key}-${i.number} (${i._id})`).join(', ');
      prompt = `${a.by.name} assigned you ${a.batch.length} issues in ${project.name}: ${list}.\n\nRead each with issue {id}, giving the ID in brackets, and work through them.`;
    } else {
      said = `${key}: ${issue.title}`;
      prompt = `${a.by.name} assigned you ${key}: ${issue.title}\n\n${issue.description ?? ''}`.trim();
    }
  }

  // One run at a time per agent per conversation. A mention while one waits to start joins it; one
  // while it is running waits for it, as a follow-up run. Either way, whoever mentioned it hears.
  const issueIds = a.batch ? a.batch.map((i) => i._id) : a.issueId ? [a.issueId] : [];
  const ac = access(ctx, a.by);
  const live = await conversationRuns(ctx, a.agent._id, { issueIds, rootId: a.rootId, channel: a.channel }, (r) => ac.runVisible(r));
  // The newest, so a run made because one was too full to join is the one that grows next, and runs keep their order.
  const newest = (status: Doc<'runs'>['status']) =>
    live.filter((r) => r.status === status).sort((x, y) => (comesBefore(x, y) ? 1 : -1))[0] as Doc<'runs'> | undefined;
  const waiting = newest('queued');
  const running = newest('running');
  // Words join a waiting run only about its own issue or thread. A run about several issues is seen by its first
  // one's folder, and words about another of them would stay there after that one moved out of sight; so a batch
  // never joins one either. Those get a run of their own, which waits, and a run never starts while an older one of
  // its agent is on one of its issues (stillBehind, agentApi.ts), however many runs there are.
  const queued = waiting && !a.batch && (!a.issueId || waiting.issueId === a.issueId) ? waiting : undefined;
  const heard = (runId: Id<'runs'>, preview: string) =>
    notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id, title: `${a.agent.name} has your message`, preview, runId, issueId: a.issueId, channelId: a.channel?._id, messageId: a.messageId });
  // What a waiting run would say with this added. One too long for it gets a run of its own, so nothing is cut.
  const joined = queued && said && !queued.prompt.endsWith(said) ? `${queued.prompt}\n\n${a.by.name} added:\n\n${said}` : queued?.prompt;
  const join = queued && joined !== undefined && joined.length <= JOINED_MAX ? { run: queued, prompt: joined } : undefined;
  if (!prompt) return;
  // It waits for the run before it in this conversation: the one waiting, or the one running.
  const result = await summon(ctx, a.by, { agentId: a.agent._id, prompt, projectId: !a.issueId && sealedRun(ctx, a.by) ? undefined : projectId, issueId: a.issueId, channelId: a.channel?._id, threadId: a.rootId, fresh, afterRunId: waiting?._id ?? running?._id, session: a.session }, join);
  if (join && result === join.run._id) {
    await heard(result, 'It was added to the run waiting to start.');
    return true;
  }
  if (typeof result === 'string' && a.batch) await cover(ctx, result, a.batch);
  if (running && typeof result === 'string') await heard(result, 'It is busy here, so it picks this up when its current run ends.');
  if (typeof result !== 'string') {
    // Only a visible chat mention gets an acknowledgement. Details belong in the asker's inbox.
    const channelId = a.messageId && a.rootId ? a.channel?._id : undefined;
    const messageId = channelId ? await ctx.db.insert('messages', {
      workspaceId: a.by.workspaceId, authorId: a.agent._id, mentions: [],
      channelId, parentId: a.rootId, kind: 'system',
      body: RUN_REFUSAL_ACK,
    }) : undefined;
    if (a.rootId && messageId) {
      const root = await ctx.db.get('messages', a.rootId);
      if (root) await noteReply(ctx, root, { authorId: a.agent._id, at: Date.now() });
    }
    await notify(ctx, a.by._id, { workspaceId: a.by.workspaceId, kind: 'run', actorId: a.agent._id,
      title: `${a.agent.name} could not start`, preview: result.error.message, channelId, messageId, issueId: a.issueId });
  }
  return typeof result === 'string';
}

/** The longest prompt a waiting run grows to as more is added to it. */
const JOINED_MAX = 40_000;

/** Whether what `by` writes now may be pushed into the sessions on `key` (mayPush), with what an item would record
 *  of the runs it may have been written in (lib/sessionRoute.ts, recordedFrom). Not when those cannot all be read. */
async function pushesHere(ctx: MutationCtx, key: Doc<'apiKeys'>, by: Doc<'members'>, messageId?: Id<'messages'>) {
  const runs = await runsBehind(ctx, by, messageId);
  return !!runs && (await mayPush(ctx, key, { actorId: by._id, ...recordedFrom(key, runs) }));
}

/** This agent's runs waiting or going in a conversation: about one of these issues (as its first or another of a
 *  batch), or in this thread. Read by index, newest first, so however many other runs the agent has, none is missed. */
async function conversationRuns(
  ctx: MutationCtx,
  agentId: Id<'members'>,
  c: { issueIds: Id<'issues'>[]; rootId?: Id<'messages'>; channel?: Doc<'channels'> },
  visible: (r: Doc<'runs'>) => Promise<boolean>,
) {
  const found = new Map<Id<'runs'>, Doc<'runs'>>();
  for (const issueId of c.issueIds) {
    for (const status of ['queued', 'running'] as const)
      for (const r of (await takeVisible(ctx.db.query('runs')
        .withIndex('by_issueId_and_agentId_and_status_and_order', (q) => q.eq('issueId', issueId).eq('agentId', agentId).eq('status', status))
        .order('desc'), 50, visible, 500)).rows)
        found.set(r._id, r);
    const { rows } = await takeVisible(
      ctx.db.query('runIssues').withIndex('by_issueId_and_agentId_and_runOrder', (q) => q.eq('issueId', issueId).eq('agentId', agentId)).order('desc'),
      50,
      async (x) => { const run = await liveRunOf(ctx, x); return !!run && await visible(run); },
      500,
    );
    for (const x of rows) found.set(x.runId, (await ctx.db.get('runs', x.runId))!);
  }
  if (c.rootId) {
    const rootId = c.rootId;
    for (const status of ['queued', 'running'] as const) {
      const { rows } = await takeVisible(ctx.db.query('runs').withIndex('by_threadId_and_agentId_and_status', (q) => q.eq('threadId', rootId).eq('agentId', agentId).eq('status', status)).order('desc'), 50, visible, 500);
      for (const r of rows) found.set(r._id, r);
      // A legacy summon can name a thread in its prompt without recording the channel or thread.
      const channel = c.channel;
      for (const channelId of channel ? [channel._id, undefined] : [undefined]) {
        const named = await takeVisible(
          ctx.db.query('runs').withIndex('by_channelId_and_agentId_and_status_and_threadId', (q) => q.eq('channelId', channelId).eq('agentId', agentId).eq('status', status).eq('threadId', undefined)).order('desc'),
          50,
          async (r) => {
            if (!r.prompt.includes(rootId) || !(await visible(r))) return false;
            if (channelId || !channel) return true;
            // A prompt alone cannot associate a run with another workspace or an inaccessible channel.
            if (r.workspaceId !== channel.workspaceId || (r.projectId && r.projectId !== channel.projectId)) return false;
            const requester = await ctx.db.get('members', r.requestedBy);
            return !!requester && !requester.removed && requester.workspaceId === channel.workspaceId
              && await access(ctx, requester).can(channel, 'chat', 'view');
          },
        );
        for (const r of named.rows) found.set(r._id, r);
      }
    }
  }
  return [...found.values()];
}

/** The run a runIssues row files its issue under, while that run waits or goes. A row of a run that has ended is
 *  removed as it is passed, so the rows read for an issue stay as few as its live runs. */
async function liveRunOf(ctx: MutationCtx, x: Doc<'runIssues'>) {
  const run = await ctx.db.get('runs', x.runId);
  if (run && (run.status === 'queued' || run.status === 'running')) return run;
  await ctx.db.delete('runIssues', x._id);
  return null;
}

/** Files the issues of a new batch run under it, besides its first, so the next mention of one finds it. A batch
 *  never joins another run, so a run covers at most the issues of one bulk change. */
async function cover(ctx: MutationCtx, runId: Id<'runs'>, batch: Doc<'issues'>[]) {
  const run = (await ctx.db.get('runs', runId))!;
  for (const issue of batch)
    if (issue._id !== run.issueId)
      await ctx.db.insert('runIssues', { workspaceId: run.workspaceId, runId, agentId: run.agentId, issueId: issue._id, runOrder: orderOf(run) });
}

/** Whether another run of this run's agent is on one of its issues: one going, or one before it waiting. The run
 *  waits for it, so an agent never works an issue in two runs at once, however the second came about (KOB-52). Every
 *  check orders runs the same way (comesBefore), so two never wait for each other. */
export async function onIssueOfAnother(ctx: MutationCtx, run: Doc<'runs'>) {
  const mine = run.issueId ? [run.issueId] : [];
  for (const x of await ctx.db.query('runIssues').withIndex('by_runId', (q) => q.eq('runId', run._id)).take(BULK_MAX))
    mine.push(x.issueId);
  const ahead = (r: Doc<'runs'> | null) =>
    !!r && r._id !== run._id && (r.status === 'running' || (r.status === 'queued' && comesBefore(r, run)));
  const order = orderOf(run);
  for (const issueId of mine) {
    const runs = (status: 'queued' | 'running') =>
      ctx.db.query('runs').withIndex('by_issueId_and_agentId_and_status_and_order', (q) => q.eq('issueId', issueId).eq('agentId', run.agentId).eq('status', status));
    if (await runs('running').first()) return true;
    // Only runs and rows up to this run's order are read: a later one waits for this, however many there are. Nearly
    // every one read is before it, and rows of ended runs are removed as they are passed, so a walk that runs out of
    // budget waits, and the next check goes further.
    let read = 0;
    for await (const r of ctx.db
      .query('runs')
      .withIndex('by_issueId_and_agentId_and_status_and_order', (q) => q.eq('issueId', issueId).eq('agentId', run.agentId).eq('status', 'queued').lte('order', order)))
      if (ahead(r) || ++read >= 500) return true;
    read = 0;
    for await (const x of ctx.db
      .query('runIssues')
      .withIndex('by_issueId_and_agentId_and_runOrder', (q) => q.eq('issueId', issueId).eq('agentId', run.agentId).lte('runOrder', order)))
      if (ahead(await liveRunOf(ctx, x)) || ++read >= 500) return true;
  }
  return false;
}

/** The issues a run about several was given besides its first that are left with no run: still its agent's, on no
 *  other run of it, and seen by its requester. Called once the run has ended. */
export async function batchLeft(ctx: MutationCtx, run: Doc<'runs'>, by: Doc<'members'>): Promise<Doc<'issues'>[]> {
  const theirs = access(ctx, by);
  const out: Doc<'issues'>[] = [];
  // Every row is read: a run is given at most BULK_MAX issues (cover).
  for await (const x of ctx.db.query('runIssues').withIndex('by_runId', (q) => q.eq('runId', run._id))) {
    const issue = await ctx.db.get('issues', x.issueId);
    if (!issue || issue.assigneeId !== run.agentId || issue._id === run.issueId) continue;
    if (!(await theirs.can(issue, 'issues', 'view')) || (await onAnyRun(ctx, run.agentId, issue._id))) continue;
    out.push(issue);
  }
  return out;
}

/** Whether a run of this agent waits or goes on this issue, as its first or another of a batch. One past the read
 *  budget counts as none: the issue is named as left, since a run given it again only waits behind one there, and
 *  an issue left unsaid is lost. */
async function onAnyRun(ctx: MutationCtx, agentId: Id<'members'>, issueId: Id<'issues'>) {
  for (const status of ['queued', 'running'] as const)
    if (
      await ctx.db
        .query('runs')
        .withIndex('by_issueId_and_agentId_and_status_and_order', (q) => q.eq('issueId', issueId).eq('agentId', agentId).eq('status', status))
        .first()
    )
      return true;
  const { rows } = await takeVisible(
    ctx.db.query('runIssues').withIndex('by_issueId_and_agentId_and_runOrder', (q) => q.eq('issueId', issueId).eq('agentId', agentId)),
    1,
    async (x) => !!(await liveRunOf(ctx, x)),
    500,
  );
  return rows.length > 0;
}

/** Tells whoever gave a batch run that ended before it started which of its other issues are left with no run, apart
 *  from the run, which follows its first issue and may be out of their sight. Starting runs here would start more
 *  than they agreed to, as them. Nothing for a run about one issue. */
export async function tellLeft(ctx: MutationCtx, run: Doc<'runs'>) {
  const by = await ctx.db.get('members', run.requestedBy);
  const agent = await ctx.db.get('members', run.agentId);
  const left = by && !by.removed && agent ? await batchLeft(ctx, run, by) : [];
  if (!left.length) return;
  // The notice names five, and goes out of sight with any of them, as a notice about an issue does.
  const named = left.slice(0, 5);
  const keys = await Promise.all(named.map(async (i) => `${(await ctx.db.get('projects', i.projectId))!.key}-${i.number}`));
  const one = left.length === 1;
  await notify(ctx, run.requestedBy, {
    workspaceId: run.workspaceId,
    kind: 'run',
    actorId: agent!._id,
    title: `${agent!.name} has no run for ${one ? keys[0] : `${left.length} issues`}`,
    // The way to start one first: a long list is what a preview cuts.
    preview: `To start one, unassign ${one ? 'it' : 'them'} and assign ${one ? 'it' : 'them'} again: ${keys.join(', ')}${left.length > keys.length ? ` and ${left.length - keys.length} more` : ''}`,
    // One opens its issue; several, their project's issues.
    ...(one ? { issueId: named[0]._id } : { issueIds: named.map((i) => i._id) }),
  });
}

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

export const RUN_REFUSAL_ACK = 'Run not started. The requester was notified.';
