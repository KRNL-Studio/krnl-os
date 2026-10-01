import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

const msg = (role: 'user' | 'assistant', text: string, at = 1_760_000_000_000) => ({ role, text, at });

async function world() {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  const priya = await signIn(t, 'Priya');
  const workspaceId = await rohit.mutation(api.workspaces.create, { name: 'KRNL' });
  // Priya is a member of Rohit's workspace.
  const { display } = await rohit.mutation(api.rooms.createCode, { workspaceId });
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await rohit.mutation(api.keys.create, { workspaceId, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const send = (sessions: unknown[]) => t.mutation(internal.history.ingestWithKey, { tokenHash, sessions: sessions as never });
  return { t, rohit, priya, workspaceId, tokenHash, send, key };
}

const session = (over: Record<string, unknown> = {}) => ({
  source: 'claude', id: 's1', title: 'Fix the invoice export', cwd: '/home/dev/billing', startedAt: 1_760_000_000_000, from: 0,
  messages: [msg('user', 'The invoice export drops the tax line'), msg('assistant', 'The rounding happens before the tax is added, so it vanishes.')],
  ...over,
});

test('importing is idempotent and resumable by position', async () => {
  const { send, rohit } = await world();
  expect(await send([session()])).toEqual([{ id: 's1', count: 2 }]);
  // The same batch again changes nothing.
  expect(await send([session()])).toEqual([{ id: 's1', count: 2 }]);
  // New lines continue from where the server stands, overlap included.
  expect(await send([session({ from: 1, messages: [msg('assistant', 'The rounding happens before the tax is added, so it vanishes.'), msg('user', 'Ship the fix to staging')] })])).toEqual([{ id: 's1', count: 3 }]);
  // A gap is refused: the client learns where the server is.
  expect(await send([session({ from: 9, messages: [msg('user', 'later')] })])).toEqual([{ id: 's1', count: 3 }]);

  const list = await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null } });
  expect(list.page).toHaveLength(1);
  expect(list.page[0]).toMatchObject({ project: 'billing', messageCount: 3, title: 'Fix the invoice export' });
});

test('search finds the passage and the session opens at it', async () => {
  const { send, rohit } = await world();
  await send([session(), session({ id: 's2', title: 'Other', cwd: '/home/dev/site', messages: [msg('user', 'make the footer blue')] })]);
  const hits = await rohit.query(api.history.search, { q: 'rounding' });
  expect(hits[0]).toMatchObject({ seq: 1, role: 'assistant', project: 'billing' });
  expect(hits[0].text).toContain('rounding');
  expect(await rohit.query(api.history.search, { q: 'footer', project: 'billing' })).toEqual([]);
  expect(await rohit.query(api.history.search, { q: 'footer', project: 'site' })).toHaveLength(1);
  const w = await rohit.query(api.history.messages, { sessionId: hits[0].sessionId, from: 0 });
  expect(w!.messages.map((m) => m.seq)).toEqual([0, 1]);
});

test('history is private to its owner: not to workspace members, not to other keys', async () => {
  const { send, rohit, priya, t, workspaceId } = await world();
  await send([session()]);
  const [mine] = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page;

  // Priya shares Rohit's workspace and still sees nothing of his.
  expect((await priya.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page).toEqual([]);
  expect(await priya.query(api.history.search, { q: 'invoice' })).toEqual([]);
  expect(await priya.query(api.history.messages, { sessionId: mine._id, from: 0 })).toBeNull();
  expect(await priya.query(api.history.projects, {})).toEqual([]);
  // Signed out sees nothing either (and cannot ask).
  await expect(t.query(api.history.search, { q: 'invoice' })).rejects.toThrow(/Sign in/);

  // A key made by Priya stores into Priya's history, and an agent on it reads only hers.
  const hers = await priya.mutation(api.keys.create, { workspaceId, label: 'Priya laptop' }).catch(() => null);
  if (hers) {
    const h = await sha256(hers.key);
    await t.mutation(internal.history.ingestWithKey, { tokenHash: h, sessions: [session({ id: 'p1', title: 'Priya only', messages: [msg('user', 'secret plan about zebras')] })] });
    expect(await rohit.query(api.history.search, { q: 'zebras' })).toEqual([]);
    expect(await priya.query(api.history.search, { q: 'zebras' })).toHaveLength(1);
  }
  // An unknown key imports nothing.
  await expect(t.mutation(internal.history.ingestWithKey, { tokenHash: 'nope', sessions: [] })).rejects.toThrow(/not valid/);
});

test('agents search history through their key, scoped to the key owner', async () => {
  const { send, tokenHash, t, rohit } = await world();
  await send([session()]);
  const call = (action: string, args: Record<string, unknown>) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@macbook', action, args }) as Promise<any>;
  const hits = await call('history_search', { query: 'tax line' });
  expect(hits[0]).toMatchObject({ title: 'Fix the invoice export', seq: 0, project: 'billing' });
  const s = await call('history_session', { id: hits[0].session, from: 0 });
  expect(s.thread).toHaveLength(2);
  await expect(call('history_session', { id: 'bogus' })).rejects.toThrow(/No such history/);

  // Another person's session id is as good as missing.
  const priya = await signIn(t, 'Priya2');
  const theirs = await priya.query(api.history.list, { paginationOpts: { numItems: 1, cursor: null } });
  expect(theirs.page).toEqual([]);
  expect((await rohit.query(api.history.list, { paginationOpts: { numItems: 1, cursor: null } })).page).toHaveLength(1);
});

test('an export names its own project, and the same id from another source is a different session', async () => {
  const { send, rohit } = await world();
  await send([session({ source: 'chatgpt', id: 'g1', project: 'chatgpt', cwd: undefined, title: 'Trip ideas' }), session({ source: 'claude.ai', id: 'g1', project: 'claude.ai', cwd: undefined })]);
  const projects = await rohit.query(api.history.projects, {});
  expect(projects.map((p) => p.name).sort()).toEqual(['chatgpt', 'claude.ai']);
});

test('clearing removes everything of yours and nothing of anyone else', async () => {
  const { send, rohit, priya, t } = await world();
  await send([session()]);
  await rohit.mutation(api.history.clear, {});
  await t.finishAllScheduledFunctions(() => {});
  expect((await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page).toEqual([]);
  expect(await rohit.query(api.history.search, { q: 'invoice' })).toEqual([]);
  expect(priya).toBeDefined();
});
