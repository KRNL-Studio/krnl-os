// Agent kit updates on the server: the runner reports its kit version, and the Update button
// (agents.requestKitUpdate) reaches the device's runner over its live subscription.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { namedRunnerAgents } from './lib/access';
import { setup, signIn } from '../tests/setup';
import { depsOf, newRoot, pathOf, runQuery } from '../server/engine/runtime';

type Role = 'owner' | 'admin' | 'member' | 'guest';

async function device() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId, label: 'ROG' });
  const tokenHash = await sha256(key);
  const poll = (args: Record<string, unknown>) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'runner_poll', args: { device: 'rog', agents: ['claude-code@rog', 'codex@rog'], ...args } }) as Promise<{ update: number | null; runs: { id: string }[] }>;
  const watch = (agents?: string[]) => t.query(api.agentLive.runnerWatch, { token: key, agent: 'claude-code@rog', device: 'rog', ...(agents ? { agents } : {}) });
  const statusOf = async (name: string) => (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === name)!;
  /** Someone else in the workspace, signed in, with a role. */
  const join = async (name: string, role: Role) => {
    const as = await signIn(t, name);
    const id = await t.run(async (ctx) => {
      const user = (await ctx.db.query('users').withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', `test|${name}`)).unique())!;
      return await ctx.db.insert('members', { workspaceId, kind: 'human', userId: user._id, name, role });
    });
    return { as, id };
  };
  /** The tables runnerWatch's result depends on: a write to any other never re-runs it. */
  const watchTables = async () => {
    await watch(); // points the engine at this test's database
    const root = newRoot(null);
    await runQuery(root, pathOf(api.agentLive.runnerWatch), { token: key, agent: 'claude-code@rog', device: 'rog' });
    return new Set((await depsOf(root)).flatMap((d) => d.tables));
  };
  return { t, owner, workspaceId, keyId, poll, watch, watchTables, statusOf, join };
}

test('runner_poll stores the kit version and platform the runner reports', async () => {
  const { poll, statusOf } = await device();
  await poll({ kit: 'aaaaaaaaaaaa', platform: 'win32' });
  expect((await statusOf('claude-code@rog')).status).toMatchObject({ kit: 'aaaaaaaaaaaa', platform: 'win32', runner: true, device: 'rog' });
  expect((await statusOf('codex@rog')).status?.kit).toBe('aaaaaaaaaaaa');
  // A new kit is written at once, even inside the heartbeat window.
  await poll({ kit: 'bbbbbbbbbbbb' });
  expect((await statusOf('claude-code@rog')).status?.kit).toBe('bbbbbbbbbbbb');
  // A runner too old to report one leaves the last version alone.
  await poll({});
  expect((await statusOf('claude-code@rog')).status?.kit).toBe('bbbbbbbbbbbb');
});

test('Update reaches the runner through runnerWatch and runner_poll', async () => {
  const { t, owner, keyId, poll, watch, statusOf } = await device();
  await poll({ kit: 'aaaaaaaaaaaa' });
  expect((await watch()).update).toBeNull();
  expect((await poll({ kit: 'aaaaaaaaaaaa' })).update).toBeNull();

  const before = Date.now();
  const host = (await statusOf('claude-code@rog')).member._id;
  await owner.mutation(api.agents.requestKitUpdate, { memberId: host });
  const seen = (await watch()).update;
  expect(seen).toBeGreaterThanOrEqual(before);
  expect((await poll({ kit: 'aaaaaaaaaaaa' })).update).toBe(seen);
  // The press is on the device key; its agents' status rows carry a copy for the Agents page.
  expect((await t.run(async (ctx) => ctx.db.get('apiKeys', keyId)))?.updateRequestedAt).toBe(seen);
  expect((await statusOf('codex@rog')).status?.updateRequestedAt).toBe(seen);
});

test('runnerWatch and runner_poll find the same queued work on each configured host (KOB-473)', async () => {
  const { t, workspaceId, keyId, poll, watch, statusOf } = await device();
  await poll({ agents: ['claude-code@rog', 'codex@rog', 'cursor@rog'] });
  const first = (await statusOf('claude-code@rog')).member._id;
  const second = (await statusOf('codex@rog')).member._id;
  const extra = (await statusOf('cursor@rog')).member._id;
  const owner = (await statusOf('Rohit')).member._id;
  const included = await t.run(async (ctx) => {
    const named = (name: string, hostId: typeof first) => ctx.db.insert('members', {
      workspaceId, kind: 'agent', name, role: 'member', agent: { runtime: 'local', hostId, keyId, createdBy: owner },
    });
    const queued = (agentId: typeof first) => ctx.db.insert('runs', {
      workspaceId, agentId, requestedBy: owner, status: 'queued', prompt: 'Hello', expiresAt: Date.now() + 60_000,
    });
    const firstRun = await queued(await named('First on Claude', first));
    for (let i = 1; i < 200; i++) await named(`Claude ${i}`, first);
    await queued(await named('Past the per-host cap', first));
    const secondRun = await queued(await named('First on Codex', second));
    await queued(await named('First on an unconfigured host', extra));
    return [firstRun, secondRun];
  });
  const agents = ['claude-code@rog', 'codex@rog'];
  expect((await watch(agents)).queued.map((run) => run.id)).toEqual(included);
  expect((await poll({ agents })).runs.map((run) => run.id)).toEqual(included);
});

test('named watch lookups use a range that pins both device key and host (KOB-473)', async () => {
  const { t, keyId, poll, statusOf } = await device();
  await poll({});
  const host = (await statusOf('claude-code@rog')).member;
  const indexes: string[] = [];
  await t.run(async (ctx) => {
    const key = (await ctx.db.get('apiKeys', keyId))!;
    const db = new Proxy(ctx.db, {
      get(target, property) {
        if (property !== 'query') return Reflect.get(target, property);
        return (table: 'members') => new Proxy(target.query(table), {
          get(query, method) {
            if (method !== 'withIndex') return Reflect.get(query, method);
            return (...args: Parameters<typeof query.withIndex>) => {
              indexes.push(args[0]);
              return query.withIndex(...args);
            };
          },
        });
      },
    });
    expect(await namedRunnerAgents({ ...ctx, db }, key, host)).toEqual([]);
  });
  expect(indexes).toEqual(['by_workspaceId_and_agentKeyId_and_hostId']);
});

test("an idle runner's live subscription does not depend on agent status, so heartbeats leave it alone", async () => {
  const { owner, poll, watchTables, statusOf } = await device();
  await poll({ kit: 'aaaaaaaaaaaa' });
  await owner.mutation(api.agents.requestKitUpdate, { memberId: (await statusOf('claude-code@rog')).member._id });
  const tables = await watchTables();
  expect(tables.has('apiKeys')).toBe(true); // where an Update press lands
  expect(tables.has('agentStatus')).toBe(false);
});

test('only an owner, an admin or whoever made the device key may press Update', async () => {
  const { t, owner, keyId, poll, statusOf, join } = await device();
  await poll({ kit: 'aaaaaaaaaaaa' });
  const memberId = (await statusOf('claude-code@rog')).member._id;
  const admin = await join('Priya', 'admin');
  const creator = await join('Kim', 'member');
  const member = await join('Sam', 'member');
  const guest = await join('Gus', 'guest');
  const stranger = await signIn(t, 'Stranger');
  // Kim connected this device (made its key) and has since been made a plain member.
  await t.run(async (ctx) => ctx.db.patch('apiKeys', keyId, { createdBy: creator.id }));

  await expect(owner.mutation(api.agents.requestKitUpdate, { memberId })).resolves.toBeNull();
  await expect(admin.as.mutation(api.agents.requestKitUpdate, { memberId })).resolves.toBeNull();
  await expect(creator.as.mutation(api.agents.requestKitUpdate, { memberId })).resolves.toBeNull();
  await expect(member.as.mutation(api.agents.requestKitUpdate, { memberId })).rejects.toThrow(/Only an owner, an admin or whoever connected this device/);
  await expect(guest.as.mutation(api.agents.requestKitUpdate, { memberId })).rejects.toThrow(/Only an owner, an admin or whoever connected this device/);
  await expect(stranger.mutation(api.agents.requestKitUpdate, { memberId })).rejects.toThrow(/not in this workspace/);

  // A person is not a device, and a revoked key has no device left to update.
  await expect(owner.mutation(api.agents.requestKitUpdate, { memberId: member.id })).rejects.toThrow(/No such device agent/);
  await owner.mutation(api.keys.revoke, { keyId });
  await expect(owner.mutation(api.agents.requestKitUpdate, { memberId })).rejects.toThrow(/no longer connected/);
});
