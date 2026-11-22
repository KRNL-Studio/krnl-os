import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { ALL_EDIT, deviceReleaseRuns } from './lib/access';
import { DAY } from './lib/runPolicy';
import { summon } from './runs';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.restoreAllMocks());

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, perms: ALL_EDIT });
  const person = await signIn(t, 'Manmeet');
  await person.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const ownerId = members.find((m) => m.member.name === 'Rohit')!.member._id;
  const personId = members.find((m) => m.member.name === 'Manmeet')!.member._id;
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'rog' });
  const tokenHash = await sha256(key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@rog', action: 'runner_poll', args: { agents: ['codex@rog'], device: 'rog' } });
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'codex@rog')!.member._id;
  const channelId = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels[0]._id;
  const start = () => person.action(api.runs.start, { agentId, prompt: 'Do this' });
  const allow = (dailyLimit = 20, limit?: number | null) => owner.mutation(api.runLimits.update, {
    keyId, settings: { allowed: [personId], dailyLimit, overrides: limit === undefined ? [] : [{ memberId: personId, limit }] },
  });
  const policy = async () => (await person.query(api.runLimits.devices, { workspaceId: ws }))[0];
  return { t, owner, person, ws, ownerId, personId, keyId, agentId, channelId, start, allow, policy };
}

test('the device owner is always allowed, uncapped, with usage shared across its agents', async () => {
  const { owner, ws, keyId, agentId } = await world();
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [], dailyLimit: 0, overrides: [] } });
  const named = await owner.mutation(api.agents.createAgent, { workspaceId: ws, name: 'Scout', hostId: agentId });
  for (let i = 0; i < 25; i++) await owner.action(api.runs.start, { agentId: i % 2 ? named : agentId, prompt: 'Go' });
  expect((await owner.query(api.runLimits.devices, { workspaceId: ws }))[0].access).toMatchObject({ allowed: true, used: 25, limit: null, remaining: null });
});

test('default settings refuse a person start and a mention without losing the original message', async () => {
  const { t, owner, person, ws, agentId, channelId, start } = await world();
  await expect(start()).rejects.toThrow(/Ask Rohit to add you on the Agents page/);
  const messageId = await person.mutation(api.messages.send, { channelId, body: `<@${agentId}> please work` });
  const messages = await t.run((ctx) => ctx.db.query('messages').withIndex('by_parentId', (q) => q.eq('parentId', messageId)).take(10));
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ kind: 'system', body: 'Run not started. The requester was notified.' });
  const root = await t.run((ctx) => ctx.db.get('messages', messageId));
  expect(root).toMatchObject({ body: `<@${agentId}> please work`, replyCount: 1 });
  expect(await owner.query(api.runs.list, { workspaceId: ws })).toEqual([]);
  expect((await person.query(api.inbox.list, { workspaceId: ws })).some((n) => n.n.preview?.includes('Ask Rohit'))).toBe(true);
});

test('an allowed person gets 20 per device in a rolling window, including cancelled runs', async () => {
  const { t, owner, person, ws, agentId, start, allow, policy } = await world();
  await allow();
  const now = Math.ceil((await t.run((ctx) => ctx.db.query('agentStatus').first()))!._creationTime) + 1000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const named = await owner.mutation(api.agents.createAgent, { workspaceId: ws, name: 'Scout', hostId: agentId });
  const run = await start();
  await person.mutation(api.runs.cancel, { runId: run });
  for (let i = 1; i < 20; i++) await person.action(api.runs.start, { agentId: i % 2 ? named : agentId, prompt: 'Go' });
  await expect(start()).rejects.toThrow(/20 runs on rog.*next run becomes available/);
  const expiry = (await t.run((ctx) => ctx.db.get('runs', run)))!._creationTime + DAY;
  expect((await policy()).access).toMatchObject({ used: 20, remaining: 0, allowed: false, resetsAt: expiry });
  vi.mocked(Date.now).mockReturnValue(now + DAY - 1);
  await expect(start()).rejects.toThrow(/20 runs/);
  vi.mocked(Date.now).mockReturnValue(now + DAY + 1000);
  await expect(start()).resolves.toBeTypeOf('string');
  expect((await policy()).access.used).toBe(1);
});

test('per-person limits, unlimited, zero and a changed default apply immediately', async () => {
  const { start, allow, policy } = await world();
  await allow(20, 2);
  await start(); await start();
  await expect(start()).rejects.toThrow(/2 runs/);
  await allow(0, null);
  for (let i = 0; i < 23; i++) await start();
  expect((await policy()).access).toMatchObject({ used: 25, allowed: true, limit: null });
  await allow(20, 0);
  await expect(start()).rejects.toThrow(/Rohit.*limit on rog to 0/);
  await allow(30);
  expect((await policy()).access.remaining).toBe(5);
  await allow(2000);
  expect((await policy()).access.remaining).toBe(1975);
});

test('a reduced limit waits for enough of the newest runs to age out', async () => {
  const { t, start, allow, policy } = await world();
  await allow();
  const now = Math.ceil((await t.run((ctx) => ctx.db.query('agentStatus').first()))!._creationTime) + 1000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  await start();
  vi.mocked(Date.now).mockReturnValue(now + 1000);
  await start();
  vi.mocked(Date.now).mockReturnValue(now + 2000);
  await start();
  await allow(20, 2);
  expect((await policy()).access.resetsAt).toBe(now + 1000 + DAY);
  vi.mocked(Date.now).mockReturnValue(now + DAY);
  await expect(start()).rejects.toThrow(/2 runs/);
  vi.mocked(Date.now).mockReturnValue(now + 1000 + DAY);
  await expect(start()).resolves.toBeTypeOf('string');
});

test('agent API summons spend the summoning device owner quota and return HTTP errors', async () => {
  const { t, owner, ws, personId, ownerId, agentId, keyId, allow, policy } = await world();
  const source = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'macbook' });
  await t.run((ctx) => ctx.db.patch('apiKeys', source.id, { createdBy: personId }));
  const call = () => t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${source.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude-code@macbook', action: 'summon', args: { to: 'codex@rog', prompt: 'Work' } }) });
  const forbidden = await call();
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({ error: { code: 'forbidden', message: expect.stringContaining('Ask Rohit') } });
  // Rohit created this named agent, but its host belongs to Manmeet. The
  // host key's createdBy, rather than the named agent's, is authoritative.
  const sourceAgent = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'claude-code@macbook')!;
  const delegateId = await owner.mutation(api.agents.createAgent, { workspaceId: ws, name: 'Delegator', hostId: sourceAgent.member._id });
  await owner.mutation(api.members.setAccess, { memberId: delegateId, perms: ALL_EDIT });
  await allow(1);
  const response = await t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${source.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'Delegator', action: 'summon', args: { to: 'codex@rog', prompt: 'Work' } }) });
  expect(response.status).toBe(200);
  const rows = await owner.query(api.runs.list, { workspaceId: ws });
  expect(rows[0].run).toMatchObject({ starterId: personId, deviceKeyId: keyId, agentId });
  expect(rows[0].run.requestedBy).toBe(delegateId);
  expect((await policy()).access.used).toBe(1);
  const refused = await call();
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ error: { message: expect.stringContaining('1 run on rog') } });
  // The source device is owned by Manmeet, so its agents are uncapped there.
  await t.mutation(internal.agentApi.call, { tokenHash: await sha256(source.key), agent: 'codex@macbook', action: 'checkin', args: {} });
  for (let i = 0; i < 3; i++) {
    const result = await t.mutation(internal.agentApi.call, { tokenHash: await sha256(source.key), agent: 'claude-code@macbook', action: 'summon', args: { to: 'codex@macbook', prompt: 'Go' } });
    expect(result).toHaveProperty('run');
  }
  expect((await owner.query(api.runs.list, { workspaceId: ws })).filter((r) => r.run.deviceKeyId === source.id).every((r) => r.run.starterId === personId && r.run.starterId !== ownerId)).toBe(true);
});

test('only the device owner can edit policy, even against workspace admins and owners', async () => {
  const { t, owner, person, personId, keyId, allow } = await world();
  for (const role of ['member', 'admin', 'owner'] as const) {
    await t.run((ctx) => ctx.db.patch('members', personId, { role }));
    await expect(person.mutation(api.runLimits.update, { keyId, settings: { allowed: [personId], dailyLimit: 100, overrides: [] } })).rejects.toThrow(/Only the person who owns/);
  }
  await allow();
  await t.run((ctx) => ctx.db.patch('apiKeys', keyId, { createdBy: personId }));
  await expect(owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [], dailyLimit: 20, overrides: [] } })).rejects.toThrow(/Only the person who owns/);
});

test('owner refusal inbox notifications are deduplicated across API and mentions for 24 hours', async () => {
  const { t, owner, person, personId, ws, agentId, channelId, start } = await world();
  const now = Math.ceil((await t.run((ctx) => ctx.db.query('agentStatus').first()))!._creationTime) + 1000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  await Promise.all([start().catch(() => {}), start().catch(() => {})]);
  await person.mutation(api.messages.send, { channelId, body: `<@${agentId}> work` });
  const notices = async () => (await owner.query(api.inbox.list, { workspaceId: ws })).filter((n) => n.n.title.includes('could not start a run on rog'));
  expect(await notices()).toHaveLength(1);
  vi.mocked(Date.now).mockReturnValue(now + DAY - 1);
  await expect(start()).rejects.toThrow();
  expect(await notices()).toHaveLength(1);
  vi.mocked(Date.now).mockReturnValue(now + DAY);
  await expect(start()).rejects.toThrow();
  expect(await notices()).toHaveLength(2);
  expect(await t.run((ctx) => ctx.db.query('runRefusals').take(10))).toMatchObject([{ starterId: personId, notifiedAt: now + DAY }]);
});

test('concurrent starts cannot exceed the device quota', async () => {
  const { start, allow, policy } = await world();
  await allow(1);
  const results = await Promise.allSettled([start(), start()]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect((await policy()).access.used).toBe(1);
});

test('unlimited usage has a bounded display while larger finite quotas count accurately', async () => {
  const { t, ws, agentId, personId, keyId, allow, policy, start } = await world();
  await allow(20, null);
  await t.run(async (ctx) => {
    for (let i = 0; i < 1002; i++) await ctx.db.insert('runs', {
      workspaceId: ws, agentId, requestedBy: personId, starterId: personId, deviceKeyId: keyId,
      prompt: 'Earlier run', status: 'done', expiresAt: Date.now() + DAY,
    });
  });
  expect((await policy()).access).toMatchObject({ used: 1000, usageCapped: true, remaining: null, allowed: true });
  await allow(2000);
  expect((await policy()).access).toMatchObject({ remaining: 998, allowed: true });
  await allow(1001);
  await expect(start()).rejects.toThrow(/1001 runs/);
  expect((await policy()).access).toMatchObject({ remaining: 0, allowed: false });
});

test('existing agent edit permission still applies and policy updates validate people and limits', async () => {
  const { owner, personId, keyId, agentId, start, allow } = await world();
  await allow();
  await owner.mutation(api.members.setAccess, { memberId: personId, perms: { ...ALL_EDIT, agents: 'view' } });
  await expect(start()).rejects.toThrow(/edit access to agents/);
  for (const settings of [
    { allowed: [agentId], dailyLimit: 20, overrides: [] },
    { allowed: [personId], dailyLimit: -1, overrides: [] },
    { allowed: [personId], dailyLimit: 1.5, overrides: [] },
    { allowed: [personId], dailyLimit: Number.MAX_SAFE_INTEGER + 1, overrides: [] },
    { allowed: [], dailyLimit: 20, overrides: [{ memberId: personId, limit: null }] },
  ]) await expect(owner.mutation(api.runLimits.update, { keyId, settings })).rejects.toThrow();
});

test('device-less agents cannot bypass ownership, as a target or a summoner', async () => {
  const { t, owner, ws, ownerId, agentId } = await world();
  const orphan = await t.run((ctx) => ctx.db.insert('members', { workspaceId: ws, kind: 'agent', name: 'Orphan', role: 'member', agent: { runtime: 'local', createdBy: ownerId } }));
  await owner.mutation(api.members.setAccess, { memberId: orphan, perms: ALL_EDIT });
  await expect(owner.action(api.runs.start, { agentId: orphan, prompt: 'Go' })).rejects.toThrow(/no connected device/);
  // An agent with no device has no owner to answer for it, so it reaches nothing at all (lib/access.ts).
  await expect(t.run(async (ctx) => summon(ctx, (await ctx.db.get('members', orphan))!, { agentId, prompt: 'Go' }))).rejects.toThrow(/edit access to agents/);
});

test('issue assignments are gated and leave a readable refusal', async () => {
  const { owner, person, ws, agentId } = await world();
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Website' });
  const issue = await person.mutation(api.issues.create, { projectId, title: 'Write the brief', assigneeId: agentId });
  expect(await owner.query(api.runs.list, { workspaceId: ws })).toEqual([]);
  const notices = await person.query(api.inbox.list, { workspaceId: ws });
  expect(notices.some((n) => n.n.issueId === issue.id && n.n.preview?.includes('Ask Rohit'))).toBe(true);
});

test('an assignment refusal reaches the asker with Issues access and no Chat access', async () => {
  const { t, owner, person, personId, ws, agentId } = await world();
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Website' });
  await owner.mutation(api.members.setAccess, { memberId: personId, perms: { ...ALL_EDIT, chat: 'none' } });
  const issue = await person.mutation(api.issues.create, { projectId, title: 'Write the brief', assigneeId: agentId });
  const said = await t.run((ctx) => ctx.db.query('messages').withIndex('by_workspaceId', (q) => q.eq('workspaceId', ws)).take(100));
  expect(said.some((m) => m.kind === 'system' && m.body.startsWith('Run not started'))).toBe(false);
  const notices = await person.query(api.inbox.list, { workspaceId: ws });
  const refusal = notices.find(({ n }) => n.issueId === issue.id && n.preview?.includes('Ask Rohit'))?.n;
  expect(refusal).toBeDefined();
  expect(refusal).not.toHaveProperty('channelId');
  expect(refusal).not.toHaveProperty('messageId');
});

test('chat acknowledges a refusal but only the asker sees the quota and reset time', async () => {
  const { owner, person, ws, agentId, channelId, start, allow } = await world();
  await allow(1);
  await start();
  const rootId = await person.mutation(api.messages.send, { channelId, body: `<@${agentId}> another task` });
  const thread = await owner.query(api.messages.thread, { rootId });
  expect(thread!.replies.map(({ message }) => message.body)).toEqual(['Run not started. The requester was notified.']);
  const inbox = await person.query(api.inbox.list, { workspaceId: ws });
  expect(inbox.some(({ n }) => n.preview?.includes('1 run on rog') && n.preview.includes('UTC'))).toBe(true);
});

test('non-owners see only their own device quota, and revoked devices are unavailable', async () => {
  const { owner, person, ws, keyId, start, allow } = await world();
  await allow();
  const devices = await person.query(api.runLimits.devices, { workspaceId: ws });
  expect(devices[0]).toMatchObject({ usage: [], access: { allowed: true, remaining: 20 } });
  expect(devices[0]).not.toHaveProperty('settings');
  expect(devices[0]).not.toHaveProperty('tokenHash');
  expect(devices[0]).not.toHaveProperty('hint');
  await owner.mutation(api.keys.revoke, { keyId });
  await expect(start()).rejects.toThrow(/no connected device/);
  expect((await person.query(api.runLimits.availability, { workspaceId: ws }))[0].access.allowed).toBe(false);
});

test('devices lists a device connected after 200 revoked keys', async () => {
  const { t, owner, ws, ownerId } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 200; i++) {
      await ctx.db.insert('apiKeys', { workspaceId: ws, label: `Old ${i}`, tokenHash: `old-${i}`, hint: '0000', perms: ALL_EDIT, createdBy: ownerId, revoked: true });
    }
  });
  await owner.mutation(api.keys.create, { workspaceId: ws, label: 'New laptop' });
  expect((await owner.query(api.runLimits.devices, { workspaceId: ws })).map((d) => d.label)).toEqual(['rog', 'New laptop']);
});

test('device holds seek past released cancellation history and include legacy rows (KOB-403)', async () => {
  const { t, ws, ownerId, keyId, agentId } = await world();
  await t.run(async (ctx) => {
    const base = { workspaceId: ws, deviceKeyId: keyId, agentId, requestedBy: ownerId, status: 'cancelled' as const, prompt: 'x', expiresAt: 3 };
    for (let i = 0; i < 1100; i++) await ctx.db.insert('runs', { ...base, releasedAt: 2 });
    const hold = await ctx.db.insert('runs', base);
    const indexed: string[] = [];
    const db = new Proxy(ctx.db, {
      get(target, field) {
        if (field !== 'query') return Reflect.get(target, field);
        return (table: 'runs') => {
          const builder = target.query(table);
          return new Proxy(builder, {
            get(query, method) {
              if (method !== 'withIndex') return Reflect.get(query, method);
              return (...args: Parameters<typeof query.withIndex>) => {
                indexed.push(args[0]);
                return query.withIndex(...args);
              };
            },
          });
        };
      },
    });
    expect((await deviceReleaseRuns({ ...ctx, db }, keyId, 50)).map((row) => row._id)).toEqual([hold]);
    expect(indexed).toEqual(['by_deviceKeyId_and_outstandingHold', 'by_heldOn_and_outstandingHold_and_deviceKeyId']);
  });
});

test('hold pages reach a legacy cancellation after 50 running holds and release only listed IDs (KOB-403)', async () => {
  const { t, owner, ws, ownerId, keyId, agentId } = await world();
  const held = await t.run(async (ctx) => {
    const base = { workspaceId: ws, deviceKeyId: keyId, agentId, requestedBy: ownerId, prompt: 'x', expiresAt: 3 };
    for (let i = 0; i < 50; i++) await ctx.db.insert('runs', { ...base, status: 'running' });
    return ctx.db.insert('runs', { ...base, status: 'cancelled' });
  });
  const first = await owner.query(api.runLimits.releaseHolds, { workspaceId: ws });
  expect(first.runs).toHaveLength(50);
  expect(first.cursor).toBeTypeOf('string');
  const next = await owner.query(api.runLimits.releaseHolds, { workspaceId: ws, cursor: first.cursor! });
  expect(next.runs.map((r) => r.runId)).toEqual([held]);
  expect(next.cursor).toBeNull();
  expect(await owner.mutation(api.runs.releaseDevice, { keyId, runIds: [held, held] })).toBe(1);
  expect((await owner.query(api.runLimits.releaseHolds, { workspaceId: ws })).runs).toHaveLength(50);
});

test('the hold list reaches a disconnected device past the settings cap (KOB-434)', async () => {
  const { t, owner, ws, ownerId, agentId } = await world();
  const { keyId, hold } = await t.run(async (ctx) => {
    const key = { workspaceId: ws, label: 'Old device', hint: '0000', perms: ALL_EDIT, createdBy: ownerId };
    for (let i = 0; i < 201; i++) {
      await ctx.db.insert('apiKeys', { ...key, tokenHash: `active-${i}`, revoked: false });
      await ctx.db.insert('apiKeys', { ...key, tokenHash: `history-${i}`, revoked: true });
    }
    const keyId = await ctx.db.insert('apiKeys', { ...key, tokenHash: 'stopped', revoked: true });
    const hold = await ctx.db.insert('runs', { workspaceId: ws, deviceKeyId: keyId, agentId, requestedBy: ownerId,
      prompt: 'x', status: 'cancelled', expiresAt: 3 });
    return { keyId, hold };
  });
  const devices = await owner.query(api.runLimits.devices, { workspaceId: ws });
  expect(devices).toHaveLength(200);
  expect(devices.some((d) => d.keyId === keyId)).toBe(false);
  expect((await owner.query(api.runLimits.releaseHolds, { workspaceId: ws })).runs)
    .toMatchObject([{ runId: hold, keyId, disconnected: true }]);
});

test('only a signed-in owner or admin can recover holds after the device owner leaves (KOB-434)', async () => {
  const { t, owner, person, ws, ownerId, personId, keyId, agentId } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, perms: ALL_EDIT });
  const admin = await signIn(t, 'Admin');
  await admin.mutation(api.rooms.enter, { code: display });
  const regular = await signIn(t, 'Regular');
  await regular.mutation(api.rooms.enter, { code: display });
  const adminId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Admin')!.member._id;
  const [first, second] = await t.run(async (ctx) => {
    await ctx.db.patch('apiKeys', keyId, { createdBy: personId });
    await ctx.db.patch('members', adminId, { role: 'admin' });
    const run = { workspaceId: ws, deviceKeyId: keyId, agentId, requestedBy: ownerId,
      prompt: 'x', status: 'running' as const, expiresAt: 3 };
    return [await ctx.db.insert('runs', run), await ctx.db.insert('runs', run)];
  });
  const args = { workspaceId: ws };
  expect((await person.query(api.runLimits.releaseHolds, args)).runs).toHaveLength(2);
  expect((await admin.query(api.runLimits.releaseHolds, args)).runs).toEqual([]);
  await expect(admin.mutation(api.runs.release, { runId: first })).rejects.toThrow(/Only the person who owns/);

  await owner.mutation(api.members.remove, { memberId: personId });
  expect((await admin.query(api.runLimits.releaseHolds, args)).runs).toMatchObject([
    { runId: first, disconnected: true }, { runId: second, disconnected: true },
  ]);
  expect((await owner.query(api.runLimits.releaseHolds, args)).runs).toHaveLength(2);
  expect((await regular.query(api.runLimits.releaseHolds, args)).runs).toEqual([]);
  expect((await person.query(api.runLimits.releaseHolds, args)).runs).toEqual([]);
  await expect(regular.mutation(api.runs.release, { runId: first })).rejects.toThrow(/Only the person who owns/);
  await expect(admin.mutation(api.runs.release, { runId: first })).resolves.toBeNull();
  expect(await owner.mutation(api.runs.releaseDevice, { keyId, runIds: [second] })).toBe(1);
  expect((await admin.query(api.runLimits.releaseHolds, args)).runs).toEqual([]);
});

test('legacy channel and thread refusals no longer carry an issue ID', async () => {
  const { t, owner, person, ws, agentId, channelId } = await world();
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Private work' });
  const issue = await owner.mutation(api.issues.create, { projectId, title: 'Private issue' });
  const rootId = await person.mutation(api.messages.send, { channelId, body: 'A public thread' });
  const [top, reply] = await t.run(async (ctx) => {
    const refusal = { workspaceId: ws, channelId, issueId: issue.id, authorId: agentId, mentions: [], kind: 'system' as const, body: 'Run not started: old reason' };
    return [await ctx.db.insert('messages', refusal), await ctx.db.insert('messages', { ...refusal, parentId: rootId })];
  });
  const page = await person.query(api.messages.list, { channelId, paginationOpts: { numItems: 20, cursor: null } });
  const thread = await person.query(api.messages.thread, { rootId });
  expect(page.page.find(({ message }) => message._id === top)!.message).not.toHaveProperty('issueId');
  expect(thread!.replies.find(({ message }) => message._id === reply)!.message).not.toHaveProperty('issueId');
});
