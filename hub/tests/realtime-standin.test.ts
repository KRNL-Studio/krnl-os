// The verify instance's Realtime stand-in lets a client listen and send where Realtime's policies would
// (atlas_listen and atlas_presence in supabase/atlas-provision.sql), with the passes /api/realtime-token signs.
import { expect, test } from 'vitest';
import { realtimePass } from '../server/realtime';
import { mayHear, maySend, readPass } from '../verify/realtimeStandin';

const secret = 'standin-test-secret';
const pass = (now = Date.now()) =>
  realtimePass({ userId: 'u1', workspaces: new Set(['w1', 'w2']) }, secret, now)!.token;

test('a pass is read only with its signature, its claim and its lifetime intact', () => {
  expect(readPass(pass(), secret)).toMatchObject({ atlas: '1', atlas_user: 'u1', atlas_workspaces: { w1: true, w2: true } });
  expect(readPass(pass(), 'another secret')).toBeNull();
  const [h, p, s] = pass().split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), atlas_workspaces: { w9: true } })).toString('base64url');
  expect(readPass(`${h}.${forged}.${s}`, secret)).toBeNull();
  expect(readPass(pass(Date.now() - 11 * 60_000), secret)).toBeNull();
  expect(readPass('not a pass', secret)).toBeNull();
});

test('a client hears its own user, its workspaces and their presence rooms, and sends only on presence', () => {
  const claims = readPass(pass(), secret);
  expect(mayHear(claims, 'atlas-g-abc')).toBe(true);
  expect(mayHear(claims, 'atlas-uu1-abc')).toBe(true);
  expect(mayHear(claims, 'atlas-uu2-abc')).toBe(false);
  expect(mayHear(claims, 'atlas-ww1-abc')).toBe(true);
  expect(mayHear(claims, 'atlas-pw3-abc')).toBe(false);
  expect(mayHear(claims, 'atlas-pw1-abc')).toBe(true);
  expect(mayHear(claims, 'atlas-ww3-abc')).toBe(false);
  expect(mayHear(claims, 'other-topic')).toBe(false);
  expect(mayHear(null, 'atlas-g-abc')).toBe(false);
  expect(maySend(claims, 'atlas-pw1-abc')).toBe(true);
  expect(maySend(claims, 'atlas-ww1-abc')).toBe(false);
  expect(maySend(claims, 'atlas-pw3-abc')).toBe(false);
});
