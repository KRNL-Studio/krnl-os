// KOB-146: archiving, restoring, filing and deleting several pages, databases, boards, channels, projects and database
// rows at once, and duplicating rows. Each goes by its own rule; one that cannot is skipped, saying why.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { PURGE_BATCH } from './lib/purge';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const doc = (who: typeof owner, title: string, parentId?: Id<'docs'>) =>
    who.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title, ...(parentId ? { parentId } : {}) });
  const get = <T extends 'docs' | 'boards' | 'channels' | 'projects' | 'databases' | 'databaseRows'>(table: T, id: Id<T>) =>
    t.run((ctx) => ctx.db.get(table as never, id as never)) as Promise<Record<string, unknown> | null>;
  const settle = () => t.finishAllScheduledFunctions(() => {});
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    (await t.query(internal.agentApi.read, { tokenHash, agent: 'codex@mac', action, args })).result as any;
  return { t, owner, priya, ws, vale, doc, get, settle, call, read };
}

test('archive and restore several: each by its own rule, and a database or a channel for a member is skipped (KOB-146)', async () => {
  const { owner, priya, ws, vale, doc, get } = await world();
  const plan = await doc(priya, 'Plan');
  const sub = await doc(priya, 'Plan details', plan);
  const notes = await doc(owner, 'Notes');
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Map' });
  const database = await priya.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name: 'Venues' });
  const channel = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'launch' });

  const r = await priya.mutation(api.archive.setMany, {
    workspaceId: ws,
    archived: true,
    targets: [
      { kind: 'doc', id: plan },
      { kind: 'doc', id: notes },
      { kind: 'board', id: board },
      { kind: 'database', id: database },
      { kind: 'channel', id: channel },
    ],
  });
  expect(r).toEqual({
    done: 3,
    skipped: [
      { id: database, reason: 'a database is not archived: delete it forever instead' },
      { id: channel, reason: 'Only an owner or admin can archive a channel' },
    ],
  });
  // A page goes with the page it is beneath, as Archive does it alone.
  expect([(await get('docs', plan))?.archived, (await get('docs', sub))?.archived, (await get('docs', notes))?.archived]).toEqual([true, true, true]);
  expect((await get('boards', board))?.archived).toBe(true);

  // Restoring: the subpage comes back with its page; one not archived is said so.
  const back = await owner.mutation(api.archive.setMany, {
    workspaceId: ws,
    archived: false,
    targets: [{ kind: 'doc', id: plan }, { kind: 'board', id: board }, { kind: 'channel', id: channel }],
  });
  expect(back).toEqual({ done: 2, skipped: [{ id: channel, reason: 'it is not archived' }] });
  expect([(await get('docs', plan))?.archived, (await get('docs', sub))?.archived, (await get('boards', board))?.archived]).toEqual([false, false, false]);

  // Archived projects come back together from Settings.
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  await owner.mutation(api.projects.update, { projectId: ridge, status: 'archived' });
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  expect(
    await owner.mutation(api.archive.setMany, { workspaceId: ws, archived: false, targets: [{ kind: 'project', id: ridge }, { kind: 'project', id: vale }] }),
  ).toEqual({ done: 2, skipped: [] });
  expect([(await get('projects', ridge))?.status, (await get('projects', vale))?.status]).toEqual(['active', 'active']);
});

test('file several in a folder: a subpage, and one in another project, are skipped, saying why (KOB-146)', async () => {
  const { owner, ws, vale, doc, get } = await world();
  const hr = await owner.mutation(api.folders.create, { projectId: vale, name: 'HR' });
  const plan = await doc(owner, 'Plan');
  const sub = await doc(owner, 'Plan details', plan);
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Map' });
  const database = await owner.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name: 'Venues' });
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  const elsewhere = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: ridge, title: 'Elsewhere' });

  const r = await owner.mutation(api.folders.fileMany, {
    workspaceId: ws,
    folderId: hr,
    items: [
      { kind: 'doc', id: plan },
      { kind: 'doc', id: sub },
      { kind: 'board', id: board },
      { kind: 'database', id: database },
      { kind: 'doc', id: elsewhere },
    ],
  });
  expect(r.done).toBe(3);
  expect(r.skipped.map((s) => s.id)).toEqual([sub, elsewhere]);
  expect(r.skipped[0].reason).toBe('A page goes wherever its parent page is; move the top page');
  expect([(await get('docs', plan))?.folderId, (await get('boards', board))?.folderId, (await get('databases', database))?.folderId]).toEqual([hr, hr, hr]);

  // Taken out together.
  expect(await owner.mutation(api.folders.fileMany, { workspaceId: ws, folderId: null, items: [{ kind: 'doc', id: plan }, { kind: 'board', id: board }] })).toEqual({ done: 2, skipped: [] });
  expect((await get('docs', plan))?.folderId).toBeUndefined();
});

test('delete several for good: typed as a count; one someone else made is skipped; a page beneath a chosen page counts as gone (KOB-146)', async () => {
  const { owner, priya, ws, vale, doc, get, settle } = await world();
  const mine = await doc(priya, 'Mine');
  const beneath = await doc(priya, 'Beneath', mine);
  const theirs = await doc(owner, 'Theirs');
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Map' });
  const targets = [
    { kind: 'doc' as const, id: mine },
    { kind: 'doc' as const, id: beneath },
    { kind: 'doc' as const, id: theirs },
    { kind: 'board' as const, id: board },
  ];

  // The dialog's preview: each one's name, why one may not go, and what goes with the rest.
  const preview = await priya.query(api.deleteForever.whatGoesMany, { workspaceId: ws, targets });
  expect(preview!.items).toEqual([
    { id: mine, name: 'Mine' },
    { id: beneath, name: 'Beneath' },
    { id: theirs, name: 'Theirs', refused: 'Only whoever made this doc, or an owner or admin, can delete it for good' },
    { id: board, name: 'Map' },
  ]);
  expect(preview!.goes.find((g) => /page/.test(g.words))?.count).toBe(1);

  await expect(priya.mutation(api.deleteForever.removeMany, { workspaceId: ws, targets, confirm: 'Mine' })).rejects.toThrow(/Type 4 to delete all 4 for good/);
  const r = await priya.mutation(api.deleteForever.removeMany, { workspaceId: ws, targets, confirm: '4' });
  expect(r).toEqual({
    done: 3,
    going: 0,
    skipped: [{ id: theirs, reason: 'Only whoever made this doc, or an owner or admin, can delete it for good' }],
  });
  await settle();
  expect([await get('docs', mine), await get('docs', beneath), await get('boards', board)]).toEqual([null, null, null]);
  expect(await get('docs', theirs)).not.toBeNull();
});

test('delete several for good: they share one call’s worth, and what does not fit carries on in the background (KOB-146)', async () => {
  const { owner, ws, vale, get, settle } = await world();
  const databases: Id<'databases'>[] = [];
  for (const name of ['One', 'Two']) {
    const id = await owner.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name });
    // Each row has a line of history too, so this is most of PURGE_BATCH and two do not fit.
    await owner.mutation(api.databases.rowsAdd, { databaseId: id, rows: Array.from({ length: PURGE_BATCH * 0.3 }, () => ({})) });
    databases.push(id);
  }
  const r = await owner.mutation(api.deleteForever.removeMany, {
    workspaceId: ws,
    targets: databases.map((id) => ({ kind: 'database' as const, id })),
    confirm: '2',
  });
  expect(r).toEqual({ done: 2, going: 1, skipped: [] });
  expect(await get('databases', databases[0])).toBeNull();
  expect(await get('databases', databases[1])).not.toBeNull();
  await settle();
  expect(await get('databases', databases[1])).toBeNull();
});

test('rows: deleted for good with their sub-items, counted out of the database; duplicated with their pages (KOB-146)', async () => {
  const { t, owner, get, settle, call, read } = await world();
  const database = (await call('db_create', { name: 'Leads', properties: [{ name: 'Name', type: 'title' }, { name: 'Notes', type: 'text' }] })).id;
  const { ids } = await call('db_rows_add', { database, rows: [{ Name: 'Acme', Notes: 'quoted' }, { Name: 'Bee' }, { Name: 'Cove' }] });
  const [acme, bee, cove] = ids as Id<'databaseRows'>[];
  const { ids: [child] } = await call('db_rows_add', { database, parent: bee, rows: [{ Name: 'Bee follow-up' }] });
  await read('db_row_page', { database, row: acme });
  await call('db_row_page', { database, row: acme, markdown: 'Met at the fair.', expectedRevision: 0 });

  // Duplicate: the values and the page, at the end; a sub-item stays under its parent; a gone row is skipped.
  const copies = await call('db_rows_duplicate', { database, rows: [acme, child] });
  expect(copies.duplicated).toBe(2);
  const all = (await read('db_query', { database, limit: 50 })).rows as { id: string; values: Record<string, unknown> }[];
  const copyOfAcme = all.find((r) => r.id === copies.ids[0])!;
  expect(copyOfAcme.values).toMatchObject({ Name: 'Acme', Notes: 'quoted' });
  expect((await read('db_row_page', { database, row: copies.ids[0] })).markdown).toContain('Met at the fair.');
  expect((await get('databaseRows', copies.ids[1]))?.parentId).toBe(bee);

  // Delete forever: Bee goes with both its sub-items, the database counts three fewer, and Cove's history goes with it.
  const before = (await get('databases', database))!.rowCount as number;
  const r = await owner.mutation(api.deleteForever.removeMany, {
    workspaceId: (await get('databases', database))!.workspaceId as Id<'workspaces'>,
    targets: [{ kind: 'row', id: bee }, { kind: 'row', id: cove }],
    confirm: '2',
  });
  expect(r).toEqual({ done: 2, going: 0, skipped: [] });
  await settle();
  expect([await get('databaseRows', bee), await get('databaseRows', child), await get('databaseRows', copies.ids[1]), await get('databaseRows', cove)]).toEqual([null, null, null, null]);
  expect((await get('databases', database))!.rowCount).toBe(before - 4);
  const history = await t.run((ctx) => ctx.db.query('databaseChanges').withIndex('by_rowId', (q) => q.eq('rowId', cove)).collect());
  expect(history).toEqual([]);
});

test('the agent tools do the same: archive, file with items, delete_forever with targets (KOB-146)', async () => {
  const { owner, ws, vale, doc, get, settle, call } = await world();
  const hr = await owner.mutation(api.folders.create, { projectId: vale, name: 'HR' });
  const a = await doc(owner, 'A');
  const b = await doc(owner, 'B');
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Map' });

  expect(await call('file', { items: [{ kind: 'doc', id: a }, { kind: 'board', id: board }], folder: 'HR' })).toEqual({ filed: 2, skipped: [], folder: 'HR' });
  expect((await get('boards', board))?.folderId).toBe(hr);
  await expect(call('file', { items: [{ kind: 'doc', id: a }], doc: b, folder: 'HR' })).rejects.toThrow(/not both/);

  expect(await call('archive', { targets: [{ kind: 'doc', id: a }, { kind: 'doc', id: b }], archived: true })).toEqual({ archived: 2, skipped: [] });
  expect(await call('archive', { targets: [{ kind: 'doc', id: b }], archived: false })).toEqual({ restored: 1, skipped: [] });

  await expect(call('delete_forever', { targets: [{ kind: 'doc', id: a }], kind: 'doc', confirm: '1' })).rejects.toThrow(/not both/);
  const r = await call('delete_forever', { targets: [{ kind: 'doc', id: a }, { kind: 'board', id: board }], confirm: '2' });
  expect(r).toEqual({ deleted: 2, still_going: 0, skipped: [] });
  await settle();
  expect([await get('docs', a), await get('boards', board), (await get('docs', b))?.archived]).toEqual([null, null, false]);
});

test('archive several: one hidden from the caller gets the same answer whether it is archived or not', async () => {
  const { t, owner, priya, ws, vale } = await world();
  const hr = await owner.mutation(api.folders.create, { projectId: vale, name: 'HR' });
  await owner.mutation(api.folders.setAccess, { folderId: hr, members: [] });
  const doc = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, folderId: hr, title: 'Pay' });
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, folderId: hr, name: 'Map' });
  const channel = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, folderId: hr, name: 'pay' });
  // Gita is a guest of Vale, so the project Ops is hidden from her.
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  const gita = await signIn(t, 'Gita');
  await gita.mutation(api.rooms.enter, { code: (await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale })).display });
  const hidden = [{ kind: 'doc' as const, id: doc }, { kind: 'board' as const, id: board }, { kind: 'channel' as const, id: channel }];
  const answers = async () => [
    await priya.mutation(api.archive.setMany, { workspaceId: ws, archived: true, targets: hidden }),
    await gita.mutation(api.archive.setMany, { workspaceId: ws, archived: true, targets: [{ kind: 'project', id: ops }] }),
  ];
  const before = await answers();
  expect(before.map((r) => r.done)).toEqual([0, 0]);
  const all = [...hidden, { kind: 'project' as const, id: ops }];
  expect(await owner.mutation(api.archive.setMany, { workspaceId: ws, archived: true, targets: all })).toEqual({ done: 4, skipped: [] });
  expect(await answers()).toEqual(before);
});
