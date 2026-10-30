// The local sign-in that the verify skill uses: "dev" is its user, and "dev:<name>" a second person for checks
// that need two (KOB-107, KOB-109). Neither is honoured without ATLAS_DEV_AS, nor ever on Vercel.
import { afterEach, expect, test, vi } from 'vitest';
import { identify } from './auth';

afterEach(() => vi.unstubAllEnvs());

const signIn = (token: string) => identify(new Request('https://atlas.test/api/rpc', { headers: { authorization: `Bearer ${token}` } }));

test('dev signs in the local user and dev:<name> a second, named person', async () => {
  vi.stubEnv('ATLAS_DEV_AS', 'test|verify');
  vi.stubEnv('VERCEL', '');
  vi.stubEnv('WORKOS_CLIENT_ID', '');
  expect(await signIn('dev')).toMatchObject({ tokenIdentifier: 'test|verify', subject: 'verify' });
  expect(await signIn('dev:bea')).toMatchObject({ tokenIdentifier: 'test|verify-bea', subject: 'verify-bea', name: 'Bea' });
  for (const bad of ['dev:Bea', 'dev:', 'dev:bea2', 'dev:bea:x', 'devbea'])
    await expect(signIn(bad), bad).rejects.toThrow(/Invalid or expired sign-in/);
});

test('neither is honoured without ATLAS_DEV_AS, or on Vercel', async () => {
  vi.stubEnv('WORKOS_CLIENT_ID', '');
  vi.stubEnv('ATLAS_DEV_AS', '');
  await expect(signIn('dev')).rejects.toThrow(/Invalid or expired sign-in/);
  await expect(signIn('dev:bea')).rejects.toThrow(/Invalid or expired sign-in/);
  vi.stubEnv('ATLAS_DEV_AS', 'test|verify');
  vi.stubEnv('VERCEL', '1');
  await expect(signIn('dev')).rejects.toThrow(/Invalid or expired sign-in/);
  await expect(signIn('dev:bea')).rejects.toThrow(/Invalid or expired sign-in/);
});
