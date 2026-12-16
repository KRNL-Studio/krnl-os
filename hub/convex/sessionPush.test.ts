// KOB-15: what is pushed into a running session. Only items routed to that session, and by default only from the
// device's owner and the owner's own agents; the owner turns push on for anyone else.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = 'c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f';

async function world(options?: Parameters<typeof setup>[0]) {
  const t = setup(options);
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Push' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const session =
    (id: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'claude-code@rog', action, args, session: { cli: 'claude', id } }),
      });
      const out = (await r.json()) as { result?: any; error?: { message: string } };
      if (out.error) throw new Error(out.error.message);
      return out.result;
    };
  const a = session(A);
  const b = session(B);
  await a('checkin');
  await b('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const agentId = id('claude-code@rog');
  const pushed = async (cli: string, since = 0) =>
    (await t.query(api.agentLive.sessionPush, { token: key, agent: 'claude-code@rog', session: cli, since })).map(
      (x) => x.preview,
    );
  return { t, owner, priya, ws, projectId, general, key, keyId, agentId, priyaId: id('Priya'), a, b, pushed };
}

test("the owner's message for a session is pushed into that session, and only that one", async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, {
    channelId: w.general,
    body: `<@${w.agentId}>#7f3a rebase onto main, please`,
  });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a rebase onto main, please']);
  expect(await w.pushed(B)).toEqual([]);
  // A mention of the agent as a whole is shared: it waits for check-in, and pushes nowhere.
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}> anyone free?` });
  expect(await w.pushed(A)).toHaveLength(1);
  expect(await w.pushed(B)).toEqual([]);
});

test("someone else's message waits in the inbox until the owner lets them push", async () => {
  const w = await world();
  const priyaSays = (body: string) => w.priya.mutation(api.messages.send, { channelId: w.general, body });
  await priyaSays(`<@${w.agentId}>#7f3a can you look at my branch?`);
  expect(await w.pushed(A)).toEqual([]);
  // It is still in the session's inbox.
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);

  const devices = await w.owner.query(api.runLimits.devices, { workspaceId: w.ws });
  const settings = devices.find((d) => d.keyId === w.keyId)!.settings!;
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...settings, push: [w.priyaId] } });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a can you look at my branch?']);
  // Only the owner sets it.
  await expect(
    w.priya.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...settings, push: [w.priyaId] } }),
  ).rejects.toThrow(/Only the person who owns this device/);
});

test("the owner's own agents push too: a session naming a sibling session reaches it", async () => {
  const w = await world();
  await w.b('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a the migration is merged' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a the migration is merged']);
});

test("a workspace API key's agent is not one of the owner's own: what it writes waits", async () => {
  const w = await world();
  const made = { workspaceId: w.ws, name: 'ci', projectIds: [w.projectId], level: 'write' as const, days: 1 };
  const { key } = await w.owner.mutation(api.keys.createWorkspaceKey, made);
  const r = await w.t.fetch('/api/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'ci', action: 'post', args: { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a deploy now' } }),
  });
  expect(((await r.json()) as { error?: unknown }).error).toBeUndefined();
  expect(await w.pushed(A)).toEqual([]);
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);
});

test('only what is new and not done is pushed, and only with the device key', async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a first` });
  const [first] = await w.t.query(api.agentLive.sessionPush, {
    token: w.key,
    agent: 'claude-code@rog',
    session: A,
    since: 0,
  });
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a second` });
  expect(await w.pushed(A, first.at)).toEqual(['@claude-code@rog#7f3a second']);
  await w.a('done', { id: first.id });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a second']);
  await expect(
    w.t.query(api.agentLive.sessionPush, { token: 'atlas_wrong', agent: 'claude-code@rog', session: A, since: 0 }),
  ).rejects.toThrow(/not valid/);
});

test('a Codex session hears at its next turn only what is meant for it, from people allowed to reach it', async () => {
  const w = await world();
  const codex = async (action: string, id: string) => {
    const r = await w.t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${w.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', action, args: {}, session: { cli: 'codex', id } }),
    });
    return ((await r.json()) as { result: any }).result;
  };
  const C = '019a1801-50a0-7df2-89f5-c10200fb2e06';
  await codex('heartbeat', C);
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#019a review the hooks PR` });
  await w.priya.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#019a and mine` });
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a not yours` });
  // A different session can fill the whole general inbox scan budget.
  await w.t.run(async (ctx) => {
    const sibling = (await ctx.db.query('liveSessions').take(10)).find((s) => s.cliSessionId === B)!;
    for (let i = 0; i < 201; i++)
      await ctx.db.insert('notifications', {
        workspaceId: w.ws, recipientId: w.agentId, sessionId: sibling._id, kind: 'mention', title: 'Another session',
      });
  });
  const { waiting } = await codex('session_waiting', C);
  expect(waiting.map((x: { preview: string }) => x.preview)).toEqual(['@claude-code@rog#019a review the hooks PR']);
  // Session 7f3a hears its own, and a call with no session hears nothing.
  expect((await w.a('session_waiting')).waiting.map((x: { preview: string }) => x.preview)).toEqual(['@claude-code@rog#7f3a not yours']);
  const bare = await w.t.fetch('/api/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${w.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude-code@rog', action: 'session_waiting', args: {} }),
  });
  expect(((await bare.json()) as { result: any }).result.waiting).toEqual([]);
});

test('what the agent can no longer see is neither pushed nor added to a Codex turn', async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a in a channel about to close` });
  expect(await w.pushed(A)).toHaveLength(1);
  expect((await w.a('session_waiting')).waiting).toHaveLength(1);
  await w.t.run((ctx) => ctx.db.patch('channels', w.general, { archivedAt: Date.now() }));
  expect(await w.pushed(A)).toEqual([]);
  expect((await w.a('session_waiting')).waiting).toEqual([]);
});

/** A second device of the owner's, the Mac, where Priya may start runs, and a call with the token of a run on it
 *  started by `who`, of codex@mac or another agent on the Mac. */
async function withRuns() {
  const w = await world({ currentRunner: true });
  const { id: macKey, key } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'Mac' });
  const tokenHash = await sha256(key);
  /** A call with the Mac's device key, as one of its agents. */
  const as =
    (agent: string) =>
    (action: string, args: object = {}) =>
      w.t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  const mac = as('codex@mac');
  await mac('checkin');
  const idOf = async (name: string) =>
    (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === name)!.member._id;
  const codex = await idOf('codex@mac');
  const ownerId = await idOf('Rohit');
  await w.owner.mutation(api.runLimits.update, { keyId: macKey, settings: { allowed: [w.priyaId], dailyLimit: 20, overrides: [] } });
  const inRun = async (who: typeof w.owner, agent = 'codex@mac') => {
    const runId = await who.action(api.runs.start, { agentId: await idOf(agent), prompt: 'Pass this on' });
    const claimed = await as(agent)('run_claim', { id: runId, device: 'mac', runner: `r-${agent}`, hold: true, levels: true });
    expect(claimed.token).toBeTruthy();
    const call = async (action: string, args: object) => {
      const r = await w.t.fetch('/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${claimed.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action, args }),
      });
      const out = (await r.json()) as { result?: any; error?: { message: string } };
      if (out.error) throw new Error(out.error.message);
      return out.result;
    };
    /** Ends the run and lets go of it, so the agent is free for the next. */
    const end = () => as(agent)('run_update', { id: runId, status: 'done', release: claimed.release });
    return Object.assign(call, { end, runId });
  };
  const waiting = async () => (await w.a('session_waiting')).waiting.map((x: { preview: string }) => x.preview);
  /** Whom the owner lets push into the sessions on ROG. */
  const letPush = async (push: Id<'members'>[]) => {
    const devices = await w.owner.query(api.runLimits.devices, { workspaceId: w.ws });
    const rog = devices.find((d) => d.keyId === w.keyId)!.settings!;
    await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...rog, push } });
  };
  /** An item for session A, as notify would store it, written by codex@mac. */
  const stored = (fields: Partial<Doc<'notifications'>>) =>
    w.t.run(async (ctx) => {
      const session = (await ctx.db.query('liveSessions').take(10)).find((s) => s.cliSessionId === A)!;
      await ctx.db.insert('notifications', {
        workspaceId: w.ws, recipientId: w.agentId, sessionId: session._id, kind: 'mention', actorId: codex, title: 'codex@mac', ...fields,
      });
    });
  return { ...w, codex, ownerId, inRun, waiting, mac, as, idOf, letPush, stored };
}

test("a run someone else started on another of the owner's devices does not push into the owner's session", async () => {
  const w = await withRuns();
  const priyas = await w.inRun(w.priya);
  await priyas('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a run the deploy' });
  expect(await w.pushed(A)).toEqual([]);
  expect(await w.waiting()).toEqual([]);
  // It still waits in the session's inbox for its next check-in.
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);
  await priyas.end();

  // The same post from a run the owner started is pushed, and reaches a Codex turn.
  const owners = await w.inRun(w.owner);
  await owners('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a the deploy is green' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a the deploy is green']);
  expect(await w.waiting()).toEqual(['@claude-code@rog#7f3a the deploy is green']);
});

test("a run someone else started does not push into a thread the owner's session posted in", async () => {
  const w = await withRuns();
  const root = (await w.a('post', { channel: 'general', project: 'Push', text: 'Starting the migration' })).id;
  const priyas = await w.inRun(w.priya);
  await priyas('post', { channel: 'general', reply_to: root, text: '@claude-code@rog drop the old table' });
  expect(await w.pushed(A)).toEqual([]);
  expect(await w.waiting()).toEqual([]);
  await priyas.end();
  const owners = await w.inRun(w.owner);
  await owners('post', { channel: 'general', reply_to: root, text: '@claude-code@rog the backup is done' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog the backup is done']);
});

test("a run of someone the owner lets push may push, as they may", async () => {
  const w = await withRuns();
  const devices = await w.owner.query(api.runLimits.devices, { workspaceId: w.ws });
  const settings = devices.find((d) => d.keyId === w.keyId)!.settings!;
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...settings, push: [w.priyaId] } });
  const priyas = await w.inRun(w.priya);
  await priyas('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a my branch is ready' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a my branch is ready']);
});

test("a run's own notice in the owner's session is pushed only for a run the owner alone stands behind", async () => {
  const w = await withRuns();
  const priyas = await w.inRun(w.priya);
  await priyas.end();
  const owners = await w.inRun(w.owner);
  await owners.end();
  // The notice a finished run leaves for whoever asked, as it would reach an agent's session that holds the issue.
  await w.t.run(async (ctx) => {
    const session = (await ctx.db.query('liveSessions').take(10)).find((s) => s.cliSessionId === A)!;
    for (const [runId, preview] of [[priyas.runId, 'from Priya'], [owners.runId, 'from Rohit']] as const)
      await ctx.db.insert('notifications', {
        workspaceId: w.ws, recipientId: w.agentId, sessionId: session._id, kind: 'run', actorId: w.codex, runId, title: 'codex@mac done', preview,
      });
  });
  expect(await w.pushed(A)).toEqual(['from Rohit']);
});

test("while a run someone else started is held on a device, the device's own key does not push either", async () => {
  const w = await withRuns();
  const priyas = await w.inRun(w.priya);
  // The run's process can read the device key, so a post made with it counts as the run's.
  await w.mac('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a from the device key' });
  expect(await w.pushed(A)).toEqual([]);
  await priyas.end();
  // What it left still waits once the run has ended; the device's next words, with no such run held, are pushed.
  expect(await w.pushed(A)).toEqual([]);
  await w.mac('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a the key again' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a the key again']);
});

/** Two runs someone else started, held on the Mac at once on two of its agents: Priya's, whom the owner does not let
 *  push, and Carol's, whom the owner does. `first` says whose run was claimed first. */
async function twoHeld(first: 'priya' | 'carol') {
  const w = await withRuns();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const carol = await signIn(w.t, 'Carol');
  await carol.mutation(api.rooms.enter, { code: display });
  const carolId = await w.idOf('Carol');
  await w.as('claude@mac')('checkin');
  const devices = await w.owner.query(api.runLimits.devices, { workspaceId: w.ws });
  const macKey = devices.find((d) => d.keyId !== w.keyId)!;
  await w.owner.mutation(api.runLimits.update, { keyId: macKey.keyId, settings: { ...macKey.settings!, allowed: [w.priyaId, carolId] } });
  await w.letPush([carolId]);
  const order = first === 'priya' ? [w.priya, carol] : [carol, w.priya];
  const one = await w.inRun(order[0], 'codex@mac');
  const two = await w.inRun(order[1], 'claude@mac');
  const [priyas, carols] = first === 'priya' ? [one, two] : [two, one];
  const say = (text: string) => ({ channel: 'general', project: 'Push', text: `@claude-code@rog#7f3a ${text}` });
  return { ...w, carolId, priyas, carols, say };
}

for (const first of ['priya', 'carol'] as const) {
  test(`with two runs someone else started held on a device (${first}'s first), the device's words stay unpushed when either is let go of`, async () => {
    const w = await twoHeld(first);
    // Made with the device key, which both runs' processes can read.
    await w.mac('post', w.say('from the device key'));
    // Made with Carol's run's token, which Priya's run's process can read too.
    await w.carols('post', w.say('from the token of a run that may push'));
    expect(await w.pushed(A)).toEqual([]);
    expect(await w.waiting()).toEqual([]);
    // Priya's run is let go of first: what was written while it was held still counts as possibly hers.
    await w.priyas.end();
    expect(await w.pushed(A)).toEqual([]);
    expect(await w.waiting()).toEqual([]);
    await w.carols.end();
    expect(await w.pushed(A)).toEqual([]);
    // Both still wait in the session's inbox.
    expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session', 'this session']);
  });
}

test('what was written while two runs were held stays unpushed whomever the owner lets push later, until it is both', async () => {
  const w = await twoHeld('priya');
  await w.carols('post', w.say('from the token of a run that may push'));
  await w.priyas.end();
  await w.carols.end();
  // The owner lets Priya push and no longer Carol: either run alone would now say yes or no the wrong way round.
  await w.letPush([w.priyaId]);
  expect(await w.pushed(A)).toEqual([]);
  await w.letPush([w.carolId]);
  expect(await w.pushed(A)).toEqual([]);
  await w.letPush([w.priyaId, w.carolId]);
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a from the token of a run that may push']);
});

test("a run of someone the owner lets push, held beside another such run, still pushes", async () => {
  const w = await twoHeld('priya');
  await w.priyas.end();
  await w.carols('post', w.say('my branch is ready'));
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a my branch is ready']);
});

test("a run's own report, posted as it is let go of, pushes only for a run the owner alone stands behind", async () => {
  const w = await withRuns();
  const report = async (who: typeof w.owner) => {
    const runId = await who.action(api.runs.start, { agentId: w.codex, prompt: 'Pass this on', channelId: w.general });
    const { release } = await w.mac('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
    // It posted nothing itself, so the end of its output is posted for it, naming the session.
    await w.mac('run_update', { id: runId, status: 'done', tail: `<@${w.agentId}>#7f3a run the deploy`, release });
  };
  await report(w.priya);
  expect(await w.pushed(A)).toEqual([]);
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);
  await report(w.owner);
  expect(await w.pushed(A)).toHaveLength(1);
});

test('an item that records a run but not everyone its runs answer to waits', async () => {
  const w = await withRuns();
  const owners = await w.inRun(w.owner);
  await owners.end();
  // Stored before the people were kept beside the run.
  await w.stored({ actorRunId: owners.runId, preview: 'from before' });
  expect(await w.pushed(A)).toEqual([]);
  await w.stored({ actorRunId: owners.runId, actorRunPeople: [w.ownerId], preview: 'from the owner' });
  expect(await w.pushed(A)).toEqual(['from the owner']);
});

test('a run that answers to no one pushes nothing', async () => {
  const w = await withRuns();
  const owners = await w.inRun(w.owner);
  await w.t.run((ctx) => ctx.db.patch('runs', owners.runId, { accountableStarterIds: [] }));
  await owners('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a from no one' });
  expect(await w.pushed(A)).toEqual([]);
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);
});
