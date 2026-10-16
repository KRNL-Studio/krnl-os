// The shortcut rules in src/lib/keys.ts that need no page: the modifier and input-method checks.
import { expect, test } from 'vitest';
import { composing, isMac, modKey } from '../src/lib/keys';

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, ...over }) as KeyboardEvent;

test('the app modifier is Ctrl off a Mac, and not Ctrl with ⌘', () => {
  expect(isMac).toBe(false);
  expect(modKey(key({ ctrlKey: true }))).toBe(true);
  expect(modKey(key({ metaKey: true }))).toBe(false);
  expect(modKey(key({ ctrlKey: true, metaKey: true }))).toBe(false);
});

test('Enter belongs to the input method while it composes', () => {
  expect(composing(key({ key: 'Enter', isComposing: true }))).toBe(true);
  // Safari reports the composing Enter as keyCode 229 instead.
  expect(composing(key({ key: 'Enter', keyCode: 229 }))).toBe(true);
  expect(composing({ nativeEvent: key({ key: 'Enter', isComposing: true }) })).toBe(true);
  expect(composing(key({ key: 'Enter' }))).toBe(false);
});
