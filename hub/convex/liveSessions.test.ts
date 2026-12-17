// KOB-13: each Claude Code session on a device is told apart under its device agent, by the id the MCP server sends.
import { expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { limiter } from './agentLimits';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = '7f3a0b11-9e2d-4c3f-8a5b-1d6e7f8a9b20'; // the same first four characters as A

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const http = async (body: Record<string, unknown>, bearer = key) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', args: {}, ...body }),
    });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  const rows = () => t.run(async (ctx: any) => ctx.db.query('liveSessions').take(100)) as Promise<any[]>;
  const mine = () => owner.query(api.liveSessions.mine, { workspaceId: ws });
  return { t, owner, ws, projectId, key, http, rows, mine };
}

test('two sessions on one key are two sessions under one agent, each with its own short handle', async () => {
  const w = await world();
  expect((await w.http({ action: 'checkin', session: { cli: 'claude', id: A, cwd: '/home/rohit/Coding/atlas' } })).status).toBe(200);
  // The query succeeds and notes the session separately.
  expect((await w.http({ action: 'issues', session: { cli: 'claude', id: B, cwd: 'what-changed' } })).status).toBe(200);

  const rows = await w.rows();
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((r) => r.agentId)).size).toBe(1);
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  expect(members.filter((m) => m.member.kind === 'agent').map((m) => m.member.name)).toEqual(['claude-code@rog']);

  const listed = await w.mine();
  const byHandle = Object.fromEntries(listed.map((s) => [s.handle, s]));
  // B starts like A, so its handle is one character longer.
  expect(Object.keys(byHandle).sort()).toEqual(['7f3a', '7f3a0']);
  // Only the folder's name is kept, never its path.
  expect(byHandle['7f3a']).toMatchObject({ cli: 'claude', cwd: 'atlas' });
  expect(byHandle['7f3a0']).toMatchObject({ cwd: 'what-changed' });
  expect(JSON.stringify(listed)).not.toContain('/home/rohit');
});

test('a session calling again is the same session, written at most every two minutes', async () => {
  const w = await world();
  const session = { cli: 'claude', id: A, cwd: 'atlas' };
  await w.http({ action: 'checkin', session });
  const [first] = await w.rows();
  await w.http({ action: 'issues', session });
  await w.http({ action: 'checkin', session });
  const [again] = await w.rows();
  expect(await w.rows()).toHaveLength(1);
  expect(again).toMatchObject({ _id: first._id, handle: '7f3a', lastSeenAt: first.lastSeenAt });

  // Two minutes on, or in another folder, it is written again.
  await w.t.run(async (ctx: any) => ctx.db.patch('liveSessions', first._id, { lastSeenAt: first.lastSeenAt - 3 * 60_000 }));
  await w.http({ action: 'issues', session });
  expect((await w.rows())[0].lastSeenAt).toBeGreaterThan(first.lastSeenAt - 3 * 60_000);
  await w.http({ action: 'issues', session: { ...session, cwd: 'krnl-os' } });
  expect((await w.rows())[0].cwd).toBe('krnl-os');
});

test('a call with no session works as before and adds none; a malformed one is refused and adds none', async () => {
  const w = await world();
  expect((await w.http({ action: 'checkin' })).status).toBe(200);
  for (const session of [
    { cli: 'cursor', id: A },
    { cli: 'claude' },
    { cli: 'claude', id: A, extra: 1 },
    { cli: 'claude', id: A, cwd: 7 },
    'abc',
    [A],
  ]) {
    const r = await w.http({ action: 'checkin', session });
    expect(r, JSON.stringify(session)).toMatchObject({ status: 400, error: { code: 'bad_request', message: expect.stringMatching(/^session must be/) } });
  }
  // A well-formed object whose id is not a CLI's session id.
  expect(await w.http({ action: 'checkin', session: { cli: 'claude', id: 'x/../y' } })).toMatchObject({
    status: 400,
    error: { message: 'session.id must be the CLI’s own session id' },
  });
  expect(await w.rows()).toEqual([]);
});

test('refused or throttled calls leave the session heartbeat alone', async () => {
  const w = await world();
  const session = { cli: 'claude', id: A, cwd: 'atlas' };
  await w.http({ action: 'checkin', session });
  const [first] = await w.rows();
  const old = first.lastSeenAt - 3 * 60_000;
  const keyHash = await sha256(w.key);
  await w.t.run(async (ctx: any) => ctx.db.patch('liveSessions', first._id, { lastSeenAt: old }));
  expect((await w.http({ action: 'issue_update', args: { id: 'MISSING-1', status: 'done' }, session })).status).toBe(404);
  expect((await w.rows())[0].lastSeenAt).toBe(old);

  const { key } = await w.owner.mutation(api.keys.createWorkspaceKey, { workspaceId: w.ws, name: 'Reader', projectIds: [w.projectId], level: 'read', days: 1 });
  expect((await w.http({ agent: 'Reader', action: 'issue_update', args: { id: 'MISSING-1', status: 'done' }, session: { ...session, id: B } }, key)).status).toBe(403);
  expect(await w.rows()).toHaveLength(1);

  // The read budget refills a turn a second, so the clock is held still from using it up to the refusal.
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await w.t.run(async (ctx) => limiter.limit(ctx, 'agentRead', { key: keyHash, count: 60 }));
    expect((await w.http({ action: 'issues', session })).status).toBe(429);
  } finally {
    vi.useRealTimers();
  }
  expect((await w.rows())[0].lastSeenAt).toBe(old);
});

test('another session’s open notices cannot consume the session push budget', async () => {
  const w = await world();
  for (const id of [A, B]) await w.http({ action: 'checkin', session: { cli: 'claude', id } });
  const sessions = await w.rows();
  const mine = sessions.find((s) => s.cliSessionId === A);
  const sibling = sessions.find((s) => s.cliSessionId === B);
  const since = Date.now() - 1000;
  const expected = await w.t.run(async (ctx) => {
    const notice = { workspaceId: w.ws, recipientId: mine.agentId, actorId: mine.ownerId, kind: 'mention' as const, title: 'An inbox item' };
    for (let i = 0; i < 501; i++) await ctx.db.insert('notifications', { ...notice, sessionId: sibling._id });
    await ctx.db.insert('notifications', { ...notice, sessionId: mine._id, doneAt: Date.now() });
    return await ctx.db.insert('notifications', { ...notice, sessionId: mine._id });
  });
  const pushed = await w.t.query(api.agentLive.sessionPush, { token: w.key, agent: 'claude-code@rog', session: A, since });
  expect(pushed.map((n) => n.id)).toEqual([expected]);
});

test('only the device owner is shown its sessions', async () => {
  const w = await world();
  await w.http({ action: 'checkin', session: { cli: 'claude', id: A, cwd: 'atlas' } });
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, role: 'admin' });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  expect(await w.mine()).toHaveLength(1);
  expect(await sam.query(api.liveSessions.mine, { workspaceId: w.ws })).toEqual([]);

  // Sam's own device lists only Sam's.
  const { key: samKey } = await sam.mutation(api.keys.create, { workspaceId: w.ws, label: 'Sam laptop' });
  await w.http({ agent: 'claude-code@sam', action: 'checkin', session: { cli: 'claude', id: B, cwd: 'notes' } }, samKey);
  expect((await sam.query(api.liveSessions.mine, { workspaceId: w.ws })).map((s) => s.cwd)).toEqual(['notes']);
  expect((await w.mine()).map((s) => s.cwd)).toEqual(['atlas']);
});

test('a session shows the issue it holds only while its owner may see issues there (kob-455)', async () => {
  const w = await world();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, role: 'admin' });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const { key: samKey } = await sam.mutation(api.keys.create, { workspaceId: w.ws, label: 'Sam laptop' });
  await w.http({ agent: 'claude-code@sam', action: 'checkin', session: { cli: 'claude', id: B, cwd: 'notes' } }, samKey);
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const { id: issueId } = await w.owner.mutation(api.issues.create, { projectId: w.projectId, title: 'Held by a session' });
  await w.t.run(async (ctx: any) => {
    const session = (await ctx.db.query('liveSessions').take(10)).find((s: any) => s.cwd === 'notes');
    await ctx.db.patch('issues', issueId, { claim: { memberId: id('claude-code@sam'), at: Date.now(), sessionId: session._id } });
    await ctx.db.patch('liveSessions', session._id, { issueId });
  });
  const shown = async () => (await sam.query(api.liveSessions.mine, { workspaceId: w.ws }))[0].issue?.title;
  expect(await shown()).toBe('Held by a session');
  // No longer an admin, and with no Issues access in the project: the session is still listed, its issue is not.
  await w.owner.mutation(api.members.setRole, { memberId: id('Sam'), role: 'member' });
  await w.owner.mutation(api.members.setAccess, { memberId: id('Sam'), perms: { chat: 'edit', issues: 'none', docs: 'edit', boards: 'edit', agents: 'edit' } });
  expect(await sam.query(api.liveSessions.mine, { workspaceId: w.ws })).toHaveLength(1);
  expect(await shown()).toBeUndefined();
  await w.owner.mutation(api.members.setAccess, { memberId: id('Sam'), perms: { chat: 'edit', issues: 'view', docs: 'edit', boards: 'edit', agents: 'edit' } });
  expect(await shown()).toBe('Held by a session');
});

test('a run, which has its own token, records no session', async () => {
  const w = await world();
  const tokenHash = await sha256(w.key);
  const runner = (action: string, args: Record<string, unknown>) =>
    w.t.mutation(internal.agentApi.call, { tokenHash, agent: 'lead@rog', action, args }) as Promise<any>;
  await runner('runner_poll', { device: 'rog', agents: ['lead@rog'], sealed: true, levels: true });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const lead: Id<'members'> = members.find((m) => m.member.name === 'lead@rog')!.member._id;
  const general = (await w.owner.query(api.workspaces.get, { workspaceId: w.ws }))!.channels.find((c) => c.name === 'general')!._id;
  await w.owner.mutation(api.messages.send, { channelId: general, body: `<@${lead}> say hello` });
  const run = await w.t.run(async (ctx: any) => ctx.db.query('runs').withIndex('by_agentId_and_status', (q: any) => q.eq('agentId', lead).eq('status', 'queued')).first());
  const { token } = await runner('run_claim', { id: run._id, device: 'rog', runner: 'r1', hold: true, levels: true });
  expect((await w.http({ agent: 'lead@rog', action: 'checkin', session: { cli: 'claude', id: A } }, token)).status).toBe(200);
  expect(await w.rows()).toEqual([]);
});

test('done and reopen use the same live session routing as checkin', async () => {
  const w = await world();
  const session = (id: string) => ({ cli: 'claude', id });
  for (const id of [A, B]) await w.http({ action: 'checkin', session: session(id) });
  const own = (await w.rows()).find((s) => s.cliSessionId === A);
  const [open, done] = await w.t.run(async (ctx) => {
    const notice = { workspaceId: w.ws, recipientId: own.agentId, sessionId: own._id, kind: 'mention' as const, title: 'Routed to A' };
    return [await ctx.db.insert('notifications', notice), await ctx.db.insert('notifications', { ...notice, doneAt: Date.now() })];
  });
  for (const [id, mark] of [[open, true], [done, false]] as const) {
    expect(await w.http({ action: 'done', session: session(B), args: { id, done: mark } })).toMatchObject({
      status: 404, error: { message: 'No such inbox item' },
    });
    expect(await w.http({ action: 'done', session: session(B), args: { ids: [id], done: mark } })).toMatchObject({
      status: 200, result: mark ? { done: 0 } : { reopened: 0 },
    });
  }
  expect(await w.http({ action: 'done', session: session(A), args: { id: open } })).toMatchObject({ status: 200 });
  await w.http({ action: 'session_end', session: session(A) });
  expect(await w.http({ action: 'done', session: session(B), args: { ids: [done], done: false } })).toMatchObject({
    status: 200, result: { reopened: 1 },
  });
});
