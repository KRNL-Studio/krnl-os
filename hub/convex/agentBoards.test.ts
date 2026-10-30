import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { replayBoard, type BoardNode } from './lib/boardOps';

afterEach(() => vi.unstubAllEnvs());

/** An owner, a full-access agent key, and the agent API as that agent. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude@rog', action, args }) as Promise<any>;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    ((await t.query(internal.agentApi.read, { tokenHash, agent: 'claude@rog', action, args })) as { result: any })
      .result;
  await agent('checkin');
  /** The board's stored ops, oldest first. */
  const ops = (boardId: string) =>
    t.run((ctx) =>
      ctx.db
        .query('boardOps')
        .withIndex('by_boardId', (q) => q.eq('boardId', boardId as never))
        .take(5000),
    );
  return { t, owner, workspaceId, agent, read, ops };
}

const withoutNulls = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(withoutNulls)
    : x && typeof x === 'object'
      ? Object.fromEntries(
          Object.entries(x)
            .filter(([, v]) => v !== null)
            .map(([k, v]) => [k, withoutNulls(v)]),
        )
      : x;

const plan = {
  name: 'Launch plan',
  cards: [
    { key: 'head', title: 'Launch in three steps', bare: true, textSize: 'l' },
    { key: 'scope', title: 'Scope', text: 'What ships on day one', fill: 'butter' },
    { key: 'build', title: 'Build', checklist: ['API', { text: 'Canvas', done: true }], fill: 'sky', width: 420 },
    {
      key: 'tell',
      headline: 'Tell people',
      fill: 'green',
      parts: [
        { kind: 'link', url: 'https://example.com/notes', title: 'Release notes' },
        { kind: 'toggle', text: 'Channels', parts: [{ kind: 'bullets', items: ['Blog', 'Email'] }] },
      ],
    },
  ],
  arrows: [
    { from: 'scope', to: 'build' },
    { from: 'build', to: 3 },
  ],
};

test('an agent builds a plan board and reads every part of it back, with ids', async () => {
  const { agent, read } = await world();
  const made = await agent('board_create', plan);
  expect(Object.keys(made.keys).sort()).toEqual(['build', 'head', 'scope', 'tell']);
  expect(made.cards).toEqual(['head', 'scope', 'build', 'tell'].map((key) => made.keys[key]));
  expect(made.arrows).toEqual([
    expect.objectContaining({ from: made.keys.scope, to: made.keys.build }),
    expect.objectContaining({ from: made.keys.build, to: made.keys.tell }),
  ]);

  const board = await read('board_read', { id: made.id });
  const byId = Object.fromEntries(board.cards.map((c: any) => [c.id, c]));
  expect(byId[made.keys.head]).toMatchObject({
    bare: true,
    border: false,
    parts: [{ kind: 'title', text: 'Launch in three steps', textSize: 'l' }],
  });
  expect(byId[made.keys.scope]).toMatchObject({
    fill: 'butter',
    border: true,
    width: 380,
    height: 'hug',
    text: 'Scope\nWhat ships on day one',
  });
  expect(byId[made.keys.build]).toMatchObject({
    fill: 'sky',
    width: 420,
    parts: [{ kind: 'title' }, { kind: 'checklist', items: ['API', 'Canvas'], done: [false, true] }],
  });
  // Toggle contents and link addresses are read, not dropped.
  const tell = byId[made.keys.tell];
  expect(tell.fill).toBe('sage');
  expect(tell.parts[1]).toMatchObject({ kind: 'link', url: 'https://example.com/notes', title: 'Release notes' });
  expect(tell.parts[2]).toMatchObject({
    kind: 'toggle',
    text: 'Channels',
    open: true,
    parts: [{ kind: 'bullets', items: ['Blog', 'Email'] }],
  });
  expect(tell.text).toContain('• Email');
  for (const c of board.cards) for (const p of c.parts) expect(p.id).toMatch(/^k/);
  expect(board.arrows.map((a: any) => a.id)).toEqual(made.arrows.map((a: any) => a.id));
});

test('board_add joins new cards to existing and nested ones by key, place or id, and arrows can come alone', async () => {
  const { t, agent, read } = await world();
  const made = await agent('board_create', plan);
  // A card inside another, as the canvas can make; its id is found like any other.
  const nested = await t.run(async (ctx) => {
    const b = (await ctx.db.get('boards', made.id))!;
    const json = JSON.parse(b.board);
    json.cards[1].children.push({
      id: 'cnested',
      width: { mode: 'hug' },
      height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'white' },
      components: [{ id: 'knested', kind: 'text', text: 'Inside scope' }],
      children: [],
    });
    await ctx.db.patch('boards', made.id, { board: JSON.stringify(json) });
    return 'cnested';
  });
  const before = await read('board_read', { id: made.id });
  expect(before.cards.find((c: any) => c.id === nested)).toMatchObject({
    parent: made.keys.scope,
    text: 'Inside scope',
  });

  const added = await agent('board_add', {
    id: made.id,
    cards: [{ key: 'review', title: 'Review', x: 900, y: 40 }, { title: 'Ship it' }],
    arrows: [
      { from: made.keys.tell, to: 'review' },
      { from: 'review', to: 1 },
      { from: nested, to: '0' },
    ],
  });
  expect(added.keys).toEqual({ review: added.added[0] });
  expect(added.arrows.map((a: any) => [a.from, a.to])).toEqual([
    [made.keys.tell, added.added[0]],
    [added.added[0], added.added[1]],
    [nested, added.added[0]],
  ]);

  // Arrows alone, with no cards; an arrow that is already there is reused, not doubled.
  const joined = await agent('board_add', {
    id: made.id,
    arrows: [{ from: made.keys.head, to: made.keys.scope }],
    link: [{ from: added.added[0], to: added.added[1] }],
  });
  expect(joined.added).toEqual([]);
  expect(joined.arrows[1]).toMatchObject({ existed: true, id: added.arrows[1].id });
  const after = await read('board_read', { id: made.id });
  expect(after.arrows).toHaveLength(2 + 3 + 1);
  expect(after.cards.find((c: any) => c.id === added.added[0])).toMatchObject({ x: 900, y: 40 });

  await expect(agent('board_add', { id: made.id, arrows: [{ from: 'review', to: made.keys.scope }] })).rejects.toThrow(
    /arrows\[0\]\.from: no card .{1,2}review/,
  );
  await expect(agent('board_add', { id: made.id, cards: [{ key: made.keys.scope, title: 'Clash' }] })).rejects.toThrow(
    /already the id of a card/,
  );
  await expect(agent('board_add', { id: made.id })).rejects.toThrow(/Give cards, arrows or both/);
});

test('board_edit changes words, ticks, colours, sizes, places, parts and arrows, and each change undoes', async () => {
  const { t, agent, read, ops } = await world();
  const made = await agent('board_create', plan);
  const start = await t.run(async (ctx) => (await ctx.db.get('boards', made.id))!.board);
  const board = await read('board_read', { id: made.id });
  const card = (key: string) => board.cards.find((c: any) => c.id === made.keys[key]);
  const toggle = card('tell').parts[2];

  const done = await agent('board_edit', {
    id: made.id,
    edits: [
      { op: 'text', card: made.keys.scope, part: card('scope').parts[1].id, text: 'Day one: boards and agents' },
      { op: 'tick', card: made.keys.build, item: 'api' },
      { op: 'tick', card: made.keys.build, item: 1, done: false },
      { op: 'items', card: made.keys.build, items: ['API', 'Canvas', 'Docs'] },
      { op: 'style', card: made.keys.scope, fill: 'pink', border: false, textSize: 's' },
      { op: 'resize', card: made.keys.build, width: 'hug', height: 300 },
      { op: 'move', card: made.keys.head, x: -400, y: 0 },
      { op: 'add_part', card: made.keys.tell, inside: toggle.id, kind: 'text', text: 'Post in #launch', index: 0 },
      { op: 'move_part', card: made.keys.tell, part: card('tell').parts[1].id, index: 0 },
      { op: 'connect', from: made.keys.head, to: made.keys.scope },
      { op: 'connect', from: made.keys.scope, to: made.keys.build },
      { op: 'disconnect', from: made.keys.build, to: made.keys.tell },
      { op: 'delete', card: made.keys.tell },
    ],
  });
  expect(done.edits.map((e: any) => e.op)).toEqual([
    'text',
    'tick',
    'tick',
    'items',
    'style',
    'resize',
    'move',
    'add_part',
    'move_part',
    'connect',
    'connect',
    'disconnect',
    'delete',
  ]);
  expect(done.edits[10]).toMatchObject({ existed: true });
  expect(done.edits[7].part).toMatch(/^k/);

  const after = await read('board_read', { id: made.id });
  const now = (key: string) => after.cards.find((c: any) => c.id === made.keys[key]);
  expect(now('scope')).toMatchObject({
    fill: 'blush',
    border: false,
    parts: [{ textSize: 's' }, { text: 'Day one: boards and agents', textSize: 's' }],
  });
  // Ticks follow their item: Canvas was unticked by place, and API ticked by its text.
  expect(now('build')).toMatchObject({
    width: 'hug',
    height: 300,
    parts: [{}, { items: ['API', 'Canvas', 'Docs'], done: [true, false, false] }],
  });
  expect(now('head')).toMatchObject({ x: -400, y: 0 });
  expect(now('tell')).toBeUndefined();
  expect(after.arrows.map((a: any) => [a.from, a.to])).toEqual([
    [made.keys.scope, made.keys.build],
    [made.keys.head, made.keys.scope],
  ]);

  // One call is one step in the History tab: its ops share a group and a label.
  const stored = await ops(made.id);
  expect(new Set(stored.map((o) => o.hid.split('~')[0])).size).toBe(1);
  expect(new Set(stored.map((o) => o.label))).toEqual(new Set(['Edit board']));
  // Every op carries its inverse: undone newest first, the board is as it was. A card the canvas had
  // not placed yet comes back with a null place, which the canvas reads as not placed.

  const undone = replayBoard(start, [...stored.map((o) => o.op), ...[...stored].reverse().map((o) => o.inv)]);
  expect(withoutNulls(undone)).toEqual(JSON.parse(start) as BoardNode);
});

test('an agent frames cards, renames the frame, changes its cards and removes it, each undoing as one step', async () => {
  const { agent, read, ops } = await world();
  const made = await agent('board_create', plan);
  const cards = (await read('board_read', { id: made.id })).cards.map((c: any) => c.id);

  const added = await agent('board_edit', { id: made.id, edits: [{ op: 'frame', name: ' Launch ', cards: [cards[0], cards[1], cards[0]] }] });
  const frameId = added.edits[0].frame;
  expect((await read('board_read', { id: made.id })).frames).toEqual([{ id: frameId, name: 'Launch', cards: [cards[0], cards[1]] }]);

  await agent('board_edit', { id: made.id, edits: [{ op: 'edit_frame', frame: 'Launch', name: 'Talk' }] });
  await agent('board_edit', { id: made.id, edits: [{ op: 'edit_frame', frame: frameId, cards: [cards[1]] }] });
  expect((await read('board_read', { id: made.id })).frames).toEqual([{ id: frameId, name: 'Talk', cards: [cards[1]] }]);

  await expect(agent('board_edit', { id: made.id, edits: [{ op: 'frame', name: 'x', cards: ['nope'] }] })).rejects.toThrow(/cards\[0\].*no card .*nope/);
  await expect(agent('board_edit', { id: made.id, edits: [{ op: 'frame', cards: [cards[0]] }] })).rejects.toThrow(/edits\[0\]\.name/);
  await expect(agent('board_edit', { id: made.id, edits: [{ op: 'edit_frame', frame: frameId }] })).rejects.toThrow(/give name, cards or both/);
  await expect(agent('board_edit', { id: made.id, edits: [{ op: 'remove_frame', frame: 'Nothing' }] })).rejects.toThrow(/no frame .*Nothing/);

  await agent('board_edit', { id: made.id, edits: [{ op: 'remove_frame', frame: 'Talk' }] });
  expect((await read('board_read', { id: made.id })).frames).toBeUndefined();

  // Four calls, four changes, and each one's inverse puts back what was there.
  const stored = await ops(made.id);
  const frames = stored.filter((o: any) => JSON.parse(o.op).type === 'setFrame');
  expect(frames.map((o: any) => o.label)).toEqual(['Frame cards', 'Rename frame', 'Change frame', 'Remove frame']);
  expect(JSON.parse(frames[0].inv)).toEqual({ type: 'setFrame', frameId });
  expect(JSON.parse(frames[3].inv).frame).toMatchObject({ id: frameId, name: 'Talk', members: [{ cardId: cards[1] }] });
});

test('board_edit is all or nothing, and names the edit and field it refuses', async () => {
  const { agent, read, ops } = await world();
  const made = await agent('board_create', plan);
  const before = (await ops(made.id)).length;
  const scope = made.keys.scope;
  const cases: [unknown[], RegExp][] = [
    [
      [
        { op: 'text', card: made.keys.head, text: 'fine' },
        { op: 'paint', card: scope },
      ],
      /edits\[1\]\.op: must be one of/,
    ],
    [[{ op: 'text', card: 'cnope', text: 'x' }], /edits\[0\]\.card: no card .{1,2}cnope/],
    [[{ op: 'text', card: scope, text: 'x' }], /edits\[0\]\.part: card \S+ has 2 parts/],
    [[{ op: 'tick', card: made.keys.build, item: 'Nothing' }], /edits\[0\]\.item: no item/],
    [
      [{ op: 'style', card: scope, fill: 'purple' }],
      /edits\[0\]\.fill: must be one of white, butter, sage, sky, blush, paper/,
    ],
    [[{ op: 'resize', card: scope, width: 5 }], /edits\[0\]\.width: must be from 180 to 1200/],
    [[{ op: 'move', card: scope, x: 1 }], /edits\[0\]: needs x and y/],
    [[{ op: 'connect', from: scope, to: scope }], /an arrow needs two different cards/],
    [[{ op: 'add_part', card: scope, kind: 'text', items: ['x'] }], /edits\[0\]\.items: not a field here/],
    [[{ op: 'text', card: scope, part: 'k', text: 'x', colour: 'red' }], /edits\[0\]\.colour: not a field here/],
    [[null], /edits\[0\]: must be an object, not null/],
  ];
  for (const [edits, error] of cases) await expect(agent('board_edit', { id: made.id, edits })).rejects.toThrow(error);
  expect((await ops(made.id)).length).toBe(before);
  expect((await read('board_read', { id: made.id })).cards.find((c: any) => c.id === scope).text).toBe(
    'Scope\nWhat ships on day one',
  );
});

test('cards are checked field by field: nothing is cut short, dropped or turned into [object Object]', async () => {
  const { agent } = await world();
  const make = (cards: unknown[]) => agent('board_create', { name: 'Checks', cards });
  await expect(make([{ title: 'One' }, null])).rejects.toThrow(/cards\[1\]: must be an object, not null/);
  await expect(make([{ title: 'x'.repeat(301) }])).rejects.toThrow(
    /cards\[0\]\.title is 301 characters; the limit is 300/,
  );
  await expect(make([{ bullets: Array.from({ length: 51 }, () => 'b') }])).rejects.toThrow(
    /cards\[0\]\.bullets has 51 items; the limit is 50/,
  );
  await expect(make([{ checklist: [{ label: 'x' }] }])).rejects.toThrow(
    /cards\[0\]\.checklist\[0\]\.label: not a field here/,
  );
  await expect(make([{ bullets: [{ text: 'x' }] }])).rejects.toThrow(/cards\[0\]\.bullets\[0\]: must be text/);
  await expect(make([{ title: 'x', colour: 'red' }])).rejects.toThrow(/cards\[0\]\.colour: not a field here/);
  await expect(make([{ title: 'x', fill: 'purple' }])).rejects.toThrow(/cards\[0\]\.fill: must be one of/);
  await expect(make([{ title: 'x', x: 3 }])).rejects.toThrow(/give both x and y/);
  await expect(make([{ key: '7', title: 'x' }])).rejects.toThrow(/cards\[0\]\.key: must not be only digits/);
  await expect(make([{ link: 'javascript:alert(1)' }])).rejects.toThrow(/cards\[0\]\.link\.url: must be a web address/);
  await expect(make([{ parts: [{ kind: 'toggle', text: 't', parts: [{ kind: 'text' }] }] }])).rejects.toThrow(
    /cards\[0\]\.parts\[0\]\.parts\[0\]\.text: is required/,
  );
  await expect(make(Array.from({ length: 201 }, () => ({ title: 'x' })))).rejects.toThrow(
    /cards has 201 items; the limit is 200\. Add the rest with board_add/,
  );
  // Checklist items given as objects keep their text and ticks.
  const ok = await make([{ checklist: ['a', { text: 'b', done: true }] }]);
  expect(ok.cards).toHaveLength(1);
});

test('older prompts still work: a theme is accepted and kept, and ink is grey', async () => {
  const { t, agent, read } = await world();
  const made = await agent('board_create', {
    name: 'Old style',
    theme: 'marker',
    cards: [{ title: 'Ink', fill: 'ink' }],
  });
  expect((await t.run((ctx) => ctx.db.get('boards', made.id)))!.theme).toBe('marker');
  expect((await read('board_read', { id: made.id })).cards[0].fill).toBe('paper');
});

test('a name that two boards share is refused; the id still finds each', async () => {
  const { agent, read } = await world();
  const first = await agent('board_create', { name: 'Roadmap', cards: [{ title: 'One' }] });
  await agent('board_create', { name: 'roadmap', cards: [{ title: 'Two' }] });
  await expect(read('board_read', { id: 'Roadmap' })).rejects.toThrow(/More than one board is called/);
  await expect(agent('board_add', { id: 'ROADMAP', cards: [{ title: 'Three' }] })).rejects.toThrow(
    /More than one board is called/,
  );
  expect((await read('board_read', { id: first.id })).cards[0].text).toBe('One');
  await agent('board_create', { name: 'Only one', cards: [{ title: 'Here' }] });
  expect((await read('board_read', { id: 'only one' })).cards[0].text).toBe('Here');
});

test('a board never grows past what a snapshot can hold', async () => {
  const { agent, ops } = await world();
  const made = await agent('board_create', { name: 'Big', cards: [{ title: 'Start' }] });
  const before = (await ops(made.id)).length;
  const huge = Array.from({ length: 46 }, (_, i) => ({ title: `Card ${i}`, code: 'x'.repeat(20000) }));
  await expect(agent('board_add', { id: made.id, cards: huge })).rejects.toThrow(/over the 900000 it can hold/);
  expect((await ops(made.id)).length).toBe(before);
  // Half of it fits.
  await agent('board_add', { id: made.id, cards: huge.slice(0, 23) });
  await expect(agent('board_add', { id: made.id, cards: huge.slice(0, 23) })).rejects.toThrow(/over the 900000/);
});

test('a long run of agent changes is folded into the snapshot, and the canvas still opens the same board', async () => {
  const { owner, agent, read } = await world();
  const made = await agent('board_create', { name: 'Busy', cards: [{ key: 'a', title: 'A' }] });
  for (let i = 0; i < 2; i++)
    await agent('board_add', {
      id: made.id,
      cards: Array.from({ length: 160 }, (_, j) => ({ title: `Card ${i}.${j}` })),
    });
  const seen = await read('board_read', { id: made.id });
  await agent('board_edit', { id: made.id, edits: [{ op: 'text', card: made.cards[0], text: 'A, renamed' }] });
  const load = (await owner.query(api.boards.load, { boardId: made.id }))!;
  expect(load.snapshotAt).toBeGreaterThan(0);
  const tail = await owner.query(api.boards.ops, { boardId: made.id, after: load.snapshotAt });
  expect(tail.length).toBe(1);
  const opened = replayBoard(
    load.board,
    tail.map((o) => o.op),
  );
  expect((opened.cards as BoardNode[]).length).toBe(seen.cards.length);
  expect((await read('board_read', { id: made.id })).cards[0].text).toBe('A, renamed');
});

test('a part can link to another board the agent can see, by name', async () => {
  const { agent, read } = await world();
  const target = await agent('board_create', { name: 'Research', cards: [{ title: 'Notes' }] });
  const made = await agent('board_create', {
    name: 'Index',
    cards: [{ title: 'See', parts: [{ kind: 'board', board: 'Research' }] }],
  });
  const part = (await read('board_read', { id: made.id })).cards[0].parts[1];
  expect(part).toMatchObject({ kind: 'board', board: { name: 'Research' } });
  expect(part.board.key).toMatch(/^b/);
  await expect(
    agent('board_edit', {
      id: made.id,
      edits: [{ op: 'add_part', card: made.cards[0], kind: 'board', board: 'Nowhere' }],
    }),
  ).rejects.toThrow(/No board .{1,2}Nowhere/);
  expect(target.id).toBeTruthy();
});

test('a person connected over OAuth with write access can build and edit boards; read access cannot', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const { t, owner, workspaceId } = await world();
  const { readHash, writeHash } = await t.run(async (ctx) => {
    const me = (await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'human'))
      .first())!;
    const grant = {
      clientId: 'test-client',
      userId: me.userId!,
      memberId: me._id,
      workspaceId,
      resource: 'https://atlas.test/api/mcp',
      createdAt: Date.now(),
    };
    const readGrant = await ctx.db.insert('mcpGrants', { ...grant, scope: 'read' });
    const writeGrant = await ctx.db.insert('mcpGrants', { ...grant, scope: 'write' });
    await ctx.db.insert('mcpTokens', {
      grantId: readGrant,
      tokenHash: 'board-read',
      kind: 'access',
      expiresAt: Date.now() + 60_000,
      family: 'r',
    });
    await ctx.db.insert('mcpTokens', {
      grantId: writeGrant,
      tokenHash: 'board-write',
      kind: 'access',
      expiresAt: Date.now() + 60_000,
      family: 'w',
    });
    return { readHash: 'board-read', writeHash: 'board-write' };
  });
  const call = (tokenHash: string, action: string, args: unknown) =>
    t.mutation(internal.agentApi.remoteCall, { tokenHash, action, args }) as Promise<any>;
  const made = await call(writeHash, 'board_create', {
    name: 'From Claude.ai',
    cards: [
      { key: 'a', title: 'One' },
      { key: 'b', title: 'Two' },
    ],
    arrows: [{ from: 'a', to: 'b' }],
  });
  await call(writeHash, 'board_edit', { id: made.id, edits: [{ op: 'style', card: made.keys.a, fill: 'sage' }] });
  const seen = (await t.query(internal.agentApi.remoteRead, {
    tokenHash: readHash,
    action: 'board_read',
    args: { id: made.id },
  })) as any;
  expect(seen.cards[0].fill).toBe('sage');
  await expect(
    call(readHash, 'board_edit', { id: made.id, edits: [{ op: 'delete', card: made.keys.a }] }),
  ).rejects.toThrow(/write scope/);
  expect(owner).toBeTruthy();
});

test('an agent draws a decision diagram with shapes, changes one and reads them back (KOB-104)', async () => {
  const { t, agent, read, ops } = await world();
  const made = await agent('board_create', {
    name: 'Release flow',
    cards: [
      { key: 'start', text: 'Build ready', shape: 'ellipse' },
      { key: 'ask', text: 'Tests pass?', shape: 'diamond', width: 330, fill: 'yellow' },
      { key: 'ship', text: 'Ship it', shape: 'rectangle' },
      { key: 'note', text: 'A plain card' },
    ],
    arrows: [
      { from: 'start', to: 'ask' },
      { from: 'ask', to: 'ship' },
    ],
  });
  const board = await read('board_read', { id: made.id });
  const card = (key: string) => board.cards.find((c: any) => c.id === made.keys[key]);
  expect(card('start')).toMatchObject({ shape: 'ellipse', width: 200, height: 120 });
  // A wider diamond keeps its proportions.
  expect(card('ask')).toMatchObject({ shape: 'diamond', width: 330, height: 225, fill: 'butter' });
  expect(card('ship')).toMatchObject({ shape: 'rectangle', width: 200, height: 110 });
  expect(card('note').shape).toBeUndefined();
  expect(board.arrows).toHaveLength(2);

  const start = await t.run(async (ctx) => (await ctx.db.get('boards', made.id))!.board);
  const before = (await ops(made.id)).length;
  await agent('board_edit', {
    id: made.id,
    edits: [
      { op: 'style', card: made.keys.note, shape: 'diamond' },
      { op: 'style', card: made.keys.start, shape: 'none' },
      { op: 'style', card: made.keys.ship, shape: 'rectangle' },
    ],
  });
  const after = await read('board_read', { id: made.id });
  const now = (key: string) => after.cards.find((c: any) => c.id === made.keys[key]);
  expect(now('note').shape).toBe('diamond');
  expect(now('start').shape).toBeUndefined();
  // The same shape again is no change, so it writes nothing.
  const stored = (await ops(made.id)).slice(before);
  expect(stored).toHaveLength(2);
  // Undone, the board is as it was, shape and all.
  const undone = replayBoard(start, [...stored.map((o) => o.op), ...[...stored].reverse().map((o) => o.inv)]);
  expect(withoutNulls(undone)).toEqual(withoutNulls(replayBoard(start, [])));

  await expect(agent('board_add', { id: made.id, cards: [{ text: 'x', shape: 'star' }] })).rejects.toThrow(
    /cards\[0\]\.shape: must be one of rectangle, ellipse, diamond, not/,
  );
  await expect(
    agent('board_add', { id: made.id, cards: [{ text: 'x', shape: 'ellipse', bare: true }] }),
  ).rejects.toThrow(/no outline to draw a shape with/);
});

test('a frame a person draws is read back by an agent with its name and cards (KOB-105)', async () => {
  const { owner, agent, read } = await world();
  const made = await agent('board_create', {
    name: 'Talk',
    cards: [
      { key: 'intro', text: 'Hello' },
      { key: 'why', text: 'Why it matters' },
      { key: 'how', text: 'How it works' },
    ],
  });
  expect((await read('board_read', { id: made.id })).frames).toBeUndefined();
  const frame = { name: 'Opening', members: [{ cardId: made.keys.intro }, { cardId: made.keys.why }] };
  await owner.mutation(api.boards.appendOps, {
    boardId: made.id,
    ops: [
      {
        hid: 'h-frame',
        label: 'Frame cards',
        op: JSON.stringify({ type: 'setFrame', frameId: 'f1', frame }),
        inv: JSON.stringify({ type: 'setFrame', frameId: 'f1' }),
      },
    ],
  });
  const board = await read('board_read', { id: made.id });
  expect(board.frames).toEqual([{ id: 'f1', name: 'Opening', cards: [made.keys.intro, made.keys.why] }]);
});
