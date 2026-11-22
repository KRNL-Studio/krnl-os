// Agent runs: hand-offs and folders, mentions while a run is live, pairing, issue comments, the
// fallback result, runs on dead devices, and reading a long thread.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

/* Rohit owns the workspace and the MacBook, whose runner hosts lead, scout and codex. */
async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const http = async (bearer: string, action: string, args: Record<string, unknown> = {}, agent?: string) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action, args }),
    });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  const as = (agent: string) => ({
    call: (action: string, args: Record<string, unknown> = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>,
  });
  const runner = as('claude-code@mac');
  await runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac', 'cursor@mac', 'codex@mac'], sealed: true, levels: true });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), lead: id('claude-code@mac'), scout: id('cursor@mac'), codex: id('codex@mac') };
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find((c) => c.projectId === res && c.name === 'general')!._id;
  const runOf = (runId: Id<'runs'>) => t.run(async (ctx: any) => ctx.db.get('runs', runId));
  const runsOf = (agentId: Id<'members'>) =>
    t.run(async (ctx: any) => {
      const out = [];
      for (const status of ['queued', 'running', 'done', 'failed', 'cancelled']) out.push(...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q: any) => q.eq('agentId', agentId).eq('status', status)).take(100)));
      return out.sort((a: any, b: any) => a._creationTime - b._creationTime);
    });
  const lastRun = async (agentId: Id<'members'>) => (await runsOf(agentId)).at(-1);
  const claim = async (runId: Id<'runs'>) => {
    const r = await runner.call('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
    expect(r).toMatchObject({ won: true });
    return r.token as string;
  };
  const inbox = () => owner.query(api.inbox.list, { workspaceId: ws });
  return { t, owner, ws, res, key, keyId, http, as, runner, ids, general, runOf, runsOf, lastRun, claim, inbox };
}

test('1. a hand-off from a run stays inside the folders the run is in', async () => {
  const w = await world();
  const admin = await w.owner.mutation(api.folders.create, { projectId: w.res, name: 'Admin' });
  await w.owner.mutation(api.folders.setAccess, { folderId: admin, members: [w.ids.lead] });
  const channel = await w.owner.mutation(api.channels.create, { workspaceId: w.ws, projectId: w.res, folderId: admin, name: 'admin' });
  await w.owner.mutation(api.messages.send, { channelId: channel, body: `<@${w.ids.lead}> the salary bands are in the sheet` });
  const run = (await w.lastRun(w.ids.lead))!;
  const token = await w.claim(run._id);

  // scout is not in Admin, so lead cannot hand it work from there.
  const out = await w.http(token, 'summon', { to: 'cursor@mac', prompt: 'Summarise the salary bands' });
  expect(out).toMatchObject({ status: 403, error: { code: 'forbidden' } });
  expect(await w.runsOf(w.ids.scout)).toEqual([]);

  // Let in, scout gets the run, filed where lead's run is, so it reports nowhere wider.
  await w.owner.mutation(api.folders.setAccess, { folderId: admin, members: [w.ids.lead, w.ids.scout] });
  expect((await w.http(token, 'summon', { to: 'cursor@mac', prompt: 'Summarise the salary bands' })).result).toHaveProperty('run');
  expect(await w.lastRun(w.ids.scout)).toMatchObject({ channelId: channel, threadId: run.threadId });
});

test('2. a mention while the agent is busy in that thread is queued or merged, and the sender hears', async () => {
  const w = await world();
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> draft the launch note` });
  // Still queued: a second mention joins the queued run.
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${w.ids.lead}> and keep it short` });
  let runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(1);
  expect(runs[0].prompt).toContain('keep it short');
  expect((await w.inbox()).map((i) => i.n.title)).toContain('claude-code@mac has your message');

  // Running: a third mention waits for it, as a follow-up run, and is not offered until it ends.
  await w.claim(runs[0]._id);
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${w.ids.lead}> also add the date` });
  runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  expect(runs[1]).toMatchObject({ status: 'queued', afterRunId: runs[0]._id });
  expect(runs[1].prompt).toContain('also add the date');
  const offered = async () => (await w.runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac'], sealed: true, levels: true })).runs.map((r: any) => r.id);
  expect(await offered()).not.toContain(runs[1]._id);
  expect(await w.runner.call('run_claim', { id: runs[1]._id, device: 'mac', runner: 'r1', hold: true, levels: true })).toMatchObject({ won: false });
  await w.runner.call('run_update', { id: runs[0]._id, status: 'done', exit: 0 });
  expect(await offered()).toContain(runs[1]._id);
});

test('a queued mention uses the sender’s current run policy and keeps different starters separate', async () => {
  const w = await world();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const samId = (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === 'Sam')!.member._id;
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> first request` });
  const ask = (body: string) => sam.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${w.ids.lead}> ${body}` });
  const [own] = await w.runsOf(w.ids.lead);
  await ask('denied request');
  expect(await w.runsOf(w.ids.lead)).toHaveLength(1);
  expect((await w.runOf(own._id)).prompt).toBe(own.prompt);

  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [samId], dailyLimit: 1, overrides: [] } });
  await ask('allowed request');
  const runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  const hers = runs.find((r) => r.starterId === samId);
  expect(hers).toMatchObject({ afterRunId: own._id, accountableStarterIds: [samId] });
  expect(hers.prompt).toContain('allowed request');
  await ask('over quota');
  expect(await w.runsOf(w.ids.lead)).toHaveLength(2);
  expect((await w.runOf(hers._id)).prompt).toBe(hers.prompt);
});

test('summon records its reply thread and mentions find it past older queued runs', async () => {
  const w = await world();
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Launch notes' });
  const reply = await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: 'Add the date' });
  await w.t.run(async (ctx) => {
    for (let n = 0; n < 51; n++) await ctx.db.insert('runs', {
      workspaceId: w.ws, agentId: w.ids.scout, requestedBy: w.ids.rohit, projectId: w.res,
      channelId: w.general, prompt: `Unrelated request ${n}`, status: 'queued', expiresAt: Date.now() + 60_000,
    });
  });
  const started = await w.http(w.key, 'summon', { to: 'cursor@mac', prompt: 'Draft the release notes', thread: reply }, 'claude-code@mac');
  expect(started).toMatchObject({ status: 200, result: { run: expect.any(String) } });
  expect(await w.runOf(started.result.run)).toMatchObject({ threadId: root, channelId: w.general });
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${w.ids.scout}> send a summary too` });
  expect((await w.runsOf(w.ids.scout)).find((r) => r.afterRunId === started.result.run)).toMatchObject({ threadId: root });
});

test.each([true, false])('a mention finds a legacy summon with recorded channel %s', async (hasChannel) => {
  const w = await world();
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Launch notes' });
  const legacy = await w.t.run(async (ctx) => {
    const r = { workspaceId: w.ws, agentId: w.ids.scout, requestedBy: w.ids.rohit, channelId: hasChannel ? w.general : undefined, status: 'queued' as const, expiresAt: Date.now() + 60_000 };
    for (let n = 0; n < 51; n++) await ctx.db.insert('runs', { ...r, prompt: `Unrelated request ${n}` });
    const id = await ctx.db.insert('runs', { ...r, prompt: `Reply in thread ${root}` });
    for (let n = 0; n < 51; n++) await ctx.db.insert('runs', { ...r, prompt: `Other request ${n}` });
    return id;
  });
  await w.owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${w.ids.scout}> send a summary too` });
  const followUp = await w.t.run((ctx) => ctx.db.query('runs').withIndex('by_threadId', (q) => q.eq('threadId', root)).first());
  expect(followUp).toMatchObject({ afterRunId: legacy });
});

test('3. pairing a device with the same name does not take over someone else’s agents', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, role: 'admin' });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });

  const pair = async (who: typeof owner) => {
    const { code } = await who.mutation(api.keys.startPairing, { workspaceId: ws, label: 'Laptop' });
    const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'laptop', found: [] });
    if (!r.ok) throw new Error(r.error);
    await t.mutation(internal.agentApi.call, { tokenHash: await sha256(r.key), agent: 'claude-code@laptop', action: 'checkin', args: {} });
    return r.key;
  };
  const keyOf = async () => {
    const m = (await owner.query(api.members.list, { workspaceId: ws })).find((x) => x.member.name === 'claude-code@laptop')!;
    return t.run(async (ctx: any) => (await ctx.db.get('apiKeys', m.member.agent!.keyId)).tokenHash);
  };
  const rohits = await pair(owner);
  expect(await keyOf()).toBe(await sha256(rohits));

  // Sam's laptop has the same hostname: his pairing gets nothing of Rohit's.
  await pair(sam).catch(() => null);
  expect(await keyOf()).toBe(await sha256(rohits));

  // Rohit setting his own laptop up again does carry his agent over.
  const again = await pair(owner);
  expect(await keyOf()).toBe(await sha256(again));
});

test('4. a mention in an issue comment hands the agent the comment', async () => {
  const w = await world();
  const issue = await w.owner.mutation(api.issues.create, { projectId: w.res, title: 'Pricing page' });
  await w.owner.mutation(api.issues.comment, { issueId: issue.id, body: `<@${w.ids.lead}> please check the copy deck against the FAQ` });
  const run = (await w.lastRun(w.ids.lead))!;
  expect(run.prompt).toContain('please check the copy deck against the FAQ');
});

test('5. a run that posted its own result gets no fallback, however busy the channel', async () => {
  const w = await world();
  const runId = await w.owner.action(api.runs.start, { agentId: w.ids.lead, prompt: 'Tidy the copy', channelId: w.general });
  const token = await w.claim(runId);
  await w.http(token, 'post', { project: 'ResumeGuru', text: 'Done: the copy is tidy.', kind: 'result' });
  const other = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Unrelated thread' });
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 120; i++) await ctx.db.insert('messages', { workspaceId: w.ws, channelId: w.general, parentId: other, authorId: w.ids.rohit, body: `reply ${i}`, kind: 'note', mentions: [] });
  });
  await w.runner.call('run_update', { id: runId, status: 'done', exit: 0 });
  const fallbacks = await w.t.run(async (ctx: any) =>
    (await ctx.db.query('messages').withIndex('by_channelId', (q: any) => q.eq('channelId', w.general)).take(500)).filter((m: any) => m.body.includes('posted nothing itself')),
  );
  expect(fallbacks).toEqual([]);
});

test('6. runs queued on a revoked or silent device are failed, and the requester is told', async () => {
  const w = await world();
  const first = await w.owner.action(api.runs.start, { agentId: w.ids.lead, prompt: 'One' });
  await w.owner.mutation(api.keys.revoke, { keyId: w.keyId });
  expect(await w.runOf(first)).toMatchObject({ status: 'failed' });
  expect((await w.inbox()).map((i) => i.n.title)).toContain('claude-code@mac did not start');

  // A device that has gone quiet: the check after the run was queued ends it.
  const w2 = await world();
  const run = await w2.owner.action(api.runs.start, { agentId: w2.ids.lead, prompt: 'Two' });
  await w2.t.run(async (ctx: any) => {
    const s = await ctx.db.query('agentStatus').withIndex('by_memberId', (q: any) => q.eq('memberId', w2.ids.lead)).unique();
    await ctx.db.patch('agentStatus', s._id, { lastSeen: Date.now() - 2 * 60 * 60_000 });
  });
  await w2.t.mutation(internal.runs.checkQueued, { runId: run });
  expect(await w2.runOf(run)).toMatchObject({ status: 'failed' });
  expect((await w2.inbox()).map((i) => i.n.title)).toContain('claude-code@mac did not start');

  // One whose device is still about stays queued.
  const w3 = await world();
  const live = await w3.owner.action(api.runs.start, { agentId: w3.ids.lead, prompt: 'Three' });
  await w3.t.mutation(internal.runs.checkQueued, { runId: live });
  expect(await w3.runOf(live)).toMatchObject({ status: 'queued' });
});

test('8. thread returns the newest replies of a long thread', async () => {
  const w = await world();
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Long one' });
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 230; i++) await ctx.db.insert('messages', { workspaceId: w.ws, channelId: w.general, parentId: root, authorId: w.ids.rohit, body: `reply ${i}`, kind: 'note', mentions: [] });
  });
  const thread = await w.as('cursor@mac').call('thread', { id: root });
  const texts = thread.map((m: any) => m.text);
  expect(texts[0]).toBe('Long one');
  expect(texts.at(-1)).toBe('reply 229');
  expect(texts[1]).toBe('reply 30');
});

test('an issue mention goes to the live claim session without starting a duplicate run', async () => {
  const w = await world();
  const issue = await w.owner.mutation(api.issues.create, { projectId: w.res, title: 'Pricing page' });
  const sessionId = await w.t.run(async (ctx) => {
    const now = Date.now();
    const sessionId = await ctx.db.insert('liveSessions', {
      workspaceId: w.ws, agentId: w.ids.lead, keyId: w.keyId, ownerId: w.ids.rohit,
      cli: 'claude', cliSessionId: 'claiming-session', handle: 'abcd', startedAt: now, lastSeenAt: now - 15 * 60_000,
    });
    await ctx.db.patch('issues', issue.id, { claim: { memberId: w.ids.lead, sessionId, at: now } });
    return sessionId;
  });
  const comment = (text: string) =>
    w.owner.mutation(api.issues.comment, { issueId: issue.id, body: `<@${w.ids.lead}> ${text}` });
  await comment('Review the pricing copy');
  const notice = await w.t.run((ctx) => ctx.db.query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', w.ids.lead)).first());
  expect(notice).toMatchObject({ issueId: issue.id, sessionId, kind: 'mention' });
  expect(await w.runsOf(w.ids.lead)).toHaveLength(0);

  await w.t.run((ctx) => ctx.db.patch('liveSessions', sessionId, { endedAt: Date.now() }));
  await comment('Check the updated FAQ');
  expect((await w.lastRun(w.ids.lead))?.prompt).toContain('Check the updated FAQ');
  const notices = await w.t.run((ctx) => ctx.db.query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', w.ids.lead)).take(2));
  expect(notices).toHaveLength(1);
});

test('queue maintenance checks a legacy requeue whose original job already ran', async () => {
  const w = await world();
  const runId = await w.owner.action(api.runs.start, { agentId: w.ids.lead, prompt: 'Legacy' });
  await w.t.run((ctx) => ctx.db.patch('runs', runId, { status: 'running' }));
  await w.t.mutation(internal.runs.checkQueued, { runId });
  await w.t.run(async (ctx) => {
    await ctx.db.patch('runs', runId, { status: 'queued', deviceKeyId: undefined });
    const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', w.ids.lead)).unique();
    await ctx.db.patch('agentStatus', status!._id, { lastSeen: Date.now() - 60 * 60_000 });
  });

  await w.t.mutation(internal.runs.repairLegacyQueue, {});
  expect(await w.runOf(runId)).toMatchObject({ status: 'failed', tail: expect.stringContaining('has not been heard from') });
  expect((await w.inbox()).map((entry) => entry.n.title)).toContain('claude-code@mac did not start');
});

test('a sealed hand-off uses its parent thread quota when given another thread', async () => {
  const w = await world();
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> work here` });
  const other = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Other conversation' });
  const parent = (await w.lastRun(w.ids.lead))!;
  const token = await w.claim(parent._id);
  await w.t.run(async (ctx) => {
    for (let i = 0; i < 9; i++) await ctx.db.insert('runs', {
      workspaceId: w.ws, agentId: w.ids.codex, requestedBy: w.ids.lead, threadId: root,
      depth: 1, prompt: 'Earlier hand-off', status: 'done', expiresAt: Date.now() + 60_000,
    });
  });
  expect(await w.http(token, 'summon', { to: 'cursor@mac', prompt: 'Please help', thread: other })).toMatchObject({ status: 200 });
  expect(await w.lastRun(w.ids.scout)).toMatchObject({ threadId: other, threadQuotaId: root });
  expect(await w.http(token, 'summon', { to: 'cursor@mac', prompt: 'One more', thread: other })).toMatchObject({
    status: 429, error: { code: 'rate_limited', message: expect.stringContaining('10 runs here') },
  });
  expect(await w.runsOf(w.ids.scout)).toHaveLength(1);
});
