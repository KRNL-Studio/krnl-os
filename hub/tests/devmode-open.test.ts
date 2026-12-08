// How the Dev mode page tells someone to open dev mode on a connected app.
import { expect, test } from 'vitest';
import { devmodeShortcut, onThisComputer, openWithDevmode } from '../src/devmode/open';

test('only a loopback KRNL OS counts as on this computer', () => {
  for (const origin of ['http://127.0.0.1:47107', 'http://localhost:5173', 'http://app.localhost', 'http://[::1]:8080']) {
    expect(onThisComputer(origin), origin).toBe(true);
  }
  for (const origin of ['https://os.krnl.studio', 'http://127.example.com', 'http://192.168.1.4:47107', 'not a url']) {
    expect(onThisComputer(origin), origin).toBe(false);
  }
});

test('the Open link is the site address plus #krnl', () => {
  expect(openWithDevmode('https://app.example.com')).toBe('https://app.example.com/#krnl');
  expect(openWithDevmode('http://localhost:5173')).toBe('http://localhost:5173/#krnl');
});

test('the shortcut is Alt+Shift+K, and Option+Shift+K on a Mac', () => {
  expect(devmodeShortcut(false)).toEqual(['Alt', 'Shift', 'K']);
  expect(devmodeShortcut(true)).toEqual(['Option', 'Shift', 'K']);
});
