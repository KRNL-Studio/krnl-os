// KOB-62: history saved before the server took secrets out as text arrived (KOB-31) is cleaned by a job, and
// labels are cleaned as they are written. The old rows are made here by writing them straight to the tables,
// as they were saved: with the secret in them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { expect, test } from 'vitest';
import { removeSecrets } from '../public/agent/atlas-redact.mjs';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { RESCRUB_CHARS, RESCRUB_ROWS } from './history';
import { rescrubHistory, type Table } from '../scripts/rescrub-history';
import { setup, signIn } from '../tests/setup';

// Built from parts so that no whole token sits in this file for a secret scanner to find.
const GOOGLE = ['ya29', '.a0AfH6SMBx1234567890abcdefghijklmnop'].join('');
const AWS = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const SECRET_TEXT = ['DB_PASS=hunter2', 'the password is Tr0ub4dor&3', GOOGLE, AWS];
const PIECES = ['hunter2', 'Tr0ub4dor', 'a0AfH6SMBx', 'K7MDENG'];
const dirty = (extra = '') =>
  `Set ${SECRET_TEXT[0]} and ${SECRET_TEXT[1]} Token ${SECRET_TEXT[2]} aws ${SECRET_TEXT[3]} ${extra}`.trim();
const CLEAN = 'The export drops the tax line, so the rounding happens before it is added.';

const URL_ = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

async function world() {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  const priya = await signIn(t, 'Priya');
  const workspaceId = await rohit.mutation(api.workspaces.create, { name: 'KRNL' });
  const { key } = await rohit.mutation(api.keys.create, { workspaceId, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const users = await t.run(async (ctx) => ({
    rohit: (await ctx.db.query('users').collect()).find((u) => u.email === 'rohit@example.com')!._id,
    priya: (await ctx.db.query('users').collect()).find((u) => u.email === 'priya@example.com')!._id,
  }));
  const labelOp = (body: Record<string, unknown>) =>
    t.mutation(internal.history.labelOp, { tokenHash, ...body } as never);
  return { t, rohit, priya, users, tokenHash, labelOp };
}
type World = Awaited<ReturnType<typeof world>>;

/** A session as it was stored: its fields as given, its map row, and messages with the given texts. */
async function store(
  w: World,
  userId: Id<'users'>,
  sourceId: string,
  fields: Record<string, unknown>,
  texts: string[],
) {
  return w.t.run(async (ctx) => {
    const title = (fields.title as string | undefined) ?? 'Fix the invoice export';
    const sessionId = await ctx.db.insert('historySessions', {
      userId,
      source: 'claude',
      sourceId,
      title,
      project: 'billing',
      startedAt: 1,
      endedAt: 1 + texts.length,
      messageCount: texts.length,
      searchText: title,
      ...fields,
    });
    const messageIds: Id<'historyMessages'>[] = [];
    for (const [seq, text] of texts.entries())
      messageIds.push(
        await ctx.db.insert('historyMessages', {
          userId,
          sessionId,
          seq,
          role: seq % 2 ? 'assistant' : 'user',
          at: 1 + seq,
          text,
          project: 'billing',
          source: 'claude',
        }),
      );
    const session = (await ctx.db.get('historySessions', sessionId))!;
    await ctx.db.insert('historyNodes', {
      userId,
      sessionId,
      title: (session.heading ?? session.title).slice(0, 80),
      project: 'billing',
      source: 'claude',
      topic: session.topic,
      kind: session.kind,
      outcome: session.outcome,
      endedAt: session.endedAt,
      messages: texts.length,
    });
    return { sessionId, messageIds };
  });
}

const everything = (w: World) =>
  w.t.run(async (ctx) =>
    JSON.stringify([
      await ctx.db.query('historySessions').collect(),
      await ctx.db.query('historyMessages').collect(),
      await ctx.db.query('historyItems').collect(),
      await ctx.db.query('historyNodes').collect(),
    ]),
  );

/** The version of each row that Postgres holds. A row written again, even with the same content, gets a new one. */
async function versions(w: World) {
  const sql = postgres(URL_, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql.unsafe(
      `select id, xmin::text as version from "${w.t.schema}".documents where tbl like 'history%' order by id`,
    );
    return Object.fromEntries(rows.map((r) => [r.id as string, r.version as string]));
  } finally {
    await sql.end();
  }
}

type Run = { scanned: number; changed: number; pages: number };
const TABLES: Table[] = ['historySessions', 'historyMessages'];

/** The whole job, as the command runs it, with every page of every table counted. */
const sweep = (
  w: World,
  over: { pageSize?: number; dryRun?: boolean; state?: string; stopAfter?: number; lines?: string[] } = {},
) => {
  let pages = 0;
  return rescrubHistory({
    pageSize: over.pageSize ?? 100,
    dryRun: over.dryRun,
    state: over.state,
    log: (line) => over.lines?.push(line),
    page: async (args) => {
      if (over.stopAfter !== undefined && pages++ >= over.stopAfter) throw new Error('stopped');
      return w.t.mutation(internal.history.rescrub, args);
    },
  });
};
const changed = (totals: Record<Table, Run>) =>
  Object.fromEntries(TABLES.map((table) => [table, totals[table].changed]));

test('a stored message holding a secret is cleaned, and the clean ones next to it are not written', async () => {
  const w = await world();
  const { messageIds } = await store(w, w.users.rohit, 's1', {}, [CLEAN, dirty(), CLEAN]);
  const before = await versions(w);
  const totals = await sweep(w);
  expect(changed(totals)).toEqual({ historySessions: 0, historyMessages: 1 });
  expect(totals.historyMessages.scanned).toBe(3);

  const rows = await w.t.run(async (ctx) => Promise.all(messageIds.map((id) => ctx.db.get('historyMessages', id))));
  const saved = JSON.stringify(rows);
  for (const piece of PIECES) expect(saved).not.toContain(piece);
  expect(rows[1]!.text).toBe(removeSecrets(dirty()).text);
  expect(rows[1]!.text).toContain('DB_PASS=[redacted]');
  expect(rows[0]!.text).toBe(CLEAN);
  // Only the one row was written again.
  const after = await versions(w);
  expect(after[messageIds[0]]).toBe(before[messageIds[0]]);
  expect(after[messageIds[2]]).toBe(before[messageIds[2]]);
  expect(after[messageIds[1]]).not.toBe(before[messageIds[1]]);
  // The search no longer finds the secret.
  expect((await w.rohit.query(api.history.search, { q: 'hunter2' })).messages).toEqual([]);
  expect((await w.rohit.query(api.history.search, { q: 'tax line' })).messages).toHaveLength(2);
});

test('running it twice changes nothing the second time', async () => {
  const w = await world();
  await store(
    w,
    w.users.rohit,
    's1',
    { title: 'Deploy with DB_PASS=hunter2', summary: `Used ${SECRET_TEXT[1]}`, topic: 'Deploys' },
    [dirty(), CLEAN],
  );
  await store(w, w.users.priya, 's2', {}, [CLEAN, dirty(' Again.')]);
  const first = await sweep(w);
  expect(changed(first)).toEqual({ historySessions: 1, historyMessages: 2 });
  const settled = await everything(w);
  const versionsAfterFirst = await versions(w);
  const second = await sweep(w);
  expect(changed(second)).toEqual({ historySessions: 0, historyMessages: 0 });
  expect(second.historyMessages.scanned).toBe(4);
  expect(await everything(w)).toBe(settled);
  expect(await versions(w)).toEqual(versionsAfterFirst);
});

test('a session whose only dirty part is a decision is cleaned and counted', async () => {
  const w = await world();
  const { sessionId } = await store(
    w,
    w.users.rohit,
    's1',
    { summary: 'Fine', topic: 'Fine', searchText: 'Fix the invoice export · Fine · Fine' },
    [CLEAN],
  );
  const item = (text: string) =>
    w.t.run(async (ctx) =>
      ctx.db.insert('historyItems', {
        userId: w.users.rohit,
        sessionId,
        type: 'decision',
        seq: 0,
        text,
        project: 'billing',
        at: 1,
      }),
    );
  const bad = await item(`Use ${SECRET_TEXT[1]}`);
  const good = await item('Cap retries at three');
  const before = await versions(w);
  expect(changed(await sweep(w))).toEqual({ historySessions: 1, historyMessages: 0 });
  const after = await versions(w);
  expect(after[bad]).not.toBe(before[bad]);
  expect(after[good]).toBe(before[good]);
  // The session and its map row were clean and are left as they were.
  expect(after[sessionId]).toBe(before[sessionId]);
  expect((await w.t.run(async (ctx) => ctx.db.get('historyItems', bad)))!.text).toBe('Use the password is [redacted]');
});

test('a dry run counts what would change and writes nothing', async () => {
  const w = await world();
  const { sessionId } = await store(
    w,
    w.users.rohit,
    's1',
    { title: 'Deploy with DB_PASS=hunter2', heading: 'Rotate DB_PASS=hunter2' },
    [dirty(), CLEAN],
  );
  await w.t.run(async (ctx) => {
    await ctx.db.insert('historyItems', {
      userId: w.users.rohit,
      sessionId,
      type: 'decision',
      seq: 0,
      text: `Use ${SECRET_TEXT[1]}`,
      project: 'billing',
      at: 1,
    });
  });
  const stored = await everything(w);
  const before = await versions(w);
  const lines: string[] = [];
  const dry = await sweep(w, { dryRun: true, lines });
  expect(changed(dry)).toEqual({ historySessions: 1, historyMessages: 1 });
  expect(await everything(w)).toBe(stored);
  expect(await versions(w)).toEqual(before);
  expect(lines.join('\n')).toContain('Dry run: nothing was written');
  // The real run finds exactly what the dry run counted.
  expect(changed(await sweep(w))).toEqual(changed(dry));
  expect(await everything(w)).not.toBe(stored);
});

test('a run stopped half way and resumed from its cursor ends where one run does', async () => {
  const w = await world();
  const texts = Array.from({ length: 9 }, (_, i) => (i % 2 ? dirty(` ${i}`) : `${CLEAN} ${i}`));
  await store(w, w.users.rohit, 's1', {}, texts);
  await store(w, w.users.priya, 's2', { title: 'Deploy with DB_PASS=hunter2' }, texts.slice(0, 5));
  const expected = changed(await sweep(w, { dryRun: true }));

  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rescrub-')), 'state.json');
  // Two rows at a time, and the command dies after four pages.
  await expect(sweep(w, { pageSize: 2, state, stopAfter: 4 })).rejects.toThrow('stopped');
  const halfWay = JSON.parse(fs.readFileSync(state, 'utf8')).tables;
  expect(Object.values(halfWay).some((t) => (t as { done: boolean }).done === false)).toBe(true);
  expect(
    (
      await w.t.run(async (ctx) =>
        (await ctx.db.query('historyMessages').collect()).filter((m) => PIECES.some((p) => m.text.includes(p))),
      )
    ).length,
  ).toBeGreaterThan(0);
  expect(fs.statSync(state).mode & 0o077).toBe(0);

  const lines: string[] = [];
  const resumed = await sweep(w, { pageSize: 2, state, lines });
  expect(changed(resumed)).toEqual(expected);
  // It carried on: the pages already done were not read again.
  expect(resumed.historyMessages.scanned).toBe(texts.length + 5);
  const saved = await everything(w);
  for (const piece of PIECES) expect(saved).not.toContain(piece);
  expect(lines.join('\n')).toMatch(/Total: scanned \d+, changed \d+/);
});

test('every row is visited once, whatever the page size, across people, tools and sessions', async () => {
  const w = await world();
  // Session ids that would break a cursor made carelessly: quotes, bars, commas and brackets.
  const sourceIds = ['s1', 's|2', 's"3', 's,4', 's]5', 's6'];
  let sessions = 0;
  let messages = 0;
  let dirtyMessages = 0;
  for (const [user, source] of [
    [w.users.rohit, 'claude'],
    [w.users.rohit, 'codex'],
    [w.users.priya, 'claude'],
  ] as const) {
    for (const [n, sourceId] of sourceIds.entries()) {
      const texts = Array.from({ length: 1 + ((n + sessions) % 5) }, (_, i) =>
        (i + n) % 3 === 0 ? dirty(` ${i}`) : `${CLEAN} ${i}`,
      );
      await store(w, user, sourceId, { source }, texts);
      sessions++;
      messages += texts.length;
      dirtyMessages += texts.filter(
        (t) => t !== `${CLEAN} ${texts.indexOf(t)}` && PIECES.some((p) => t.includes(p)),
      ).length;
    }
  }
  for (const pageSize of [1, 2, 3, 7, 18, 19, 500]) {
    const dry = await sweep(w, { dryRun: true, pageSize });
    // A dry run counts a dirty row each time it is met, so a row skipped or read twice shows here.
    expect(dry.historyMessages).toMatchObject({ scanned: messages, changed: dirtyMessages });
    expect(dry.historySessions).toMatchObject({ scanned: sessions, changed: 0 });
    expect(dry.historyMessages.pages).toBe(Math.floor(messages / Math.min(pageSize, RESCRUB_ROWS)) + 1);
  }
  const page = await w.t.mutation(internal.history.rescrub, {
    table: 'historyMessages',
    cursor: null,
    limit: 5,
    dryRun: true,
  });
  expect(page.scanned).toBe(5);
  expect(page.nextCursor).not.toBeNull();
  expect(Object.keys(page).sort()).toEqual(['changed', 'nextCursor', 'scanned']);
  // And a real run leaves nothing behind.
  await sweep(w, { pageSize: 4 });
  for (const piece of PIECES) expect(await everything(w)).not.toContain(piece);
});

test('a page stops at the character budget, and always reads at least one row', async () => {
  const prose = 'The rounding happens before the tax is added. ';
  const sized = (chars: number) => prose.repeat(Math.ceil(chars / prose.length));
  // Rows come back in id order, which is not the order they were saved in, so every row here is the same size.
  const halves = await world();
  await store(
    halves,
    halves.users.rohit,
    's1',
    {},
    Array.from({ length: 4 }, () => sized(RESCRUB_CHARS / 2)),
  );
  const first = await halves.t.mutation(internal.history.rescrub, {
    table: 'historyMessages',
    cursor: null,
    limit: 100,
    dryRun: true,
  });
  expect(first.scanned).toBe(2);
  const second = await halves.t.mutation(internal.history.rescrub, {
    table: 'historyMessages',
    cursor: first.nextCursor,
    limit: 100,
    dryRun: true,
  });
  expect(second.scanned).toBe(2);
  // It stopped on the budget at the last row, so the end is found by the next call.
  expect(
    await halves.t.mutation(internal.history.rescrub, {
      table: 'historyMessages',
      cursor: second.nextCursor,
      limit: 100,
      dryRun: true,
    }),
  ).toEqual({ scanned: 0, changed: 0, nextCursor: null });

  // A row bigger than the whole budget is still taken, alone.
  const huge = await world();
  await store(huge, huge.users.rohit, 's1', {}, [sized(RESCRUB_CHARS * 1.1), sized(RESCRUB_CHARS * 1.1)]);
  const alone = await huge.t.mutation(internal.history.rescrub, {
    table: 'historyMessages',
    cursor: null,
    limit: 100,
    dryRun: true,
  });
  expect(alone.scanned).toBe(1);
  expect(
    await huge.t.mutation(internal.history.rescrub, {
      table: 'historyMessages',
      cursor: alone.nextCursor,
      limit: 100,
      dryRun: true,
    }),
  ).toMatchObject({ scanned: 1, nextCursor: expect.any(String) });
});

test('a page never holds more rows than the cap, whatever size is asked for', async () => {
  const w = await world();
  await store(
    w,
    w.users.rohit,
    's1',
    {},
    Array.from({ length: RESCRUB_ROWS + 5 }, (_, i) => `${CLEAN} ${i}`),
  );
  const page = await w.t.mutation(internal.history.rescrub, {
    table: 'historyMessages',
    cursor: null,
    limit: 100_000,
    dryRun: true,
  });
  expect(page.scanned).toBe(RESCRUB_ROWS);
  expect(
    (
      await w.t.mutation(internal.history.rescrub, {
        table: 'historyMessages',
        cursor: page.nextCursor,
        limit: 0,
        dryRun: true,
      })
    ).scanned,
  ).toBe(1);
});

test('labels already stored are cleaned: the title and every label of a session, its map row, its search text and its decisions', async () => {
  const w = await world();
  const labels = {
    title: 'Deploy with DB_PASS=hunter2',
    heading: `Rotate ${GOOGLE}`,
    summary: `Used ${SECRET_TEXT[1]} and ${AWS}`,
    topic: 'Deploys DB_PASS=hunter2',
    kind: 'chore',
    outcome: 'done',
  };
  const searchText = Object.values(labels).join(' · ');
  const { sessionId } = await store(w, w.users.rohit, 's1', { ...labels, searchText }, [CLEAN, CLEAN]);
  const cleanSession = await store(
    w,
    w.users.rohit,
    's2',
    { title: 'Plain', summary: 'Nothing to hide', topic: 'Plain', searchText: 'Plain · Nothing to hide · Plain' },
    [CLEAN],
  );
  await w.t.run(async (ctx) => {
    await ctx.db.insert('historyItems', {
      userId: w.users.rohit,
      sessionId,
      type: 'decision',
      seq: 0,
      text: `Decided: ${SECRET_TEXT[0]}`,
      project: 'billing',
      topic: labels.topic,
      at: 1,
    });
    await ctx.db.insert('historyItems', {
      userId: w.users.rohit,
      sessionId,
      type: 'open',
      seq: 1,
      text: 'Add a test',
      project: 'billing',
      at: 2,
    });
  });
  const before = await versions(w);
  const totals = await sweep(w);
  expect(changed(totals)).toEqual({ historySessions: 1, historyMessages: 0 });

  const saved = await everything(w);
  for (const piece of [...PIECES, 'hunter2']) expect(saved).not.toContain(piece);
  const [session, node, items] = await w.t.run(
    async (ctx) =>
      [
        await ctx.db.get('historySessions', sessionId),
        await ctx.db
          .query('historyNodes')
          .withIndex('by_sessionId', (q) => q.eq('sessionId', sessionId))
          .unique(),
        await ctx.db
          .query('historyItems')
          .withIndex('by_sessionId', (q) => q.eq('sessionId', sessionId))
          .collect(),
      ] as const,
  );
  expect(session).toMatchObject({
    title: 'Deploy with DB_PASS=[redacted]',
    kind: 'chore',
    outcome: 'done',
    topic: 'Deploys DB_PASS=[redacted]',
  });
  expect(session!.heading).toBe('Rotate [redacted]');
  expect(session!.searchText).toContain('DB_PASS=[redacted]');
  expect(node).toMatchObject({ title: 'Rotate [redacted]', topic: 'Deploys DB_PASS=[redacted]' });
  expect(items.map((i) => i.text).sort()).toEqual(['Add a test', 'Decided: DB_PASS=[redacted]']);
  expect(items.find((i) => i.type === 'decision')!.topic).toBe('Deploys DB_PASS=[redacted]');
  // What the people searching for it find is the cleaned text.
  expect((await w.rohit.query(api.history.search, { q: 'hunter2' })).sessions).toEqual([]);
  expect((await w.rohit.query(api.history.search, { q: 'Deploys' })).sessions).toHaveLength(1);
  // A session with nothing to take out keeps its rows as they were.
  const after = await versions(w);
  const untouched = await w.t.run(
    async (ctx) =>
      (await ctx.db
        .query('historyNodes')
        .withIndex('by_sessionId', (q) => q.eq('sessionId', cleanSession.sessionId))
        .unique())!._id,
  );
  for (const id of [cleanSession.sessionId, untouched, ...cleanSession.messageIds]) expect(after[id]).toBe(before[id]);
});

test('the command prints counts and no text, title or id', async () => {
  const w = await world();
  const { sessionId, messageIds } = await store(w, w.users.rohit, 's1', { title: 'Deploy with DB_PASS=hunter2' }, [
    dirty(),
    CLEAN,
  ]);
  const lines: string[] = [];
  await sweep(w, { lines, pageSize: 1 });
  await sweep(w, { lines, dryRun: true });
  const printed = lines.join('\n');
  expect(printed).toMatch(/historyMessages page 2: scanned 1, changed 0/);
  for (const forbidden of [...PIECES, 'DB_PASS', 'Deploy', 'billing', sessionId, ...messageIds])
    expect(printed).not.toContain(forbidden);
  // A state file that belongs to a dry run is not taken for the real one.
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rescrub-')), 'state.json');
  await sweep(w, { dryRun: true, state });
  await expect(sweep(w, { state })).rejects.toThrow('use another file');
});

// ------------------------------------------------------------ labels, as they are written

const written = (over: Record<string, unknown> = {}) => ({
  source: 'claude',
  id: 's1',
  count: 2,
  summary: `Deployed with ${SECRET_TEXT[0]} then ${SECRET_TEXT[1]}`,
  topic: `Deploys ${GOOGLE}`,
  items: [
    { type: 'decision', seq: 0, text: `Keep ${SECRET_TEXT[3]} out of git` },
    { type: 'open', seq: 1, text: 'Rotate the key' },
  ],
  ...over,
});

async function stored(w: World) {
  const { sessionId } = await store(w, w.users.rohit, 's1', {}, [CLEAN, CLEAN]);
  return sessionId;
}
const sessionRows = (w: World, sessionId: Id<'historySessions'>) =>
  w.t.run(async (ctx) => ({
    session: (await ctx.db.get('historySessions', sessionId))!,
    node: (await ctx.db
      .query('historyNodes')
      .withIndex('by_sessionId', (q) => q.eq('sessionId', sessionId))
      .unique())!,
    items: await ctx.db
      .query('historyItems')
      .withIndex('by_sessionId', (q) => q.eq('sessionId', sessionId))
      .collect(),
  }));
const noSecrets = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const piece of [...PIECES, 'hunter2']) expect(text).not.toContain(piece);
  expect(text).toContain('[redacted]');
};

test('label path 1, the writer: the summary, the topic and the text of each decision are cleaned when written', async () => {
  const w = await world();
  const sessionId = await stored(w);
  await w.labelOp({ op: 'written', written: [written()] });
  const { session, node, items } = await sessionRows(w, sessionId);
  noSecrets([session, node, items]);
  expect(session.summary).toBe('Deployed with DB_PASS=[redacted] then the password is [redacted]');
  expect(session.topic).toBe('Deploys [redacted]');
  expect(items.map((i) => i.topic)).toEqual(['Deploys [redacted]', 'Deploys [redacted]']);
  expect(items.find((i) => i.type === 'decision')!.text).toBe('Keep [redacted] out of git');
  expect((await w.rohit.query(api.history.search, { q: 'hunter2' })).sessions).toEqual([]);
});

test('label path 2, the judge: the kind, the outcome and the topic are cleaned when written', async () => {
  const w = await world();
  const sessionId = await stored(w);
  await w.labelOp({ op: 'written', written: [written({ summary: 'Deployed.', topic: 'Deploys', items: [] })] });
  await w.labelOp({
    op: 'judged',
    judged: [
      {
        source: 'claude',
        id: 's1',
        kind: `ops ${SECRET_TEXT[0]}`,
        outcome: `done ${GOOGLE}`,
        topic: `Deploys ${SECRET_TEXT[0]}`,
        conf: { kind: 0.9, outcome: 0.9, topic: 0.9 },
        items: [],
      },
    ],
  });
  const { session, node } = await sessionRows(w, sessionId);
  noSecrets([session, node]);
  expect(session).toMatchObject({
    kind: 'ops DB_PASS=[redacted]',
    outcome: 'done [redacted]',
    topic: 'Deploys DB_PASS=[redacted]',
  });
  expect(session.searchText).toContain('ops DB_PASS=[redacted]');
});

test('label path 2, the judge: the topic its decisions carry is cleaned too', async () => {
  const w = await world();
  const sessionId = await stored(w);
  await w.labelOp({ op: 'written', written: [written({ summary: 'Deployed.', topic: 'Deploys' })] });
  const { items } = await sessionRows(w, sessionId);
  await w.labelOp({
    op: 'judged',
    judged: [
      {
        source: 'claude',
        id: 's1',
        kind: 'ops',
        outcome: 'done',
        topic: `Deploys ${SECRET_TEXT[0]}`,
        conf: { kind: 0.9, outcome: 0.9, topic: 0.9 },
        items: items.map((i) => ({ id: i._id, conf: 0.9 })),
      },
    ],
  });
  noSecrets((await sessionRows(w, sessionId)).items);
});

test('label path 3, the grouping: the topic and the heading are cleaned when written', async () => {
  const w = await world();
  const sessionId = await stored(w);
  await w.labelOp({ op: 'written', written: [written({ summary: 'Deployed.', topic: 'Deploys' })] });
  await w.labelOp({
    op: 'retopic',
    retopic: [
      {
        source: 'claude',
        id: 's1',
        topic: `Deploys ${SECRET_TEXT[0]}`,
        heading: `Rotate ${GOOGLE} and ${SECRET_TEXT[1]}`,
      },
    ],
  });
  const { session, node, items } = await sessionRows(w, sessionId);
  noSecrets([session, node, items]);
  expect(session.heading).toBe('Rotate [redacted] and the password is [redacted]');
  expect(session.topic).toBe('Deploys DB_PASS=[redacted]');
  expect(node.title).toBe('Rotate [redacted] and the password is [redacted]');
});

test('a key is taken out of a label before the label is cut to length, not after', async () => {
  const w = await world();
  const sessionId = await stored(w);
  // The key starts 50 characters in and the topic is cut at 60: a cut first would leave ten characters of it.
  const topic = `${'Deploy to staging and check it first.'.padEnd(50)}${GOOGLE}`;
  const lead = 'x '.repeat(295);
  await w.labelOp({ op: 'written', written: [written({ summary: lead + GOOGLE, topic, items: [] })] });
  const { session } = await sessionRows(w, sessionId);
  expect(session.topic).toBe(`${topic.slice(0, 50)}[redacted]`);
  expect(session.summary).toBe(`${lead}[redacted]`);
  expect(JSON.stringify(session)).not.toContain('ya29');
});

test('the browser import and the device import still clean titles and messages through the same call', async () => {
  const w = await world();
  const session = {
    source: 'claude.ai',
    id: 'c1',
    title: 'Deploy with DB_PASS=hunter2',
    startedAt: 1,
    from: 0,
    messages: [{ role: 'user' as const, at: 1, text: dirty() }],
  };
  await w.rohit.mutation(api.historyWeb.ingestMine, { sessions: [session] });
  const saved = await everything(w);
  for (const piece of PIECES) expect(saved).not.toContain(piece);
  // And there is nothing left for the job to do.
  expect(changed(await sweep(w, { dryRun: true }))).toEqual({ historySessions: 0, historyMessages: 0 });
});
