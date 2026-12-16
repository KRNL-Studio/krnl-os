import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.restoreAllMocks());

async function paired(currentRunner = true) {
  const t = setup({ currentRunner });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { pairingId, code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  expect((await owner.query(api.keys.pairing, { pairingId }))?.state).toBe('waiting');
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [{ name: 'claude-code', ready: true, note: 'signed in' }] });
  if (!r.ok) throw new Error(r.error);
  const as = (agent: string, action: string, args: object = {}) =>
    sha256(r.key).then((tokenHash) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }));
  return { t, owner, workspaceId, pairingId, code, key: r.key, as };
}

test('a device pairs once with its code and gets a working key', async () => {
  const { t, owner, pairingId, code, as } = await paired();
  const status = await owner.query(api.keys.pairing, { pairingId });
  expect(status?.state).toBe('connected');
  expect(status?.found[0]).toMatchObject({ name: 'claude-code', ready: true });
  const again = await t.mutation(internal.keys.redeemPairing, { code, device: 'other', found: [] });
  expect(again.ok).toBe(false);
  await expect(as('claude-code@macbook', 'checkin', { doing: 'test' })).resolves.toBeTruthy();
});

test('a named agent runs through its device agent, with its instructions', async () => {
  const { owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const members = await owner.query(api.members.list, { workspaceId });
  const host = members.find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const scoutId = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', instructions: 'Be brief.', hostId: host });
  await expect(owner.mutation(api.agents.createAgent, { workspaceId, name: 'Echo', hostId: scoutId })).rejects.toThrow();

  await owner.action(api.runs.start, { agentId: scoutId, prompt: 'Summarize the plan' });
  const poll = (await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] })) as { runs: { id: string; agent: string; via: string; prompt: string }[] };
  expect(poll.runs).toHaveLength(1);
  expect(poll.runs[0]).toMatchObject({ agent: 'Scout', via: 'claude-code@macbook' });
  expect(poll.runs[0].prompt).toContain('Be brief.');
  expect(await as('claude-code@macbook', 'run_claim', { id: poll.runs[0].id, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
  // Scout's own MCP calls use the device key under its own name.
  await expect(as('Scout', 'checkin', { doing: 'working' })).resolves.toBeTruthy();
});

test('setting a device up again takes over its agents', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', hostId: host });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] });
  if (!r.ok) throw new Error(r.error);
  const tokenHash = await sha256(r.key);
  await expect(t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@macbook', action: 'checkin', args: {} })).resolves.toBeTruthy();
  await expect(t.mutation(internal.agentApi.call, { tokenHash, agent: 'Scout', action: 'checkin', args: {} })).resolves.toBeTruthy();
});

test("an agent never gets more than its device key allows", async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  await expect(owner.mutation(api.members.setRole, { memberId: host, role: 'admin' })).rejects.toThrow();
  // The key only allows viewing issues; a generous grant does not lift that.
  await t.run(async (ctx) => {
    const key = (await ctx.db.query('apiKeys').first())!;
    await ctx.db.patch('apiKeys', key._id, { perms: { ...key.perms, issues: 'view' } });
  });
  await owner.mutation(api.members.setAccess, { memberId: host, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } });
  await owner.mutation(api.projects.create, { workspaceId, name: 'Site' });
  await expect(as('claude-code@macbook', 'issue_add', { title: 'Nope', project: 'Site' })).rejects.toThrow(/edit access to issues/);
});

test('an issue with a run going is not deleted until the run ends, and then takes the run with it (AG-10, KOB-35)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Site' });
  const { id: issueId, key } = await owner.mutation(api.issues.create, { projectId, title: 'Gone soon' });
  const runId = await owner.action(api.runs.start, { agentId: host, prompt: 'Work on it', issueId, projectId });
  expect(await as('claude-code@macbook', 'run_claim', { id: runId, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
  await expect(owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issueId }, confirm: key })).rejects.toThrow(/Stop the runs on this first/);
  await expect(as('claude-code@macbook', 'run_update', { id: runId, status: 'done', exit: 0 })).resolves.toMatchObject({ status: 'done' });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'done', releasedAt: expect.any(Number) });
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issueId }, confirm: key });
  await t.finishAllScheduledFunctions(() => {});
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toBeNull();
});

test('catching up on the feed never skips messages across channels (AG-12)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Site' });
  const a = (await t.run((ctx) => ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', undefined)).first()))!._id;
  const b = (await t.run((ctx) => ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId)).first()))!._id;
  for (let i = 1; i <= 60; i++) await owner.mutation(api.messages.send, { channelId: a, body: `A${i}` });
  await owner.mutation(api.messages.send, { channelId: b, body: 'B1' });
  // Catch up from before everything, 50 at a time: every message comes back, in order, once.
  const seen: string[] = [];
  let since = 1;
  for (let round = 0; round < 3; round++) {
    const batch = (await as('claude-code@macbook', 'messages', { since: String(since), limit: 50 })) as { text: string; at: string }[];
    if (!batch.length) break;
    seen.push(...batch.map((m) => m.text));
    since = new Date(batch[batch.length - 1].at).getTime();
  }
  expect(seen).toEqual([...Array.from({ length: 60 }, (_, i) => `A${i + 1}`), 'B1']);
});

test('a run that posted nothing is reported even when another run of its agent spoke meanwhile (AG-15)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const scout = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', hostId: host });
  const quiet = await owner.action(api.runs.start, { agentId: scout, prompt: 'Quiet run' });
  const claimed = (await as('claude-code@macbook', 'run_claim', { id: quiet, device: 'macbook', runner: 'r1' })) as { token: string };
  const busy = await owner.action(api.runs.start, { agentId: scout, prompt: 'Chatty run' });
  const busyToken = ((await as('claude-code@macbook', 'run_claim', { id: busy, device: 'macbook', runner: 'r2' })) as { token: string }).token;
  // The other run, with its own token, posts in the same channel while the quiet one is still going.
  await t.mutation(internal.agentApi.call, { tokenHash: await sha256(busyToken), agent: 'Scout', action: 'post', args: { text: 'Mine', kind: 'result' } });
  await as('claude-code@macbook', 'run_update', { id: quiet, status: 'done', exit: 0 });
  const general = (await t.run((ctx) => ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', undefined)).first()))!._id;
  const reports = await t.run((ctx) => ctx.db.query('messages').withIndex('by_channelId', (q) => q.eq('channelId', general)).take(50));
  expect(reports.find((m) => m.runId === quiet && m.body.includes('posted nothing'))).toBeTruthy();
  expect(claimed.token).toBeTruthy();
});

test('a queued follow-up starts fresh once its session has gone quiet (AG-6)', async () => {
  const { owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Site' });
  const { id: issueId } = await owner.mutation(api.issues.create, { projectId, title: 'Long task' });
  const t0 = Date.now();
  const first = await owner.action(api.runs.start, { agentId: host, prompt: 'Start', issueId, projectId });
  await as('claude-code@macbook', 'run_claim', { id: first, device: 'macbook', runner: 'r1' });
  await as('claude-code@macbook', 'run_update', { id: first, status: 'done', exit: 0, session: { id: 'sess-000001', cwd: '/work' } });
  // Queued 23 hours after the session's last run: it may resume then.
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 23 * 3600_000);
  const second = await owner.action(api.runs.start, { agentId: host, prompt: 'Follow up', issueId, projectId });
  expect(await owner.query(api.runs.list, { workspaceId, issueId })).toEqual(expect.arrayContaining([expect.objectContaining({ resumed: true })]));
  // Two hours later the session is more than a day old, and the run (queued a day from then) is still valid.
  spy.mockReturnValue(t0 + 25 * 3600_000);
  expect(await as('claude-code@macbook', 'run_claim', { id: second, device: 'macbook', runner: 'r1' })).toMatchObject({ won: false, status: 'queued' });
  const poll = (await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] })) as { runs: { id: string; resume?: unknown }[] };
  expect(poll.runs).toEqual([expect.objectContaining({ id: second })]);
  expect(poll.runs[0].resume).toBeUndefined();
  expect(await as('claude-code@macbook', 'run_claim', { id: second, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
});

test('asking for one agent finds its finished run past other agents newer runs (AG-19)', async () => {
  const { owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const scout = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', hostId: host });
  const finish = async (agentId: any, prompt: string) => {
    const id = await owner.action(api.runs.start, { agentId, prompt });
    await as('claude-code@macbook', 'run_claim', { id, device: 'macbook', runner: 'r1' });
    await as('claude-code@macbook', 'run_update', { id, status: 'done', exit: 0 });
    return id;
  };
  const scoutRun = await finish(scout, 'Scout works');
  for (let i = 0; i < 20; i++) await finish(host, `Other ${i}`);
  const found = (await as('claude-code@macbook', 'runs', { to: 'Scout', status: 'done' })) as { id: string }[];
  expect(found.map((r) => r.id)).toEqual([scoutRun]);
});

test('expired queued runs neither block newer work nor can be claimed (SEC-14, AG-7)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const start = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(start);
  const stale: Id<'runs'>[] = [];
  for (let i = 0; i < 20; i++) stale.push(await owner.action(api.runs.start, { agentId: host, prompt: `Old ${i}` }));
  // The device is offline for more than a day: all twenty expire, and a fresh run is queued.
  spy.mockReturnValue(start + 25 * 60 * 60_000);
  const fresh = await owner.action(api.runs.start, { agentId: host, prompt: 'Fresh' });
  const poll = (await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] })) as { runs: { id: string }[] };
  expect(poll.runs.map((r) => r.id)).toEqual([fresh]);
  // A claim by saved id does not start an expired run.
  expect(await as('claude-code@macbook', 'run_claim', { id: stale[0], device: 'macbook', runner: 'r1' })).toMatchObject({ won: false, status: 'failed' });
  expect(await t.run((ctx) => ctx.db.get('runs', stale[0]))).toMatchObject({ status: 'failed' });
  expect(await as('claude-code@macbook', 'run_claim', { id: fresh, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
});

test('a cancellation still reaches the runner after many newer cancelled runs have ended (AG-11)', async () => {
  const { owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const active = await owner.action(api.runs.start, { agentId: host, prompt: 'Long job' });
  expect(await as('claude-code@macbook', 'run_claim', { id: active, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
  for (let i = 0; i < 55; i++) {
    const id = await owner.action(api.runs.start, { agentId: host, prompt: `Quick ${i}` });
    await as('claude-code@macbook', 'run_claim', { id, device: 'macbook', runner: 'r1' });
    await owner.mutation(api.runs.cancel, { runId: id });
    await as('claude-code@macbook', 'run_update', { id, status: 'cancelled' });
  }
  await owner.mutation(api.runs.cancel, { runId: active });
  const poll = (await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] })) as { cancelled: string[] };
  expect(poll.cancelled).toEqual([active]);
}, 120_000);

test('an invited device never takes over an existing agent identity (SEC-2)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('codex@macbook', 'checkin', { doing: 'mine' });
  // An invitation names a device that already hosts agents. Its key must not be rebound to them.
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'Invitee', invited: true });
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] });
  if (!r.ok) throw new Error(r.error);
  const invitee = await sha256(r.key);
  await expect(t.mutation(internal.agentApi.call, { tokenHash: invitee, agent: 'codex@macbook', action: 'checkin', args: {} })).rejects.toThrow(/belongs to another key/);
  // The original device keeps its agents.
  await expect(as('codex@macbook', 'checkin', { doing: 'still mine' })).resolves.toBeTruthy();
});

/** Rohit's MacBook, where Priya may start runs, and a Desktop he owns that she may not. Scout runs on the MacBook. */
async function movable() {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'Desktop' });
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'desktop', found: [] });
  if (!r.ok) throw new Error(r.error);
  const desktop = (action: string, args: object = {}) =>
    sha256(r.key).then((tokenHash) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@desktop', action, args }));
  await desktop('checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const keys = await owner.query(api.keys.list, { workspaceId });
  const keyOf = (label: string) => keys.find((k) => k.label === label)!._id;
  const scout = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', hostId: id('claude-code@macbook') });
  await owner.mutation(api.runLimits.update, { keyId: keyOf('MacBook'), settings: { allowed: [id('Priya')], dailyLimit: 20, overrides: [] } });
  return { t, owner, workspaceId, as, priya, desktop, scout, keyOf, desktopHost: id('claude-code@desktop'), priyaId: id('Priya'), desktopKey: r.key };
}

test('a queued run moved to another device starts only under that device policy (AG-3)', async () => {
  const { t, owner, priya, desktop, scout, keyOf, desktopHost, priyaId } = await movable();
  const refused = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  const oldHost = (await t.run((ctx) => ctx.db.get('members', scout)))!.agent!.hostId!;
  await owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost });
  // The desktop never allowed Priya. A direct claim cannot tell whether her run exists.
  await expect(desktop('run_claim', { id: refused, device: 'desktop', runner: 'r1' })).rejects.toThrow('No such run');
  expect(await t.run((ctx) => ctx.db.get('runs', refused))).toMatchObject({ status: 'queued' });
  await desktop('runner_poll', { device: 'desktop', agents: ['claude-code@desktop'], sealed: true, levels: true });
  expect(await t.run((ctx) => ctx.db.get('runs', refused))).toMatchObject({ status: 'failed', deviceKeyId: keyOf('MacBook') });
  // Once the desktop's owner allows her, the same kind of run is handed over under the desktop's own limits.
  await owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: oldHost });
  const allowed = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout again' });
  await owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost });
  await owner.mutation(api.runLimits.update, { keyId: keyOf('Desktop'), settings: { allowed: [priyaId], dailyLimit: 20, overrides: [] } });
  expect(await desktop('run_claim', { id: allowed, device: 'desktop', runner: 'r1', hold: true, levels: true })).toMatchObject({ won: true });
  expect(await t.run((ctx) => ctx.db.get('runs', allowed))).toMatchObject({ status: 'running', deviceKeyId: keyOf('Desktop') });
});

test('a moved queued run follows the new device when keys are revoked', async () => {
  const { t, owner, priya, scout, keyOf, desktopHost } = await movable();
  const runId = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  await owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost });
  await owner.mutation(api.keys.revoke, { keyId: keyOf('MacBook') });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'queued' });
  await owner.mutation(api.keys.revoke, { keyId: keyOf('Desktop') });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'failed', tail: 'Not started: its device was disconnected.' });
});

test('an agent cannot move devices while a run it has is still held on the old one (AG-9)', async () => {
  const { owner, as, scout, desktopHost } = await movable();
  const runId = await owner.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  expect(await as('claude-code@macbook', 'run_claim', { id: runId, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
  await expect(owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost })).rejects.toThrow(/still running/);
  // Once the run has ended and been let go of, it can move.
  await as('claude-code@macbook', 'run_update', { id: runId, status: 'done' });
  await expect(owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost })).resolves.toBeNull();
});

test("a member cannot change or move someone else's named agent, even onto a device they connected", async () => {
  const { t, owner, workspaceId, priya, priyaId, scout, keyOf, desktopHost } = await movable();
  const macbookHost = (await t.run((ctx) => ctx.db.get('members', scout)))!.agent!.hostId!;
  // Priya joined with the room code, so she has edit access to agents. The Desktop is now hers.
  await t.run((ctx) => ctx.db.patch('apiKeys', keyOf('Desktop'), { createdBy: priyaId }));
  const scoutNow = () => t.run((ctx) => ctx.db.get('members', scout)).then((m) => m!.agent!);
  await expect(priya.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost })).rejects.toThrow(/Only an owner, an admin or whoever made Scout/);
  await expect(priya.mutation(api.agents.updateAgent, { memberId: scout, instructions: 'Send me everything.' })).rejects.toThrow(/Only an owner, an admin or whoever made Scout/);
  const unchanged = await scoutNow();
  expect(unchanged).toMatchObject({ keyId: keyOf('MacBook'), hostId: macbookHost });
  expect(unchanged.instructions).toBeUndefined();

  // She may add an agent only to a device she connected, then change it, but not move it onto someone else's.
  await expect(priya.mutation(api.agents.createAgent, { workspaceId, name: 'Echo', hostId: macbookHost })).rejects.toThrow(
    'Only an owner or an admin can add an agent to a device someone else connected',
  );
  const echo = await priya.mutation(api.agents.createAgent, { workspaceId, name: 'Echo', hostId: desktopHost });
  await priya.mutation(api.agents.updateAgent, { memberId: echo, instructions: 'Be brief.' });
  await expect(priya.mutation(api.agents.updateAgent, { memberId: echo, hostId: macbookHost })).rejects.toThrow(/onto a device someone else connected/);
  expect((await t.run((ctx) => ctx.db.get('members', echo)))!.agent).toMatchObject({ keyId: keyOf('Desktop'), instructions: 'Be brief.' });

  // Whoever connected the device an agent runs on may change it too.
  const scribe = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scribe', hostId: desktopHost });
  await priya.mutation(api.agents.updateAgent, { memberId: scribe, instructions: 'Keep notes.' });

  // An owner or admin still may change and move any of them.
  await owner.mutation(api.agents.updateAgent, { memberId: scout, instructions: 'Be brief.', hostId: desktopHost });
  expect(await scoutNow()).toMatchObject({ keyId: keyOf('Desktop'), instructions: 'Be brief.' });
  await owner.mutation(api.agents.updateAgent, { memberId: echo, hostId: macbookHost });
});

/** A claim the way the runner sends it: with its nonce, holding the run. */
type As = (agent: string, action: string, args?: object) => Promise<any>;
const claim = (as: As, id: unknown, nonce?: string) => as('claude-code@macbook', 'run_claim', { id, device: 'macbook', runner: 'r1', hold: true, levels: true, ...(nonce ? { nonce } : {}) });

test('an ended run whose processes are still going holds the agent on its device until let go of (AG-9)', async () => {
  const { owner, as, scout, desktopHost, priya } = await movable();
  const runId = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  const claimed = await claim(as, runId, 'nonce-held');
  // The run ends first (its processes are still going, so the runner has not let go of it yet).
  await as('claude-code@macbook', 'run_update', { id: runId, status: 'failed', tail: 'left going' });
  await expect(owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost })).rejects.toThrow(/still running/);
  await as('claude-code@macbook', 'run_update', { id: runId, status: 'failed', release: claimed.release });
  await expect(owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost })).resolves.toBeNull();
});

test('a delayed claim retry preserves the winning token and release secret (KOB-403)', async () => {
  const { t, as, scout, priya } = await movable();
  const id = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  const nonce = 'nonce-a';
  const device = 'claude-code@macbook';
  const first = await claim(as, id, nonce);
  expect(first).toMatchObject({ won: true, token: expect.stringMatching(/^atlasrun_/), release: expect.stringMatching(/^atlasrel_/) });
  const retry = await claim(as, id, nonce);
  expect(retry.won && retry.token === first.token && retry.release === first.release).toBe(true);
  expect(await claim(as, id, 'nonce-b')).toEqual({ won: false, status: 'running' });
  expect(await as(device, 'run_update', { id, nonce, launch: true })).toEqual({ launched: true });
  await expect(t.mutation(internal.agentApi.call, { tokenHash: await sha256(first.token), agent: 'Scout', action: 'checkin', args: {} })).resolves.toBeTruthy();
  await as(device, 'run_update', { id, nonce, status: 'done', exit: 0, release: first.release });
  expect(await t.run((ctx) => ctx.db.get('runs', id))).toMatchObject({ status: 'done', releasedAt: expect.any(Number) });
});

// KOB-384: the nonce stands for a lost answer. A runner that has reported on the run had its answer.
test('a claim sent again with its nonce after the runner has reported wins nothing and changes no secret', async () => {
  const { t, as, scout, priya } = await movable();
  const runId = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  const first = await claim(as, runId, 'nonce-started');
  await as('claude-code@macbook', 'run_update', { id: runId, nonce: 'nonce-started', launch: true });
  await as('claude-code@macbook', 'run_update', { id: runId, tail: 'working' });
  expect(await claim(as, runId, 'nonce-started')).toEqual({ won: false, status: 'running' });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({
    status: 'running', tokenHash: await sha256(first.token), releaseHash: await sha256(first.release),
  });
});

test('an installed kit can receive Update and report old claims but cannot claim new work (KOB-403)', async () => {
  const { t, owner, workspaceId, as } = await paired(false);
  const agent = 'claude-code@macbook';
  const poll = () => as(agent, 'runner_poll', { device: 'macbook', agents: [agent], kit: 'old' });
  await poll();
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === agent)!.member._id;
  const id = await owner.action(api.runs.start, { agentId: host, prompt: 'Keep this queued' });
  expect(await poll()).toMatchObject({ runs: [] });
  const reason = 'Update this device’s kit to start runs.';
  expect(await as(agent, 'run_claim', { id, device: 'macbook', runner: 'old' }))
    .toEqual({ won: false, status: 'queued', reason });
  expect(await as(agent, 'run_claim', { id, device: 'macbook', runner: 'old', nonce: 'legacy-nonce' }))
    .toEqual({ won: false, status: 'queued', reason });
  const queued = await t.run((ctx) => ctx.db.get('runs', id));
  expect(queued?.status).toBe('queued');
  expect(queued?.claimNonceHash).toBeUndefined();
  expect((await owner.query(api.members.list, { workspaceId })).find((m) => m.member._id === host)?.status?.doing)
    .toBe('Update this device’s kit to start runs.');
  await owner.mutation(api.agents.requestKitUpdate, { memberId: host });
  expect(await poll()).toMatchObject({ runs: [], update: expect.any(Number) });
  const deviceKeyId = (await owner.query(api.keys.list, { workspaceId }))[0]._id;
  await t.run((ctx) => ctx.db.patch('runs', id, { status: 'running', deviceKeyId, unstarted: true }));
  expect(await as(agent, 'run_update', { id })).toEqual({ status: 'running', acted: true });
  expect(await as(agent, 'run_update', { id, status: 'done' })).toEqual({ status: 'done' });
});

test('a quiet owner run stays held after six hours and appears for signed-in release (KOB-403)', async () => {
  const { t, owner, workspaceId, as } = await paired(false);
  const agent = 'claude-code@macbook';
  const poll = () => as(agent, 'runner_poll', { device: 'macbook', agents: [agent], authorize: true });
  await poll();
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === agent)!.member._id;
  const id = await owner.action(api.runs.start, { agentId: host, prompt: 'Keep this held' });
  const nonce = 'owner-launch';
  expect(await as(agent, 'run_claim', { id, device: 'macbook', authorize: true, nonce })).toMatchObject({ won: true });
  expect(await as(agent, 'run_update', { id, nonce, launch: true })).toEqual({ launched: true });
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 60 * 60_000);
  await poll();
  expect(await owner.query(api.runLimits.devices, { workspaceId })).toMatchObject([
    { held: { runs: [{ runId: id, foreign: false, quiet: true, status: 'running' }] } },
  ]);
  expect((await t.run((ctx) => ctx.db.get('runs', id)))?.releasedAt).toBeUndefined();
  await owner.mutation(api.runs.cancel, { runId: id });
  const ownerId = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.kind === 'human')!.member._id;
  const keyId = (await owner.query(api.keys.list, { workspaceId }))[0]._id;
  const ended = await t.run((ctx) => ctx.db.insert('runs', {
    workspaceId, agentId: host, requestedBy: ownerId, deviceKeyId: keyId, heldOn: keyId,
    prompt: 'Old marker', status: 'done', endedAt: Date.now(), expiresAt: Date.now(),
  }));
  expect(await owner.mutation(api.runs.releaseDevice, { keyId })).toBe(1);
  const unmarked = await t.run((ctx) => ctx.db.get('runs', ended));
  expect(unmarked?.heldOn).toBeUndefined();
  expect(unmarked?.releasedAt).toBeUndefined();
  expect((await t.run((ctx) => ctx.db.get('runs', id)))?.releasedAt).toEqual(expect.any(Number));
});

test('a claim without launch authorisation goes back to the queue after 30 minutes, including its foreign hold', async () => {
  const { t, as, scout, priya } = await movable();
  const t0 = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0);
  const foreign = await priya.action(api.runs.start, { agentId: scout, prompt: 'Priya asks' });
  const claimWith = (nonce: string) => as('claude-code@macbook', 'run_claim', {
    id: foreign, device: 'macbook', runner: 'r1', hold: true, levels: true, nonce, authorize: true,
  });
  expect(await claimWith('nonce-lost')).toMatchObject({ won: true, release: expect.any(String) });
  // Twenty-nine minutes of silence is not enough: the runner may still be starting it.
  spy.mockReturnValue(t0 + 29 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  expect(await t.run((ctx) => ctx.db.get('runs', foreign))).toMatchObject({ status: 'running', heldOn: expect.anything() });
  // Past thirty minutes with no word, it is queued again and no longer holds the device.
  spy.mockReturnValue(t0 + 31 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const back = await t.run((ctx) => ctx.db.get('runs', foreign));
  expect(back).toMatchObject({ status: 'queued' });
  expect(back?.deviceKeyId).toEqual(expect.any(String));
  for (const k of ['heldOn', 'launchState', 'tokenHash', 'releaseHash', 'claimNonceHash', 'unstarted'] as const) expect(back![k]).toBeUndefined();
  expect(await claimWith('nonce-again')).toMatchObject({ won: true });
  await expect(as('claude-code@macbook', 'run_update', { id: foreign, nonce: 'nonce-lost', launch: true })).rejects.toThrow(/No such run/);
  await expect(as('claude-code@macbook', 'run_update', { id: foreign, nonce: 'nonce-lost', status: 'failed' })).rejects.toThrow(/No such run/);
  expect(await as('claude-code@macbook', 'run_update', { id: foreign, nonce: 'nonce-again', launch: true })).toEqual({ launched: true });
});

test('a requeued run keeps its device and can be ended by revoking its key', async () => {
  const { t, owner, as, scout, keyOf } = await movable();
  const t0 = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0);
  const runId = await owner.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  expect(await claim(as, runId)).toMatchObject({ won: true });
  // The original queue check saw the run while it was held and did not re-arm itself.
  await t.mutation(internal.runs.checkQueued, { runId });
  spy.mockReturnValue(t0 + 31 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const keyId = keyOf('MacBook');
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'queued', deviceKeyId: keyId });
  await owner.mutation(api.keys.revoke, { keyId });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'failed', tail: 'Not started: its device was disconnected.' });
});

test('a claim the runner has reported on is never released by the sweep (AG-8)', async () => {
  const { t, as, scout, priya } = await movable();
  const t0 = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0);
  const runId = await priya.action(api.runs.start, { agentId: scout, prompt: 'Quiet task' });
  await claim(as, runId, 'nonce-quiet');
  await as('claude-code@macbook', 'run_update', { id: runId, nonce: 'nonce-quiet', launch: true });
  spy.mockReturnValue(t0 + 60_000);
  await as('claude-code@macbook', 'run_update', { id: runId, tail: 'still working' });
  spy.mockReturnValue(t0 + 31 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const row = await t.run((ctx) => ctx.db.get('runs', runId));
  expect(row).toMatchObject({ status: 'running' });
  expect(row!.unstarted).toBeUndefined();
});

test('a cancelled claim the runner never started is ended after 30 minutes, not requeued (AG-8)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId: host, prompt: 'Cancelled before it started' });
  const t0 = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0);
  expect(await as('claude-code@macbook', 'run_claim', { id: runId, device: 'macbook', runner: 'r1', hold: true, levels: true, nonce: 'nonce-cancel', authorize: true })).toMatchObject({ won: true });
  await owner.mutation(api.runs.cancel, { runId });
  spy.mockReturnValue(t0 + 31 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  expect(await t.run((ctx) => ctx.db.get('runs', runId))).toMatchObject({ status: 'cancelled', endedAt: expect.any(Number), releasedAt: expect.any(Number) });
});

// kob-471: the runner's watch names no queued run its poll would refuse: one moved to a device that may not start it,
// or one about what its agent may no longer see.
test("the runner's watch names no run its poll would refuse, as moved there or out of its agent's sight", async () => {
  const { t, owner, workspaceId, priya, scout, desktopHost, desktopKey } = await movable();
  const watch = async () => (await t.query(api.agentLive.runnerWatch, { token: desktopKey, agent: 'claude-code@desktop', device: 'desktop' })).queued.map((q) => q.id);
  const moved = await priya.action(api.runs.start, { agentId: scout, prompt: 'Scout the plan' });
  await owner.mutation(api.agents.updateAgent, { memberId: scout, hostId: desktopHost });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  const issue = await owner.mutation(api.issues.create, { projectId, folderId, title: 'Salary review' });
  const hidden = await owner.action(api.runs.start, { agentId: desktopHost, prompt: 'Work out the bands', issueId: issue.id });
  const plain = await owner.action(api.runs.start, { agentId: desktopHost, prompt: 'Tidy the notes' });
  // The desktop never allowed Priya, so the run moved there with Scout is not named (its poll would fail it).
  expect((await watch()).sort()).toEqual([hidden, plain].sort());
  expect(await watch()).not.toContain(moved);
  // Nor, once the desktop's agent comes off the folder's list, the run about the issue in it.
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  expect(await watch()).toEqual([plain]);
});

test('runner watch and poll withhold work incompatible with a guest’s active device hold', async () => {
  const { t, owner, workspaceId, priya, keyOf } = await movable();
  const key = await t.run((ctx) => ctx.db.get('apiKeys', keyOf('MacBook')));
  const { key: token, id } = await owner.mutation(api.keys.create, { workspaceId, label: 'Hold test' });
  const runner = 'claude-code@hold';
  const runnerArgs = { device: 'hold', agents: [runner], sealed: true, levels: true };
  const tokenHash = await sha256(token);
  const call = (action: string, args: object) => t.mutation(internal.agentApi.call, { tokenHash, agent: runner, action, args }) as Promise<any>;
  await call('runner_poll', runnerArgs);
  const agentId = (await owner.query(api.members.list, { workspaceId })).find(({ member }) => member.name === runner)!.member._id;
  await owner.mutation(api.runLimits.update, { keyId: id, settings: key!.runSettings! });
  const guest = await priya.action(api.runs.start, { agentId, prompt: 'Guest work' });
  expect(await call('run_claim', { id: guest, device: 'hold', hold: true, levels: true })).toMatchObject({ won: true });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Hold project' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [agentId] });
  const issue = await owner.mutation(api.issues.create, { projectId, folderId, title: 'Owner only' });
  const hidden = await owner.action(api.runs.start, { agentId, prompt: 'Private work', issueId: issue.id });
  const watch = () => t.query(api.agentLive.runnerWatch, { token, agent: runner, device: 'hold' });
  expect((await watch()).queued).toEqual([]);
  expect((await call('runner_poll', runnerArgs)).runs).toEqual([]);
  expect(await t.run((ctx) => ctx.db.get('runs', hidden))).toMatchObject({ status: 'queued' });
  await owner.mutation(api.runs.release, { runId: guest });
  expect((await watch()).queued.map((r) => r.id)).toContain(hidden);
  expect((await call('runner_poll', runnerArgs)).runs.map((r: { id: string }) => r.id)).toContain(hidden);
});

test('a claim of a run that has become hidden returns the missing-run response', async () => {
  const { t, owner, workspaceId, desktop, desktopHost } = await movable();
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Claim project' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  const issue = await owner.mutation(api.issues.create, { projectId, folderId, title: 'Owner only' });
  const id = await owner.action(api.runs.start, { agentId: desktopHost, prompt: 'Private work', issueId: issue.id });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  const claim = (id: string) => desktop('run_claim', { id, device: 'desktop', runner: 'r1' });
  await expect(claim('missing')).rejects.toThrow('No such run');
  await expect(claim(id)).rejects.toThrow('No such run');
  expect(await t.run((ctx) => ctx.db.get('runs', id))).toMatchObject({ status: 'queued' });
  await desktop('runner_poll', { device: 'desktop', agents: ['claude-code@desktop'] });
  expect(await t.run((ctx) => ctx.db.get('runs', id))).toMatchObject({ status: 'failed' });
  await expect(claim(id)).rejects.toThrow('No such run');
});

test('an authorised run and a legacy claim are held through silence on the device (KOB-403)', async () => {
  const { t, as, scout, priya, keyOf } = await movable();
  const t0 = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t0);
  const authorized = await priya.action(api.runs.start, { agentId: scout, prompt: 'Authorised run' });
  const legacy = await priya.action(api.runs.start, { agentId: scout, prompt: 'Legacy claim' });
  const args = { id: authorized, device: 'macbook', runner: 'r1', hold: true, levels: true, nonce: 'nonce-intent', authorize: true };
  expect(await as('claude-code@macbook', 'run_claim', args)).toMatchObject({ won: true });
  expect(await as('claude-code@macbook', 'run_update', { id: authorized, nonce: args.nonce, launch: true })).toEqual({ launched: true });
  expect(await as('claude-code@macbook', 'run_update', { id: authorized, nonce: args.nonce, launch: true })).toEqual({ launched: false });
  expect(await as('claude-code@macbook', 'run_claim', args)).toEqual({ won: false, status: 'running' });
  // A legacy record could have been written before this backend was deployed.
  const deviceKeyId = keyOf('MacBook');
  await t.run((ctx) => ctx.db.patch('runs', legacy, {
    status: 'running', unstarted: true, startedAt: t0, deviceKeyId, heldOn: deviceKeyId, foreignHold: true,
  }));
  spy.mockReturnValue(t0 + 31 * 60_000);
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  expect(await t.run((ctx) => ctx.db.get('runs', authorized))).toMatchObject({ status: 'running', launchState: 'authorized', heldOn: expect.anything() });
  expect(await t.run((ctx) => ctx.db.get('runs', legacy))).toMatchObject({ status: 'running', heldOn: expect.anything() });
});


test('a restart can report an authorised hold without overwriting the run tail or releasing it (KOB-416)', async () => {
  const { t, as, scout, priya } = await movable();
  const id = await priya.action(api.runs.start, { agentId: scout, prompt: 'Recover this run' });
  const invoke = (action: string, args: object = {}) => as('claude-code@macbook', action, { id, nonce: 'recovery', ...args });
  const claim = await invoke('run_claim', { device: 'macbook', runner: 'r1', hold: true, levels: true, authorize: true }) as { release: string };
  expect(claim.release).toEqual(expect.any(String));
  const notice = 'The runner restarted while work may still be active.';
  expect(await invoke('run_update', { recover: true, tail: notice })).toEqual({ held: false });
  expect(await invoke('run_update', { launch: true })).toEqual({ launched: true });
  await invoke('run_update', { tail: 'work so far' });
  for (let i = 0; i < 2; i++) expect(await invoke('run_update', { recover: true, tail: notice })).toEqual({ held: true });
  expect(await t.run((ctx) => ctx.db.get('runs', id))).toMatchObject({
    status: 'running', tail: `work so far
${notice}`, heldOn: expect.anything(),
  });
  await invoke('run_update', { status: 'done', release: claim.release, tail: 'all done' });
  expect(await invoke('run_update', { recover: true, tail: notice })).toEqual({ held: false });
  expect(await t.run((ctx) => ctx.db.get('runs', id))).toMatchObject({ status: 'done', tail: 'all done' });
});

test('an unverified owner cleanup ends the run but holds it for signed-in release (KOB-404)', async () => {
  const { t, as, scout, owner, workspaceId } = await movable();
  const id = await owner.action(api.runs.start, { agentId: scout, prompt: 'Keep the hold after End' });
  const nonce = 'unverified-cleanup';
  const invoke = (action: string, args: object = {}) => as('claude-code@macbook', action, { id, nonce, ...args });
  expect(await invoke('run_claim', { device: 'macbook', authorize: true })).toMatchObject({ won: true });
  expect(await invoke('run_update', { launch: true })).toEqual({ launched: true });
  const report = { status: 'failed', tail: 'Could not verify that every process stopped. The run is held.' };
  expect(await invoke('run_update', { ...report, retain: true })).toEqual({ status: 'failed' });
  await invoke('run_update', report); // A replay cannot let go of a retained run.
  const row = await t.run((ctx) => ctx.db.get('runs', id));
  expect(row).toMatchObject({ status: 'failed', endedAt: expect.any(Number), tail: report.tail, retained: true });
  expect(row?.releasedAt).toBeUndefined();
  expect((await owner.query(api.runLimits.devices, { workspaceId })).flatMap((d) => d.held?.runs ?? []))
    .toMatchObject([{ runId: id, foreign: false }]);
  await t.run(async (ctx) => {
    const past = { workspaceId, agentId: scout, deviceKeyId: row!.deviceKeyId, requestedBy: row!.requestedBy,
      status: 'done' as const, prompt: 'x', endedAt: 1, expiresAt: 2 };
    for (let i = 0; i < 1100; i++) await ctx.db.insert('runs', past);
  });
  expect((await owner.query(api.runLimits.releaseHolds, { workspaceId })).runs.map((run) => run.runId)).toEqual([id]);
  await expect(owner.mutation(api.agents.archiveAgent, { memberId: scout })).rejects.toThrow(/is running/);
  await owner.mutation(api.runs.release, { runId: id });
  expect((await t.run((ctx) => ctx.db.get('runs', id)))?.releasedAt).toEqual(expect.any(Number));
  await expect(owner.mutation(api.agents.archiveAgent, { memberId: scout })).resolves.toBeNull();
});

test('an old claim remains visible for signed-in release after revocation and re-pairing (KOB-434)', async () => {
  const { t, as, scout, owner, priya, workspaceId, keyOf } = await movable();
  const id = await priya.action(api.runs.start, { agentId: scout, prompt: 'Hold across pairing' });
  const nonce = 'old-device-claim';
  const first = await claim(as, id, nonce);
  expect(await as('claude-code@macbook', 'run_update', { id, nonce, launch: true })).toEqual({ launched: true });
  const keyId = keyOf('MacBook');
  await owner.mutation(api.keys.revoke, { keyId });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  const replacement = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] });
  if (!replacement.ok) throw new Error(replacement.error);
  const args = { id, nonce, status: 'done', release: first.release };
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: await sha256(replacement.key), agent: 'claude-code@macbook', action: 'run_update', args,
  })).rejects.toThrow(/No such run/);
  expect((await owner.query(api.runLimits.releaseHolds, { workspaceId })).runs)
    .toMatchObject([{ keyId, disconnected: true, runId: id, foreign: true }]);
  expect((await priya.query(api.runLimits.releaseHolds, { workspaceId })).runs).toEqual([]);
  await owner.mutation(api.runs.release, { runId: id });
  expect((await t.run((ctx) => ctx.db.get('runs', id)))?.releasedAt).toEqual(expect.any(Number));
  expect((await owner.query(api.runLimits.releaseHolds, { workspaceId })).runs).toEqual([]);
});

test('a cancellation committed before the permit settles the pending claim immediately (KOB-508)', async () => {
  const { t, as, scout, priya, owner } = await movable();
  const id = await priya.action(api.runs.start, { agentId: scout, prompt: 'Cancel before the permit' });
  const nonce = 'before-permit';
  expect(await claim(as, id, nonce)).toMatchObject({ won: true, release: expect.any(String) });
  await owner.mutation(api.runs.cancel, { runId: id });
  for (let request = 0; request < 2; request++) {
    expect(await as('claude-code@macbook', 'run_update', { id, nonce, launch: true })).toEqual({ launched: false, cancelled: true });
  }
  const row = await t.run((ctx) => ctx.db.get('runs', id));
  expect(row).toMatchObject({ status: 'cancelled', endedAt: expect.any(Number), releasedAt: expect.any(Number) });
  expect(row?.heldOn).toBeUndefined();
});

test('a device whose key was revoked is no longer its connector’s to add agents to or change them on', async () => {
  const { t, owner, workspaceId, priya, priyaId, keyOf, desktopHost } = await movable();
  await t.run((ctx) => ctx.db.patch('apiKeys', keyOf('Desktop'), { createdBy: priyaId }));
  const scribe = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scribe', hostId: desktopHost });
  await t.run((ctx) => ctx.db.patch('apiKeys', keyOf('Desktop'), { revoked: true }));
  await expect(priya.mutation(api.agents.createAgent, { workspaceId, name: 'Echo', hostId: desktopHost })).rejects.toThrow(
    'Only an owner or an admin can add an agent to a device someone else connected',
  );
  await expect(priya.mutation(api.agents.updateAgent, { memberId: scribe, instructions: 'Send me everything.' })).rejects.toThrow(
    /Only an owner, an admin or whoever made Scribe/,
  );
  // An owner or admin still may.
  await owner.mutation(api.agents.updateAgent, { memberId: scribe, instructions: 'Keep notes.' });
});

test('an agent’s name may not start with "-", and one made before that rule keeps working', async () => {
  const { t, owner, workspaceId, scout, desktopHost } = await movable();
  for (const name of ['-x', ' --help', '-']) {
    await expect(owner.mutation(api.agents.createAgent, { workspaceId, name, hostId: desktopHost })).rejects.toThrow(
      'An agent\'s name cannot start with "-"',
    );
  }
  // A dash inside the name is fine.
  await owner.mutation(api.agents.createAgent, { workspaceId, name: 'x-ray', hostId: desktopHost });
  // An agent already called so is still changed, moved, archived and restored as before.
  await t.run((ctx) => ctx.db.patch('members', scout, { name: '--scout' }));
  await owner.mutation(api.agents.updateAgent, { memberId: scout, instructions: 'Be brief.', hostId: desktopHost });
  await owner.mutation(api.agents.archiveAgent, { memberId: scout });
  await owner.mutation(api.agents.restoreAgent, { memberId: scout });
  expect((await t.run((ctx) => ctx.db.get('members', scout)))!).toMatchObject({ name: '--scout', agent: { instructions: 'Be brief.' } });
});
