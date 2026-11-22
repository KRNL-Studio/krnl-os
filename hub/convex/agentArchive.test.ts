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
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Site' });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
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
  // Another device's agent, for moving Scout off the MacBook.
  const elsewhere = async () => {
    const other = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Studio' });
    await t.mutation(internal.agentApi.call, {
      tokenHash: await sha256(other.key),
      agent: 'codex@studio',
      action: 'checkin',
      args: {},
    });
    return await idOf('codex@studio');
  };
  return { t, owner, ws, projectId, keyId, key, as, listed, idOf, host, scout, general, runsOf, inboxOf, elsewhere };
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

/* Sol's review of #177: each case below failed before its fix. */

test("archiving one of a device's agents leaves the runner working for the others, even under the archived one's name", async () => {
  const w = await world();
  const codex = await w.idOf('codex@mac');
  await w.owner.mutation(api.agents.archiveAgent, { memberId: codex });
  const run = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Task' });
  // The runner speaks for the whole device under its first agent's name, here the archived one.
  const watch = await w.t.query(api.agentLive.runnerWatch, { token: w.key, agent: 'codex@mac', device: 'mac' });
  expect(watch.queued.map((r) => r.id)).toEqual([run]);
  const poll = await w.as('codex@mac', 'runner_poll', {
    device: 'mac',
    agents: ['codex@mac', 'claude-code@mac'],
    sealed: true, levels: true,
  });
  expect(poll.runs.map((r: any) => [r.id, r.agent])).toEqual([[run, 'Scout']]);
  expect(await w.as('codex@mac', 'run_claim', { id: run, device: 'mac', runner: 'r1' })).toMatchObject({ won: true });
  expect(await w.as('codex@mac', 'run_update', { id: run, status: 'done' })).toMatchObject({ status: 'done' });
  // Anything else under the archived name is still refused.
  await expect(w.as('codex@mac', 'checkin')).rejects.toThrow(/archived/);
});

test('archiving cancels every queued run, a batch at a time, and none starts in between', async () => {
  const w = await world();
  const exemplar = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Task' });
  await w.t.run(async (ctx) => {
    const { _id, _creationTime, ...run } = (await ctx.db.get('runs', exemplar))!;
    for (let i = 0; i < 449; i++) await ctx.db.insert('runs', run);
  });
  const queued = () =>
    w.t.run((ctx) =>
      ctx.db
        .query('runs')
        .withIndex('by_agentId_and_status', (q) => q.eq('agentId', w.scout).eq('status', 'queued'))
        .take(1000),
    );
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  // The next batches run in the background. Until they reach a run, the poll offers none, and a claim cancels it.
  const left = await queued();
  expect(left.length).toBeGreaterThan(0);
  expect(
    (await w.as('claude-code@mac', 'runner_poll', { device: 'mac', agents: ['claude-code@mac'], sealed: true, levels: true })).runs,
  ).toEqual([]);
  expect(await w.as('claude-code@mac', 'run_claim', { id: left.at(-1)!._id, device: 'mac', runner: 'r1' })).toEqual({
    won: false,
    status: 'cancelled',
  });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await queued()).toHaveLength(0);
});

test('restoring stops the batches still to come', async () => {
  const w = await world();
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  const archivedAt = (await w.t.run((ctx) => ctx.db.get('members', w.scout)))!.archivedAt!;
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  const fresh = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'After restoring' });
  // A batch scheduled by that archive, arriving late, leaves the restored agent's runs alone.
  await w.t.mutation(internal.agents.retireMore, { agentId: w.scout, archivedAt });
  expect((await w.t.run((ctx) => ctx.db.get('runs', fresh)))!.status).toBe('queued');
});

test('any number of old cancelled runs neither hide a cancelled run that is still going nor keep an agent from archive', async () => {
  const w = await world();
  const exemplar = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Old cancelled task' });
  // More than holdsRun reads at once, so only the index it reads can tell the old ones apart.
  await w.t.run(async (ctx) => {
    const { _id, _creationTime, ...run } = (await ctx.db.get('runs', exemplar))!;
    await ctx.db.patch('runs', _id, { status: 'cancelled', endedAt: Date.now() });
    for (let i = 0; i < 1100; i++) await ctx.db.insert('runs', { ...run, status: 'cancelled', endedAt: Date.now() });
  });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  const live = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Still running' });
  expect(await w.as('claude-code@mac', 'run_claim', { id: live, device: 'mac', runner: 'r1' })).toMatchObject({
    won: true,
  });
  await w.owner.mutation(api.runs.cancel, { runId: live });
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/running/);
  // Once its runner says it has stopped, the agent can be archived.
  await w.as('claude-code@mac', 'run_update', { id: live, status: 'cancelled' });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
});

test('a run its runner has not let go of keeps the agent from archive and from moving, after the device is paired again too', async () => {
  const w = await world();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const samId = await w.idOf('Sam');
  await w.owner.mutation(api.runLimits.update, {
    keyId: w.keyId,
    settings: { allowed: [samId], dailyLimit: 20, overrides: [] },
  });
  // Sam's run, so the runner holds a secret to let go of it with once everything it started is gone.
  const runId = await sam.action(api.runs.start, { agentId: w.scout, prompt: 'Leave a process to clean up' });
  expect(
    (await w.as('claude-code@mac', 'run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true })).release,
  ).toBeTruthy();
  await w.owner.mutation(api.runs.cancel, { runId });
  // Its process has ended; what it started may not have.
  await w.as('claude-code@mac', 'run_update', { id: runId, status: 'cancelled' });
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/Scout is running/);
  // The MacBook is paired again, so Scout now runs with a new key. The run is still held on the old one.
  const { code } = await w.owner.mutation(api.keys.startPairing, { workspaceId: w.ws, label: 'MacBook again' });
  expect(await w.t.mutation(internal.keys.redeemPairing, { code, device: 'mac', found: [] })).toMatchObject({
    ok: true,
  });
  expect((await w.t.run((ctx) => ctx.db.get('members', w.scout)))!.agent!.keyId).not.toBe(w.keyId);
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/Scout is running/);
  await expect(
    w.owner.mutation(api.agents.updateAgent, { memberId: w.scout, hostId: await w.elsewhere() }),
  ).rejects.toThrow(/still running/);
  // Once the device's owner lets go of it, Scout can go.
  await w.owner.mutation(api.runs.release, { runId });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
});

test('queued runs with legacy release marks do not block archive', async () => {
  const w = await world();
  const requestedBy = await w.idOf('Rohit');
  await w.t.run(async (ctx) => {
    const run = { workspaceId: w.ws, agentId: w.host, requestedBy, prompt: 'Task',
      status: 'queued' as const, releaseHash: 'old-mark', expiresAt: 3 };
    for (let i = 0; i < 1001; i++) await ctx.db.insert('runs', run);
  });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.host })).resolves.toBeNull();
});

test.each(['done', 'failed', 'cancelled'] as const)(
  'a %s run with a release secret from before runs were marked held still keeps the agent from archive and from moving',
  async (status) => {
    const w = await world();
    const runId = await w.owner.action(api.runs.start, { agentId: w.scout, prompt: 'Claimed on an older hub' });
    await w.as('claude-code@mac', 'run_claim', { id: runId, device: 'mac', runner: 'r1' });
    // The first sealed-runs hub gave every run a release secret and marked none with heldOn.
    await w.t.run((ctx) =>
      ctx.db.patch('runs', runId, { releaseHash: 'older-hub-release-hash', heldOn: undefined, foreignHold: undefined }),
    );
    await w.as('claude-code@mac', 'run_update', { id: runId, status });
    const ended = (await w.t.run((ctx) => ctx.db.get('runs', runId)))!;
    expect([ended.endedAt, ended.heldOn, ended.releasedAt]).toEqual([expect.any(Number), undefined, undefined]);
    await expect(w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout })).rejects.toThrow(/Scout is running/);
    await expect(
      w.owner.mutation(api.agents.updateAgent, { memberId: w.scout, hostId: await w.elsewhere() }),
    ).rejects.toThrow(/still running/);
    await w.owner.mutation(api.runs.release, { runId });
    await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  },
);

test('an archived device agent cannot be given a named agent', async () => {
  const w = await world();
  const codex = await w.idOf('codex@mac');
  await w.owner.mutation(api.agents.archiveAgent, { memberId: codex });
  await expect(
    w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Late', hostId: codex }),
  ).rejects.toThrow(/codex@mac is archived/);
  await expect(w.owner.mutation(api.agents.updateAgent, { memberId: w.scout, hostId: codex })).rejects.toThrow(
    /codex@mac is archived/,
  );
});

test("a folder's access lists an archived agent it lets in, so a save keeps it or takes it out, and never adds one afresh", async () => {
  const w = await world();
  const folderId = await w.owner.mutation(api.folders.create, { projectId: w.projectId, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId, members: [w.scout] });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  const data = (await w.owner.query(api.folders.audience, { folderId }))!;
  expect(data.people.find((p) => p._id === w.scout)).toMatchObject({ name: 'Scout', chosen: true, archived: true });
  // What the access dialog sends when it is saved unchanged: Scout stays in, for when it is restored.
  const unchanged = data.people.filter((p) => p.chosen && !p.always).map((p) => p._id);
  await w.owner.mutation(api.folders.setAccess, { folderId, members: unchanged });
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  const back = (await w.owner.query(api.folders.audience, { folderId }))!.people.find((p) => p._id === w.scout);
  expect(back).toMatchObject({ chosen: true });
  expect(back?.archived).toBeUndefined();

  // Taken out while archived, it stays out once restored.
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  await w.owner.mutation(api.folders.setAccess, { folderId, members: [] });
  expect((await w.owner.query(api.folders.audience, { folderId }))!.people.some((p) => p._id === w.scout)).toBe(false);
  // And an archived agent cannot be let in afresh.
  await expect(w.owner.mutation(api.folders.setAccess, { folderId, members: [w.scout] })).rejects.toThrow(
    /Scout is archived/,
  );
  await w.owner.mutation(api.agents.restoreAgent, { memberId: w.scout });
  expect((await w.owner.query(api.folders.audience, { folderId }))!.people.find((p) => p._id === w.scout)?.chosen).toBe(
    false,
  );
});

test('an archived agent hears nothing through an assignment or a thread either', async () => {
  const w = await world();
  const issue = await w.owner.mutation(api.issues.create, {
    projectId: w.projectId,
    title: 'Assigned before archiving',
    assigneeId: w.scout,
  });
  const thread = await w.as('Scout', 'post', { channel: 'general', project: 'Site', text: 'Venue list is ready' });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  const before = (await w.inboxOf(w.scout)).length;
  await w.owner.mutation(api.issues.comment, { issueId: issue.id, body: `<@${w.scout}> update?` });
  await w.owner.mutation(api.issues.comment, { issueId: issue.id, body: 'Any news?' });
  const asked = await w.owner.mutation(api.messages.send, {
    channelId: w.general,
    parentId: thread.id,
    body: 'Which venue?',
    needsReply: true,
  });
  expect((await w.inboxOf(w.scout)).length).toBe(before);
  // Nobody else was asked, so the question says so rather than waiting on Scout.
  expect((await w.t.run((ctx) => ctx.db.get('messages', asked)))!.noOneAsked).toBe(true);
});

test('a poll does not keep an archived agent about, and a full check-in does not offer it', async () => {
  const w = await world();
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  const status = () =>
    w.t.run((ctx) =>
      ctx.db
        .query('agentStatus')
        .withIndex('by_memberId', (q) => q.eq('memberId', w.scout))
        .unique(),
    );
  const before = await status();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 10 * 60_000);
  await w.as('claude-code@mac', 'runner_poll', {
    device: 'mac',
    agents: ['claude-code@mac', 'codex@mac'],
    sealed: true, levels: true,
  });
  expect(await status()).toEqual(before);
  const checkin = await w.as('codex@mac', 'checkin', { full: true });
  expect(checkin.otherAgents.map((a: any) => a.agent)).toContain('claude-code@mac');
  expect(checkin.otherAgents.map((a: any) => a.agent)).not.toContain('Scout');
});

test('a dev mode site whose assignee is archived files its pins unassigned, and cannot be given one archived', async () => {
  const w = await world();
  const origin = 'https://app.example.com';
  const siteId = await w.owner.mutation(api.devmode.saveSite, {
    projectId: w.projectId,
    name: 'App',
    origins: [origin],
    assigneeId: w.scout,
  });
  const token = await w.owner.mutation(api.devmode.connect, { siteId, origin });
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  const pin = {
    note: 'Save fails',
    url: `${origin}/settings`,
    target: { tag: 'BUTTON', css: ['button'], rect: { x: 0, y: 0, w: 40, h: 40 }, point: { x: 0.5, y: 0.5 } },
    page: { title: 'Settings', viewport: { w: 1440, h: 900, dpr: 1 }, scrollY: 0, userAgent: 'test' },
    evidence: { console: [], network: [], steps: [] },
    shots: [],
  };
  const r = await w.t.fetch('/api/devmode/call', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ origin, action: 'file', args: pin }),
  });
  const result = await r.json();
  expect(result).toHaveProperty('result.issueId');
  expect((await w.owner.query(api.issues.get, { issueId: result.result.issueId }))!.issue.assigneeId).toBeUndefined();
  await expect(
    w.owner.mutation(api.devmode.saveSite, {
      projectId: w.projectId,
      name: 'App 2',
      origins: ['https://two.example.com'],
      assigneeId: w.scout,
    }),
  ).rejects.toThrow();
});

test("an archived agent's name is still there for what it wrote, and only for those who see it", async () => {
  const w = await world();
  await w.owner.mutation(api.agents.archiveAgent, { memberId: w.scout });
  expect(await w.owner.query(api.agents.archivedNames, { workspaceId: w.ws })).toEqual([
    { id: w.scout, name: 'Scout' },
  ]);
  const stranger = await signIn(w.t, 'Stranger');
  expect(await stranger.query(api.agents.archivedNames, { workspaceId: w.ws })).toEqual([]);
});
