// How the Dev mode page tells someone to open dev mode on a connected app.
import { expect, test } from 'vitest';
import { devmodeShortcut, openWithDevmode } from '../src/devmode/open';

test('the Open link is the site address plus #krnl', () => {
  expect(openWithDevmode('https://app.example.com')).toBe('https://app.example.com/#krnl');
  expect(openWithDevmode('http://localhost:5173')).toBe('http://localhost:5173/#krnl');
});

test('the shortcut is Alt+Shift+K, and Option+Shift+K on a Mac', () => {
  expect(devmodeShortcut(false)).toEqual(['Alt', 'Shift', 'K']);
  expect(devmodeShortcut(true)).toEqual(['Option', 'Shift', 'K']);
});
