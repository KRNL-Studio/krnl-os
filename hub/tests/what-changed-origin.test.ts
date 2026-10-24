// KOB-4. https://changes.krnl.studio is built in as an approved what changed? origin. A deployment
// that forgets WHAT_CHANGED_ORIGINS must still be able to link its product, and one that sets it only
// adds addresses.
import { afterEach, expect, test } from 'vitest';
import { DEFAULT_WHAT_CHANGED_ORIGIN, approvedOrigins, serviceOrigin } from '../convex/lib/whatChanged';

const original = process.env.WHAT_CHANGED_ORIGINS;
afterEach(() => {
  if (original === undefined) delete process.env.WHAT_CHANGED_ORIGINS;
  else process.env.WHAT_CHANGED_ORIGINS = original;
});

test('the built-in origin is approved with no configuration at all', () => {
  delete process.env.WHAT_CHANGED_ORIGINS;
  expect(DEFAULT_WHAT_CHANGED_ORIGIN).toBe('https://changes.krnl.studio');
  expect(serviceOrigin('https://changes.krnl.studio')).toBe('https://changes.krnl.studio');
  process.env.WHAT_CHANGED_ORIGINS = '';
  expect(serviceOrigin('https://changes.krnl.studio')).toBe('https://changes.krnl.studio');
});

test('WHAT_CHANGED_ORIGINS adds origins and never removes the built-in one', () => {
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
  expect(serviceOrigin('https://changes.example.com')).toBe('https://changes.example.com');
  expect(serviceOrigin('https://changes.krnl.studio')).toBe('https://changes.krnl.studio');
  expect(approvedOrigins()).toEqual(['https://changes.krnl.studio', 'https://changes.example.com']);
  expect(approvedOrigins(' https://a.example.com ,, https://changes.krnl.studio,https://b.example.com ')).toEqual([
    'https://changes.krnl.studio',
    'https://a.example.com',
    'https://b.example.com',
  ]);
});

test('the built-in origin is held to the same rules as any other', () => {
  delete process.env.WHAT_CHANGED_ORIGINS;
  for (const url of [
    'http://changes.krnl.studio',
    'https://changes.krnl.studio.evil.test',
    'https://evil.test/changes.krnl.studio',
    'https://u:p@changes.krnl.studio',
    'https://changes.krnl.studio/api',
    'https://changes.krnl.studio?next=1',
    'https://krnl.studio',
  ])
    expect(() => serviceOrigin(url), url).toThrow();
});
