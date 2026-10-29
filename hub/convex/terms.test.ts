// KOB-16: the Terms a person accepted are recorded on their account, with the version and the time, and a newer
// version asks again.
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { needsTerms, TERMS_VERSION } from '../shared/legal';

afterEach(() => {
  vi.useRealTimers();
});

test('accepting records the current version and when; nothing else is accepted', async () => {
  const t = setup();
  const priya = await signIn(t, 'Priya');
  expect((await priya.query(api.users.me, {}))!.terms).toBeUndefined();
  await expect(priya.mutation(api.users.acceptTerms, { version: TERMS_VERSION + 1 })).rejects.toThrow(/have changed/);
  await expect(priya.mutation(api.users.acceptTerms, { version: TERMS_VERSION - 1 })).rejects.toThrow(/have changed/);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
  await priya.mutation(api.users.acceptTerms, { version: TERMS_VERSION });
  const terms = (await priya.query(api.users.me, {}))!.terms;
  expect(terms).toEqual({ version: TERMS_VERSION, at: Date.parse('2026-11-02T10:00:00Z') });

  // Accepting again keeps the first time.
  vi.setSystemTime(new Date('2026-11-03T10:00:00Z'));
  await priya.mutation(api.users.acceptTerms, { version: TERMS_VERSION });
  expect((await priya.query(api.users.me, {}))!.terms).toEqual(terms);

  // Signed out, nothing is recorded.
  await expect(t.mutation(api.users.acceptTerms, { version: TERMS_VERSION })).rejects.toThrow(/Sign in first/);
});

test('who is asked: nobody while the pages are off; then anyone without the current version', () => {
  expect(needsTerms(false, undefined)).toBe(false);
  expect(needsTerms(true, undefined)).toBe(true);
  expect(needsTerms(true, { version: TERMS_VERSION - 1 })).toBe(true);
  expect(needsTerms(true, { version: TERMS_VERSION })).toBe(false);
});
