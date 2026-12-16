import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { FORMER_ISSUER } from './users';
import { setup } from '../tests/setup';

const NEW_ISSUER = 'https://api.workos.com/user_management/client_production';

test('a first production sign-in keeps the account only for an email the token verifies', async () => {
  const t = setup();
  const ids = await t.run(async (ctx) => ({
    staging: await ctx.db.insert('users', { tokenIdentifier: `${FORMER_ISSUER}|user_old`, name: 'Rohit', email: 'rohit@example.com' }),
    otherEnv: await ctx.db.insert('users', { tokenIdentifier: 'https://api.workos.com/user_management/client_dev|user_dev', name: 'Dev', email: 'dev@example.com' }),
  }));
  const as = (subject: string, email: string, emailVerified: boolean) =>
    t.withIdentity({ issuer: NEW_ISSUER, subject, tokenIdentifier: `${NEW_ISSUER}|${subject}`, email, emailVerified });

  // An unverified email (or one only the browser claims) never takes over an account.
  const stranger = await as('user_x', 'rohit@example.com', false).mutation(api.users.ensure, { email: 'rohit@example.com' });
  expect(stranger).not.toBe(ids.staging);

  // A verified email moves the staging account over, once.
  const moved = await as('user_new', 'rohit@example.com', true).mutation(api.users.ensure, {});
  expect(moved).toBe(ids.staging);
  const me = await as('user_new', 'rohit@example.com', true).query(api.users.me, {});
  expect(me).toMatchObject({ _id: ids.staging, tokenIdentifier: `${NEW_ISSUER}|user_new`, previousTokenIdentifier: `${FORMER_ISSUER}|user_old` });

  // Accounts from any other environment are not picked up.
  const dev = await as('user_dev2', 'dev@example.com', true).mutation(api.users.ensure, {});
  expect(dev).not.toBe(ids.otherEnv);
});

test('a WorkOS sign-in with no email keeps none, whatever email the browser offers', async () => {
  const t = setup();
  const as = t.withIdentity({ issuer: NEW_ISSUER, subject: 'user_bare', tokenIdentifier: `${NEW_ISSUER}|user_bare` });
  const id = await as.mutation(api.users.ensure, { email: 'rohit@example.com' });
  await as.mutation(api.users.ensure, { email: 'rohit@example.com' });
  expect((await t.run((ctx) => ctx.db.get('users', id)))?.email).toBeUndefined();
});
