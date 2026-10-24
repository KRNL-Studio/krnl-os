import { expect, test } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { api, internal } from './_generated/api';
import { MAX_CLIENT_ERRORS } from './clientErrors';
import { cleanMessage, cleanRoute, MESSAGE_LIMIT } from './lib/clientErrors';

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
