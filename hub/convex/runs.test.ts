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
  expect(rows[0].run.prompt).toBe('Summarize the plan');
  expect(rows[0].run.preamble).toContain('checkin');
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

test('a run in a project of another workspace is refused', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const ours = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  // Rohit owns the other workspace too, so only the project's workspace tells the two apart.
  const elsewhere = await owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const theirs = await owner.mutation(api.projects.create, { workspaceId: elsewhere, name: 'Secret' });
  const ownerId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const { id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const agentId = await t.run(async (ctx) => ctx.db.insert('members', {
    workspaceId, kind: 'agent', name: 'codex@test', role: 'member',
    agent: { runtime: 'local', createdBy: ownerId, keyId },
  }));

  await expect(owner.action(api.runs.start, { agentId, prompt: 'Go', projectId: theirs })).rejects.toThrow(/No such project/);
  expect(await owner.query(api.runs.list, { workspaceId })).toEqual([]);
  // The workspace's own project still takes the run.
  await owner.action(api.runs.start, { agentId, prompt: 'Go', projectId: ours });
  expect((await owner.query(api.runs.list, { workspaceId })).map((r) => r.run.projectId)).toEqual([ours]);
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
  return { t, owner, priya, workspaceId, projectId, runId, issue, agentId };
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

test('a run about an issue or asked for in a channel is seen only by those who may see that, whose words its prompt quotes (kob-513, kob-490)', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId });
  const ownerId = members.find((m) => m.member.name === 'Rohit')!.member._id;
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  const { id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const agentId = await t.run(async (ctx) => ctx.db.insert('members', { workspaceId, kind: 'agent', name: 'codex@test', role: 'member', agent: { runtime: 'local', createdBy: ownerId, keyId } }));
  const issue = await owner.mutation(api.issues.create, { projectId, title: 'Salary review' });
  const about = await owner.action(api.runs.start, { agentId, prompt: 'Work out the salary bands', issueId: issue.id });
  const plain = await owner.action(api.runs.start, { agentId, prompt: 'Tidy the notes', projectId });
  const channelId = await owner.mutation(api.channels.create, { workspaceId, projectId, name: 'pay-talk' });
  const asked = await owner.action(api.runs.start, { agentId, prompt: 'Answer the thread', channelId });
  const seen = async () => (await priya.query(api.runs.list, { workspaceId })).map((r) => r.run._id).sort();
  type L = 'none' | 'view';
  const perms = (issues: L, chat: L) => ({ chat, issues, docs: 'edit', boards: 'edit', agents: 'edit' }) as const;
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: perms('view', 'view') });
  expect(await seen()).toEqual([about, plain, asked].sort());
  // With Agents access and no Issues access, the run about the issue is not hers to see or stop; the others still are.
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: perms('none', 'view') });
  expect(await seen()).toEqual([plain, asked].sort());
  await expect(priya.mutation(api.runs.cancel, { runId: about })).rejects.toThrow(/No such run/);
  // And with no Chat access, the run a channel asked for.
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: perms('view', 'none') });
  expect(await seen()).toEqual([about, plain].sort());
  await expect(priya.mutation(api.runs.cancel, { runId: asked })).rejects.toThrow(/No such run/);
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

// KOB-520: the project a run is checked against is the one its issue or channel is in.
test('a run about an issue or in a channel of another project than the one named is refused', async () => {
  const { owner, workspaceId, projectId: vale, agentId, issue } = await restrictedRun();
  const other = await owner.mutation(api.projects.create, { workspaceId, name: 'Other' });
  await expect(owner.action(api.runs.start, { agentId, prompt: 'Go', projectId: other, issueId: issue.id })).rejects.toThrow('That issue is not in that project');
  const channelId = await owner.mutation(api.channels.create, { workspaceId, projectId: other, name: 'other-talk' });
  await expect(owner.action(api.runs.start, { agentId, prompt: 'Go', projectId: vale, channelId })).rejects.toThrow('That channel is not in that project');
  // The issue's own project, named or not, starts the run.
  expect(await owner.action(api.runs.start, { agentId, prompt: 'Go', projectId: vale, issueId: issue.id })).toBeTruthy();
});
