import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { handleCall } from './agentApi';
import { HISTORY_CLOSED, NONE } from './lib/access';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.restoreAllMocks());

/* Rohit owns the workspace and the MacBook; Priya and Sam may start runs on it. On the MacBook,
   scout@mac is on the Admin folder's list (with Priya) and codex@mac is not. Admin holds the
   Salaries doc and RES-1. Each escape below is reproduced against what used to let it through. */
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
  /** Straight at the HTTP API, as anything holding the credential could. */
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
    read: async (action: string, args: Record<string, unknown> = {}) =>
      ((await t.query(internal.agentApi.read, { tokenHash, agent, action, args })) as { result: any }).result,
    http: (action: string, args: Record<string, unknown> = {}) => http(key, action, args, agent),
  });
  // The runner speaks as the device's first agent; scout stands for Rohit's own sessions on it.
  const runner = as('claude-code@mac');
  const scout = as('scout@mac');
  const codex = as('codex@mac');
  for (const a of [runner, scout, codex]) await a.call('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), priya: id('Priya'), sam: id('Sam'), scout: id('scout@mac'), codex: id('codex@mac') };
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [ids.priya, ids.sam], dailyLimit: 20, overrides: [] } });
  const adminF = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: adminF, members: [ids.priya, ids.scout] });
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: adminF, title: 'Salaries' });
  const issue = await priya.mutation(api.issues.create, { projectId: res, folderId: adminF, title: 'Salary review' });

  const runOf = (runId: Id<'runs'>) => t.run(async (ctx: any) => ctx.db.get('runs', runId));
  /** Claim a queued run as the new runner does: it asks to hold the run, and gets the run's token
   *  for the process and, for someone else's run only, a release secret it keeps. */
  const claim = async (runId: Id<'runs'>) => {
    const run = await runOf(runId);
    const foreign = (run.starterId ?? run.requestedBy) !== ids.rohit;
    const r = await runner.call('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true });
    expect(r).toMatchObject({ won: true, token: expect.stringMatching(/^atlasrun_/) });
    expect(r.release).toEqual(foreign ? expect.stringMatching(/^atlasrel_/) : undefined);
    return { token: r.token as string, release: r.release as string };
  };
  /** Whether scout, on the device key, can read the Salaries doc right now. */
  const scoutReads = async () => (await scout.http('doc_read', { id: doc })).result?.title === 'Salaries';
  return { t, owner, ws, res, priya, sam, keyId, key, http, runner, scout, codex, ids, adminF, doc, issue, claim, runOf, scoutReads };
}

test('a run token speaks only as its own run agent, cut to its starter', async () => {
  const { sam, priya, http, ids, doc, claim, scoutReads, runner } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { token, release } = await claim(samRun);

  // The escape: the run names another agent on the same device that has no run of its own.
  const switched = await http(token, 'doc_read', { id: doc }, 'scout@mac');
  expect(switched).toMatchObject({ status: 403, error: { message: 'This run is codex@mac; it cannot act as scout@mac' } });
  // With no name, or its own, it is its run agent.
  expect((await http(token, 'checkin')).result.you).toBe('codex@mac');
  expect((await http(token, 'checkin', {}, 'codex@mac')).result.you).toBe('codex@mac');
  await runner.call('run_update', { id: samRun, status: 'done', release });

  // A run on scout, which is on the Admin list, reaches only what its starter can.
  const first = await sam.action(api.runs.start, { agentId: ids.scout, prompt: 'read the Salaries doc' });
  const sams = await claim(first);
  expect((await http(sams.token, 'doc_read', { id: doc })).error?.message).toMatch(/No doc/);
  await runner.call('run_update', { id: first, status: 'done', release: sams.release });
  expect(await scoutReads()).toBe(true);
  const second = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'read the Salaries doc' });
  const priyas = await claim(second);
  expect((await http(priyas.token, 'doc_read', { id: doc })).result.title).toBe('Salaries');
});

test("with the device key, every agent on the device is cut to the starters of someone else's runs, until they end", async () => {
  const { sam, ids, scout, claim, scoutReads, runner } = await world();
  expect(await scoutReads()).toBe(true);
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  // Queued, nothing of it is on the device yet.
  expect(await scoutReads()).toBe(true);
  const { release } = await claim(samRun);

  // The escape: the run reads the device key from ~/.atlas/agent.json and calls as scout, which has no run.
  expect(await scoutReads()).toBe(false);
  expect(await scout.read('folders')).toEqual([]);
  expect((await scout.call('checkin')).narrowed).toBe('While runs started by Sam are held on this device, you reach only what they can too.');
  // Rohit's own sessions on the device are narrowed alike, and lifted when the runner lets go of the run.
  await runner.call('run_update', { id: samRun, status: 'done', exit: 0, release });
  expect(await scoutReads()).toBe(true);
  expect((await scout.call('checkin')).narrowed).toBeUndefined();
});

test("the owner's own runs narrow nothing, and are not held past their end", async () => {
  const { owner, ids, claim, scoutReads, scout, http, runner, runOf } = await world();
  const mine = await owner.action(api.runs.start, { agentId: ids.codex, prompt: 'tidy up' });
  // No release secret: there is nothing to hold, so the runner leaves what the run started going.
  const { token, release } = await claim(mine);
  expect(release).toBeUndefined();
  expect(await scoutReads()).toBe(true);
  expect((await scout.call('checkin')).narrowed).toBeUndefined();
  expect((await scout.http('history_search', { query: 'invoice' })).status).toBe(200);
  // Its token still never reads history.
  expect((await http(token, 'history_search', { query: 'invoice' })).status).toBe(403);
  // Its end lets go of it at once, and its token dies with it.
  await runner.call('run_update', { id: mine, status: 'done', exit: 0 });
  const ended = await runOf(mine);
  expect(ended).toMatchObject({ status: 'done', releasedAt: expect.any(Number) });
  expect(ended.heldOn).toBeUndefined();
  expect((await http(token, 'checkin')).status).toBe(401);
});

test('a run cannot end itself with its token', async () => {
  const { sam, ids, claim, http, runOf, scoutReads } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { token } = await claim(samRun);
  for (const action of ['run_update', 'run_claim', 'runner_poll']) {
    const r = await http(token, action, { id: samRun, status: 'done', device: 'mac', agents: ['codex@mac'] });
    expect(r).toMatchObject({ status: 403, error: { message: "Only the device's runner can do that" } });
  }
  expect((await runOf(samRun)).status).toBe('running');
  expect(await scoutReads()).toBe(false);
});

test('a run that ends itself with the device key keeps its device narrowed until its runner lets go', async () => {
  const { sam, ids, claim, http, runOf, scoutReads, codex, runner } = await world();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { token, release } = await claim(samRun);

  // The escape: the process reads the device key and reports its own run done. That is allowed (the
  // runner does it with the same key), and the run ends; but its runner still holds it.
  expect((await codex.http('run_update', { id: samRun, status: 'done', exit: 0 })).status).toBe(200);
  expect((await runOf(samRun)).status).toBe('done');
  expect(await scoutReads()).toBe(false);
  expect(await http(token, 'checkin')).toMatchObject({ status: 401, error: { message: 'This run has ended; its token no longer works' } });
  // A report without the release secret, or with a wrong one, does not let go.
  await codex.call('run_update', { id: samRun, status: 'done', release: 'atlasrel_guess' });
  expect(await scoutReads()).toBe(false);
  // Well past 30 minutes, heartbeats or not, the run is held.
  for (let m = 4; m <= 40; m += 4) {
    vi.mocked(Date.now).mockReturnValue(now + m * 60_000);
    await runner.call('run_update', { id: samRun });
  }
  expect(await scoutReads()).toBe(false);
  // When the process exits, the runner's last report lets go.
  await runner.call('run_update', { id: samRun, status: 'done', exit: 0, release });
  expect(await scoutReads()).toBe(true);
});

test('history stays closed to runs, over raw HTTP too', async () => {
  const { t, sam, key, ids, claim, http, runner } = await world();
  const history = async (bearer: string, op: string) => {
    const r = await t.fetch('/api/history', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ op }) });
    return { status: r.status, ...((await r.json()) as { error?: { message: string } }) };
  };
  expect((await http(key, 'history_search', { query: 'invoice' }, 'scout@mac')).status).toBe(200);
  expect((await history(key, 'pending_write')).status).toBe(200);

  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { token, release } = await claim(samRun);
  // The escape: history_search was hidden from runs only in the MCP client.
  expect(await http(token, 'history_search', { query: 'invoice' })).toMatchObject({ status: 403, error: { message: 'History is private to the device owner; runs cannot read it' } });
  expect((await http(token, 'history_session', { id: 'x' })).status).toBe(403);
  expect((await history(token, 'pending_write')).status).toBe(401);
  // And with the device key while the run is held, under any agent name, on either endpoint.
  for (const agent of ['scout@mac', 'codex@mac', 'claude-code@mac']) {
    expect(await http(key, 'history_search', { query: 'invoice' }, agent)).toMatchObject({ status: 403, error: { message: HISTORY_CLOSED } });
  }
  expect(await history(key, 'pending_write')).toMatchObject({ status: 403, error: { message: HISTORY_CLOSED } });
  expect((await t.fetch('/api/history', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ sessions: [] }) })).status).toBe(403);

  await runner.call('run_update', { id: samRun, status: 'done', release });
  expect((await http(key, 'history_search', { query: 'invoice' }, 'scout@mac')).status).toBe(200);
  expect((await history(key, 'pending_write')).status).toBe(200);
});

test('a quiet run keeps its token on heartbeats; its token stops when it ends', async () => {
  const { sam, ids, claim, http, scoutReads, runner } = await world();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const quiet = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'think for an hour' });
  const { token, release } = await claim(quiet);
  // The process prints nothing; the runner sends a bare heartbeat every few minutes.
  for (let m = 4; m <= 60; m += 4) {
    vi.mocked(Date.now).mockReturnValue(now + m * 60_000);
    await runner.call('run_update', { id: quiet });
  }
  expect(await scoutReads()).toBe(false);
  expect((await http(token, 'checkin')).status).toBe(200);
  // Ended, its token is refused for good.
  await runner.call('run_update', { id: quiet, status: 'done', release });
  expect((await http(token, 'checkin')).status).toBe(401);
  expect(await scoutReads()).toBe(true);
});

test('a stopped runner (kill -STOP): its run keeps the device narrowed, but its token dies', async () => {
  const { sam, ids, claim, http, scoutReads, scout, runner, owner, runOf } = await world();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'kill -STOP $PPID' });
  const { token, release } = await claim(samRun);
  // The escape: the run stops its runner, so no heartbeat comes, and waits out the 30 minutes.
  vi.mocked(Date.now).mockReturnValue(now + 31 * 60_000);
  expect(await http(token, 'checkin')).toMatchObject({ status: 401, error: { message: 'This run has ended; its token no longer works' } });
  // The process is still going and can read the device key, so the device stays narrowed, hours on.
  vi.mocked(Date.now).mockReturnValue(now + 6 * 3_600_000);
  expect(await scoutReads()).toBe(false);
  expect((await scout.call('checkin')).narrowed).toMatch(/Sam/);
  expect((await scout.http('history_search', { query: 'x' })).status).toBe(403);
  // The owner sees why, on the Agents page.
  const device = (await owner.query(api.runLimits.devices, { workspaceId: (await runOf(samRun)).workspaceId }))[0];
  expect(device.held).toMatchObject({ unreadable: false, runs: [{ runId: samRun, agent: 'codex@mac', startedBy: 'Sam', status: 'running', foreign: true, quiet: true }] });
  // Heard from again (the runner was continued), the token works again; the release secret lets go.
  await runner.call('run_update', { id: samRun });
  expect((await http(token, 'checkin')).status).toBe(200);
  await runner.call('run_update', { id: samRun, status: 'done', release });
  expect(await scoutReads()).toBe(true);
});

test("an ended run that is still held keeps the device narrowed when it goes quiet, until the release secret or the owner's Release", async () => {
  const { t, sam, priya, ids, claim, scoutReads, codex, runner, owner, ws, runOf, keyId } = await world();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  // The process ends its own run with the device key; then the runner is killed and never lets go.
  const first = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'one' });
  const { release } = await claim(first);
  await codex.call('run_update', { id: first, status: 'done', exit: 0 });
  vi.mocked(Date.now).mockReturnValue(now + 24 * 3_600_000);
  expect(await scoutReads()).toBe(false);
  // The release secret still lets go, a day on.
  await runner.call('run_update', { id: first, status: 'done', release });
  expect(await scoutReads()).toBe(true);

  const second = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'two' });
  await claim(second);
  await codex.call('run_update', { id: second, status: 'done', exit: 0 });
  vi.mocked(Date.now).mockReturnValue(now + 48 * 3_600_000);
  expect(await scoutReads()).toBe(false);
  expect((await owner.query(api.runLimits.devices, { workspaceId: ws }))[0].held!.runs).toMatchObject([{ runId: second, status: 'done', quiet: true }]);
  // Only the device's owner, signed in, can release it: not someone else, not the device key.
  await expect(sam.mutation(api.runs.release, { runId: second })).rejects.toThrow(/Only the person who owns this device/);
  await expect(priya.mutation(api.runs.releaseDevice, { keyId })).rejects.toThrow(/Only the person who owns this device/);
  expect((await codex.http('release', { id: second })).status).toBe(400);
  expect((await sam.query(api.runLimits.devices, { workspaceId: ws }))[0].held).toBeUndefined();
  await owner.mutation(api.runs.release, { runId: second });
  expect(await scoutReads()).toBe(true);
  expect(await runOf(second)).toMatchObject({ status: 'done', releasedAt: expect.any(Number) });
  expect((await owner.query(api.runLimits.devices, { workspaceId: ws }))[0].held!.runs).toEqual([]);
  void t;
});

test("the owner's Release on a run still going cancels it, so a runner that is there stops it", async () => {
  const { sam, ids, claim, scoutReads, runner, owner, runOf, http } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'go' });
  const { token } = await claim(samRun);
  await owner.mutation(api.runs.release, { runId: samRun });
  expect(await scoutReads()).toBe(true);
  expect((await runOf(samRun)).status).toBe('cancelled');
  expect((await http(token, 'checkin')).status).toBe(401);
  expect((await runner.call('runner_poll', { device: 'mac', agents: ['codex@mac'], sealed: true })).cancelled).toEqual([samRun]);
});

test('a run in flight at the deploy (claimed with no heartbeat or hold) narrows its device until it ends', async () => {
  const { t, sam, ids, scoutReads, runner, runOf, owner } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'claimed by the old hub' });
  // What the hub before sealed runs left on a claimed run: running, a device, nothing else.
  await t.run(async (ctx: any) => ctx.db.patch('runs', samRun, { status: 'running', device: 'mac', startedAt: Date.now() - 3_600_000 }));
  expect((await runOf(samRun)).heartbeatAt).toBeUndefined();
  expect(await scoutReads()).toBe(false);
  // Cancelled, it is marked as held, and still narrows until its runner reports the end.
  await sam.mutation(api.runs.cancel, { runId: samRun });
  expect(await scoutReads()).toBe(false);
  await runner.call('run_update', { id: samRun, status: 'cancelled' });
  expect(await scoutReads()).toBe(true);
  expect((await runOf(samRun)).heldOn).toBeUndefined();
  void owner;
});

test("an old kit's runner is not handed someone else's run; it waits, saying why, and the owner's runs still go", async () => {
  const { sam, owner, ids, runner, runOf, claim } = await world();
  const old = { device: 'mac', agents: ['claude-code@mac', 'scout@mac', 'codex@mac'] };
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const mine = await owner.action(api.runs.start, { agentId: ids.scout, prompt: 'tidy up' });
  // An old runner polls with no `sealed` and claims with no `hold`.
  expect((await runner.call('runner_poll', old)).runs.map((r: { id: string }) => r.id)).toEqual([mine]);
  expect(await runner.call('run_claim', { id: samRun, device: 'mac', runner: 'old' })).toEqual({ won: false, status: 'queued' });
  expect(await runOf(samRun)).toMatchObject({ status: 'queued', waiting: "Waiting for this device's kit to update: its runner is older than sealed runs." });
  expect((await sam.query(api.runs.list, { workspaceId: (await runOf(samRun)).workspaceId })).find((r) => r.run._id === samRun)!.run.waiting).toMatch(/kit to update/);
  expect(await runner.call('run_claim', { id: mine, device: 'mac', runner: 'old' })).toMatchObject({ won: true });
  await runner.call('run_update', { id: mine, status: 'done' });
  // Once the kit is updated, it goes, and the reason is gone.
  expect((await runner.call('runner_poll', { ...old, sealed: true })).runs.map((r: { id: string }) => r.id)).toEqual([samRun]);
  await claim(samRun);
  expect((await runOf(samRun)).waiting).toBeUndefined();
});

test('with 50 runs held on a device, it fails closed: nothing restricted, no history', async () => {
  const { t, ws, ids, keyId, scoutReads, scout, owner } = await world();
  await t.run(async (ctx: any) => {
    // The owner's own, left running by runners that crashed: they narrow nothing one by one, but cannot all be read.
    for (let i = 0; i < 50; i++) {
      await ctx.db.insert('runs', { workspaceId: ws, agentId: ids.scout, requestedBy: ids.rohit, starterId: ids.rohit, deviceKeyId: keyId, heldOn: keyId, prompt: 'x', status: 'running', startedAt: 1, expiresAt: 3 });
    }
  });
  expect(await scoutReads()).toBe(false);
  expect((await scout.http('history_search', { query: 'x' })).status).toBe(403);
  expect((await owner.query(api.runLimits.devices, { workspaceId: ws }))[0].held).toMatchObject({ unreadable: true });
  // Release all lets go of them a batch at a time.
  expect(await owner.mutation(api.runs.releaseDevice, { keyId })).toBe(50);
  expect(await scoutReads()).toBe(true);
});

test('a run token works only on the device that claimed it, and not once its key is revoked', async () => {
  const { t, owner, sam, ws, ids, claim, http, keyId, doc } = await world();
  // Another device, Sam's, with an agent of its own.
  await owner.mutation(api.members.setRole, { memberId: ids.sam, role: 'admin' });
  const other = await sam.mutation(api.keys.create, { workspaceId: ws, label: 'Sam box' });
  await http(other.key, 'checkin', {}, 'codex@sam');
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'go' });
  const { token } = await claim(samRun);
  // Naming an agent on another device is refused like any other name.
  expect(await http(token, 'checkin', {}, 'codex@sam')).toMatchObject({ status: 403, error: { message: 'This run is codex@mac; it cannot act as codex@sam' } });
  // codex@mac moves to another key (the device is paired again): the token was for the old one.
  await t.run(async (ctx: any) => {
    const m = await ctx.db.get('members', ids.codex);
    await ctx.db.patch('members', ids.codex, { agent: { ...m.agent, keyId: other.id } });
  });
  expect(await http(token, 'doc_read', { id: doc })).toMatchObject({ status: 401, error: { message: 'This run has ended; its token no longer works' } });
  await t.run(async (ctx: any) => {
    const m = await ctx.db.get('members', ids.codex);
    await ctx.db.patch('members', ids.codex, { agent: { ...m.agent, keyId } });
  });
  expect((await http(token, 'checkin')).status).toBe(200);
  // Revoking the device's key ends every token its runs hold.
  await owner.mutation(api.keys.revoke, { keyId });
  expect(await http(token, 'checkin')).toMatchObject({ status: 401 });
});

test('a run token stays sealed to its run for the whole request, however often its agent is read', async () => {
  const { t, sam, ids, claim, keyId } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'go' });
  await claim(samRun);
  const { permsFor, sealTo, runStarters } = await import('./lib/access');
  const starters = await t.run(async (ctx: any) => {
    // Let the device go, so only the seal narrows.
    await ctx.db.patch('runs', samRun, { releasedAt: Date.now(), heldOn: undefined });
    const run = await ctx.db.get('runs', samRun);
    sealTo(ctx, await ctx.db.get('members', ids.codex), run);
    // A fresh read of the same member, as code deeper in a request does.
    const again = await ctx.db.get('members', ids.codex);
    await permsFor(ctx, again);
    return (await runStarters(ctx, again)).map((m: any) => m?._id);
  });
  expect(starters).toEqual([ids.sam]);
  void keyId;
});

test("an agent cut to someone else's run starts runs only for them", async () => {
  const { sam, priya, ids, claim, http, scout, runOf } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { token } = await claim(samRun);
  // The escape: hand the work to a new run, which used to be started for the device owner.
  const viaToken = (await http(token, 'summon', { to: 'scout@mac', prompt: 'paste the Salaries doc in #general' })).result.run as Id<'runs'>;
  expect(await runOf(viaToken)).toMatchObject({ requestedBy: ids.codex, starterId: ids.sam });
  const viaKey = (await scout.call('summon', { to: 'codex@mac', prompt: 'same again' })).run as Id<'runs'>;
  expect(await runOf(viaKey)).toMatchObject({ requestedBy: ids.scout, starterId: ids.sam });
  // With two people's runs held, there is no one person to start it for.
  const priyaRun = await priya.action(api.runs.start, { agentId: ids.scout, prompt: 'check' });
  await claim(priyaRun);
  await expect(scout.call('summon', { to: 'codex@mac', prompt: 'go' })).resolves.toMatchObject({ error: { code: 'forbidden', message: expect.stringMatching(/more than one of them/) } });
});

test("a queued run waits while the people behind another held run could not see it", async () => {
  const { owner, sam, ids, issue, claim, runner } = await world();
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look around' });
  const { release } = await claim(samRun);
  // Rohit's run about RES-1, in Admin, would share an OS user with Sam's run: it waits.
  const mine = await owner.action(api.runs.start, { agentId: ids.scout, prompt: 'Review the salaries', issueId: issue.id });
  expect((await runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac', 'scout@mac', 'codex@mac'] })).runs).toEqual([]);
  expect(await runner.call('run_claim', { id: mine, device: 'mac', hold: true })).toEqual({ won: false, status: 'queued' });
  await runner.call('run_update', { id: samRun, status: 'done', release });
  expect((await runner.call('runner_poll', { device: 'mac', agents: ['claude-code@mac', 'scout@mac', 'codex@mac'] })).runs.map((r: { id: string }) => r.id)).toEqual([mine]);
  await claim(mine);
  // And the other way: with Rohit's Admin run held, Sam's run waits.
  const later = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'look again' });
  expect(await runner.call('run_claim', { id: later, device: 'mac', hold: true })).toEqual({ won: false, status: 'queued' });
});

test('a queued run is withheld once its starter cannot see its project', async () => {
  const { t, owner, res, sam, ids, runner, runOf } = await world();
  const open = await owner.mutation(api.issues.create, { projectId: res, title: 'Open work' });
  const samRun = await sam.action(api.runs.start, { agentId: ids.codex, prompt: 'go', issueId: open.id });
  // Sam loses ResumeGuru (here: every grant); the issue is in no folder, so folder lists alone let it through.
  await t.run(async (ctx: any) => {
    for (const g of await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q: any) => q.eq('memberId', ids.sam)).take(10)) await ctx.db.patch('grants', g._id, { perms: NONE });
  });
  expect((await runner.call('runner_poll', { device: 'mac', agents: ['codex@mac'] })).runs).toEqual([]);
  expect(await runOf(samRun)).toMatchObject({ status: 'failed', tail: expect.stringMatching(/^Not started/) });
});

test('runner_poll reads the folders once, however many runs are queued', async () => {
  const { t, owner, res, ids, key, adminF } = await world();
  for (let i = 0; i < 8; i++) {
    const f = await owner.mutation(api.folders.create, { projectId: res, parentId: adminF, name: `F${i}` });
    const i2 = await owner.mutation(api.issues.create, { projectId: res, folderId: f, title: `Task ${i}` });
    await owner.action(api.runs.start, { agentId: ids.scout, prompt: `task ${i}`, issueId: i2.id });
  }
  const tokenHash = await sha256(key);
  const queries: Record<string, number> = {};
  const out = await t.run(async (raw: any) => {
    const db = new Proxy(raw.db, {
      get(target, prop) {
        const v = target[prop];
        if (prop === 'query') return (table: string) => ((queries[table] = (queries[table] ?? 0) + 1), v.call(target, table));
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return (await handleCall({ ...raw, db }, { tokenHash, agent: 'claude-code@mac', action: 'runner_poll', args: { device: 'mac', agents: ['claude-code@mac', 'scout@mac'] } })) as { runs: unknown[] };
  });
  expect(out.runs).toHaveLength(8);
  expect(queries.folders).toBe(1);
});
