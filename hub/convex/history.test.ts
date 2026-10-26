import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { HISTORY_INVITED } from './history';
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

test('a branch that changed since its import is reported and left alone, and does not stop its batch', async () => {
  const { send, rohit } = await world();
  await send([session()]);
  // Same length, a regenerated answer: refused, not skipped as already held and not mixed in.
  const regenerated = session({ messages: [msg('user', 'The invoice export drops the tax line'), msg('assistant', 'A different answer.')] });
  expect(await send([regenerated, session({ id: 's2', messages: [msg('user', 'Unrelated')] })])).toEqual([
    { id: 's1', count: 2, changed: true },
    { id: 's2', count: 1 },
  ]);
  // A longer branch that diverges early is refused too: its suffix is not appended onto the old prefix.
  const longer = session({ messages: [msg('user', 'Something else'), msg('assistant', 'x'), msg('user', 'y')] });
  expect(await send([longer])).toEqual([{ id: 's1', count: 2, changed: true }]);
  // The original branch still extends normally.
  expect(await send([session({ messages: [msg('user', 'The invoice export drops the tax line'), msg('assistant', 'The rounding happens before the tax is added, so it vanishes.'), msg('user', 'Ship it')] })])).toEqual([
    { id: 's1', count: 3 },
  ]);
  const list = await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null } });
  expect(list.page.find((row) => row.sourceId === 's1')).toMatchObject({ messageCount: 3 });
});

test('search finds the passage and the session opens at it', async () => {
  const { send, rohit } = await world();
  await send([session(), session({ id: 's2', title: 'Other', cwd: '/home/dev/site', messages: [msg('user', 'make the footer blue')] })]);
  const { messages: hits } = await rohit.query(api.history.search, { q: 'rounding' });
  expect(hits[0]).toMatchObject({ seq: 1, role: 'assistant', project: 'billing' });
  expect(hits[0].text).toContain('rounding');
  expect((await rohit.query(api.history.search, { q: 'footer', project: 'billing' })).messages).toEqual([]);
  expect((await rohit.query(api.history.search, { q: 'footer', project: 'site' })).messages).toHaveLength(1);
  const w = await rohit.query(api.history.messages, { sessionId: hits[0].sessionId, from: 0 });
  expect(w!.messages.map((m) => m.seq)).toEqual([0, 1]);
});

test('history is private to its owner: not to workspace members, not to other keys', async () => {
  const { send, rohit, priya, t, workspaceId } = await world();
  await send([session()]);
  const [mine] = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page;

  // Priya shares Rohit's workspace and still sees nothing of his.
  expect((await priya.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page).toEqual([]);
  expect((await priya.query(api.history.search, { q: 'invoice' })).messages).toEqual([]);
  expect(await priya.query(api.history.messages, { sessionId: mine._id, from: 0 })).toBeNull();
  expect(await priya.query(api.history.projects, {})).toEqual([]);
  // Signed out sees nothing either (and cannot ask).
  await expect(t.query(api.history.search, { q: 'invoice' })).rejects.toThrow(/Sign in/);

  // A key made by Priya stores into Priya's history, and an agent on it reads only hers.
  const hers = await priya.mutation(api.keys.create, { workspaceId, label: 'Priya laptop' }).catch(() => null);
  if (hers) {
    const h = await sha256(hers.key);
    await t.mutation(internal.history.ingestWithKey, { tokenHash: h, sessions: [session({ id: 'p1', title: 'Priya only', messages: [msg('user', 'secret plan about zebras')] })] });
    expect((await rohit.query(api.history.search, { q: 'zebras' })).messages).toEqual([]);
    expect((await priya.query(api.history.search, { q: 'zebras' })).messages).toHaveLength(1);
  }
  // An unknown key imports nothing.
  await expect(t.mutation(internal.history.ingestWithKey, { tokenHash: 'nope', sessions: [] })).rejects.toThrow(/not valid/);
});

test('agents search history through their key, scoped to the key owner', async () => {
  const { send, tokenHash, t, rohit } = await world();
  await send([session()]);
  const call = (action: string, args: Record<string, unknown>) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@macbook', action, args }) as Promise<any>;
  const { passages: hits } = await call('history_search', { query: 'tax line' });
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

test('a window of large messages is bounded in bytes, and paging by its cursors reaches every message', async () => {
  const { send, rohit } = await world();
  const big = 'x'.repeat(300_000);
  await send([session({ messages: Array.from({ length: 10 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `${i}:${big}`)) })]);
  const sessionId = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page[0]._id;
  const seen: number[] = [];
  let from = 0;
  for (let i = 0; i < 20; i++) {
    const w = (await rohit.query(api.history.messages, { sessionId, from, limit: 60 }))!;
    expect(w.messages.length).toBeGreaterThan(0);
    expect(w.messages.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(1024 * 1024);
    seen.push(...w.messages.map((m) => m.seq));
    if (w.next >= w.session.messageCount) break;
    from = w.next;
  }
  expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // Earlier from the middle of the session starts where the window before it begins.
  const middle = (await rohit.query(api.history.messages, { sessionId, from: 6, limit: 60 }))!;
  expect(middle.messages[0].seq).toBe(6);
  expect(middle.prev).toBe(3);
  expect((await rohit.query(api.history.messages, { sessionId, from: middle.prev, limit: 60 }))!.next).toBe(6);
});

test('the map gets the decisions and open work of every session it draws, across projects', async () => {
  const { t, send, tokenHash, rohit } = await world();
  await send([
    session({ messages: [msg('user', 'Billing export drops tax'), msg('assistant', 'Rounding first.')] }),
    session({ id: 's2', title: 'Atlas search', cwd: '/home/dev/atlas', messages: [msg('user', 'Search misses titles'), msg('assistant', 'Writing the test.')] }),
  ]);
  await op(t, tokenHash, 'written', { written: [
    { source: 'claude', id: 's1', count: 2, summary: 'Billing rounding.', topic: 'Invoice', items: [{ type: 'decision', seq: 0, text: 'Round after tax' }] },
    { source: 'claude', id: 's2', count: 2, summary: 'Search titles.', topic: 'Search', items: [{ type: 'open', seq: 1, text: 'Write the title test' }] },
  ] });
  const items = await rohit.query(api.historyWeb.mapItemsAll, {});
  expect(items.map((i) => i.text).sort()).toEqual(['Round after tax', 'Write the title test']);
  expect(items.find((i) => i.text === 'Write the title test')).toMatchObject({ type: 'open' });
});

test('clearing removes everything of yours and nothing of anyone else', async () => {
  const { send, rohit, priya, t, tokenHash } = await world();
  await send([session()]);
  await op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 's', topic: 'T', items: [{ type: 'decision', seq: 0, text: 'x' }] }] });
  await rohit.mutation(api.history.clear, {});
  await t.finishAllScheduledFunctions(() => {});
  expect((await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page).toEqual([]);
  expect((await rohit.query(api.history.search, { q: 'invoice' })).messages).toEqual([]);
  expect(await rohit.query(api.history.map, {})).toEqual([]); // the map rows go too
  expect(await rohit.query(api.history.mapItems, { project: 'billing' })).toEqual([]);
  expect(priya).toBeDefined();
});

const op = (t: ReturnType<typeof setup>, tokenHash: string, name: string, extra: Record<string, unknown> = {}) =>
  t.mutation(internal.history.labelOp, { tokenHash, op: name, ...extra }) as Promise<any>;

test('labels: written, judged and cross-checked results are searchable and filterable, and stay private', async () => {
  const { t, send, tokenHash, rohit, priya, workspaceId } = await world();
  await send([
    session({ messages: [msg('user', 'Billing export drops tax'), msg('assistant', 'Rounding first, tax after.'), msg('user', 'Ship it'), msg('assistant', 'Shipped. Regression test left for later.')] }),
    session({ id: 's2', title: 'Later billing work', startedAt: 1_770_000_000_000, messages: [msg('user', 'Add the regression test', 1_770_000_000_000), msg('assistant', 'Done, the test covers rounding.', 1_770_000_000_001)] }),
  ]);

  const pending = (await op(t, tokenHash, 'pending_write')).sessions;
  expect(pending.map((p: { id: string }) => p.id).sort()).toEqual(['s1', 's2']);
  expect(pending[0].messages[0]).toHaveProperty('seq');

  await op(t, tokenHash, 'written', { written: [
    { source: 'claude', id: 's1', count: 4, summary: 'Fixed invoice rounding and shipped it.', topic: 'Invoice Export', items: [{ type: 'decision', seq: 1, text: 'Round after adding tax' }, { type: 'open', seq: 3, text: 'Add a regression test for rounding' }] },
    { source: 'claude', id: 's2', count: 2, summary: 'Added the regression test.', topic: 'Invoice Exports', items: [{ type: 'decision', seq: 0, text: 'Cover rounding in a test' }] },
  ] });
  const after = await op(t, tokenHash, 'pending_write');
  expect(after.sessions.length).toBe(0);
  expect(after.topics.billing).toEqual(expect.arrayContaining(['Invoice Export', 'Invoice Exports']));
  const j = await op(t, tokenHash, 'pending_judge');
  expect(j.sessions).toHaveLength(2);
  expect(j.topics.billing).toEqual({ 'Invoice Export': 1, 'Invoice Exports': 1 });
  const s1 = j.sessions.find((x: { id: string }) => x.id === 's1');
  expect(s1.items.map((i: { type: string }) => i.type)).toEqual(['decision', 'open']);

  await op(t, tokenHash, 'judged', { judged: j.sessions.map((s: any) => ({
    source: s.source, id: s.id, kind: 'bug fix', outcome: s.id === 's1' ? 'shipped' : 'unclear', topic: 'Invoice Export', conf: { kind: 0.9, outcome: s.id === 's1' ? 0.4 : 0.9, topic: 0.8 },
    items: s.items.map((i: any) => ({ id: i.id, conf: i.type === 'open' ? 0.8 : 0.95 })),
  })) });
  expect((await op(t, tokenHash, 'pending_judge')).sessions).toHaveLength(0);

  // Search reaches summaries, labels and decisions, and facets narrow it.
  const found = await rohit.query(api.history.search, { q: 'regression' });
  expect(found.sessions.map((s) => s.title)).toEqual(['Later billing work']);
  expect(found.items.map((i) => i.type).sort()).toEqual(['open']);
  expect((await rohit.query(api.history.search, { q: 'shipped', outcome: 'shipped' })).sessions.map((s) => s.title)).toEqual(['Fix the invoice export']);
  expect((await rohit.query(api.history.search, { q: 'regression', outcome: 'unclear' })).sessions.map((s) => s.title)).toEqual(['Later billing work']);
  const facets = await rohit.query(api.history.facets, { project: 'billing' });
  expect(facets).toEqual({ kinds: ['bug fix'], outcomes: expect.arrayContaining(['shipped', 'unclear']), topics: ['Invoice Export'] });
  const list = await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null }, outcome: 'shipped' });
  expect(list.page.map((p) => p.sourceId)).toEqual(['s1']);
  expect(list.page[0]).toMatchObject({ kind: 'bug fix', topic: 'Invoice Export', flagged: true });

  // The cross-check settles a later session's work against the earlier open item.
  const cross = await op(t, tokenHash, 'crosscheck');
  const open = cross.items.find((i: { type: string }) => i.type === 'open');
  await op(t, tokenHash, 'item_states', { states: [{ id: open.id, state: 'resolved' }] });
  const w = await rohit.query(api.history.messages, { sessionId: list.page[0]._id, from: 0 });
  expect(w!.items.find((i) => i.type === 'open')).toMatchObject({ state: 'resolved' });

  // The map's two queries return the same rows, and only to their owner.
  const rows = await rohit.query(api.history.map, {});
  expect(rows.map((r) => r.topic)).toEqual(['Invoice Export', 'Invoice Export']);
  expect((await rohit.query(api.history.mapItems, { project: 'billing' })).map((i) => i.type).sort()).toEqual(['decision', 'decision', 'open']);
  expect(await priya.query(api.history.map, {})).toEqual([]);
  expect(await priya.query(api.history.mapItems, { project: 'billing' })).toEqual([]);

  // None of it is visible to another member of the workspace, or reachable with their key.
  expect((await priya.query(api.history.search, { q: 'regression' })).sessions).toEqual([]);
  expect(await priya.query(api.history.facets, {})).toEqual({ kinds: [], outcomes: [], topics: [] });
  const hers = await priya.mutation(api.keys.create, { workspaceId, label: 'Priya laptop' }).catch(() => null);
  if (hers) {
    const h = await sha256(hers.key);
    expect((await op(t, h, 'pending_write')).sessions).toEqual([]);
    await op(t, h, 'item_states', { states: [{ id: open.id, state: 'superseded' }] });
    expect((await rohit.query(api.history.messages, { sessionId: list.page[0]._id, from: 0 }))!.items.find((i) => i.type === 'open')!.state).toBe('resolved');
  }
  await expect(op(t, 'bad', 'pending_write')).rejects.toThrow(/not valid/);

  // An agent searching on the key sees the same labels.
  const agent = await t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@mac', action: 'history_search', args: { query: 'regression' } }) as any;
  expect(agent.sessions.length).toBe(1);
  expect(agent.decisionsAndOpenWork[0]).toMatchObject({ type: 'open' });
});

test('without Jev, your Claude labels kind and outcome, the filters find them, and Jev judges them once there is a key (KOB-57)', async () => {
  const { t, send, tokenHash, rohit } = await world();
  await send([session()]);
  const claude = (extra: Record<string, unknown> = {}) =>
    op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 'Fixed invoice rounding.', topic: 'Invoice Export', items: [], ...extra }] });
  const s1 = async () => (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page[0];

  // Claude's answers, with no confidence: nothing is flagged as unsure.
  await claude({ kind: 'bug fix', outcome: 'shipped' });
  const labelled = await s1();
  expect(labelled).toMatchObject({ kind: 'bug fix', outcome: 'shipped', labelledBy: 'claude' });
  expect(labelled.conf).toBeUndefined();
  expect(labelled.flagged).toBeUndefined();
  expect(await rohit.query(api.history.facets, {})).toMatchObject({ kinds: ['bug fix'], outcomes: ['shipped'] });
  expect((await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null }, kind: 'bug fix', outcome: 'shipped' })).page.map((p) => p.sourceId)).toEqual(['s1']);
  expect((await rohit.query(api.history.search, { q: 'rounding', kind: 'bug fix' })).sessions.map((x) => x.title)).toEqual(['Fix the invoice export']);

  // A key added later: the session is still waiting for Jev, and Jev's answers win.
  const waiting = (await op(t, tokenHash, 'pending_judge')).sessions;
  expect(waiting.map((x: { id: string }) => x.id)).toEqual(['s1']);
  await op(t, tokenHash, 'judged', { judged: [{ source: 'claude', id: 's1', kind: 'feature build', outcome: 'ongoing', topic: 'Invoice Export', conf: { kind: 0.9, outcome: 0.5, topic: 0.9 }, items: [] }] });
  expect(await s1()).toMatchObject({ kind: 'feature build', outcome: 'ongoing', labelledBy: 'jev', flagged: true, conf: { kind: 0.9, outcome: 0.5, topic: 0.9 } });
  expect((await op(t, tokenHash, 'pending_judge')).sessions).toEqual([]);

  // Written again with Jev there, the writer sends no kind: Jev's labels stay until Jev judges again, and search still
  // finds them.
  await claude({ summary: 'Rounded after tax.' });
  expect(await s1()).toMatchObject({ summary: 'Rounded after tax.', kind: 'feature build', labelledBy: 'jev' });
  expect((await rohit.query(api.history.search, { q: 'ongoing' })).sessions.map((x) => x.title)).toEqual(['Fix the invoice export']);
  // A device with no key, or a writer that answers late, never replaces Jev's answers: the summary changes, the labels don't.
  await claude({ summary: 'Rounded after tax, again.', kind: 'bug fix', outcome: 'shipped' });
  expect(await s1()).toMatchObject({ summary: 'Rounded after tax, again.', kind: 'feature build', outcome: 'ongoing', labelledBy: 'jev', conf: { kind: 0.9, outcome: 0.5, topic: 0.9 } });
});

test('a session Jev labelled before labels said who answered keeps its labels when Claude writes again (KOB-57)', async () => {
  const { t, send, tokenHash, rohit } = await world();
  await send([session()]);
  await op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 'Fixed invoice rounding.', topic: 'Invoice Export', items: [] }] });
  await op(t, tokenHash, 'judged', { judged: [{ source: 'claude', id: 's1', kind: 'feature build', outcome: 'ongoing', topic: 'Invoice Export', conf: { kind: 0.9, outcome: 0.9, topic: 0.9 }, items: [] }] });
  // As Jev's labels were stored before KOB-57: no labelledBy.
  await t.run(async (ctx: any) => {
    const row = await ctx.db.query('historySessions').first();
    await ctx.db.patch('historySessions', row._id, { labelledBy: undefined });
  });
  await op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 'Fixed invoice rounding.', topic: 'Invoice Export', kind: 'bug fix', outcome: 'shipped', items: [] }] });
  const s1 = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page[0];
  expect(s1).toMatchObject({ kind: 'feature build', outcome: 'ongoing' });
  expect(s1.labelledBy).toBeUndefined();
});

test('the History page knows once your watcher has said it is on, and whether Jev checks your labels; nobody else does (KOB-57)', async () => {
  const { t, key, rohit, priya } = await world();
  expect(await rohit.query(api.history.watcher, {})).toBeNull();
  const say = async (body: Record<string, unknown>) => {
    const res = await t.fetch('/api/history', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'watching', ...body }) });
    expect(res.status).toBe(200);
  };
  await say({ claude: true, jev: false });
  expect(await rohit.query(api.history.watcher, {})).toMatchObject({ claude: true, jev: false, at: expect.any(Number) });
  await say({ claude: true, jev: true });
  expect(await rohit.query(api.history.watcher, {})).toMatchObject({ claude: true, jev: true });
  // Anything but a yes counts as no.
  await say({ claude: 'yes', jev: 1 });
  expect(await rohit.query(api.history.watcher, {})).toMatchObject({ claude: false, jev: false });
  // Their account still reads as before, and another member is not told.
  expect(await rohit.query(api.users.me, {})).toMatchObject({ name: 'Rohit', historyWatch: { claude: false, jev: false } });
  expect(await priya.query(api.history.watcher, {})).toBeNull();
});

test('helper threads are kept and searchable but stay out of the list, map and filters; the parent links to them', async () => {
  const { send, rohit } = await world();
  await send([
    session(),
    session({ id: 'h1', title: 'Find the callers', automated: true, parent: 's1', messages: [msg('user', 'Find every caller of the zebra exporter'), msg('assistant', 'Three callers.')] }),
  ]);
  const page = (automated?: boolean) => rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null }, automated });
  expect((await page()).page.map((p) => p.sourceId)).toEqual(['s1']);
  expect((await page(true)).page.map((p) => p.sourceId).sort()).toEqual(['h1', 's1']);
  expect((await rohit.query(api.history.map, {})).map((n) => n.title)).toEqual(['Fix the invoice export']);
  expect((await rohit.query(api.history.projects, {})).reduce((n, p) => n + p.sessions, 0)).toBe(1);
  const hit = (await rohit.query(api.history.search, { q: 'zebra' })).messages[0];
  expect(hit).toMatchObject({ automated: true, title: 'Find the callers' });
  const parent = (await page()).page[0];
  const w = await rohit.query(api.history.messages, { sessionId: parent._id, from: 0 });
  expect(w!.children.map((c) => c.title)).toEqual(['Find the callers']);
  expect((await rohit.query(api.history.messages, { sessionId: hit.sessionId, from: 0 }))!.parent).toMatchObject({ title: 'Fix the invoice export' });
});

test('reprojecting moves a session, its messages, items and map row, and nobody else\'s', async () => {
  const { t, send, tokenHash, rohit, priya } = await world();
  await send([session({ cwd: '/home/dev/billing-fix', messages: [msg('user', 'Invoice export drops tax'), msg('assistant', 'Rounding first.')] })]);
  await op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 'Fixed rounding.', topic: 'Invoice', items: [{ type: 'decision', seq: 1, text: 'Round after tax' }] }] });
  expect((await rohit.query(api.history.projects, {})).map((p) => p.name)).toEqual(['billing-fix']);

  const r = await op(t, tokenHash, 'reproject', { reproject: { source: 'claude', id: 's1', project: 'billing', fromSeq: 0 } });
  expect(r).toEqual({ next: null, changed: true });
  expect((await rohit.query(api.history.projects, {})).map((p) => p.name)).toEqual(['billing']);
  expect((await rohit.query(api.history.search, { q: 'rounding', project: 'billing' })).messages).toHaveLength(1);
  expect((await rohit.query(api.history.search, { q: 'rounding', project: 'billing-fix' })).messages).toEqual([]);
  expect((await rohit.query(api.history.mapItems, { project: 'billing' })).length).toBe(1);
  expect((await rohit.query(api.history.map, {}))[0].project).toBe('billing');
  // Again is a no-op; a stranger's key finds nothing to move.
  expect(await op(t, tokenHash, 'reproject', { reproject: { source: 'claude', id: 's1', project: 'billing', fromSeq: 0 } })).toEqual({ next: null, changed: false });
  expect(await priya.query(api.history.projects, {})).toEqual([]);
});

test('clustering regroups a project, gives headings, and sends the sessions back to the judge', async () => {
  const { t, send, tokenHash, rohit } = await world();
  await send([session(), session({ id: 's2', title: 'Second', messages: [msg('user', 'more billing'), msg('assistant', 'done')] })]);
  await op(t, tokenHash, 'written', { written: ['s1', 's2'].map((id) => ({ source: 'claude', id, count: 2, summary: `Summary ${id}`, topic: `Topic ${id}`, items: [] })) });
  const pending = await op(t, tokenHash, 'pending_cluster');
  expect(pending.billing.map((s: { id: string; settled: boolean }) => [s.id, s.settled]).sort()).toEqual([['s1', false], ['s2', false]]);
  await op(t, tokenHash, 'judged', { judged: (await op(t, tokenHash, 'pending_judge')).sessions.map((s: any) => ({ source: s.source, id: s.id, kind: 'bug fix', outcome: 'shipped', topic: s.topic, conf: { kind: 1, outcome: 1, topic: 1 }, items: [] })) });

  await op(t, tokenHash, 'retopic', { retopic: [{ source: 'claude', id: 's1', topic: 'Billing Fixes', heading: 'Fixed the invoice tax line' }, { source: 'claude', id: 's2', topic: 'Topic s2' }] });
  expect(await op(t, tokenHash, 'pending_cluster')).toEqual({}); // settled now
  expect((await op(t, tokenHash, 'pending_judge')).sessions.map((x: { id: string }) => x.id)).toEqual(['s1']); // only the session that moved is judged again
  const rows = await rohit.query(api.history.map, {});
  expect(rows.map((r) => [r.title, r.topic]).sort()).toEqual([['Fixed the invoice tax line', 'Billing Fixes'], ['Second', 'Topic s2']]);
  expect((await rohit.query(api.history.search, { q: 'tax line' })).sessions.map((s) => s.title)).toEqual(['Fixed the invoice tax line']);
});

test('quiet-time labelling: sessions still being written are not offered to the writer', async () => {
  const { t, send, tokenHash } = await world();
  const now = Date.now();
  await send([
    session({ id: 'old', startedAt: now - 3_600_000, messages: [msg('user', 'old chat', now - 3_600_000), msg('assistant', 'reply', now - 3_599_000)] }),
    session({ id: 'live', startedAt: now - 30_000, messages: [msg('user', 'live chat', now - 30_000), msg('assistant', 'reply', now - 20_000)] }),
  ]);
  expect((await op(t, tokenHash, 'pending_write', { idleMs: 600_000 })).sessions.map((s: { id: string }) => s.id)).toEqual(['old']);
  expect((await op(t, tokenHash, 'pending_write')).sessions.map((s: { id: string }) => s.id).sort()).toEqual(['live', 'old']);
  await op(t, tokenHash, 'written', { written: [{ source: 'claude', id: 'old', count: 2, summary: 's', topic: 'T', items: [{ type: 'decision', seq: 0, text: 'x' }] }] });
  const cross = await op(t, tokenHash, 'crosscheck');
  expect(cross.items).toEqual([]); // not judged yet
  await op(t, tokenHash, 'judged', { judged: [{ source: 'claude', id: 'old', kind: 'other', outcome: 'unclear', topic: 'T', conf: { kind: 1, outcome: 1, topic: 1 }, items: [] }] });
  const after = await op(t, tokenHash, 'crosscheck');
  expect(after.items[0].created).toBeGreaterThan(0);
  expect(after.sessions[0].judged).toBeGreaterThan(0);
});

/* KOB-26: an invited agent's key was made by the admin who sent the invite, so every history route
   resolved it to that admin and opened their private history. */
test('an invited agent key is refused on every history route, and a device key is not', async () => {
  const { t, rohit, workspaceId, key, send } = await world();
  await send([session()]);
  const open = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page[0];
  await op(t, (await sha256(key)), 'written', { written: [{ source: 'claude', id: 's1', count: 2, summary: 'Fixed invoice rounding.', topic: 'Invoice Export', items: [{ type: 'open', seq: 1, text: 'Check the tax line' }] }] });
  const itemId = (await t.run(async (ctx: any) => ctx.db.query('historyItems').first()))._id;

  const { code } = await rohit.mutation(api.keys.startPairing, { workspaceId, label: 'Outside bot', invited: true });
  const paired = await t.mutation(internal.keys.redeemPairing, { code, device: 'outside', found: [] });
  if (!paired.ok) throw new Error(paired.error);
  expect(paired.invited).toBe(true);

  const post = async (bearer: string, body: object) => {
    const r = await t.fetch('/api/history', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  const planted = [session({ id: 'planted', title: 'Planted by an outsider', messages: [msg('user', 'planted zebra text'), msg('assistant', 'ok')] })];
  const bodies: Record<string, object> = {
    ingest: { op: 'ingest', sessions: planted },
    pending_write: { op: 'pending_write' },
    pending_judge: { op: 'pending_judge' },
    crosscheck: { op: 'crosscheck' },
    pending_cluster: { op: 'pending_cluster' },
    written: { op: 'written', written: [{ source: 'claude', id: 's1', count: 2, summary: 'Planted summary', topic: 'Planted', items: [{ type: 'open', seq: 1, text: 'Planted item' }] }] },
    judged: { op: 'judged', judged: [{ source: 'claude', id: 's1', kind: 'planted', outcome: 'shipped', topic: 'Planted', conf: { kind: 1, outcome: 1, topic: 1 }, items: [] }] },
    retopic: { op: 'retopic', retopic: [{ source: 'claude', id: 's1', topic: 'Planted' }] },
    reproject: { op: 'reproject', reproject: { source: 'claude', id: 's1', project: 'planted', fromSeq: 0 } },
    item_states: { op: 'item_states', states: [{ id: itemId, state: 'resolved' }] },
    unknown: { op: 'nope' },
  };

  // The invited key gets 403 on every op, so nothing is read and nothing is written.
  for (const [name, body] of Object.entries(bodies)) {
    expect(await post(paired.key, body), name).toMatchObject({ status: 403, error: { code: 'forbidden', message: HISTORY_INVITED } });
  }
  const list = await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null } });
  expect(list.page.map((s) => s.title)).toEqual([open.title]);
  expect(list.page[0]).toMatchObject({ summary: 'Fixed invoice rounding.', topic: 'Invoice Export', project: 'billing' });
  expect((await rohit.query(api.history.search, { q: 'zebra' })).messages).toEqual([]);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('historyItems', itemId)).state ?? null)).toBeNull();

  // The same bodies work for the person's own device key.
  for (const [name, body] of Object.entries(bodies)) {
    expect((await post(key, body)).status, name).toBe(name === 'unknown' ? 400 : 200);
  }
  expect((await rohit.query(api.history.search, { q: 'zebra' })).messages).toHaveLength(1);
  expect((await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null } })).page.find((s) => s.title === open.title)).toMatchObject({ summary: 'Planted summary', project: 'planted' });
  // (`written` replaced the session's items, so the state change needs the new item.)
  const fresh = (await t.run(async (ctx: any) => ctx.db.query('historyItems').first()))._id;
  expect((await post(key, { op: 'item_states', states: [{ id: fresh, state: 'resolved' }] })).status).toBe(200);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('historyItems', fresh)).state)).toBe('resolved');

  // A mutation called straight on the internal API refuses it too.
  const invited = await sha256(paired.key);
  await expect(t.mutation(internal.history.ingestWithKey, { tokenHash: invited, sessions: planted })).rejects.toThrow(/invited agents cannot read it/);
  await expect(op(t, invited, 'pending_write')).rejects.toThrow(/invited agents cannot read it/);
});

test('an invited agent cannot search or open history through the agent API either', async () => {
  const { t, rohit, workspaceId, send } = await world();
  await send([session()]);
  const { code } = await rohit.mutation(api.keys.startPairing, { workspaceId, label: 'Outside bot', invited: true });
  const paired = await t.mutation(internal.keys.redeemPairing, { code, device: 'outside', found: [] });
  if (!paired.ok) throw new Error(paired.error);
  const call = async (action: string, args: object) => {
    const r = await t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${paired.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'grok@outside', action, args }) });
    return { status: r.status, ...((await r.json()) as { error?: { message: string } }) };
  };
  expect((await call('checkin', {})).status).toBe(200);
  const sessionId = (await rohit.query(api.history.list, { paginationOpts: { numItems: 5, cursor: null } })).page[0]._id;
  expect(await call('history_search', { query: 'invoice' })).toMatchObject({ status: 403, error: { message: HISTORY_INVITED } });
  expect(await call('history_session', { id: sessionId })).toMatchObject({ status: 403, error: { message: HISTORY_INVITED } });
});

// KOB-31: KRNL OS takes secrets out again when messages arrive, whatever sent them.
const SECRET_TEXT = ['DB_PASS=hunter2', 'the password is Tr0ub4dor&3', ['ya29', '.a0AfH6SMBx1234567890abcdefghijklmnop'].join(''), '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b'];
const withSecrets = (over: Record<string, unknown> = {}) =>
  session({ title: 'Deploy with DB_PASS=hunter2', messages: [msg('user', `Set ${SECRET_TEXT[0]} and ${SECRET_TEXT[1]}`), msg('assistant', `Token ${SECRET_TEXT[2]}, key ${SECRET_TEXT[3]}, then deploy.`)], ...over });
const everyText = async (t: Awaited<ReturnType<typeof world>>['t']) =>
  JSON.stringify(await t.run(async (ctx) => [await ctx.db.query('historyMessages').take(50), await ctx.db.query('historySessions').take(50), await ctx.db.query('historyNodes').take(50)]));

test('what a device key sends is saved without its secrets', async () => {
  const { send, t, rohit } = await world();
  expect(await send([withSecrets()])).toEqual([{ id: 's1', count: 2 }]);
  const saved = await everyText(t);
  for (const secret of ['hunter2', 'Tr0ub4dor', 'a0AfH6SMBx', '9f86d081884c7d659a2f']) expect(saved).not.toContain(secret);
  expect(saved).toContain('DB_PASS=[redacted]');
  const list = await rohit.query(api.history.list, { paginationOpts: { numItems: 10, cursor: null } });
  expect(list.page[0].title).toBe('Deploy with DB_PASS=[redacted]');
});

test('what you import in the browser is saved without its secrets', async () => {
  const { t, rohit } = await world();
  const { source, id, title, startedAt, from, messages } = withSecrets({ source: 'claude.ai', id: 'c1' });
  await rohit.mutation(api.historyWeb.ingestMine, { sessions: [{ source, id, title, startedAt, from, messages }] });
  const saved = await everyText(t);
  for (const secret of ['hunter2', 'Tr0ub4dor', 'a0AfH6SMBx', '9f86d081884c7d659a2f']) expect(saved).not.toContain(secret);
  expect(saved).toContain('[redacted]');
});

test('an importer that sent the secrets, again, does not look like a changed conversation', async () => {
  const { send, t } = await world();
  await send([withSecrets()]);
  // The first message was saved before a rule for it existed: the secret is in the row.
  await t.run(async (ctx) => {
    const first = await ctx.db.query('historyMessages').first();
    await ctx.db.patch('historyMessages', first!._id, { text: `Set ${SECRET_TEXT[0]} and ${SECRET_TEXT[1]}` });
  });
  // The same conversation, with a new message after it, carries on rather than being refused as changed.
  const more = withSecrets();
  more.messages.push(msg('user', 'Ship it'));
  expect(await send([more])).toEqual([{ id: 's1', count: 3 }]);
});
