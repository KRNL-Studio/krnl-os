// Archiving an agent (KOB-3): off the Agents page and the pickers, refused on its key, started by nothing,
// its name kept on what it wrote; restored as it was. And the Agents page's Idle fold.
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { foldIdle } from '../shared/agents';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.useRealTimers());

/* Rohit owns the workspace and the MacBook, whose runner hosts claude-code and codex; Scout runs as claude-code. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Site' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const as = (agent: string, action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await as('claude-code@mac', 'runner_poll', { device: 'mac', agents: ['claude-code@mac', 'codex@mac'] });
  const listed = async () => (await owner.query(api.members.list, { workspaceId: ws })).map((m) => m.member.name);
  const idOf = async (name: string) =>
    (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === name)!.member._id;
  const host = await idOf('claude-code@mac');
  const scout = await owner.mutation(api.agents.createAgent, { workspaceId: ws, name: 'Scout', hostId: host });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const runsOf = (agentId: Id<'members'>) =>
    t.run(async (ctx) => {
      const out = [];
      for (const status of ['queued', 'running', 'done', 'failed', 'cancelled'] as const)
        out.push(
          ...(await ctx.db
            .query('runs')
            .withIndex('by_agentId_and_status', (q) => q.eq('agentId', agentId).eq('status', status))
            .take(100)),
        );
      return out;
    });
  const inboxOf = (memberId: Id<'members'>) =>
    t.run(async (ctx) =>
      ctx.db
        .query('notifications')
        .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', memberId))
        .take(100),
    );
  return { t, owner, ws, projectId, as, listed, idOf, host, scout, general, runsOf, inboxOf };
}

test('an archived agent leaves the lists, is refused on its key, starts nothing, and comes back as it was', async () => {
  const w = await world();
  const said = await w.as('Scout', 'post', { channel: 'general', project: 'Site', text: 'Venue list is ready' });
  expect(said).toBeTruthy();
  const queued = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Check the venue list' });

  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  // Gone from the Agents page, the mention picker, the assignee picker and the agent API's members tool.
  expect(await w.listed()).not.toContain('Scout');
  expect((await w.owner.query(api.members.mentionable, { workspaceId: w.ws })).map((m) => m.name)).not.toContain(
    'Scout',
  );
  expect(await w.owner.query(api.issues.assignable, { projectId: w.projectId })).not.toContain(w.scout);
  expect(JSON.stringify(await w.as('claude-code@mac', 'members'))).not.toContain('Scout');
  expect(await w.owner.query(api.agents.archived, { workspaceId: w.ws })).toEqual([
    { id: w.scout, name: 'Scout', archivedAt: expect.any(Number), by: 'Rohit', runsAs: 'claude-code@mac' },
  ]);
  // Its run waiting to start was cancelled.
  expect((await w.runsOf(w.scout)).find((r) => r._id === queued)?.status).toBe('cancelled');

  // Its key is refused under that name, and nothing starts it.
  await expect(w.as('Scout', 'checkin', { doing: 'still here' })).rejects.toThrow(/Scout is archived/);
  await expect(w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Again' })).rejects.toThrow(/archived/);
  await expect(
    w.owner.mutation(api.issues.create, { projectId: w.projectId, title: 'Book venue', assigneeId: w.scout }),
  ).rejects.toThrow(/Scout is archived/);
  const { id: issueId } = await w.owner.mutation(api.issues.create, { projectId: w.projectId, title: 'Book venue' });
  await expect(w.owner.mutation(api.issues.update, { issueId, assigneeId: w.scout })).rejects.toThrow(
    /Scout is archived/,
  );
  // A name already in a message still reads as Scout, and tells it nothing.
  const before = (await w.inboxOf(w.scout)).length;
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.scout}> are you there?` });
  await w.owner.mutation(api.issues.comment, { issueId, body: `<@${w.scout}> have a look` });
  expect((await w.inboxOf(w.scout)).length).toBe(before);
  expect((await w.runsOf(w.scout)).filter((r) => r.status === 'queued')).toHaveLength(0);
  // What it wrote keeps its name.
  const feed = await w.owner.query(api.messages.list, {
    channelId: w.general,
    paginationOpts: { numItems: 20, cursor: null },
  });
  expect(feed.page.find((m) => m.message.body === 'Venue list is ready')?.author?.name).toBe('Scout');
  expect(feed.page.find((m) => m.message.body.includes('are you there'))?.names).toMatchObject({ [w.scout]: 'Scout' });
  // A new agent cannot take the name.
  await expect(
    w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Scout', hostId: w.host }),
  ).rejects.toThrow(/archived/);

  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  expect(await w.listed()).toContain('Scout');
  expect(await w.owner.query(api.agents.archived, { workspaceId: w.ws })).toEqual([]);
  await expect(w.as('Scout', 'checkin', { doing: 'back' })).resolves.toBeTruthy();
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.scout}> welcome back` });
  // Back, it hears and starts again: a run for the mention, and one for the issue.
  expect((await w.inboxOf(w.scout)).length).toBe(before + 1);
  await w.owner.mutation(api.issues.update, { issueId, assigneeId: w.scout });
  expect((await w.runsOf(w.scout)).filter((r) => r.status === 'queued').map((r) => !!r.issueId)).toEqual([false, true]);
});

test('only owners and admins archive, a device agent goes after the agents that run as it, and never mid-run', async () => {
  const w = await world();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  await expect(sam.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/owner or an admin/);
  expect(await sam.query(api.agents.archived, { workspaceId: w.ws })).toEqual([]);

  // claude-code@mac still has Scout running as it.
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.host })).rejects.toThrow(
    /Scout runs as claude-code@mac/,
  );

  // Not while a run of it holds the device.
  const runId = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Draft the note' });
  expect(await w.as('claude-code@mac', 'run_claim', { id: runId, device: 'mac', runner: 'r1' })).toMatchObject({
    won: true,
  });
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/Scout is running/);
  // Stopped, and its runner has let go of the device.
  await w.owner.mutation(api.runs.cancel, { runId });
  await w.t.run(async (ctx) =>
    ctx.db.patch('runs', runId, { endedAt: Date.now(), releasedAt: Date.now(), heldOn: undefined }),
  );

  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.host });
  await expect(w.as('claude-code@mac', 'checkin')).rejects.toThrow(/claude-code@mac is archived/);
  // The device's other agent carries on.
  await expect(w.as('codex@mac', 'checkin')).resolves.toBeTruthy();
  // Scout comes back only after the agent it runs as.
  await expect(w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout })).rejects.toThrow(
    /Restore claude-code@mac first/,
  );
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.host });
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  expect(await w.listed()).toEqual(expect.arrayContaining(['claude-code@mac', 'codex@mac', 'Scout']));
});

test('agents not about for 7 days fold under Idle; a named agent is about when its device agent is', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const w = await world();
  const codex = await w.idOf('codex@mac');
  const echo = await w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Echo', hostId: codex });

  // Nine days on, only claude-code@mac has checked in since.
  vi.setSystemTime(new Date('2030-03-10T09:00:00Z'));
  await w.as('claude-code@mac', 'checkin', { doing: 'tidying' });
  const fresh = await w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Fresh', hostId: codex });

  const agents = (await w.owner.query(api.members.list, { workspaceId: w.ws })).filter(
    (m) => m.member.kind === 'agent',
  );
  const { active, idle } = foldIdle(agents, Date.now());
  expect(active.map((m) => m.member._id).sort()).toEqual([w.host, w.scout, fresh].sort());
  expect(idle.map((m) => m.member._id).sort()).toEqual([codex, echo].sort());
});
