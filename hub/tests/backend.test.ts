// Exercise the browser cache against the real engine, including navigation away
// from a query while its rows are deleted. Only HTTP and Realtime are replaced.
import { afterEach, expect, test, vi } from 'vitest';
import { convexToJson, jsonToConvex } from 'convex/values';
import { api } from '../convex/_generated/api';
import { ConvexReactClient, nameOf } from '../src/backend/client';
import { depsOf, pathOf, runMutation, runQuery, writesOf } from '../server/engine/runtime';
import { setup, signIn } from './setup';

const broadcasts = vi.hoisted(() => new Map<string, (msg: any) => void>());
vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    channel(topic: string) {
      return {
        on(_type: string, _filter: any, callback: (msg: any) => void) {
          broadcasts.set(topic, callback);
          return this;
        },
        subscribe(callback: (status: string) => void) {
          callback('SUBSCRIBED');
        },
      };
    }
    setAuth() {
      return Promise.resolve();
    }
    removeChannel() {}
    disconnect() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  broadcasts.clear();
});

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'ROG Coordination' });
  const { id: issueId, key: issueKey } = await owner.mutation(api.issues.create, { projectId, title: 'Delete me' });
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    const results = [];
    for (const call of calls) {
      requests.push(call.path);
      await owner.withEngine(async (root) => {
        const args = jsonToConvex(call.args) as Record<string, any>;
        const value = await (call.kind === 'query' ? runQuery : runMutation)(root, pathOf(call.path), args);
        results.push({ status: 'success', value: convexToJson(value), deps: await depsOf(root), writes: await writesOf(root) });
      });
    }
    return Response.json({ results });
  });
  const client = new ConvexReactClient('', { realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
  return { t, owner, workspaceId, projectId, issueId, issueKey, client, requests };
}

test.each(['active', 'inactive', 'inactive broadcast'] as const)(
  'an %s issue list sees a delete without a reload',
  async (mode) => {
    const { t, owner, projectId, issueId, issueKey, client } = await world();
    const query = nameOf(api.issues.list);
    const args = { projectId };
    let off = client.subscribe(query, args, () => {});
    const rows = () => client.current(query, args).value?.rows;
    await expect.poll(rows, { timeout: 10_000 }).toHaveLength(1);
    if (mode !== 'active') off();

    if (mode === 'inactive broadcast') {
      t.notices.length = 0;
      await owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issueId }, confirm: issueKey });
      for (const notice of t.notices) broadcasts.get(notice.topic)?.({ payload: { tables: notice.tables } });
    } else {
      await client.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issueId }, confirm: issueKey });
    }
    if (mode !== 'active') off = client.subscribe(query, args, () => {});
    await expect.poll(rows, { timeout: 10_000 }).toEqual([]);
    off();
    await client.close();
  },
);

test('an unrelated write leaves an inactive issue list cached', async () => {
  const { workspaceId, projectId, client, requests } = await world();
  const query = nameOf(api.issues.list);
  const args = { projectId };
  let off = client.subscribe(query, args, () => {});
  await expect.poll(() => client.current(query, args).loaded, { timeout: 10_000 }).toBe(true);
  off();
  await client.mutation(api.channels.create, { workspaceId, name: 'Unrelated' });
  const before = requests.filter((p) => p === query).length;
  off = client.subscribe(query, args, () => {});
  await client.query(api.users.me, {}); // let the next HTTP batch complete
  expect(requests.filter((p) => p === query)).toHaveLength(before);
  off();
  await client.close();
});

test('a delete during an inactive query fetch cannot restore the old row', async () => {
  const { t, owner, projectId, issueId, issueKey, client } = await world();
  const query = nameOf(api.issues.list);
  const args = { projectId };
  let off = client.subscribe(query, args, () => {});
  const rows = () => client.current(query, args).value?.rows;
  await expect.poll(rows, { timeout: 10_000 }).toHaveLength(1);

  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transport = vi.mocked(fetch).getMockImplementation()!;
  let hold = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const response = await transport(url, init);
    if (hold && JSON.parse(init!.body as string).calls.some((c: any) => c.path === query)) {
      hold = false;
      arrived.resolve();
      await release.promise;
    }
    return response;
  });
  const broadcast = () => {
    for (const notice of t.notices) broadcasts.get(notice.topic)?.({ payload: { tables: notice.tables } });
  };
  t.notices.length = 0;
  await owner.mutation(api.issues.update, { issueId, title: 'Changed' });
  broadcast();
  await arrived.promise; // the old list's response is held in transit
  off();
  t.notices.length = 0;
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: issueId }, confirm: issueKey });
  broadcast();
  off = client.subscribe(query, args, () => {});
  release.resolve();
  await expect.poll(rows, { timeout: 10_000 }).toEqual([]);
  off();
  await client.close();
});

test.each(['active', 'inactive'] as const)('other deletes and archives update %s queries', async (mode) => {
  const { t, owner, workspaceId, projectId, client } = await world();
  const channelId = await owner.mutation(api.channels.create, { workspaceId, name: 'Temporary' });
  const messageId = await owner.mutation(api.messages.send, { channelId, body: 'Temporary' });
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  // Seed just the metadata; this test does not need the editor's scheduled seed.
  const docId = await t.run((ctx) =>
    ctx.db.insert('docs', {
      workspaceId,
      title: 'Temporary',
      markdown: '',
      createdBy: me._id,
      updatedBy: me._id,
      updatedAt: Date.now(),
      archived: false,
    }),
  );
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Temporary' });
  const memberId = await t.run((ctx) =>
    ctx.db.insert('members', { workspaceId, kind: 'human', name: 'Temporary', role: 'member' }),
  );
  await owner.mutation(api.boards.appendOps, {
    boardId,
    ops: [
      {
        hid: 'create',
        label: 'Add card',
        op: '{"type":"createCard","id":"card"}',
        inv: '{"type":"deleteCard","id":"card"}',
      },
    ],
  });

  async function check(
    ref: any,
    args: any,
    mutate: () => Promise<any>,
    assertBefore: (value: any) => void,
    assertAfter: (value: any) => void,
  ) {
    const query = nameOf(ref);
    let off = client.subscribe(query, args, () => {});
    await expect.poll(() => client.current(query, args).loaded, { timeout: 10_000 }).toBe(true);
    assertBefore(client.current(query, args).value);
    if (mode === 'inactive') off();
    await mutate();
    if (mode === 'inactive') off = client.subscribe(query, args, () => {});
    await expect
      .poll(() => client.current(query, args).value, { timeout: 10_000 })
      .toEqual(await owner.query(ref, args));
    assertAfter(client.current(query, args).value);
    off();
  }

  await check(
    api.messages.list,
    { channelId, paginationOpts: { numItems: 10, cursor: null } },
    () => client.mutation(api.messages.remove, { id: messageId }),
    (v) => expect(v.page).toHaveLength(1),
    (v) => expect(v.page).toEqual([]),
  );
  await check(
    api.docs.list,
    { workspaceId },
    () => client.mutation(api.docs.update, { docId, archived: true }),
    (v) => expect(v.docs).toHaveLength(1),
    (v) => expect(v.docs).toEqual([]),
  );
  // Card deletion is an appended board op, rather than a deleted database row.
  await check(
    api.boards.ops,
    { boardId, after: 0 },
    () =>
      client.mutation(api.boards.appendOps, {
        boardId,
        ops: [
          {
            hid: 'delete',
            label: 'Delete card',
            op: '{"type":"deleteCard","id":"card"}',
            inv: '{"type":"createCard","id":"card"}',
          },
        ],
      }),
    (v) => expect(v).toHaveLength(1),
    (v) => expect(v[1].op).toBe('{"type":"deleteCard","id":"card"}'),
  );
  await check(
    api.boards.list,
    { workspaceId },
    () => client.mutation(api.boards.update, { boardId, archived: true }),
    (v) => expect(v.boards).toHaveLength(1),
    (v) => expect(v.boards).toEqual([]),
  );
  await check(
    api.workspaces.get,
    { workspaceId },
    () => client.mutation(api.channels.remove, { channelId, confirm: '#temporary' }),
    (v) => expect(v.channels.some((c: any) => c._id === channelId)).toBe(true),
    (v) => expect(v.channels.some((c: any) => c._id === channelId)).toBe(false),
  );
  // Projects stay in the workspace result; the sidebar filters archived ones.
  await check(
    api.workspaces.get,
    { workspaceId },
    () => client.mutation(api.projects.update, { projectId, status: 'archived' }),
    (v) => expect(v.projects.find((p: any) => p.project._id === projectId).project.status).toBe('active'),
    (v) => expect(v.projects.find((p: any) => p.project._id === projectId).project.status).toBe('archived'),
  );
  await check(
    api.members.list,
    { workspaceId },
    () => client.mutation(api.members.remove, { memberId }),
    (v) => expect(v.some((m: any) => m.member._id === memberId)).toBe(true),
    (v) => expect(v.some((m: any) => m.member._id === memberId)).toBe(false),
  );
  await client.close();
});

test('private database notices refresh filter membership and totals without a reload', async () => {
  const { t, owner, workspaceId, client, requests } = await world();
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Leads',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Acme', amount: 2 },
      { title: 'Bee', amount: 7 },
    ],
  });
  const args = {
    databaseId,
    request: {
      filters: { propertyId: 'amount', op: 'gte', value: 5 },
      sorts: [{ propertyId: 'amount', direction: 'desc' }],
      totals: { amount: 'sum' },
    },
  };
  const name = nameOf(api.databases.view);
  const off = client.subscribe(name, args, () => {});
  const current = () => client.current(name, args).value;
  await expect.poll(() => current()?.rows.length).toBe(1);
  // The first load, then the refresh that joining the topic makes. Count only once both have gone out.
  await expect.poll(() => requests.filter((p) => p === name).length).toBe(2);
  const queriesBefore = requests.filter((p) => p === name).length;
  t.notices.length = 0;
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { amount: 10 } }] });
  const tables = t.notices.flatMap((notice) => notice.tables);
  expect(tables).toContain('databaseRows');
  expect(tables.some((table) => table.startsWith('databaseRow:'))).toBe(false);
  for (const notice of t.notices) broadcasts.get(notice.topic)?.({ payload: { tables: notice.tables } });
  await expect.poll(() => current()?.rows[0]?.values.amount).toBe(10);
  expect(current().rows).toHaveLength(2);
  expect(current().aggregates.amount).toBe(17);
  expect(requests.filter((p) => p === name)).toHaveLength(queriesBefore + 1);
  await client.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[1], values: { amount: 1 } }] });
  expect(current().rows).toHaveLength(1);
  expect(current().total).toBe(1);
  expect(current().aggregates.amount).toBe(10);
  expect(requests.filter((p) => p === name)).toHaveLength(queriesBefore + 2);
  expect(requests).not.toContain('databases:changedRows');
  off();
  await client.close();
});

test('live imports preserve paging and refetch only views in the changed database', async () => {
  const { owner, workspaceId, client, requests } = await world();
  const a = await owner.mutation(api.databases.create, { workspaceId, name: 'A' });
  const b = await owner.mutation(api.databases.create, { workspaceId, name: 'B' });
  const args = { databaseId: a, request: {} };
  const name = nameOf(api.databases.view);
  const off = client.subscribe(name, args, () => {});
  const current = () => client.current(name, args).value;
  await expect.poll(() => current()?.rows.length).toBe(0);
  await client.query(api.users.me, {}); // let the refresh that a new subscription makes go out first
  const before = requests.filter((p) => p === name).length;
  await client.mutation(api.databases.rowsAdd, { databaseId: b, rows: [{ title: 'Unrelated' }] });
  expect(requests.filter((p) => p === name)).toHaveLength(before);
  await client.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: Array.from({ length: 101 }, (_, i) => ({ title: `Lead ${i}` })),
  });
  expect(requests.filter((p) => p === name)).toHaveLength(before + 1);
  expect(current().rows).toHaveLength(100);
  expect(current().cursor).toBeTruthy();
  const next = await client.query(api.databases.view, { databaseId: a, request: { cursor: current().cursor } });
  expect(next.rows).toHaveLength(1);
  expect(next.rows[0].values.title).toBe('Lead 100');
  off();
  await client.close();
});

test('nested live pages retain parent context beyond the match limit and remove orphan context on refresh', async () => {
  const { owner, workspaceId, client, requests } = await world();
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Nested live' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Parent' }, { title: 'Matching child' }],
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  const args = { databaseId, request: { nested: true, search: 'Matching', limit: 1 } };
  const name = nameOf(api.databases.view);
  const off = client.subscribe(name, args, () => {});
  const current = () => client.current(name, args).value;
  await expect.poll(() => current()?.rows.length).toBe(2);
  await client.query(api.users.me, {}); // let the refresh that a new subscription makes go out first
  const before = requests.filter((p) => p === name).length;
  await client.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[1], values: { title: 'Matching edited' } }],
  });
  expect(current().rows).toHaveLength(2);
  expect(current().rows.find((r: any) => r._id === ids[0]).contextOnly).toBe(true);
  await client.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: { title: 'Updated parent' } }],
  });
  expect(current().rows.find((r: any) => r._id === ids[0]).values.title).toBe('Updated parent');
  expect(current().rows.find((r: any) => r._id === ids[1]).values.title).toBe('Matching edited');
  await client.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[1], values: { title: 'No match' } }],
  });
  expect(current().rows).toHaveLength(0);
  expect(current().total).toBe(0);
  expect(requests.filter((p) => p === name)).toHaveLength(before + 3);
  off();
  await client.close();
});

test('nested live parent expansion controls refresh when children are added or detached', async () => {
  const { owner, workspaceId, client, requests } = await world();
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Parent indicators' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Parent' }] });
  const args = { databaseId, request: { nested: true, search: 'Parent' } };
  const name = nameOf(api.databases.view);
  const off = client.subscribe(name, args, () => {});
  const current = () => client.current(name, args).value;
  await expect.poll(() => current()?.rows.length).toBe(1);
  expect(current().rows[0].hasChildren).toBe(false);
  // The first load, then the refresh that joining the topic makes. Count only once both have gone out.
  await expect.poll(() => requests.filter((p) => p === name).length).toBe(2);
  const before = requests.filter((p) => p === name).length;
  const child = await client.mutation(api.databaseSubitems.add, { databaseId, rowId: ids[0] });
  expect(current().rows[0].hasChildren).toBe(true);
  await client.mutation(api.databaseSubitems.setParent, { databaseId, rowId: child.ids[0], parentId: null });
  expect(current().rows[0].hasChildren).toBe(false);
  expect(requests.filter((p) => p === name)).toHaveLength(before + 2);
  off();
  await client.close();
});

test('private row notices refresh linked initial pages and their primed row subscriptions', async () => {
  const { t, owner, workspaceId, client, requests } = await world();
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Linked live' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Before' }] });
  const viewId = (await owner.query(api.databases.get, { databaseId })).views[0]._id;
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Dashboard' });
  await t.finishAllScheduledFunctions(() => {});
  const sourceArgs = { docId, databaseId, viewId, config: {} };
  const sourceName = nameOf(api.databaseLinked.open);
  const offSource = client.subscribe(sourceName, sourceArgs, () => {});
  const source = () => client.current(sourceName, sourceArgs).value;
  await expect.poll(() => source()?.status).toBe('ready');
  // The embed's load, then the refresh that joining its topic makes.
  await expect.poll(() => requests.filter((p) => p === sourceName).length).toBe(2);
  const args = { databaseId, request: { ...source().request, cursor: null, limit: 100 } };
  client.prime(api.databases.view, args, source().initial, { ref: api.databaseLinked.open, args: sourceArgs });
  const name = nameOf(api.databases.view);
  const offRows = client.subscribe(name, args, () => {});
  const rows = () => client.current(name, args).value;
  const before = requests.filter((p) => p === sourceName).length;
  t.notices.length = 0;
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: { title: 'After' } }],
  });
  for (const notice of t.notices) broadcasts.get(notice.topic)?.({ payload: { tables: notice.tables } });
  await expect.poll(() => rows()?.rows[0]?.values.title).toBe('After');
  await expect.poll(() => source().initial.rows[0].values.title).toBe('After');
  expect(requests.filter((p) => p === sourceName)).toHaveLength(before + 1);
  expect(requests.filter((p) => p === name)).toHaveLength(1);
  offRows();
  offSource();
  await client.close();
});

test('linked-only live nested pages refresh descendants when a computed root key changes', async () => {
  const { t, owner, workspaceId, client, requests } = await world();
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Computed nested live',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      {
        id: 'score',
        name: 'Score',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
      },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Parent', amount: 9 },
      { title: 'Matching child', amount: 2 },
    ],
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  const config = {
    sorts: [{ propertyId: 'score', direction: 'desc' }],
    filters: { propertyId: 'title', op: 'contains', value: 'Matching' },
  };
  const viewId = (await owner.query(api.databases.get, { databaseId })).views[0]._id;
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Dashboard' });
  await t.finishAllScheduledFunctions(() => {});
  const args = { docId, databaseId, viewId, config };
  const name = nameOf(api.databaseLinked.open);
  const off = client.subscribe(name, args, () => {});
  const rows = () => client.current(name, args).value?.initial?.rows;
  await expect.poll(() => client.current(name, args).value?.status).toBe('ready');
  expect(client.current(name, args).value.initial).toBeUndefined();
  await client.mutation(api.databases.prepareView, { databaseId, request: config });
  await expect.poll(() => rows()?.length).toBe(2);
  expect(rows().map((r: any) => r._id)).toEqual(ids);
  expect(rows()[1].nestedKeys[0]).toBe(18);
  const before = requests.filter((p) => p === name).length;
  await client.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { amount: 5 } }] });
  expect(rows().map((r: any) => r._id)).toEqual(ids);
  expect(rows()[0].contextOnly).toBe(true);
  expect(rows()[0].values.score).toBe(10);
  expect(rows()[1].nestedKeys[0]).toBe(10);
  expect(requests.filter((p) => p === name)).toHaveLength(before + 1);
  off();
  await client.close();
});
