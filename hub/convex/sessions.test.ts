import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { SESSION_IDLE_MS, SESSION_TURNS } from './lib/sessions';
import { setup, signIn } from '../tests/setup';

/* An agent's conversation in a thread. Rohit owns the workspace and the MacBook, whose runner hosts
   lead. Sam may start runs on the MacBook too. */
async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const runner = {
    call: (action: string, args: Record<string, unknown> = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@mac', action, args }) as Promise<any>,
  };
  await runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac', 'gemini@mac'], sealed: true, levels: true });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), sam: id('Sam'), lead: id('gemini@mac') };
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.sam], dailyLimit: 20, overrides: [] } });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find((c) => c.projectId === res && c.name === 'general')!._id;

  const lastRun = () =>
    t.run(async (ctx: any) => {
      const out = [];
      for (const status of ['queued', 'running', 'done', 'failed', 'cancelled']) out.push(...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q: any) => q.eq('agentId', ids.lead).eq('status', status)).take(100)));
      return out.sort((a: any, b: any) => a._creationTime - b._creationTime).at(-1);
    });
  const sessions = () => t.run(async (ctx: any) => ctx.db.query('agentSessions').withIndex('by_agentId_and_conversation_and_audience', (q: any) => q.eq('agentId', ids.lead)).take(100));
  const patchSessions = (patch: Record<string, unknown>) => t.run(async (ctx: any) => {
    for (const s of await ctx.db.query('agentSessions').withIndex('by_agentId_and_conversation_and_audience', (q: any) => q.eq('agentId', ids.lead)).take(100)) await ctx.db.patch('agentSessions', s._id, patch);
  });
  /** Someone writes to lead; the runner claims the run it starts and reports the CLI session it used. */
  const turn = async (who: typeof owner, body: string, session: string, parentId?: Id<'messages'>) => {
    const messageId = await who.mutation(api.messages.send, { channelId: general, parentId, body: `<@${ids.lead}> ${body}` });
    const run = await lastRun();
    const claimed = await runner.call('run_claim', { id: run._id, device: 'mac', runner: 'r1', hold: true, levels: true });
    expect(claimed.won).toBe(true);
    const polled = run;
    await runner.call('run_update', { id: run._id, status: 'done', exit: 0, release: claimed.release, session: { id: session, cwd: '/home/rohit/code' } });
    return { messageId, run: polled };
  };
  return { t, owner, sam, ws, res, keyId, runner, ids, general, lastRun, sessions, patchSessions, turn };
}

test('a follow-up from the same person in the same thread resumes the agent session', async () => {
  const w = await world();
  const first = await w.turn(w.owner, 'draft the plan', 'session-one');
  expect(first.run.resume).toBeUndefined();
  expect(first.run).toMatchObject({ conversation: `thread:${first.messageId}`, audience: `${w.ids.rohit}||` });
  expect(await w.sessions()).toMatchObject([{ sessionId: 'session-one', cwd: '/home/rohit/code', turns: 1, deviceKeyId: w.keyId, ownerId: w.ids.rohit }]);

  // The runner is handed the session with the run.
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> now the budget` });
  expect((await w.lastRun()).resume).toEqual({ sessionId: 'session-one', cwd: '/home/rohit/code' });
  const polled = await w.runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac', 'gemini@mac'], sealed: true, levels: true });
  expect(polled.runs[0]).toMatchObject({ resume: { sessionId: 'session-one', cwd: '/home/rohit/code' } });
  const run = await w.lastRun();
  await w.runner.call('run_claim', { id: run._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  await w.runner.call('run_update', { id: run._id, status: 'done', exit: 0, session: { id: 'session-one', cwd: '/home/rohit/code' } });
  expect(await w.sessions()).toMatchObject([{ sessionId: 'session-one', turns: 2 }]);
  // The Agents page says it continues the conversation, and never shows whose session it is.
  const row = (await w.owner.query(api.runs.list, { workspaceId: w.ws })).find((r) => r.run._id === run._id)!;
  expect(row.resumed).toBe(true);
  expect(row.run).not.toHaveProperty('resume');
  expect(row.run).not.toHaveProperty('audience');

  // Another thread is another conversation.
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> something else` });
  expect((await w.lastRun()).resume).toBeUndefined();
});

test('someone else in the thread starts fresh, and keeps a session of their own', async () => {
  const w = await world();
  const first = await w.turn(w.owner, 'review the salaries', 'rohits-session');
  // Sam writes in Rohit's thread: Rohit's session saw Rohit's requests, so Sam's run does not resume it.
  await w.turn(w.sam, 'what did Rohit ask you?', 'sams-session', first.messageId);
  expect((await w.lastRun()).resume).toBeUndefined();
  expect((await w.lastRun()).audience).toBe(`${w.ids.sam}||`);
  // Each resumes only their own.
  await w.sam.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> and now?` });
  expect((await w.lastRun()).resume).toMatchObject({ sessionId: 'sams-session' });
  await w.t.run(async (ctx: any) => ctx.db.patch('runs', (await w.lastRun())._id, { status: 'cancelled', endedAt: Date.now() }));
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> carry on` });
  expect((await w.lastRun()).resume).toMatchObject({ sessionId: 'rohits-session' });
});

test('a thread moved into another folder starts fresh', async () => {
  const w = await world();
  const plans = await w.owner.mutation(api.channels.create, { workspaceId: w.ws, projectId: w.res, name: 'plans' });
  const root = await w.owner.mutation(api.messages.send, { channelId: plans, body: `<@${w.ids.lead}> plan` });
  const first = await w.lastRun();
  await w.runner.call('run_claim', { id: first._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  await w.runner.call('run_update', { id: first._id, status: 'done', exit: 0, session: { id: 'before-the-move', cwd: '/home/rohit/code' } });
  const ask = async () => {
    await w.owner.mutation(api.messages.send, { channelId: plans, parentId: root, body: `<@${w.ids.lead}> again` });
    const run = await w.lastRun();
    await w.t.run(async (ctx: any) => ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: Date.now() }));
    return run;
  };
  expect((await ask()).resume).toMatchObject({ sessionId: 'before-the-move' });
  const admin = await w.owner.mutation(api.folders.create, { projectId: w.res, name: 'Admin' });
  await w.owner.mutation(api.folders.file, { kind: 'channel', id: plans, folderId: admin });
  const moved = await ask();
  expect(moved).toMatchObject({ audience: `${w.ids.rohit}|${admin}|` });
  expect(moved.resume).toBeUndefined();
});

test('a session is not resumed under another device owner or on another device', async () => {
  const w = await world();
  const first = await w.turn(w.owner, 'plan', 'mac-session');
  const again = async () => {
    await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> again` });
    const run = await w.lastRun();
    await w.t.run(async (ctx: any) => ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: Date.now() }));
    return run.resume;
  };
  expect(await again()).toMatchObject({ sessionId: 'mac-session' });
  // Made while someone else owned the device.
  await w.patchSessions({ ownerId: w.ids.sam });
  expect(await again()).toBeUndefined();
  await w.patchSessions({ ownerId: w.ids.rohit });
  expect(await again()).toMatchObject({ sessionId: 'mac-session' });
  // lead has moved to another of Rohit's devices.
  const other = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'Desktop' });
  await w.t.run(async (ctx: any) => {
    const lead = await ctx.db.get('members', w.ids.lead);
    await ctx.db.patch('members', lead._id, { agent: { ...lead.agent, keyId: other.id } });
  });
  expect(await again()).toBeUndefined();
});

test('a session is started fresh after a quiet day, or twenty turns', async () => {
  const w = await world();
  const first = await w.turn(w.owner, 'plan', 'long-session');
  const again = async () => {
    await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> again` });
    const run = await w.lastRun();
    await w.t.run(async (ctx: any) => ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: Date.now() }));
    return run.resume;
  };
  await w.patchSessions({ lastRunAt: Date.now() - SESSION_IDLE_MS + 60_000 });
  expect(await again()).toMatchObject({ sessionId: 'long-session' });
  await w.patchSessions({ lastRunAt: Date.now() - SESSION_IDLE_MS - 1 });
  expect(await again()).toBeUndefined();
  await w.patchSessions({ lastRunAt: Date.now(), turns: SESSION_TURNS - 1 });
  expect(await again()).toMatchObject({ sessionId: 'long-session' });
  await w.patchSessions({ turns: SESSION_TURNS });
  expect(await again()).toBeUndefined();
  // A fresh run's new session takes its place, from one turn.
  await w.turn(w.owner, 'start again', 'second-session', first.messageId);
  expect(await w.sessions()).toMatchObject([{ sessionId: 'second-session', turns: 1 }]);
});

test('"@agent /new" starts the conversation afresh', async () => {
  const w = await world();
  const first = await w.turn(w.owner, 'plan', 'old-session');
  const { run } = await w.turn(w.owner, '/new forget all that, plan the launch', 'new-session', first.messageId);
  expect(run.resume).toBeUndefined();
  expect(run.prompt).toContain('@gemini@mac forget all that, plan the launch');
  expect(run.prompt).not.toContain('/new');
  expect(await w.sessions()).toMatchObject([{ sessionId: 'new-session', turns: 1 }]);
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: first.messageId, body: `<@${w.ids.lead}> next` });
  expect((await w.lastRun()).resume).toMatchObject({ sessionId: 'new-session' });
});

test('an issue is a conversation too, and a run with neither keeps no session', async () => {
  const w = await world();
  const issue = await w.owner.mutation(api.issues.create, { projectId: w.res, title: 'Fix the footer' });
  await w.owner.mutation(api.issues.update, { issueId: issue.id, assigneeId: w.ids.lead });
  const run = await w.lastRun();
  expect(run).toMatchObject({ conversation: `issue:${issue.id}`, audience: `${w.ids.rohit}||` });
  await w.runner.call('run_claim', { id: run._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  // A malformed session id is not kept.
  await w.runner.call('run_update', { id: run._id, status: 'done', exit: 0, session: { id: '../../etc', cwd: '/x' } });
  expect(await w.sessions()).toEqual([]);
  const plain = await w.owner.action(api.runs.start, { agentId: w.ids.lead, prompt: 'tidy up' });
  const stored = await w.t.run(async (ctx: any) => ctx.db.get('runs', plain));
  expect(stored.conversation).toBeUndefined();
  await w.runner.call('run_claim', { id: plain, device: 'mac', runner: 'r1', hold: true, levels: true });
  await w.runner.call('run_update', { id: plain, status: 'done', exit: 0, session: { id: 'unfiled-session', cwd: '/x' } });
  expect(await w.sessions()).toEqual([]);
});

test("a run in a thread about an issue in another folder keeps a session of its own", async () => {
  const w = await world();
  const { t, owner, ids, res, general, runner, lastRun, sessions } = w;
  const http = async (bearer: string, action: string, args: Record<string, unknown>) => {
    const r = await t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) });
    return (await r.json()) as { result?: any };
  };
  // Admin is a folder both agents are let into, and its issue is not in #general's folder.
  const admin = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  const claude = (await owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === 'claude-code@mac')!.member._id;
  await owner.mutation(api.folders.setAccess, { folderId: admin, members: [ids.lead, claude] });
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Rotate the keys', folderId: admin });
  // Rohit asks claude-code in #general; its run gives lead the Admin issue, in the same thread.
  const root = await owner.mutation(api.messages.send, { channelId: general, body: `<@${claude}> get lead on the keys` });
  const asked = await t.run(async (ctx: any) => (await ctx.db.query('runs').withIndex('by_threadId', (q: any) => q.eq('threadId', root)).take(10))[0]);
  const { token } = await runner.call('run_claim', { id: asked._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  await http(token, 'issue_update', { id: issue.id, assignee: 'gemini@mac' });
  const onIssue = await lastRun();
  expect(onIssue).toMatchObject({ threadId: root, issueId: issue.id, conversation: `thread:${root}`, audience: `${ids.rohit}||${admin}` });
  await runner.call('run_claim', { id: onIssue._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  await runner.call('run_update', { id: onIssue._id, status: 'done', exit: 0, session: { id: 'saw-the-admin-issue', cwd: '/home/rohit/code' } });
  // The same people in the same thread, but not about that issue: the session that read it is not resumed.
  await owner.mutation(api.messages.send, { channelId: general, parentId: root, body: `<@${ids.lead}> anything else?` });
  expect(await lastRun()).toMatchObject({ conversation: `thread:${root}`, audience: `${ids.rohit}||` });
  expect((await lastRun()).resume).toBeUndefined();
  expect(await sessions()).toMatchObject([{ sessionId: 'saw-the-admin-issue', audience: `${ids.rohit}||${admin}` }]);
});

test("run_update tells the runner whether the run's token has changed anything in Atlas", async () => {
  const w = await world();
  const { t, owner, ids, general, runner, lastRun } = w;
  const call = async (bearer: string, action: string, args: Record<string, unknown>) =>
    (await t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) })).json();
  const root = await owner.mutation(api.messages.send, { channelId: general, body: `<@${ids.lead}> plan` });
  const run = await lastRun();
  const { token } = await runner.call('run_claim', { id: run._id, device: 'mac', runner: 'r1', hold: true, levels: true });
  expect(await runner.call('run_update', { id: run._id })).toEqual({ status: 'running', acted: false });
  // Reading writes nothing, so a resume that failed after only reading may still start again.
  await call(token, 'thread', { id: root });
  expect(await runner.call('run_update', { id: run._id })).toEqual({ status: 'running', acted: false });
  await call(token, 'post', { reply_to: root, text: 'on it' });
  expect(await runner.call('run_update', { id: run._id })).toEqual({ status: 'running', acted: true });
});
