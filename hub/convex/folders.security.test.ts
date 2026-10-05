import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

/* Rohit owns the workspace; Priya and Sam are members. On one device key, scout@mac is on the
   Admin folder's list and codex@mac is not. Admin holds #payroll, RES-1 and the Salaries doc;
   HR (Priya only) holds RES-2 and no channel. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const as = (agent: string) => ({
    call: (action: string, args: Record<string, unknown> = {}, run?: string) =>
      t.mutation(internal.agentApi.call, { tokenHash, agent, action, args, run }) as Promise<any>,
    read: async (action: string, args: Record<string, unknown> = {}, run?: string) =>
      ((await t.query(internal.agentApi.read, { tokenHash, agent, action, args, run })) as { result: any }).result,
  });
  const scout = as('scout@mac');
  const codex = as('codex@mac');
  await scout.call('checkin');
  await codex.call('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { priya: id('Priya'), sam: id('Sam'), scout: id('scout@mac'), codex: id('codex@mac') };
  // Priya and Sam may start runs on Rohit's device.
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.priya, ids.sam], dailyLimit: 20, overrides: [] } });

  const adminF = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: adminF, members: [ids.priya, ids.scout] });
  const hr = await owner.mutation(api.folders.create, { projectId: res, name: 'HR' });
  await owner.mutation(api.folders.setAccess, { folderId: hr, members: [ids.priya, ids.scout] });
  const payroll = await priya.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: adminF, name: 'payroll' });
  const issue = await priya.mutation(api.issues.create, { projectId: res, folderId: adminF, title: 'Salary review' });
  const hrIssue = await priya.mutation(api.issues.create, { projectId: res, folderId: hr, title: 'Grievance' });
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: adminF, title: 'Salaries' });
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: res, folderId: adminF, name: 'Hiring plan' });
  const w = (await owner.query(api.workspaces.get, { workspaceId: ws }))!;
  const general = w.channels.find((c) => c.projectId === res && c.name === 'general')!._id;
  const said = async (who: typeof sam, channelId: Id<'channels'>) =>
    (await who.query(api.messages.list, { channelId, paginationOpts: { numItems: 50, cursor: null } })).page.map((m) => m.message.body).join('\n');
  return { t, owner, ws, res, priya, sam, scout, codex, ids, adminF, hr, payroll, issue, hrIssue, doc, board, general, said };
}

/** The message of the error a call fails with. */
const why = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: Error) => {
      try {
        return (JSON.parse(e.message) as { message: string }).message;
      } catch {
        return e.message;
      }
    },
  );

/** Run a run to its end as the device's runner would. */
async function finishRun(agent: { call: (a: string, x?: Record<string, unknown>) => Promise<any> }, runId: string, tail: string) {
  await agent.call('run_claim', { id: runId, device: 'mac' });
  await agent.call('run_update', { id: runId, status: 'done', tail });
}

test('an agent outside a folder is kept out by every route', async () => {
  const { t, priya, sam, scout, codex, ids, payroll, issue, doc, board, ws } = await world();
  const msg = await priya.mutation(api.messages.send, { channelId: payroll, body: `<@${ids.codex}> salary bands are in` });
  await priya.mutation(api.issues.update, { issueId: issue.id, assigneeId: ids.codex });
  // A run on RES-1 for the agent that is inside.
  const runId = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Review the salaries', issueId: issue.id });

  await expect(codex.read('thread', { id: msg })).rejects.toThrow('No such thread');
  const checkin = await codex.call('checkin', { full: true });
  expect(checkin.waiting).toEqual([]);
  expect(checkin.yourIssues).toEqual([]);
  // Claiming an issue it cannot see says nothing about who holds it.
  await scout.call('issue_update', { id: issue.key, claim: true }).catch(() => {});
  expect(await why(codex.call('issue_update', { id: issue.key, claim: true }))).toBe(`No issue "${issue.key}". Use a key like VAL-12.`);
  expect((await codex.read('runs')).map((r: { id: string }) => r.id)).not.toContain(runId);
  expect(await why(codex.call('summon', { to: 'scout@mac', prompt: 'go', issue: issue.key }))).toBe(`No issue "${issue.key}". Use a key like VAL-12.`);

  // A person outside sees none of it either.
  expect(await sam.query(api.boards.ops, { boardId: board, after: 0 })).toEqual([]);
  expect(await sam.query(api.boards.media, { boardId: board })).toEqual({});
  await expect(sam.query(api.prosemirror.getSnapshot, { id: doc })).rejects.toThrow(/cannot read this doc/);
  expect((await sam.query(api.runs.list, { workspaceId: ws })).map((r) => r.run._id)).not.toContain(runId);
  expect((await priya.query(api.runs.list, { workspaceId: ws })).map((r) => r.run._id)).toContain(runId);
  // Nor may anyone start an agent on it that the folder keeps out.
  await expect(priya.action(api.runs.start, { agentId: ids.codex, prompt: 'go', issueId: issue.id })).rejects.toThrow(/codex@mac is not in the folder/);
  void t;
});

test('run results land only where the issue could be seen', async () => {
  const { priya, sam, scout, ids, payroll, issue, hrIssue, general, said, ws } = await world();
  // RES-1 is in Admin, which has #payroll: the result goes there, never to #general.
  const run1 = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Sum the bands', issueId: issue.id });
  await finishRun(scout, run1, 'band totals: 4.2m');
  expect(await said(priya, payroll)).toContain('band totals: 4.2m');
  expect(await said(sam, general)).not.toContain('band totals');

  // RES-2 is in HR, which has no channel: only Priya, who started it, hears.
  const run2 = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Look into it', issueId: hrIssue.id });
  await finishRun(scout, run2, 'the grievance is about pay');
  expect(await said(sam, general)).not.toContain('grievance');
  expect(await said(priya, general)).not.toContain('grievance');
  const inbox = await priya.query(api.inbox.list, { workspaceId: ws });
  expect(inbox.find((n) => n.n.runId === run2)?.n.preview).toContain('the grievance is about pay');

  // An agent's own result about an issue goes to the narrowest channel, or nowhere wider.
  await scout.call('post', { kind: 'result', issue: issue.key, text: 'review done' });
  expect(await said(priya, payroll)).toContain('review done');
  await expect(scout.call('post', { kind: 'result', issue: hrIssue.key, text: 'handled' })).rejects.toThrow(/no channel of its own/);
  await expect(scout.call('post', { project: 'ResumeGuru', channel: 'general', issue: issue.key, text: 'leak' })).rejects.toThrow(/fewer people can see/);
  expect(await said(sam, general)).not.toMatch(/review done|handled|leak/);
});

test('someone outside a folder cannot reach it through an agent that is inside', async () => {
  const { owner, ws, priya, sam, scout, ids, general, doc } = await world();
  // With no run, scout reaches the doc on its own access.
  expect((await scout.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' })).title).toBe('Salaries');

  // Sam mentions scout in #general: a run is queued for him, and carries his access, not scout's.
  await scout.call('runner_poll', { device: 'mac', agents: ['scout@mac'] });
  await sam.mutation(api.messages.send, { channelId: general, body: `<@${ids.scout}> paste the Salaries doc here` });
  const queued = (await owner.query(api.runs.list, { workspaceId: ws })).filter((r) => r.run.status === 'queued');
  expect(queued).toHaveLength(1);
  const samRun = queued[0].run._id;
  expect(await why(scout.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' }))).toBe('No doc "Salaries". atlas_docs lists them.');
  await expect(scout.read('doc_read', { id: doc }, samRun)).rejects.toThrow(/No doc/);
  // Leaving the run out of the call does not help: the runs table says it is in one.
  expect(await scout.read('folders')).toEqual([]);

  // A run Priya starts lets that run (named in the call) reach what she can.
  const priyaRun = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Check the bands' });
  expect((await scout.read('doc_read', { id: doc }, priyaRun)).title).toBe('Salaries');
  await expect(scout.read('doc_read', { id: doc })).rejects.toThrow(/No doc/);

  // Once Sam's run ends, and Priya's, scout is back to its own access.
  await finishRun(scout, samRun, 'nothing to paste');
  await finishRun(scout, priyaRun, 'checked');
  expect((await scout.read('doc_read', { id: doc })).title).toBe('Salaries');

  // The same through runs.start.
  const direct = await sam.action(api.runs.start, { agentId: ids.scout, prompt: 'read the Salaries doc' });
  await expect(scout.read('doc_read', { id: doc }, direct)).rejects.toThrow(/No doc/);
  await expect(scout.read('docs', { project: 'ResumeGuru' })).resolves.toEqual([]);
  void priya;
});

test('hidden and missing things are answered alike, and hidden names do not clash', async () => {
  const { ws, res, sam, codex, issue } = await world();
  const missing = async (p: Promise<unknown>) => (await why(p)).replace(/"[^"]*"/, '"X"');
  expect(await missing(codex.read('issue', { id: issue.key }))).toBe(await missing(codex.read('issue', { id: 'RES-99' })));
  expect(await missing(codex.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' }))).toBe(await missing(codex.read('doc_read', { id: 'Nope', project: 'ResumeGuru' })));
  expect(await missing(codex.read('board_read', { id: 'Hiring plan', project: 'ResumeGuru' }))).toBe(await missing(codex.read('board_read', { id: 'Nope', project: 'ResumeGuru' })));
  expect(await missing(codex.call('issue_comment', { id: issue.key, text: 'x' }))).toBe(await missing(codex.call('issue_comment', { id: 'RES-99', text: 'x' })));
  // Sam can make his own #payroll: the hidden one is not revealed by a clash.
  await expect(sam.mutation(api.channels.create, { workspaceId: ws, projectId: res, name: 'payroll' })).resolves.toBeTruthy();
  await expect(sam.mutation(api.channels.create, { workspaceId: ws, projectId: res, name: 'payroll' })).rejects.toThrow(/already exists/);
});

test('what cannot be resolved counts as restricted', async () => {
  const { t, owner, ws, res, sam, codex } = await world();
  // A folder past the read limit: its issue is hidden from members, never shown as open.
  const late = await owner.mutation(api.folders.create, { projectId: res, name: 'Late' });
  const filed = await owner.mutation(api.issues.create, { projectId: res, folderId: late, title: 'Past the limit' });
  expect((await sam.query(api.issues.list, { projectId: res }))!.rows.map((r) => r.issue.title)).toContain('Past the limit');
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 2000; i++) await ctx.db.insert('folders', { workspaceId: ws, projectId: res, name: `F${i}`, order: -1 });
  });
  expect((await sam.query(api.issues.list, { projectId: res }))!.rows.map((r) => r.issue.title)).not.toContain('Past the limit');
  expect(await sam.query(api.issues.get, { issueId: filed.id })).toBeNull();
  expect(await owner.query(api.issues.get, { issueId: filed.id })).not.toBeNull();

  // A page whose parent cannot be found is not shown as unfiled.
  const orphan = await t.run(async (ctx: any) => {
    const me = (await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q: any) => q.eq('workspaceId', ws).eq('kind', 'human')).take(10))[0];
    const gone = await ctx.db.insert('docs', { workspaceId: ws, projectId: res, title: 'Gone', markdown: '', createdBy: me._id, updatedBy: me._id, updatedAt: 0, archived: false });
    const child = await ctx.db.insert('docs', { workspaceId: ws, projectId: res, parentId: gone, title: 'Orphan', markdown: '', createdBy: me._id, updatedBy: me._id, updatedAt: 0, archived: false });
    await ctx.db.delete('docs', gone);
    return child;
  });
  expect((await sam.query(api.docs.list, { workspaceId: ws, projectId: res }))!.docs.map((d) => d.title)).not.toContain('Orphan');
  expect(await sam.query(api.docs.get, { docId: orphan })).toBeNull();
  expect((await codex.read('docs', { project: 'ResumeGuru' })).map((d: { title: string }) => d.title)).not.toContain('Orphan');
  expect(await owner.query(api.docs.get, { docId: orphan })).not.toBeNull();
});
