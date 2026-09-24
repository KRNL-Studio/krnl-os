import { beforeAll, expect, test } from 'vitest';
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { api } from './_generated/api';
import { setup } from '../tests/setup';

beforeAll(async () => {
  const keys = await generateKeyPair('RS256', { extractable: true });
  process.env.JWT_PRIVATE_KEY = (await exportPKCS8(keys.privateKey)).trimEnd().replace(/\n/g, ' ');
  process.env.JWKS = JSON.stringify({ keys: [{ use: 'sig', ...(await exportJWK(keys.publicKey)) }] });
  process.env.CONVEX_SITE_URL = 'https://test.convex.site';
  process.env.SITE_URL = 'https://atlas.test';
});

const signUp = (t: ReturnType<typeof setup>, email: string, password = 'correct horse') =>
  t.action(api.auth.signIn, { provider: 'password', params: { email, password, name: 'Rohit', flow: 'signUp' } });

test('signing up links an account from before Convex Auth, once', async () => {
  const t = setup();
  const legacy = await t.run((ctx) => ctx.db.insert('users', { name: 'Rohit Goyal', email: 'rohit@example.com', tokenIdentifier: 'workos|1' }));
  await signUp(t, 'Rohit@Example.com');
  const users = await t.run((ctx) => ctx.db.query('users').collect());
  expect(users).toHaveLength(1);
  expect(users[0]._id).toBe(legacy);
  expect(users[0].tokenIdentifier).toBeUndefined();
  // The same email cannot be signed up again.
  await expect(signUp(t, 'rohit@example.com', 'another password')).rejects.toThrow();
});

test('a new email gets a new account; short passwords are refused', async () => {
  const t = setup();
  await signUp(t, 'new@example.com');
  const users = await t.run((ctx) => ctx.db.query('users').collect());
  expect(users.map((u) => u.email)).toEqual(['new@example.com']);
  await expect(signUp(t, 'short@example.com', 'short')).rejects.toThrow();
});
