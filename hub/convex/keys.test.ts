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
