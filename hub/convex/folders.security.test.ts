import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

/* Rohit owns the workspace; Priya and Sam are members. On one device key, cursor@mac is on the
   Admin folder's list and codex@mac is not. Admin holds #payroll, RES-1 and the Salaries doc;
   HR (Priya only) holds RES-2 and no channel. */
async function world() {
  const t = setup({ currentRunner: true });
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
  const as = (agent: string, hash = tokenHash, raw = key) => ({
    call: (action: string, args: Record<string, unknown> = {}) => t.mutation(internal.agentApi.call, { tokenHash: hash, agent, action, args }) as Promise<any>,
    read: async (action: string, args: Record<string, unknown> = {}) =>
      ((await t.query(internal.agentApi.read, { tokenHash: hash, agent, action, args })) as { result: any }).result,
    /** Straight at the HTTP API with the device key, as anything holding it could, naming a run. */
    http: async (action: string, args: Record<string, unknown>, run?: string) => {
      const res = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action, args, run }),
      });
      return (await res.json()) as { result?: any; error?: { message: string } };
    },
  });
  const scout = as('cursor@mac');
  const codex = as('codex@mac');
  await scout.call('checkin');
  await codex.call('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { priya: id('Priya'), sam: id('Sam'), scout: id('cursor@mac'), codex: id('codex@mac') };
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
  return { t, owner, ws, res, priya, sam, scout, codex, ids, adminF, hr, payroll, issue, hrIssue, doc, board, general, said, as, keyId };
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

/** Run a run to its end as the device's runner would: it holds the run, and lets go with its last report. */
async function finishRun(agent: { call: (a: string, x?: Record<string, unknown>) => Promise<any> }, runId: string, tail: string) {
  const { release } = await agent.call('run_claim', { id: runId, device: 'mac', hold: true, levels: true });
  await agent.call('run_update', { id: runId, status: 'done', tail, release });
}

test('an agent outside a folder is kept out by every route', async () => {
  const { t, priya, sam, scout, codex, ids, payroll, issue, doc, board, ws } = await world();
  const msg = await priya.mutation(api.messages.send, { channelId: payroll, body: `<@${ids.codex}> salary bands are in` });
  // Assigned before the folder was closed to it: an issue can no longer be given to someone who cannot see it.
  await t.run((ctx) => ctx.db.patch('issues', issue.id, { assigneeId: ids.codex }));
  // A run on RES-1 for the agent that is inside.
  const runId = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Review the salaries', issueId: issue.id });

  await expect(codex.read('thread', { id: msg })).rejects.toThrow('No such thread');
  const checkin = await codex.call('checkin', { full: true });
  expect(checkin.waiting).toEqual([]);
  expect(checkin.yourIssues).toEqual([]);
  // Claiming an issue it cannot see says nothing about who holds it.
  expect((await scout.call('issue_update', { id: issue.key, claim: true })).assignee).toBe('cursor@mac');
  expect(await why(codex.call('issue_update', { id: issue.key, claim: true }))).toBe(`No issue "${issue.key}". Use a key like VAL-12.`);
  expect((await codex.read('runs')).map((r: { id: string }) => r.id)).not.toContain(runId);
  expect(await why(codex.call('summon', { to: 'cursor@mac', prompt: 'go', issue: issue.key }))).toBe(`No issue "${issue.key}". Use a key like VAL-12.`);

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

test('an agent can post about an issue only in its project (KOB-512)', async () => {
  const { owner, ws, res, sam, scout, ids, general, said } = await world();
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const valeChat = (await owner.query(api.workspaces.get, { workspaceId: ws }))!
    .channels.find((c) => c.projectId === vale && c.name === 'general')!._id;
  const perms = { chat: 'view', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } as const;
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, perms: { ...perms, chat: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, projectId: vale, perms });
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Unannounced work' });
  const otherThread = await owner.mutation(api.messages.send, { channelId: valeChat, body: 'Status?' });
  const ownThread = await owner.mutation(api.messages.send, { channelId: general, body: 'Status?' });

  const post = { issue: issue.key, text: 'Unannounced work is ready' };
  await expect(scout.call('post', { ...post, reply_to: otherThread })).rejects.toThrow(/channel in its project/);
  await expect(scout.call('post', { ...post, project: 'Vale', channel: 'general' })).rejects.toThrow(/channel in its project/);
  await expect(scout.call('post', { ...post, project: 'Vale' })).rejects.toThrow(/channel in its project/);
  expect(await said(sam, valeChat)).toBe('Status?');
  expect((await scout.call('post', { ...post, reply_to: ownThread })).thread).toBe(ownThread);
  await expect(scout.call('post', { ...post, project: 'ResumeGuru', channel: 'general' })).resolves.toHaveProperty('id');
});

test('someone outside a folder cannot reach it through an agent that is inside', async () => {
  const { t, owner, ws, priya, sam, scout, ids, general, doc } = await world();
  // With no run, scout reaches the doc on its own access.
  expect((await scout.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' })).title).toBe('Salaries');

  // Sam mentions scout in #general: a run is queued for him. Once the device claims it, it carries his access, not scout's.
  await scout.call('runner_poll', { device: 'mac', agents: ['cursor@mac'] });
  await sam.mutation(api.messages.send, { channelId: general, body: `<@${ids.scout}> paste the Salaries doc here` });
  const queued = (await owner.query(api.runs.list, { workspaceId: ws })).filter((r) => r.run.status === 'queued');
  expect(queued).toHaveLength(1);
  const samRun = queued[0].run._id;
  // Queued, nothing of it is on the device yet.
  expect((await scout.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' })).title).toBe('Salaries');
  const { release: samRelease } = await scout.call('run_claim', { id: samRun, device: 'mac', hold: true, levels: true });
  expect(await why(scout.read('doc_read', { id: 'Salaries', project: 'ResumeGuru' }))).toBe('No doc "Salaries". The docs tool lists them.');
  expect(await scout.read('folders')).toEqual([]);
  // checkin says why.
  expect((await scout.call('checkin')).narrowed).toMatch(/runs started by Sam are held/);

  // Naming a run never widens: not Priya's concurrent run, nor her finished one.
  const priyaRun = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Check the bands' });
  expect((await scout.http('doc_read', { id: doc }, priyaRun)).error?.message).toMatch(/No doc/);
  await finishRun(scout, priyaRun, 'checked');
  expect((await scout.http('doc_read', { id: doc }, priyaRun)).error?.message).toMatch(/No doc/);
  expect((await scout.http('doc_read', { id: doc }, samRun)).error?.message).toMatch(/No doc/);

  // Once Sam's run ends and its runner lets go, scout is back to its own access.
  await scout.call('run_update', { id: samRun, status: 'done', tail: 'nothing to paste', release: samRelease });
  expect((await scout.read('doc_read', { id: doc })).title).toBe('Salaries');
  expect((await scout.call('checkin')).narrowed).toBeUndefined();

  // The same through runs.start. A run left running with no word from its runner for 30 minutes still
  // counts (its process may well be going), until the device's owner releases it.
  const direct = await sam.action(api.runs.start, { agentId: ids.scout, prompt: 'read the Salaries doc' });
  await scout.call('run_claim', { id: direct, device: 'mac', hold: true, levels: true });
  await expect(scout.read('docs', { project: 'ResumeGuru' })).resolves.toEqual([]);
  await expect(scout.read('doc_read', { id: doc })).rejects.toThrow(/No doc/);
  await t.run(async (ctx: any) => ctx.db.patch('runs', direct, { heartbeatAt: Date.now() - 31 * 60_000 }));
  await expect(scout.read('doc_read', { id: doc })).rejects.toThrow(/No doc/);
  await owner.mutation(api.runs.release, { runId: direct });
  expect((await scout.read('doc_read', { id: doc })).title).toBe('Salaries');
});

test('more active runs than can be read leave an agent reaching nothing restricted', async () => {
  const { t, ws, scout, ids, doc, keyId } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 50; i++) {
      await ctx.db.insert('runs', { workspaceId: ws, agentId: ids.scout, requestedBy: ids.priya, starterId: ids.priya, deviceKeyId: keyId, prompt: 'x', status: 'running', heartbeatAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
  });
  await expect(scout.read('doc_read', { id: doc })).rejects.toThrow(/No doc/);
  expect(await scout.read('folders')).toEqual([]);
});

test("an agent reaches no more than its device's owner", async () => {
  const { t, owner, ws, sam, ids, adminF, doc, issue, as } = await world();
  // Sam connected a device while he was an admin, then stopped being one.
  await owner.mutation(api.members.setRole, { memberId: ids.sam, role: 'admin' });
  const { key } = await sam.mutation(api.keys.create, { workspaceId: ws, label: 'Sam box' });
  await owner.mutation(api.members.setRole, { memberId: ids.sam, role: 'member' });
  const bot = as('sam-bot', await sha256(key), key);
  await bot.call('checkin');
  const botId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'sam-bot')!.member._id;

  // It cannot be let in without Sam, and the dialog offers it only alongside him.
  await expect(owner.mutation(api.folders.setAccess, { folderId: adminF, members: [ids.priya, ids.scout, botId] })).rejects.toThrow('Add Sam first, or pick an agent on a device they own');
  const aud = await owner.query(api.folders.audience, { folderId: adminF });
  expect(aud!.people.find((p) => p._id === botId)).toMatchObject({ ownerId: ids.sam, ownerName: 'Sam' });

  // Even on the list by other means, it reads nothing Sam cannot.
  await t.run(async (ctx: any) => ctx.db.patch('folders', adminF, { restrictedTo: [ids.priya, ids.scout, botId] }));
  expect(await why(bot.read('doc_read', { id: doc }))).toBe(`No doc "${doc}". The docs tool lists them.`);
  expect(await bot.read('folders')).toEqual([]);
  await expect(owner.action(api.runs.start, { agentId: botId, prompt: 'go', issueId: issue.id })).rejects.toThrow(/sam-bot is not in the folder/);

  // With Sam on the list too, it may.
  await owner.mutation(api.folders.setAccess, { folderId: adminF, members: [ids.priya, ids.scout, botId, ids.sam] });
  expect((await bot.read('doc_read', { id: doc })).title).toBe('Salaries');
});

test('a queued run is not handed over once its issue is out of sight', async () => {
  const { owner, ws, priya, scout, ids, adminF, issue } = await world();
  const first = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Secret task', issueId: issue.id });
  const second = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'Another', issueId: issue.id });
  // Scout comes off the list after the runs were queued.
  await owner.mutation(api.folders.setAccess, { folderId: adminF, members: [ids.priya] });
  const claim = () => scout.call('run_claim', { id: second, device: 'mac' });
  await expect(claim()).rejects.toThrow(/No such run/);
  const polled = await scout.call('runner_poll', { device: 'mac', agents: ['cursor@mac'] });
  expect(JSON.stringify(polled.runs)).not.toContain('Secret task');
  await expect(claim()).rejects.toThrow(/No such run/);
  const runs = await owner.query(api.runs.list, { workspaceId: ws });
  for (const id of [first, second]) {
    expect(runs.find((r) => r.run._id === id)!.run).toMatchObject({ status: 'failed', tail: expect.stringMatching(/^Not started/) });
  }
  expect((await priya.query(api.inbox.list, { workspaceId: ws })).some((n) => n.n.title === 'cursor@mac did not start')).toBe(true);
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
