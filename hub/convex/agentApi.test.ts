import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

test('an agent key creates its member, and revocation stops later calls', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { id, key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);

  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: 'invalid', agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/not valid/);

  const first = await t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'checkin', args: { doing: 'testing' },
  }) as { you: string; workspace: string };
  expect(first).toMatchObject({ you: 'codex@test', workspace: 'Atlas' });
  const members = await owner.query(api.members.list, { workspaceId });
  expect(members.filter((m) => m.member.name === 'codex@test')).toHaveLength(1);

  const otherKey = await owner.mutation(api.keys.create, { workspaceId, label: 'Other device' });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: await sha256(otherKey.key), agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/belongs to another key/);

  await owner.mutation(api.keys.revoke, { keyId: id });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/not valid/);
});

test('a key cannot impersonate a person or read another workspace', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'Rohit', action: 'checkin', args: {},
  })).rejects.toThrow(/person here/);

  const other = await signIn(t, 'Priya');
  await other.mutation(api.workspaces.create, { name: 'Private' });
  const result = await t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'projects', args: {},
  }) as unknown[];
  expect(result).toEqual([]);
});

test('a device cannot claim another key’s run or finish an unclaimed run', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const first = await owner.mutation(api.keys.create, { workspaceId, label: 'First device' });
  const second = await owner.mutation(api.keys.create, { workspaceId, label: 'Second device' });
  const h1 = await sha256(first.key);
  const h2 = await sha256(second.key);
  await t.mutation(internal.agentApi.call, { tokenHash: h1, agent: 'codex@one', action: 'checkin', args: {} });
  await t.mutation(internal.agentApi.call, { tokenHash: h2, agent: 'codex@two', action: 'checkin', args: {} });
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@one')!.member._id;
  const runId = await owner.mutation(api.runs.start, { agentId, prompt: 'Test the runner' });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: h2, agent: 'codex@two', action: 'run_claim', args: { id: runId, device: 'two' },
  })).rejects.toThrow(/No such run/);
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: h1, agent: 'codex@one', action: 'run_update', args: { id: runId, status: 'done' },
  })).rejects.toThrow(/No such run/);
});
