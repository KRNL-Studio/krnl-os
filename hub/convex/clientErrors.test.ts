import { afterEach, expect, test, vi } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { DIGEST_BATCH, DIGEST_NAMED, MAX_CLIENT_ERRORS, digestItem } from './clientErrors';
import { PREVIEW_MAX } from './lib/notify';
import { cleanMessage, cleanRoute, MESSAGE_LIMIT } from './lib/clientErrors';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const rows = (t: ReturnType<typeof setup>) => t.run((ctx) => ctx.db.query('clientErrors').collect());
const report = (t: ReturnType<typeof setup>, args: Record<string, unknown>) =>
  t.mutation(internal.clientErrors.record, {
    source: 'browser',
    message: 'TypeError: x is undefined',
    route: '/w/abc/docs',
    ...args,
  });

test('the same error is one row with a count, whatever numbers are in the message', async () => {
  const t = setup();
  await report(t, { message: 'Row 12 is missing' });
  await report(t, { message: 'Row 345 is missing' });
  await report(t, { message: 'Row 6 is missing', count: 5 });
  const [row, ...others] = await rows(t);
  expect(others).toEqual([]);
  expect(row).toMatchObject({ source: 'browser', count: 7, route: '/w/abc/docs' });
  expect(row.lastSeen).toBeGreaterThanOrEqual(row.firstSeen);
});

test('the same message on another page, or from the server, is another row', async () => {
  const t = setup();
  await report(t, {});
  await report(t, { route: '/w/abc/chat' });
  await report(t, { source: 'server', route: 'issues:create' });
  expect((await rows(t)).map((r) => [r.source, r.route]).sort()).toEqual([
    ['browser', '/w/abc/chat'],
    ['browser', '/w/abc/docs'],
    ['server', 'issues:create'],
  ]);
});

test('a row keeps only a short, scrubbed message and a route without ids', async () => {
  const t = setup();
  await report(t, {
    message: `Could not save for ana@example.com in doc k57abc9def0123456789xyz0123456789 ${'x'.repeat(900)}`,
    route: '/w/k57abc9def0123456789xyz0123456789/docs/k57zzz9def0123456789xyz0123456789?token=secret#top',
  });
  const [row] = await rows(t);
  expect(row.message).toHaveLength(MESSAGE_LIMIT);
  expect(row.message).toMatch(/^Could not save for \[email\] in doc \[id\] x+$/);
  expect(row.route).toBe('/w/:id/docs/:id');
});

test('a report names a workspace only when the reporter is a member of it', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const stranger = await signIn(t, 'Stranger');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Build' });
  const args = { source: 'browser', message: 'Boom', route: '/w/x/docs' } as const;
  await owner.mutation(internal.clientErrors.record, { ...args, route: '/by-owner', workspaceId });
  await stranger.mutation(internal.clientErrors.record, { ...args, route: '/by-stranger', workspaceId });
  await t.mutation(internal.clientErrors.record, { ...args, route: '/by-nobody', workspaceId });
  await owner.mutation(internal.clientErrors.record, { ...args, route: '/not-an-id', workspaceId: 'nope' });
  const byRoute = Object.fromEntries((await rows(t)).map((r) => [r.route, r.workspaceId]));
  expect(byRoute).toEqual({
    '/by-owner': workspaceId,
    '/by-stranger': undefined,
    '/by-nobody': undefined,
    '/not-an-id': undefined,
  });
});

test('only the newest 1000 rows are kept', async () => {
  const t = setup();
  await t.run(async (ctx) => {
    for (let i = 1; i <= MAX_CLIENT_ERRORS; i++)
      await ctx.db.insert('clientErrors', {
        source: 'browser',
        fingerprint: `old-${i}`,
        message: `old ${i}`,
        route: '/',
        firstSeen: i,
        lastSeen: i,
        count: 1,
      });
  });
  await report(t, { message: 'brand new' });
  const kept = await rows(t);
  expect(kept).toHaveLength(MAX_CLIENT_ERRORS);
  expect(kept.some((r) => r.message === 'brand new')).toBe(true);
  expect(kept.some((r) => r.message === 'old 1')).toBe(false);
  expect(kept.some((r) => r.message === 'old 2')).toBe(true);
  // Seen again, an old row is no longer the oldest.
  await report(t, { message: 'old 2', route: '/' });
  await report(t, { message: 'another new one' });
  const after = await rows(t);
  expect(after).toHaveLength(MAX_CLIENT_ERRORS);
  expect(after.some((r) => r.message === 'old 3')).toBe(false);
});

test('scrubbing', () => {
  expect(cleanMessage('Bearer eyJhbGciOiJSUzI1NiJ9.abc failed')).toBe('Bearer [removed] failed');
  expect(cleanMessage('GET /x?code=abc&state=def failed')).toBe('GET /x?code=[removed]&state=[removed] failed');
  expect(cleanMessage('id 3f2b8c1e-1111-4222-8333-444455556666 is gone')).toBe('id [id] is gone');
  // The value a check refused is user content: only where it was refused is kept.
  expect(
    cleanMessage(
      'ArgumentValidationError: Value does not match validator.\nPath: .name\nValue: "Ana Rao"\nValidator: v.number() (in issues:create)',
    ),
  ).toBe(
    'ArgumentValidationError: Value does not match validator.\nPath: .name\nValue: [removed]\nValidator: v.number() (in issues:create)',
  );
  expect(
    cleanMessage(
      'ArgumentValidationError: Validator error: expected no field "surprise", got {"surprise":"Ana Rao"} (in users:me)',
    ),
  ).toBe('ArgumentValidationError: Validator error: expected no field "surprise", got [removed] (in users:me)');
  expect(cleanMessage('We got a 500 from the other side')).toBe('We got a 500 from the other side');
  // Ordinary long words stay readable.
  expect(cleanMessage('InvalidStateErrorInTheComponent')).toBe('InvalidStateErrorInTheComponent');
  expect(cleanRoute('issues:create')).toBe('issues:create');
  expect(cleanRoute('/w/12345/p/ab12cd34ef56ab12cd34/issues/7')).toBe('/w/:id/p/:id/issues/:id');
});

// The daily digest (KOB-39).

const at = (when: string) => vi.setSystemTime(new Date(when));

/** A workspace with its owner, and an admin, a member, an agent and a removed owner who never hear about errors. */
async function digestWorld(t: ReturnType<typeof setup>, name: string) {
  const owner = await signIn(t, name);
  const workspaceId = await owner.mutation(api.workspaces.create, { name });
  await t.run(async (ctx) => {
    for (const [who, role, extra] of [
      ['Admin', 'admin', {}],
      ['Member', 'member', {}],
      ['Gone', 'owner', { removed: true }],
    ] as const)
      await ctx.db.insert('members', { workspaceId, kind: 'human', name: `${name} ${who}`, role, ...extra });
    await ctx.db.insert('members', {
      workspaceId,
      kind: 'agent',
      name: `${name.toLowerCase()}-bot@rog`,
      role: 'owner',
    });
  });
  return { owner, workspaceId };
}

/** Every digest item in a workspace, with who it went to. */
const digestsIn = (t: ReturnType<typeof setup>, workspaceId: Id<'workspaces'>) =>
  t.run(async (ctx) => {
    const items = (await ctx.db.query('notifications').collect()).filter(
      (n) => n.kind === 'errors' && n.workspaceId === workspaceId,
    );
    return Promise.all(
      items.map(async (n) => ({
        to: (await ctx.db.get('members', n.recipientId))!.name,
        title: n.title,
        preview: n.preview,
      })),
    );
  });

const digest = (t: ReturnType<typeof setup>) => t.mutation(internal.clientErrors.digest, {});

test("owners get one inbox item a day about their workspace's new errors, most frequent first, and nothing on a day without any", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2030-03-01T01:00:00Z');
  const t = setup();
  const { owner, workspaceId } = await digestWorld(t, 'Build');
  const fault = (route: string, message: string, count = 1) =>
    owner.mutation(internal.clientErrors.record, { source: 'browser', message, route, workspaceId, count });
  await fault('/w/x/chat', 'Chat broke');
  await fault('/w/x/docs', 'Docs broke', 3);
  await fault('/w/x/docs', 'Docs broke');

  // Before the hour nothing is sent; after it, one item, and a second run that day sends nothing more.
  at('2030-03-01T02:59:00Z');
  expect(await digest(t)).toBeNull();
  expect(await digestsIn(t, workspaceId)).toEqual([]);
  at('2030-03-01T03:04:00Z');
  expect(await digest(t)).toEqual({ errors: 2, recipients: 1, finished: true });
  expect(await digestsIn(t, workspaceId)).toEqual([
    {
      to: 'Build',
      title: 'The app hit 2 errors, 5 times in all',
      preview: '/w/x/docs (4 times): Docs broke · /w/x/chat (once): Chat broke',
    },
  ]);
  const listed = await owner.query(api.inbox.list, { workspaceId });
  expect(listed.map((i) => i.n.kind)).toEqual(['errors']);

  // Errors after today's digest are tomorrow's, counted from where today's left off.
  await fault('/w/x/docs', 'Docs broke', 2);
  at('2030-03-01T23:00:00Z');
  expect(await digest(t)).toBeNull();
  at('2030-03-02T03:00:00Z');
  expect(await digest(t)).toEqual({ errors: 1, recipients: 1, finished: true });
  expect((await digestsIn(t, workspaceId)).map((d) => d.title)).toEqual([
    'The app hit 2 errors, 5 times in all',
    'The app hit an error 2 times',
  ]);

  // A day without new errors sends nothing.
  at('2030-03-03T03:00:00Z');
  expect(await digest(t)).toEqual({ errors: 0, recipients: 0, finished: true });
  expect(await digestsIn(t, workspaceId)).toHaveLength(2);
});

test('errors that name no workspace go to the owners of ATLAS_ERRORS_WORKSPACE, and to nobody when it is not set', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2030-03-01T02:00:00Z');
  const t = setup();
  const ops = await digestWorld(t, 'Ops');
  const other = await digestWorld(t, 'Other');
  const server = (route: string) =>
    t.mutation(internal.clientErrors.record, { source: 'server', message: 'TypeError: x is undefined', route });
  await server('issues:create');
  await other.owner.mutation(internal.clientErrors.record, {
    source: 'browser',
    message: 'Board broke',
    route: '/w/x/boards',
    workspaceId: other.workspaceId,
  });

  // Not set: the server error is counted as told, and no one hears of it.
  at('2030-03-01T03:00:00Z');
  expect(await digest(t)).toEqual({ errors: 2, recipients: 1, finished: true });
  expect(await digestsIn(t, ops.workspaceId)).toEqual([]);
  expect(await digestsIn(t, other.workspaceId)).toEqual([
    { to: 'Other', title: 'The app hit an error once', preview: '/w/x/boards (once): Board broke' },
  ]);

  // Set: the owners of that workspace hear of server errors, by function only, and the other workspace does not.
  vi.stubEnv('ATLAS_ERRORS_WORKSPACE', ops.workspaceId);
  await server('issues:create');
  await server('docs:save');
  at('2030-03-02T03:00:00Z');
  expect(await digest(t)).toEqual({ errors: 2, recipients: 1, finished: true });
  expect(await digestsIn(t, ops.workspaceId)).toEqual([
    {
      to: 'Ops',
      title: 'The app hit 2 errors, 2 times in all',
      preview: expect.stringMatching(/^(issues:create|docs:save) \(once\) · (docs:save|issues:create) \(once\)$/),
    },
  ]);
  expect(await digestsIn(t, other.workspaceId)).toHaveLength(1);

  // An address that is not a workspace sends nothing anywhere.
  vi.stubEnv('ATLAS_ERRORS_WORKSPACE', 'not-a-workspace');
  await server('issues:create');
  at('2030-03-03T03:00:00Z');
  expect(await digest(t)).toEqual({ errors: 1, recipients: 0, finished: true });
});

const ws = 'workspace' as Id<'workspaces'>;
const owned = (route: string, message: string, count: number, digested?: number) =>
  ({ workspaceId: ws, source: 'browser', route, message, count, digested }) as const;

test('a digest names the most frequent errors and counts the rest', () => {
  expect(DIGEST_NAMED).toBe(3);
  const rows = [1, 5, 2, 4, 3].map((times, i) => owned(`r${i}`, `m${i}`, 10 + times, 10));
  expect(digestItem(rows)).toEqual({
    title: 'The app hit 5 errors, 15 times in all',
    preview: 'r1 (5 times): m1 · r3 (4 times): m3 · r4 (3 times): m4 · and 2 more',
  });
  expect(digestItem([owned('/', 'Big', 12345)]).title).toBe('The app hit an error 12,345 times');
});

test('an error that named no workspace shows only the function of a server error, never a message or a page', () => {
  const item = digestItem([
    { source: 'server', route: 'users:me', message: 'expected no field "Acquisition Northwind"', count: 2 },
    { source: 'browser', route: '/acquisition-northwind', message: 'Secret plan', count: 1 },
    { source: 'browser', route: '/other', message: 'Other secret', count: 1 },
    owned('/w/:id/docs', 'Docs broke', 1),
  ]);
  expect(item).toEqual({
    title: 'The app hit 4 errors, 5 times in all',
    preview: 'users:me (2 times) · a page outside a workspace (2 times) · /w/:id/docs (once): Docs broke',
  });
  // A stored path the router would not take (an older row, say) is not shown either.
  expect(
    digestItem([{ source: 'server', route: 'users:me:Acquisition Northwind', message: 'x', count: 1 }]).preview,
  ).toBe('a server function (once)');
});

test('long messages share the preview, so every named error is in it', () => {
  for (const extra of [0, 2]) {
    const rows = Array.from({ length: 3 + extra }, (_, i) =>
      owned(`/r${i}`, String.fromCharCode(97 + i).repeat(500), 9 - i),
    );
    const { preview } = digestItem(rows);
    expect(preview.length).toBeLessThanOrEqual(PREVIEW_MAX);
    const parts = preview.split(' · ');
    expect(parts.slice(0, 3).map((p) => p.split(' ')[0])).toEqual(['/r0', '/r1', '/r2']);
    expect(parts.slice(0, 3).every((p) => p.endsWith('…'))).toBe(true);
    if (extra) expect(parts[3]).toBe('and 2 more');
  }
});

test('a new error pushes out the oldest one owners have heard of, however many untold ones are older', async () => {
  const t = setup();
  await t.run(async (ctx) => {
    const row = (fingerprint: string, lastSeen: number, told: boolean) =>
      ctx.db.insert('clientErrors', {
        source: 'browser',
        fingerprint,
        message: fingerprint,
        route: '/',
        firstSeen: lastSeen,
        lastSeen,
        count: 1,
        told,
        ...(told ? { digested: 1 } : {}),
      });
    for (let i = 0; i < 100; i++) await row(`untold-${i}`, i, false);
    for (let i = 100; i < MAX_CLIENT_ERRORS; i++) await row(`told-${i}`, i, true);
  });
  await report(t, { message: 'brand new' });
  const kept = (await rows(t)).map((r) => r.message);
  expect(kept).toHaveLength(MAX_CLIENT_ERRORS);
  expect(kept.filter((m) => m.startsWith('untold-'))).toHaveLength(100);
  expect(kept).not.toContain('told-100');
  expect(kept).toContain('told-101');
  expect(kept).toContain('brand new');
});

test('every owner hears, and a day with more workspaces than one run tells the rest in the next runs, once each', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2030-03-01T02:00:00Z');
  const t = setup();
  const big = await digestWorld(t, 'Big');
  await t.run(async (ctx) => {
    for (let i = 0; i < 59; i++)
      await ctx.db.insert('members', {
        workspaceId: big.workspaceId,
        kind: 'human',
        name: `Owner ${i}`,
        role: 'owner',
      });
    // Let back in with a room code after leaving: still an owner, and hears.
    await ctx.db.insert('members', {
      workspaceId: big.workspaceId,
      kind: 'human',
      name: 'Back',
      role: 'owner',
      removed: false,
    });
  });
  const spaces = [big];
  for (let i = 1; i <= DIGEST_BATCH + 4; i++) {
    const owner = await signIn(t, `Person${i}`);
    spaces.push({ owner, workspaceId: await owner.mutation(api.workspaces.create, { name: `Space ${i}` }) });
  }
  const fault = (space: (typeof spaces)[number], message: string) =>
    space.owner.mutation(internal.clientErrors.record, {
      source: 'browser',
      message,
      route: '/',
      workspaceId: space.workspaceId,
    });
  for (const space of spaces) await fault(space, 'Broke');
  const told = async () => {
    const n = await Promise.all(spaces.map(async (s) => (await digestsIn(t, s.workspaceId)).length));
    return { workspaces: n.filter(Boolean).length, items: n.reduce((a, b) => a + b, 0) };
  };

  at('2030-03-01T03:00:00Z');
  const first = await digest(t);
  expect(first).toMatchObject({ errors: DIGEST_BATCH, finished: false });
  expect((await told()).workspaces).toBe(DIGEST_BATCH);
  // An error seen after today's digest began, in a workspace it has told, waits for tomorrow. In one it has not
  // told yet, it is told with the rest, however late in the day it comes.
  const byTold = await Promise.all(
    spaces.map(async (s) => ({ s, told: (await digestsIn(t, s.workspaceId)).length > 0 })),
  );
  const heard = byTold.find((x) => x.told)!.s;
  const waiting = byTold.find((x) => !x.told)!.s;
  at('2030-03-01T03:02:00Z');
  await fault(heard, 'Broke again');
  await fault(waiting, 'Broke');

  at('2030-03-01T03:05:00Z');
  expect(await digest(t)).toMatchObject({ errors: spaces.length - DIGEST_BATCH, finished: true });
  expect(await told()).toEqual({ workspaces: spaces.length, items: spaces.length + 60 });
  expect((await digestsIn(t, big.workspaceId)).map((d) => d.to)).toHaveLength(61);
  expect((await digestsIn(t, waiting.workspaceId)).map((d) => d.title)).toEqual(['The app hit an error 2 times']);
  at('2030-03-01T03:10:00Z');
  expect(await digest(t)).toBeNull();

  at('2030-03-02T03:00:00Z');
  expect(await digest(t)).toMatchObject({ errors: 1, finished: true });
  expect((await digestsIn(t, heard.workspaceId)).map((d) => d.title).at(-1)).toBe('The app hit an error once');
});
