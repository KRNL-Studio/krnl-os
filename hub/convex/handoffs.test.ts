import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { foreignRun } from './lib/access';
import { sha256 } from './keys';
import { CHAIN_FULL, deviceFull, HANDED_OFF, THREAD_FULL } from './runs';
import { setup, signIn } from '../tests/setup';

/* Agents handing work to each other. Rohit owns the workspace and the MacBook, whose runner hosts
   lead, scout, codex and claude-code. Sam is a member who owns a device of his own. */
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
  const names = ['claude-code@mac', 'gemini@mac', 'cursor@mac', 'codex@mac'];
  const runner = as('claude-code@mac');
  await runner.call('runner_poll', { device: 'mac', agents: names, sealed: true, levels: true });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), sam: id('Sam'), lead: id('gemini@mac'), scout: id('cursor@mac'), codex: id('codex@mac'), claude: id('claude-code@mac') };
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find((c) => c.projectId === res && c.name === 'general')!._id;

  const runOf = (runId: Id<'runs'>) => t.run(async (ctx: any) => ctx.db.get('runs', runId));
  /** Every run an agent has, oldest first. */
  const runsOf = (agentId: Id<'members'>) =>
    t.run(async (ctx: any) => {
      const out = [];
      for (const status of ['queued', 'running', 'done', 'failed', 'cancelled']) out.push(...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q: any) => q.eq('agentId', agentId).eq('status', status)).take(100)));
      return out.sort((a: any, b: any) => a._creationTime - b._creationTime);
    });
  const lastRun = async (agentId: Id<'members'>) => (await runsOf(agentId)).at(-1);
  /** Claim a queued run as the runner does, for its token. */
  const claim = async (runId: Id<'runs'>) => {
    const r = await runner.call('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
    expect(r).toMatchObject({ won: true });
    return { token: r.token as string, release: r.release as string | undefined };
  };
  const end = (runId: Id<'runs'>, release?: string) => runner.call('run_update', { id: runId, status: 'done', exit: 0, release });
  /** The thread's replies Atlas wrote itself. */
  const notes = (rootId: Id<'messages'>) =>
    t.run(async (ctx: any) => (await ctx.db.query('messages').withIndex('by_parentId', (q: any) => q.eq('parentId', rootId)).take(100)).filter((m: any) => m.kind === 'system').map((m: any) => m.body));
  return { t, owner, sam, ws, res, key, keyId, http, as, runner, ids, general, runOf, runsOf, lastRun, claim, end, notes };
}

type World = Awaited<ReturnType<typeof world>>;

/** Rohit asks lead in #general; returns the thread and lead's claimed run. */
async function ask(w: World, body: string) {
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> ${body}` });
  const run = (await w.lastRun(w.ids.lead))!;
  expect(run).toMatchObject({ threadId: root, status: 'queued' });
  expect(run.depth).toBeUndefined();
  return { root, run: run._id as Id<'runs'>, ...(await w.claim(run._id)) };
}

/** Sam's own device, with codex@sam on it, and a run he started there. */
async function samsDevice(w: World) {
  const { owner, sam, ws, ids, http } = w;
  await owner.mutation(api.members.setRole, { memberId: ids.sam, role: 'admin' });
  const other = await sam.mutation(api.keys.create, { workspaceId: ws, label: 'Sam box' });
  await owner.mutation(api.members.setRole, { memberId: ids.sam, role: 'member' });
  await http(other.key, 'runner_poll', { device: 'sam', agents: ['codex@sam'], sealed: true, levels: true }, 'codex@sam');
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'codex@sam')!.member._id;
  const runId = await sam.action(api.runs.start, { agentId, prompt: 'look around' });
  const claimed = await http(other.key, 'run_claim', { id: runId, device: 'sam', hold: true, levels: true }, 'codex@sam');
  return { ...other, agentId, runId, token: claimed.result.token as string };
}

test("an agent's mention starts a run, accountable to the people behind it", async () => {
  const w = await world();
  const { ids, http, runOf, lastRun, keyId } = w;
  // Rohit's chain: lead's run hands off to scout. It is Rohit's own run, one hand-off deep.
  const { root, run, token } = await ask(w, 'plan the release');
  await http(token, 'post', { reply_to: root, text: '@cursor@mac check the changelog' });
  const handed = (await lastRun(ids.scout))!;
  expect(handed).toMatchObject({ requestedBy: ids.lead, starterId: ids.rohit, requesterOwnerId: ids.rohit, accountableStarterIds: [ids.rohit], parentRunId: run, depth: 1, threadId: root, status: 'queued' });
  expect(handed.preamble).toContain('gemini@mac is an agent, so this is hand-off 1 of 3 in a chain of agents.');
  expect(foreignRun(handed, { createdBy: ids.rohit } as any)).toBe(false);

  // Sam's agent, on his own device, hands off to Rohit's scout: Sam is accountable, under Sam's quota on the MacBook.
  await w.owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.sam], dailyLimit: 5, overrides: [] } });
  const sams = await samsDevice(w);
  const posted = await http(sams.token, 'post', { project: 'ResumeGuru', text: '@codex@mac please review' });
  const foreign = (await lastRun(ids.codex))!;
  expect(foreign).toMatchObject({ requestedBy: sams.agentId, starterId: ids.sam, requesterOwnerId: ids.sam, accountableStarterIds: [ids.sam], parentRunId: sams.runId, depth: 1, threadId: posted.result.id });
  expect(foreignRun(foreign, { createdBy: ids.rohit } as any)).toBe(true);
  // It is held like any other run Sam starts on the MacBook.
  expect((await w.claim(foreign._id)).release).toMatch(/^atlasrel_/);
  expect((await runOf(foreign._id)).heldOn).toBe(keyId);
});

test('depth grows through run tokens, and the fourth hand-off is refused with a note', async () => {
  const w = await world();
  const { ids, http, lastRun, claim, end, notes, runOf, res, owner } = w;
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Ship it' });
  const first = await ask(w, 'start the chain');
  let parent = first;
  const chain = [ids.scout, ids.codex, ids.claude];
  const names = ['cursor@mac', 'codex@mac', 'claude-code@mac'];
  for (let i = 0; i < chain.length; i++) {
    await http(parent.token, 'post', { reply_to: first.root, text: `@${names[i]} your turn` });
    const next = (await lastRun(chain[i]))!;
    expect(next).toMatchObject({ depth: i + 1, parentRunId: parent.run, threadId: first.root });
    await end(parent.run);
    parent = { ...first, run: next._id, ...(await claim(next._id)) };
  }
  expect((await runOf(parent.run)).preamble).toContain('hand-off 3 of 3 in a chain of agents. An agent you mention will not start');

  // claude-code's run is three hand-offs deep: a mention of lead (whose run has ended) does not start.
  const before = (await w.runsOf(ids.lead)).length;
  await http(parent.token, 'post', { reply_to: first.root, text: '@gemini@mac back to you' });
  expect(await w.runsOf(ids.lead)).toHaveLength(before);
  expect(await notes(first.root)).toEqual(['Run not started. The requester was notified.']);
  // The same limit holds for summon and for assigning an issue.
  expect(await http(parent.token, 'summon', { to: 'gemini@mac', prompt: 'go' })).toMatchObject({ status: 403, error: { code: 'forbidden', message: HANDED_OFF } });
  await http(parent.token, 'issue_update', { id: issue.id, assignee: 'gemini@mac' });
  expect(await w.runsOf(ids.lead)).toHaveLength(before);
  // A person carries it on: Rohit's mention starts a fresh chain.
  await owner.mutation(api.messages.send, { channelId: w.general, parentId: first.root, body: `<@${ids.lead}> carry on` });
  expect(await lastRun(ids.lead)).toMatchObject({ requestedBy: ids.rohit, status: 'queued' });
  expect((await lastRun(ids.lead))!.depth).toBeUndefined();
});

test('agents start at most ten runs in one thread a day', async () => {
  const w = await world();
  const { ids, as, lastRun, notes, owner, http, runsOf } = w;
  const { root, token } = await ask(w, 'fan out');
  const scout = as('cursor@mac');
  // A long-lived session on the device key: each of its hand-offs is depth 1, and each counts for the thread.
  for (let i = 0; i < 9; i++) {
    await scout.call('post', { reply_to: root, text: `@codex@mac part ${i}` });
    const run = (await lastRun(ids.codex))!;
    expect(run).toMatchObject({ depth: 1, threadId: root, status: 'queued' });
    await owner.mutation(api.runs.cancel, { runId: run._id });
  }
  // lead's run, in the thread, hands off a tenth time with summon: it stays in its parent's thread.
  const summoned = await http(token, 'summon', { to: 'claude-code@mac', prompt: 'part 9' });
  expect(await w.runOf(summoned.result.run)).toMatchObject({ threadId: root, depth: 1 });
  // The eleventh is refused, however it is asked for.
  const before = (await runsOf(ids.codex)).length;
  await scout.call('post', { reply_to: root, text: '@codex@mac one more' });
  expect(await runsOf(ids.codex)).toHaveLength(before);
  expect(await notes(root)).toEqual(['Run not started. The requester was notified.']);
  expect(await http(token, 'summon', { to: 'codex@mac', prompt: 'one more' })).toMatchObject({ status: 429, error: { code: 'rate_limited', message: THREAD_FULL } });
  // A person is not limited by it, and another thread is not affected.
  await owner.mutation(api.messages.send, { channelId: w.general, parentId: root, body: `<@${ids.codex}> one more, from me` });
  expect(await runsOf(ids.codex)).toHaveLength(before + 1);
  await scout.call('post', { project: 'ResumeGuru', text: '@codex@mac a new thread' });
  expect(await runsOf(ids.codex)).toHaveLength(before + 2);
});

test('an agent mentioning itself starts nothing', async () => {
  const w = await world();
  const { ids, as, http, runsOf } = w;
  const { root, token } = await ask(w, 'look');
  await http(token, 'post', { reply_to: root, text: '@gemini@mac note to self' });
  expect(await runsOf(ids.lead)).toHaveLength(1);
  await as('cursor@mac').call('post', { project: 'ResumeGuru', text: '@cursor@mac note to self' });
  expect(await runsOf(ids.scout)).toHaveLength(0);
  expect((await http(token, 'summon', { to: 'gemini@mac', prompt: 'again' })).error?.message).toBe('An agent cannot summon itself');
  expect(await w.notes(root)).toEqual([]);
});

test("mentions in an agent's result tell the agents named, but start nothing", async () => {
  const w = await world();
  const { ids, as, http, runsOf, end, lastRun, claim } = w;
  const { root, run, token } = await ask(w, 'get scout to check');
  await http(token, 'post', { reply_to: root, text: '@cursor@mac check the links' });
  const scoutRun = (await lastRun(ids.scout))!;
  const scouts = await claim(scoutRun._id);
  // "@lead done": lead hears in its inbox, and no run goes back to it.
  await http(scouts.token, 'post', { reply_to: root, kind: 'result', text: '@gemini@mac done, all links work' });
  await end(scoutRun._id);
  expect(await runsOf(ids.lead)).toHaveLength(1);
  await end(run);
  const inbox = await as('gemini@mac').call('checkin');
  expect(inbox.waiting.some((n: any) => n.kind === 'mention' && /all links work/.test(n.message?.text ?? ''))).toBe(true);
  // A note naming lead is a hand-off.
  await as('codex@mac').call('post', { reply_to: root, text: '@gemini@mac over to you' });
  expect(await lastRun(ids.lead)).toMatchObject({ requestedBy: ids.codex, depth: 1 });
});

test("an agent's hand-off is refused by folders and run limits as a person's would be", async () => {
  const w = await world();
  const { ids, as, owner, res, ws, runsOf, keyId, http, notes, lastRun } = w;
  // Admin lets in lead but not codex: lead's mention of codex there does not hand codex the words.
  const admin = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: admin, members: [ids.lead] });
  await owner.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: admin, name: 'admin' });
  const posted = await as('gemini@mac').call('post', { project: 'ResumeGuru', channel: 'admin', text: '@codex@mac read this' });
  expect(await runsOf(ids.codex)).toHaveLength(0);
  expect(await notes(posted.id)).toEqual([]);

  // Sam's agent may not start runs on the MacBook until Rohit allows Sam; then Sam's own quota applies.
  const sams = await samsDevice(w);
  const first = await http(sams.token, 'post', { project: 'ResumeGuru', text: '@codex@mac review this' });
  expect(await runsOf(ids.codex)).toHaveLength(0);
  expect(await notes(first.result.id)).toEqual(['Run not started. The requester was notified.']);
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.sam], dailyLimit: 1, overrides: [] } });
  await http(sams.token, 'post', { project: 'ResumeGuru', text: '@codex@mac review this' });
  expect(await lastRun(ids.codex)).toMatchObject({ starterId: ids.sam, depth: 1 });
  const third = await http(sams.token, 'post', { project: 'ResumeGuru', text: '@cursor@mac and this' });
  expect(await runsOf(ids.scout)).toHaveLength(0);
  expect(await notes(third.result.id)).toEqual(['Run not started. The requester was notified.']);

  // A run Sam started on the MacBook cannot hand off there: Rohit's and Sam's limits cannot be applied together.
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.sam], dailyLimit: 5, overrides: [] } });
  const samRun = await w.sam.action(api.runs.start, { agentId: ids.lead, prompt: 'go' });
  const held = await w.claim(samRun);
  const fourth = await http(held.token, 'post', { project: 'ResumeGuru', text: '@claude-code@mac help' });
  expect(await runsOf(ids.claude)).toHaveLength(0);
  expect(await notes(fourth.result.id)).toEqual(['Run not started. The requester was notified.']);
});

test("a long-lived session's hand-offs are depth 1, by mention or by assigning an issue", async () => {
  const w = await world();
  const { ids, as, owner, res, lastRun } = w;
  const scout = as('cursor@mac');
  const posted = await scout.call('post', { project: 'ResumeGuru', text: '@codex@mac take a look' });
  const run = (await lastRun(ids.codex))!;
  expect(run).toMatchObject({ requestedBy: ids.scout, starterId: ids.rohit, accountableStarterIds: [ids.rohit], depth: 1, threadId: posted.id });
  expect(run.parentRunId).toBeUndefined();
  expect(run.preamble).toContain('cursor@mac is an agent, so this is hand-off 1 of 3 in a chain of agents. Mentioning another agent hands off again.');
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Fix the footer' });
  await scout.call('issue_update', { id: issue.id, assignee: 'gemini@mac' });
  expect(await lastRun(ids.lead)).toMatchObject({ requestedBy: ids.scout, issueId: issue.id, depth: 1 });
  // The Agents page shows who handed each run off, and how deep.
  const rows = await owner.query(api.runs.list, { workspaceId: w.ws });
  expect(rows.find((r) => r.run._id === run._id)).toMatchObject({ requestedBy: 'cursor@mac', run: { depth: 1 } });
  // So does runs, for agents.
  expect((await scout.call('runs', { to: 'codex@mac' }))[0]).toMatchObject({ handOff: '1 of 3', by: 'cursor@mac' });
});

test('a chain fanning out over new threads and new issues stops at ten runs', async () => {
  const w = await world();
  const { ids, http, owner, res, runsOf, lastRun, claim, notes, runOf } = w;
  const { run: root, token } = await ask(w, 'fan out everywhere');
  // lead's run starts scout five times, each in a thread of its own, and gives codex four new issues.
  for (let i = 0; i < 5; i++) {
    const posted = await http(token, 'post', { project: 'ResumeGuru', text: `@cursor@mac part ${i}` });
    expect(await lastRun(ids.scout)).toMatchObject({ threadId: posted.result.id, depth: 1, parentRunId: root, chainRootId: root });
  }
  for (let i = 0; i < 4; i++) {
    const issue = await owner.mutation(api.issues.create, { projectId: res, title: `Part ${5 + i}` });
    await http(token, 'issue_update', { id: issue.id, assignee: 'codex@mac' });
    expect(await lastRun(ids.codex)).toMatchObject({ issueId: issue.id, depth: 1, chainRootId: root });
  }
  // One of scout's runs hands off again, in yet another thread: one deeper, the same chain, the tenth run.
  const scouts = await claim((await lastRun(ids.scout))!._id);
  await http(scouts.token, 'post', { project: 'ResumeGuru', text: '@claude-code@mac part 9' });
  expect(await lastRun(ids.claude)).toMatchObject({ depth: 2, chainRootId: root });
  expect(await runOf(root)).toMatchObject({ chainRootId: root });

  // The eleventh is refused however it is asked for, with a note where it was asked.
  const before = [(await runsOf(ids.scout)).length, (await runsOf(ids.codex)).length, (await runsOf(ids.claude)).length];
  const refused = await http(token, 'post', { project: 'ResumeGuru', text: '@codex@mac one more' });
  expect(await notes(refused.result.id)).toEqual(['Run not started. The requester was notified.']);
  expect(await http(scouts.token, 'summon', { to: 'codex@mac', prompt: 'one more' })).toMatchObject({ status: 429, error: { code: 'rate_limited', message: CHAIN_FULL } });
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'One more' });
  await http(token, 'issue_update', { id: issue.id, assignee: 'claude-code@mac' });
  expect([(await runsOf(ids.scout)).length, (await runsOf(ids.codex)).length, (await runsOf(ids.claude)).length]).toEqual(before);
  // A person carries on: their mention starts a chain of its own.
  const fresh = await owner.mutation(api.messages.send, { channelId: w.general, body: `<@${ids.codex}> carry on` });
  const next = (await lastRun(ids.codex))!;
  expect(next).toMatchObject({ threadId: fresh, requestedBy: ids.rohit, chainRootId: next._id });
});

test("a device's agents start at most its daily cap of runs, the owner's own agents too", async () => {
  const w = await world();
  const { ids, as, owner, keyId, runsOf, notes, http, ws, lastRun } = w;
  // Rohit owns the MacBook, so his runs on it are unlimited; his agents' runs are not.
  const devices = async () => (await owner.query(api.runLimits.devices, { workspaceId: ws })).find((d) => d.keyId === keyId)!;
  expect(await devices()).toMatchObject({ settings: { agentDailyLimit: 30 }, agentRuns: { used: 0, limit: 30 } });
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.sam], dailyLimit: 5, overrides: [], agentDailyLimit: 3 } });
  const scout = as('cursor@mac');
  // Each post is a thread of its own and each a chain of its own: only the device's cap counts them all.
  for (let i = 0; i < 3; i++) await scout.call('post', { project: 'ResumeGuru', text: `@codex@mac part ${i}` });
  expect(await runsOf(ids.codex)).toHaveLength(3);
  expect((await lastRun(ids.codex))!.requesterKeyId).toBe(keyId);
  expect(await devices()).toMatchObject({ settings: { agentDailyLimit: 3 }, agentRuns: { used: 3, limit: 3 } });
  const refused = await as('gemini@mac').call('post', { project: 'ResumeGuru', text: '@codex@mac part 3' });
  expect(await runsOf(ids.codex)).toHaveLength(3);
  expect(await notes(refused.id)).toEqual(['Run not started. The requester was notified.']);
  // A run's own hand-offs count against it too.
  const run = await owner.action(api.runs.start, { agentId: ids.lead, prompt: 'go' });
  const { token } = await w.claim(run);
  expect(await http(token, 'summon', { to: 'cursor@mac', prompt: 'go' })).toMatchObject({ status: 429, error: { message: deviceFull('MacBook', 3) } });
  // A person is never counted, and another device's agents count against their own device.
  await owner.mutation(api.messages.send, { channelId: w.general, body: `<@${ids.codex}> from me` });
  expect(await runsOf(ids.codex)).toHaveLength(4);
  const sams = await samsDevice(w);
  await http(sams.token, 'post', { project: 'ResumeGuru', text: '@cursor@mac from Sam\'s agent' });
  expect(await lastRun(ids.scout)).toMatchObject({ starterId: ids.sam, requesterKeyId: sams.id });
  // Only the owner sets it, to a whole number from 0 to 1000; a save that leaves it out keeps it.
  await expect(owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [], dailyLimit: 5, overrides: [], agentDailyLimit: 1001 } })).rejects.toThrow(/from 0 to 1000/);
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [], dailyLimit: 5, overrides: [] } });
  expect(await devices()).toMatchObject({ settings: { agentDailyLimit: 3 } });
});

test("a long-lived session's summon, with no run, thread or issue, counts against its device's cap", async () => {
  const w = await world();
  const { ids, as, runsOf } = w;
  const scout = as('cursor@mac');
  for (let i = 0; i < 30; i++) expect(await scout.call('summon', { to: 'codex@mac', prompt: `part ${i}` })).toHaveProperty('run');
  const runs = await runsOf(ids.codex);
  expect(runs).toHaveLength(30);
  // Every one is depth 1 and a chain of its own, so nothing but the device's cap holds them.
  expect(runs.every((r: any) => r.depth === 1 && r.chainRootId === r._id && !r.threadId && !r.issueId)).toBe(true);
  expect(await scout.call('summon', { to: 'codex@mac', prompt: 'part 30' })).toEqual({ error: { code: 'rate_limited', message: deviceFull('MacBook', 30) } });
  expect(await runsOf(ids.codex)).toHaveLength(30);
});

// kob-519: a hand-off with summon that names no issue is about its run's issue, so it is seen only where that issue is.
test("a run's hand-off that names no issue is about the run's issue, and hidden from someone who may not see issues", async () => {
  const w = await world();
  const { owner, sam, ws, res, ids, http, lastRun } = w;
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Salary review' });
  const parent = await owner.action(api.runs.start, { agentId: ids.lead, prompt: 'Work out the bands', issueId: issue.id });
  const { token } = await w.claim(parent);
  expect(await http(token, 'summon', { to: 'cursor@mac', prompt: 'check the bands' })).toMatchObject({ status: 200 });
  const handed = (await lastRun(ids.scout))!;
  expect(handed).toMatchObject({ parentRunId: parent, issueId: issue.id, projectId: res });
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, perms: { chat: 'view', issues: 'none', docs: 'edit', boards: 'edit', agents: 'edit' } });
  expect((await sam.query(api.runs.list, { workspaceId: ws })).map((r) => r.run._id)).not.toContain(handed._id);
});

const askerLeft = 'Not started: whoever asked for it left the workspace.';

test.each(['remove', 'merge'] as const)('%s fails queued runs an agent asked for', async (action) => {
  const { owner, t, ws, ids, as, runOf } = await world();
  const asked = await as('gemini@mac').call('summon', { to: 'cursor@mac', prompt: 'check the changelog' });
  expect(await runOf(asked.run)).toMatchObject({ status: 'queued', requestedBy: ids.lead });
  if (action === 'remove') await owner.mutation(api.members.remove, { memberId: ids.lead });
  else await t.mutation(internal.members.mergeAgents, { workspaceId: ws, from: ['gemini@mac'], into: 'codex@mac', dryRun: false });
  expect(await runOf(asked.run)).toMatchObject({ status: 'failed', tail: askerLeft });
});

test('claim treats a still-queued run as missing when its asker is gone', async () => {
  const { t, ids, as, runOf, runner } = await world();
  const left = await as('codex@mac').call('summon', { to: 'claude-code@mac', prompt: 'tidy up' });
  await t.run((ctx) => ctx.db.patch('members', ids.codex, { removed: true }));
  await expect(runner.call('run_claim', { id: left.run, device: 'mac', runner: 'r1', hold: true, levels: true })).rejects.toThrow('No such run');
  expect(await runOf(left.run)).toMatchObject({ status: 'queued' });
});

test('a chat hand-off inherits the issue and legacy children still require access to the parent', async () => {
  const w = await world();
  const { owner, sam, ws, res, ids, http, lastRun, t } = w;
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Private work' });
  const parent = await owner.action(api.runs.start, { agentId: ids.lead, prompt: 'Work on it', issueId: issue.id });
  const { token } = await w.claim(parent);
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, perms: { chat: 'view', issues: 'none', docs: 'edit', boards: 'edit', agents: 'edit' } });
  expect(await http(token, 'post', { project: 'ResumeGuru', text: '@cursor@mac go ahead' })).toMatchObject({ status: 200 });
  const child = (await lastRun(ids.scout))!;
  expect(child).toMatchObject({ parentRunId: parent, issueId: issue.id });
  await t.run((ctx) => ctx.db.patch('runs', child._id, { issueId: undefined }));
  expect((await owner.query(api.runs.list, { workspaceId: ws })).map((r) => r.run._id)).toContain(child._id);
  expect((await sam.query(api.runs.list, { workspaceId: ws })).map((r) => r.run._id)).not.toContain(child._id);
  await w.claim(child._id);
  await w.runner.call('run_update', { id: child._id, status: 'done', tail: 'Private output' });
  const chat = await sam.query(api.messages.list, { channelId: w.general, paginationOpts: { numItems: 30, cursor: null } });
  expect(chat.page.some(({ message }) => message.body.includes('Private output'))).toBe(false);
});

test('a hand-off can keep an open issue and its restricted channel', async () => {
  const w = await world();
  const { owner, ws, res, ids, runOf, http, t } = w;
  const folder = await owner.mutation(api.folders.create, { projectId: res, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [ids.lead, ids.scout] });
  const channelId = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: folder, name: 'private' });
  const issue = await owner.mutation(api.issues.create, { projectId: res, title: 'Open issue' });
  const parent = await owner.action(api.runs.start, { agentId: ids.lead, prompt: 'Work on it', issueId: issue.id });
  await t.run((ctx) => ctx.db.patch('runs', parent, { channelId }));
  const { token } = await w.claim(parent);
  const reply = await http(token, 'summon', { to: 'cursor@mac', prompt: 'Take over' });
  expect(reply).toMatchObject({ status: 200 });
  expect(await runOf(reply.result.run)).toMatchObject({ issueId: issue.id, channelId, parentRunId: parent });
});

test('a hand-off to another project still requires access to the original project', async () => {
  const w = await world();
  const { owner, sam, ws, res, ids, http, as } = w;
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Another project' });
  const source = await owner.mutation(api.issues.create, { projectId: res, title: 'Original work' });
  const destination = await owner.mutation(api.issues.create, { projectId: other, title: 'Follow-up work' });
  const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } as const;
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, perms: null });
  await owner.mutation(api.members.setAccess, { memberId: ids.sam, projectId: other, perms });
  const parent = await owner.action(api.runs.start, { agentId: ids.lead, prompt: 'Work on it', issueId: source.id });
  const { token } = await w.claim(parent);
  const handed = await http(token, 'summon', { to: 'cursor@mac', issue: destination.id, prompt: 'Take over' });
  expect(handed.status).toBe(200);
  const id = handed.result.run;
  expect(await w.runOf(id)).toMatchObject({ issueId: destination.id, parentRunId: parent });
  expect((await sam.query(api.runs.list, { workspaceId: ws })).some((r) => r.run._id === id)).toBe(false);
  await owner.mutation(api.members.setAccess, { memberId: ids.scout, perms: null });
  await owner.mutation(api.members.setAccess, { memberId: ids.scout, projectId: other, perms });
  const polled = await as('gemini@mac').call('runner_poll', { device: 'mac', agents: ['cursor@mac'], sealed: true, levels: true });
  expect(polled.runs.map((r: { id: string }) => r.id)).not.toContain(id);
  expect((await owner.query(api.runs.list, { workspaceId: ws })).find((r) => r.run._id === id)?.run.status).toBe('failed');
});

test('a lost claim stays held when its requesting agent leaves before the retry', async () => {
  const w = await world();
  const { owner, runner, runOf } = w;
  const sams = await samsDevice(w);
  await owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [w.ids.sam], dailyLimit: 5, overrides: [] } });
  const asked = await w.http(sams.key, 'summon', { to: 'cursor@mac', prompt: 'Review the log' }, 'codex@sam');
  const id = asked.result.run;
  const args = { id, device: 'mac', runner: 'r1', nonce: 'lost-claim', hold: true, levels: true };
  expect(await runner.call('run_claim', args)).toMatchObject({ won: true, release: expect.any(String) });
  const before = await runOf(id);
  await owner.mutation(api.members.remove, { memberId: sams.agentId });
  await expect(runner.call('run_claim', args)).rejects.toThrow('No such run');
  expect(await runOf(id)).toMatchObject({ status: 'running', unstarted: true, heldOn: w.keyId, tokenHash: before.tokenHash, releaseHash: before.releaseHash });
});

test('removing a device owner ends queued requests from agents that moved onto that device', async () => {
  const w = await world();
  const sams = await samsDevice(w);
  const named = await w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Delegate', hostId: w.ids.claude });
  await w.owner.mutation(api.members.setAccess, { memberId: named, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } });
  const delegated = await w.as('Delegate').call('summon', { to: 'cursor@mac', prompt: 'Review the log' });
  expect(await w.runOf(delegated.run)).toMatchObject({ requestedBy: named, requesterOwnerId: w.ids.rohit, status: 'queued' });
  await w.owner.mutation(api.agents.updateAgent, { memberId: named, hostId: sams.agentId });
  await w.owner.mutation(api.members.remove, { memberId: w.ids.sam });
  expect(await w.runOf(delegated.run)).toMatchObject({ status: 'failed', tail: askerLeft });
});

test('issue-less work with a missing starter is withheld from the watch and retired by poll', async () => {
  const w = await world();
  const { t, ids, as, runner, runOf } = w;
  const left = await as('codex@mac').call('summon', { to: 'claude-code@mac', prompt: 'Tidy up' });
  await t.run((ctx) => ctx.db.patch('members', ids.codex, { removed: true }));
  expect((await t.query(api.agentLive.runnerWatch, { token: w.key, agent: 'claude-code@mac', device: 'mac' })).queued).toEqual([]);
  expect((await runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac'], sealed: true, levels: true })).runs).toEqual([]);
  expect(await runOf(left.run)).toMatchObject({ status: 'failed', tail: askerLeft });
});
