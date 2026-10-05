// Agent kit updates on the server: the runner reports its kit version, and the Update button
// (agents.requestKitUpdate) reaches the device's runner over its live subscription.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

type Role = 'owner' | 'admin' | 'member' | 'guest';

async function device() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId, label: 'ROG' });
  const tokenHash = await sha256(key);
  const poll = (args: Record<string, unknown>) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'runner_poll', args: { device: 'rog', agents: ['claude-code@rog', 'codex@rog'], ...args } }) as Promise<{ update: number | null }>;
  const watch = () => t.query(api.agentLive.runnerWatch, { token: key, agent: 'claude-code@rog', device: 'rog' });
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
  return { t, owner, workspaceId, keyId, poll, watch, statusOf, join };
}

test('runner_poll stores the kit version the runner reports', async () => {
  const { poll, statusOf } = await device();
  await poll({ kit: 'aaaaaaaaaaaa' });
  expect((await statusOf('claude-code@rog')).status).toMatchObject({ kit: 'aaaaaaaaaaaa', runner: true, device: 'rog' });
  expect((await statusOf('codex@rog')).status?.kit).toBe('aaaaaaaaaaaa');
  // A new kit is written at once, even inside the heartbeat window.
  await poll({ kit: 'bbbbbbbbbbbb' });
  expect((await statusOf('claude-code@rog')).status?.kit).toBe('bbbbbbbbbbbb');
  // A runner too old to report one leaves the last version alone.
  await poll({});
  expect((await statusOf('claude-code@rog')).status?.kit).toBe('bbbbbbbbbbbb');
});

test('Update reaches the runner through runnerWatch and runner_poll', async () => {
  const { owner, poll, watch, statusOf } = await device();
  await poll({ kit: 'aaaaaaaaaaaa' });
  expect((await watch()).update).toBeNull();
  expect((await poll({ kit: 'aaaaaaaaaaaa' })).update).toBeNull();

  const before = Date.now();
  const host = (await statusOf('claude-code@rog')).member._id;
  await owner.mutation(api.agents.requestKitUpdate, { memberId: host });
  const seen = (await watch()).update;
  expect(seen).toBeGreaterThanOrEqual(before);
  expect((await poll({ kit: 'aaaaaaaaaaaa' })).update).toBe(seen);
  // Every agent of the device carries the request.
  expect((await statusOf('codex@rog')).status?.updateRequestedAt).toBe(seen);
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
  await t.run(async (ctx) => ctx.db.patch('apiKeys', keyId as Id<'apiKeys'>, { createdBy: creator.id }));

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
