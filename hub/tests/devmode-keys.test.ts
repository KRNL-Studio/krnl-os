// What the dev mode overlay takes from the keyboard on an app's page (src/devmode/embed/keys.ts).
// The overlay shares the page with the app, so a bare letter must always reach the app (KOB-19).
import { expect, test } from 'vitest';
import { overlayKey } from '../src/devmode/embed/keys';

const press = (over: Partial<Parameters<typeof overlayKey>[0]> = {}) => ({
  key: 'a',
  code: 'KeyA',
  altKey: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  defaultPrevented: false,
  isComposing: false,
  ...over,
});
const states = [
  { canFile: true, open: true, typing: false },
  { canFile: true, open: false, typing: false },
  { canFile: false, open: true, typing: false },
  { canFile: true, open: true, typing: true },
];

test('no letter, digit or symbol is taken from the app, with Shift or without', () => {
  const keys = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`~!@#$%^&*()-_=+[]{};:\'",.<>/?\\| '];
  for (const state of states)
    for (const key of keys) {
      const code = /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : `Digit${key}`;
      expect(overlayKey(press({ key, code }), state), `${key} with ${JSON.stringify(state)}`).toBeNull();
      expect(overlayKey(press({ key, code, shiftKey: true }), state), `Shift+${key}`).toBeNull();
    }
});

test('a bare C is left for the app (KRNL OS opens New issue with it)', () => {
  for (const state of states) {
    expect(overlayKey(press({ key: 'c', code: 'KeyC' }), state)).toBeNull();
    expect(overlayKey(press({ key: 'C', code: 'KeyC', shiftKey: true }), state)).toBeNull();
  }
});

test('Alt+Shift+P starts and ends pin mode, by physical key so Option works on a Mac', () => {
  const chord = { altKey: true, shiftKey: true, code: 'KeyP' };
  const ready = { canFile: true, open: false, typing: false };
  expect(overlayKey(press({ ...chord, key: 'P' }), ready)).toBe('pin');
  // Option+Shift+P on a Mac types a symbol, so `key` is not a P.
  expect(overlayKey(press({ ...chord, key: '∏' }), ready)).toBe('pin');
  // Typing in the app's own field does not stop a chord nobody types by accident.
  expect(overlayKey(press({ ...chord, key: 'P' }), { ...ready, typing: true })).toBe('pin');
  // Both modifiers and no others: Alt+P, Shift+P, and either chord with Ctrl or Cmd are the app's.
  expect(overlayKey(press({ code: 'KeyP', key: 'p', altKey: true }), ready)).toBeNull();
  expect(overlayKey(press({ code: 'KeyP', key: 'P', shiftKey: true }), ready)).toBeNull();
  expect(overlayKey(press({ ...chord, key: 'P', ctrlKey: true }), ready)).toBeNull();
  expect(overlayKey(press({ ...chord, key: 'P', metaKey: true }), ready)).toBeNull();
  // Nothing for people who can only look, nor mid-word in an input method, nor twice.
  expect(overlayKey(press({ ...chord, key: 'P' }), { ...ready, canFile: false })).toBeNull();
  expect(overlayKey(press({ ...chord, key: 'P', isComposing: true }), ready)).toBeNull();
  expect(overlayKey(press({ ...chord, key: 'P', defaultPrevented: true }), ready)).toBeNull();
});

test('Escape closes what dev mode has open, and nothing else', () => {
  const escape = press({ key: 'Escape', code: 'Escape' });
  expect(overlayKey(escape, { canFile: true, open: true, typing: false })).toBe('escape');
  // Viewers can open the menu and the pins too.
  expect(overlayKey(escape, { canFile: false, open: true, typing: false })).toBe('escape');
  // With nothing of dev mode open, Escape belongs to the app.
  expect(overlayKey(escape, { canFile: true, open: false, typing: false })).toBeNull();
  // Escape in the app's own field is the field's.
  expect(overlayKey(escape, { canFile: true, open: true, typing: true })).toBeNull();
  // With a modifier it is not Escape for us.
  expect(overlayKey(press({ key: 'Escape', code: 'Escape', shiftKey: true }), { canFile: true, open: true, typing: false })).toBeNull();
  expect(overlayKey(press({ key: 'Escape', code: 'Escape', ctrlKey: true }), { canFile: true, open: true, typing: false })).toBeNull();
});
