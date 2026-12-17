import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { replayBoard, stringifyBoard } from './lib/boardOps';

test('board edits arrive as ops and an archived board disappears', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  expect((await owner.query(api.boards.load, { boardId }))?.name).toBe('Plan');

  await owner.mutation(api.boards.appendOps, { boardId, ops: [
    { hid: 'one', label: 'Add card', op: '{"type":"createCard"}', inv: '{"type":"deleteCard"}' },
  ] });
  const ops = await owner.query(api.boards.ops, { boardId, after: 0 });
  expect(ops).toHaveLength(1);
  expect(ops[0].hid).toBe('one');

  await owner.mutation(api.boards.update, { boardId, archived: true });
  expect(await owner.query(api.boards.load, { boardId })).toBeNull();
  expect((await owner.query(api.boards.list, { workspaceId }))?.boards).toEqual([]);
});

test('outsiders cannot read or change boards', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Private' });
  const stranger = await signIn(t, 'Stranger');
  expect(await owner.query(internal.boards.canPreview, { boardId })).toBe(true);
  expect(await stranger.query(internal.boards.canPreview, { boardId })).toBe(false);
  expect(await stranger.query(api.boards.load, { boardId })).toBeNull();
  expect(await stranger.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);
  await expect(stranger.mutation(api.boards.appendOps, { boardId, ops: [] })).rejects.toThrow();
});

test('archived boards do not push active boards out of the library (BOARD-8)', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const seed = await owner.mutation(api.boards.create, { workspaceId, name: 'Seed' });
  const createdBy = (await t.run((ctx) => ctx.db.get('boards', seed)))!.createdBy;
  // More archived boards than the list reads at once; they used to fill its window.
  await t.run(async (ctx) => {
    for (let i = 0; i < 500; i++) {
      await ctx.db.insert('boards', { workspaceId, name: `Old ${i}`, theme: 'paper', board: '{}', snapshotAt: 0, createdBy, updatedBy: createdBy, updatedAt: Date.now(), archived: true });
    }
  });
  await owner.mutation(api.boards.create, { workspaceId, name: 'Active' });
  const names = ((await owner.query(api.boards.list, { workspaceId }))?.boards ?? []).map((b) => b.name);
  expect(names).toEqual(expect.arrayContaining(['Seed', 'Active']));
  expect(names).toHaveLength(2);
});

test('a malformed operation is refused with its batch, so no viewer gets a broken replay (BOARD-6)', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  const good = { hid: 'good', label: 'Add card', op: '{"type":"createCard"}', inv: '{"type":"deleteCard"}' };
  await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [good, { hid: 'bad', label: 'x', op: '{', inv: '{"type":"noop"}' }] })).rejects.toThrow(/valid JSON/);
  await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [{ hid: 'bad2', label: 'x', op: '{"type":"explode"}', inv: '{"type":"noop"}' }] })).rejects.toThrow(/board operation/);
  await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [{ hid: 'bad3', label: 'x', op: '{"type":"noop"}', inv: '[]' }] })).rejects.toThrow(/board operation/);
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);
  await owner.mutation(api.boards.appendOps, { boardId, ops: [good] });
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toHaveLength(1);
});

test('a resent operation is stored once, so a retried write cannot apply twice (BOARD-7)', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  const add = { hid: 'same', label: 'Add card', op: '{"type":"createCard"}', inv: '{"type":"deleteCard"}' };
  await owner.mutation(api.boards.appendOps, { boardId, ops: [add] });
  await owner.mutation(api.boards.appendOps, { boardId, ops: [add, { ...add, hid: 'next' }] });
  const hids = (await owner.query(api.boards.ops, { boardId, after: 0 })).map((o) => o.hid);
  expect(hids).toEqual(['same', 'next']);
});

test('a board can be created with its starting document', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const doc = JSON.stringify({ id: 'b1', name: 'Fresh', theme: 'paper', cards: [{ id: 'c1', x: 0, y: 0 }] });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Fresh', board: doc });
  expect((await owner.query(api.boards.load, { boardId }))?.board).toBe(doc);
});

test('board writes refuse nesting past the replay limit', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
  const board = `{"cards":[],"metadata":${nested(200)},"label":${JSON.stringify('\\"['.repeat(300))}}`;
  const deepBoard = `{"cards":[],"metadata":${nested(20_000)}}`;
  const error = /Board nesting is too deep/;
  const boardId = await owner.mutation(api.boards.create, { workspaceId, board });
  await expect(owner.mutation(api.boards.create, { workspaceId, board: deepBoard })).rejects.toThrow(error);
  await expect(owner.mutation(api.boards.saveSnapshot, { boardId, board: deepBoard, at: 1 })).rejects.toThrow(error);
  const noop = '{"type":"noop"}';
  const deepOp = `{"type":"noop","metadata":${nested(20_000)}}`;
  for (const [op, inv] of [[deepOp, noop], [noop, deepOp]]) {
    await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [{ hid: 'deep', label: 'Deep', op, inv }] })).rejects.toThrow(error);
  }
  expect((await owner.query(api.boards.load, { boardId }))?.board).toBe(board);
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);
});

test('board replay accepts either leaf at the write limit and legacy boards can still be saved', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const snapshot = (depth: number, leaf = '') =>
    `{"id":"legacy","cards":[{"x":1,"y":2}],"metadata":${'['.repeat(depth)}${leaf}${']'.repeat(depth)}}`;
  for (const leaf of ['', '0']) {
    const board = snapshot(200, leaf);
    const boardId = await owner.mutation(api.boards.create, { workspaceId, board });
    await owner.mutation(api.boards.saveSnapshot, { boardId, board, at: 1 });
    expect(replayBoard(board, []).id).toBe('legacy');
  }
  const boardId = await owner.mutation(api.boards.create, { workspaceId });
  await t.run((ctx) => ctx.db.patch('boards', boardId, { board: snapshot(20_000, '0') }));
  expect((await owner.query(api.boards.list, { workspaceId }))?.boards.find((b) => b._id === boardId))
    .toMatchObject({ key: 'legacy', preview: [{ x: 1, y: 2 }] });
  await expect(owner.mutation(api.boards.saveSnapshot, { boardId, board: snapshot(20_001, '1'), at: 2 }))
    .rejects.toThrow('Board nesting is too deep');
  const updated = snapshot(20_000, '1');
  expect(stringifyBoard(replayBoard(snapshot(20_000, '0'), ['{"type":"setBoard","patch":{"name":"Replay"}}'])))
    .toBe(snapshot(20_000, '0').slice(0, -1) + ',"name":"Replay"}');
  await owner.mutation(api.boards.saveSnapshot, { boardId, board: updated, at: 2 });
  expect((await owner.query(api.boards.load, { boardId }))?.board).toBe(updated);
});

test('a board opens with the changes its snapshot holds as history, and only those (KOB-112)', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  const op = (hid: string) => ({ hid, label: hid, op: '{"type":"noop"}', inv: '{"type":"noop"}' });
  await owner.mutation(api.boards.appendOps, { boardId, ops: [op('first'), op('second')] });
  const [, second] = await owner.query(api.boards.ops, { boardId, after: 0 });
  await owner.mutation(api.boards.appendOps, { boardId, ops: [op('after the snapshot')] });

  // Up to the snapshot's cursor: the history. After it: the ops the canvas replays.
  const history = await owner.query(api.boards.history, { boardId, at: second._creationTime });
  expect(history.map((h) => h.label)).toEqual(['first', 'second']);
  expect(history[0]).toEqual({ _creationTime: expect.any(Number), hid: 'first', by: expect.any(String), label: 'first', op: '{"type":"noop"}', inv: '{"type":"noop"}' });

  const stranger = await signIn(t, 'Stranger');
  expect(await stranger.query(api.boards.history, { boardId, at: Date.now() })).toEqual([]);
});

test('history leaves out whole a step its limit cuts through, so undo never takes back half a call', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  const op = (hid: string) => ({ hid, label: hid, op: '{"type":"noop"}', inv: '{"type":"noop"}' });
  // An agent's call of ten ops, then 295 single changes: the newest 300 hold only five of the ten.
  await owner.mutation(api.boards.appendOps, { boardId, ops: Array.from({ length: 10 }, (_, i) => op(`gcall~h${i}`)) });
  for (let n = 0; n < 295; n += 100) await owner.mutation(api.boards.appendOps, { boardId, ops: Array.from({ length: Math.min(100, 295 - n) }, (_, i) => op(`single${n + i}`)) });
  const history = await owner.query(api.boards.history, { boardId, at: Number.MAX_SAFE_INTEGER });
  expect(history).toHaveLength(295);
  expect(history.some((h) => h.hid.startsWith('gcall~'))).toBe(false);
});

test('a place or size that is not a number is refused in a change, a snapshot and a new board', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  const markup = '"><b id=pwn>x</b>';
  const widget = (height: unknown) => ({ id: 'w1', kind: 'widget', file: null, height });
  const card = (extra: Record<string, unknown>) => ({
    id: 'c1', x: 10, y: 20, width: { mode: 'fixed', value: 320 }, height: { mode: 'hug' },
    chrome: { background: true, border: false, fill: 'white' }, components: [], children: [], ...extra,
  });
  const change = (op: unknown, inv: unknown = { type: 'noop' }) =>
    ({ hid: `h${Math.random()}`, label: 'x', op: JSON.stringify(op), inv: JSON.stringify(inv) });
  const refused = [
    { type: 'addComponent', cardId: 'c1', component: widget(markup) },
    { type: 'patchComponent', cardId: 'c1', cmpId: 'w1', patch: { height: '300' } },
    { type: 'moveCard', cardId: 'c1', x: '0;position:fixed', y: 0 },
    { type: 'moveCards', moves: [{ cardId: 'c1', x: 0, y: [1] }] },
    { type: 'resizeCard', cardId: 'c1', width: { mode: 'fixed', value: markup } },
    { type: 'resizeCard', cardId: 'c1', height: [320] },
    { type: 'createCard', card: card({ x: 1e8 }) },
    { type: 'moveCard', cardId: 'c1', x: 10_000_001, y: 0 },
    { type: 'createCard', parentId: 'c1', card: card({ id: 'n1', _w: 'x', _h: markup }) },
    { type: 'setFrame', frameId: 'f1', frame: { name: 'F', x: { v: 1 } } },
  ];
  for (const op of refused) {
    await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [change(op)] }), JSON.stringify(op)).rejects.toThrow(/place or size/);
  }
  // The inverse is checked too.
  await expect(owner.mutation(api.boards.appendOps, { boardId, ops: [change({ type: 'noop' }, refused[0])] })).rejects.toThrow(/place or size/);
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);

  // Numbers, a missing place and a text field's print are all fine.
  const allowed = [
    { type: 'addComponent', cardId: 'c1', component: widget(260) },
    { type: 'moveCard', cardId: 'c1', x: -40.5, y: null },
    { type: 'moveCard', cardId: 'c1', x: 10_000_000, y: -10_000_000 },
    { type: 'createCard', parentId: 'c1', card: card({ id: 'n2', _w: 320, _h: 96 }) },
    { type: 'resizeCard', cardId: 'c1', width: { mode: 'hug' }, height: { mode: 'fixed', value: 120 } },
    { type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: { text: 'Bold', marks: { h: 'k3x9a', r: [[0, 4, 'b']] } } },
  ];
  await owner.mutation(api.boards.appendOps, { boardId, ops: allowed.map((op) => change(op)) });
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toHaveLength(allowed.length);

  const board = (cards: unknown[]) => JSON.stringify({ id: 'b1', name: 'Plan', theme: 'paper', arrows: [], cards });
  await expect(owner.mutation(api.boards.saveSnapshot, { boardId, board: board([card({ components: [widget(markup)] })]), at: 1 }))
    .rejects.toThrow(/place or size/);
  await expect(owner.mutation(api.boards.create, { workspaceId, name: 'Copy', board: board([card({ y: 'top' })]) }))
    .rejects.toThrow(/place or size/);
  await owner.mutation(api.boards.saveSnapshot, { boardId, board: board([card({ components: [widget(260)] })]), at: 1 });
  expect(JSON.parse((await owner.query(api.boards.load, { boardId }))!.board).cards[0].components[0].height).toBe(260);
});

test('a board stored before places were checked still opens as it is', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Old' });
  const stored = JSON.stringify({ id: 'b1', name: 'Old', theme: 'paper', cards: [{ id: 'c1', x: 'left', components: [{ id: 'w1', kind: 'widget', height: 'tall' }] }] });
  await t.run((ctx) => ctx.db.patch('boards', boardId, { board: stored }));
  expect((await owner.query(api.boards.load, { boardId }))?.board).toBe(stored);
});
