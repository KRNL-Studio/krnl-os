import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

test('a summoned run has instructions, can be listed, and can be cancelled', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const ownerId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const { id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const agentId = await t.run(async (ctx) => ctx.db.insert('members', {
    workspaceId, kind: 'agent', name: 'codex@test', role: 'member',
    agent: { runtime: 'local', createdBy: ownerId, keyId },
  }));

  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Summarize the plan' });
  const rows = await owner.query(api.runs.list, { workspaceId });
  expect(rows).toHaveLength(1);
  expect(rows[0].run.prompt).toContain('Summarize the plan');
  expect(rows[0].run.prompt).toContain('atlas_checkin');
  expect(rows[0].run.status).toBe('queued');

  await owner.mutation(api.runs.cancel, { runId });
  expect((await owner.query(api.runs.list, { workspaceId }))[0].run.status).toBe('cancelled');
});

test('a stranger cannot see or cancel runs', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const ownerId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const { id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const agentId = await t.run(async (ctx) => ctx.db.insert('members', {
    workspaceId, kind: 'agent', name: 'codex@test', role: 'member',
    agent: { runtime: 'local', createdBy: ownerId, keyId },
  }));
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Summarize' });
  const stranger = await signIn(t, 'Stranger');
  expect(await stranger.query(api.runs.list, { workspaceId })).toEqual([]);
  await expect(stranger.mutation(api.runs.cancel, { runId })).rejects.toThrow();
});
