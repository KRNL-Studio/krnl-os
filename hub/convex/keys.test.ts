import { afterEach, expect, test, vi } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { api, internal } from './_generated/api';

/** Freezes the clock. The limiter refills by elapsed time, and these tests count exact attempts. */
afterEach(() => vi.useRealTimers());
const frozenClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
};

// SEC-12: pairing attempts are charged to the caller's address. A bad-code flood from one address must not
// stop a device on another address from pairing with a real code.
test('a flood of bad pairing codes from one address does not block another address', async () => {
  frozenClock();
  const t = setup();
  const owner = await signIn(t, 'PairingOwner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Pairing' });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  const guess = { code: 'ZZZZZZZZZZZZZZ', device: 'attacker', found: [] };
  const attacker = t.withClient('198.51.100.9');
  for (let i = 0; i < 20; i++)
    expect(await attacker.mutation(internal.keys.redeemPairing, guess)).toMatchObject({
      ok: false,
      error: expect.stringContaining('expired'),
    });
  expect(await attacker.mutation(internal.keys.redeemPairing, guess)).toMatchObject({
    ok: false,
    error: 'Too many tries; wait a minute',
  });
  expect(
    await t.withClient('203.0.113.20').mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] }),
  ).toMatchObject({
    ok: true,
    label: 'MacBook',
  });
});

test('pairing is also held to a global ceiling across addresses', async () => {
  frozenClock();
  const t = setup();
  const guess = { code: 'ZZZZZZZZZZZZZZ', device: 'attacker', found: [] };
  // 200 attempts in all, each from its own address, use up the global bucket.
  for (let i = 0; i < 200; i++)
    expect(
      await t.withClient(`10.1.${Math.floor(i / 250)}.${i % 250}`).mutation(internal.keys.redeemPairing, guess),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('expired'),
    });
  expect(await t.withClient('10.9.9.9').mutation(internal.keys.redeemPairing, guess)).toMatchObject({
    ok: false,
    error: 'Too many tries; wait a minute',
  });
}, 60_000);

test('globally refused addresses create no buckets and expired rows are removed in batches', async () => {
  frozenClock();
  const t = setup();
  const { newRoot, runStorageMutation } = await import('../server/engine/runtime');
  const guess = { code: 'ZZZZZZZZZZZZZZ', device: 'attacker', found: [] };
  await t.run(async () => {});
  const buckets = (seed = false) => runStorageMutation(newRoot(null), async (_ctx, tx) => {
    if (seed) await tx.unsafe(`insert into ${t.schema}.documents (id, tbl, creation_time, doc)
      select 'old-pairing-' || i, 'rateLimiter/rateLimits', 1,
        jsonb_build_object('name','redeemPairing','key','old-' || i,'shard',0,'value',0,'ts',0)
      from generate_series(1, 50) i`);
    const [row] = await tx.unsafe(`select count(*)::int as n from ${t.schema}.documents
      where tbl = 'rateLimiter/rateLimits' and doc->>'name' = 'redeemPairing'`);
    return row.n;
  });
  await buckets(true);
  const attempt = (i: number) => t.withClient(`198.51.100.${i}`).mutation(internal.keys.redeemPairing, guess);
  expect(await attempt(0)).toMatchObject({ error: expect.stringContaining('expired') });
  expect(await buckets()).toBe(19);
  for (let i = 1; i <= 200; i++) await attempt(i);
  expect(await buckets()).toBe(200);
}, 60_000);

test('a clock rollback preserves spent tokens and lets them refill from the corrected time', async () => {
  frozenClock();
  const t = setup();
  const now = Date.now();
  const device = t.withClient('198.51.100.9');
  const guess = { code: 'ZZZZZZZZZZZZZZ', device: 'attacker', found: [] };
  vi.setSystemTime(now + 86_400_000);
  for (let i = 0; i < 20; i++) await device.mutation(internal.keys.redeemPairing, guess);
  vi.setSystemTime(now);
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Pairing' });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  const redeem = () => device.mutation(internal.keys.redeemPairing, { code, device: 'mac', found: [] });
  expect(await redeem()).toMatchObject({ error: 'Too many tries; wait a minute' });
  vi.setSystemTime(now + 3_001);
  expect(await redeem()).toMatchObject({ ok: true, label: 'MacBook' });
});
