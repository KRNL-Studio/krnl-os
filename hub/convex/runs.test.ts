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
  expect(rows[0].run.prompt).toContain('checkin');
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

/* Rohit owns the workspace and a device. Priya is a project editor who is not in the restricted Payroll
   folder; codex@mac is on the folder's list. A run is about an issue filed in Payroll. */
async function restrictedRun() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const ownerId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const { id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const agentId = await t.run(async (ctx) => ctx.db.insert('members', {
    workspaceId, kind: 'agent', name: 'codex@test', role: 'member',
    agent: { runtime: 'local', createdBy: ownerId, keyId },
  }));
  const payroll = await owner.mutation(api.folders.create, { projectId, name: 'Payroll' });
  await owner.mutation(api.folders.setAccess, { folderId: payroll, members: [agentId] });
  const issue = await owner.mutation(api.issues.create, { projectId, folderId: payroll, title: 'Salary review' });
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Work out the salary bands', issueId: issue.id });
  return { t, owner, priya, workspaceId, runId, issue, agentId };
}

test('a project editor outside a restricted folder can neither see nor cancel its runs (AG-4)', async () => {
  const { owner, priya, workspaceId, runId } = await restrictedRun();
  expect((await owner.query(api.runs.list, { workspaceId })).map((r) => r.run._id)).toEqual([runId]);
  expect(await priya.query(api.runs.list, { workspaceId })).toEqual([]);
  await expect(priya.mutation(api.runs.cancel, { runId })).rejects.toThrow(/No such run/);
  expect((await owner.query(api.runs.list, { workspaceId }))[0].run.status).toBe('queued');
  await owner.mutation(api.runs.cancel, { runId });
  expect((await owner.query(api.runs.list, { workspaceId }))[0].run.status).toBe('cancelled');
});

test('the issue a run is about is not deleted while the run waits, so its words never leave the folder (AG-2, KOB-35)', async () => {
  const { t, owner, priya, workspaceId, runId, issue } = await restrictedRun();
  await expect(owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issue.id }, confirm: issue.key })).rejects.toThrow(/Stop the runs on this first/);
  expect(await priya.query(api.runs.list, { workspaceId })).toEqual([]);
  await expect(priya.mutation(api.runs.cancel, { runId })).rejects.toThrow(/No such run/);
  // Owners are never shut out of a folder, so they still see it, and once it is stopped it goes with the issue.
  expect((await owner.query(api.runs.list, { workspaceId })).map((r) => r.run._id)).toEqual([runId]);
  await owner.mutation(api.runs.cancel, { runId });
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issue.id }, confirm: issue.key });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.runs.list, { workspaceId })).toEqual([]);
});
