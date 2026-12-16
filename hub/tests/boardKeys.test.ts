// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';
import { BOARD_KEYS, boardKey } from '../src/boards/boardKeys';

/* QH-12: on a board page the board's own keys do the same wherever the keyboard is. The page's list must be the
   canvas's own (BINDINGS in public/canvas/app.js) without the ⌘ ones. */
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(here, '../public/canvas/app.js'), 'utf8');

const press = (init: KeyboardEventInit, target: Element = document.body) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(e, 'target', { value: target });
  return e;
};

describe("the board's keys on the page around the board", () => {
  test("are the canvas's own keys without the command key", () => {
    const at = app.indexOf('const BINDINGS = [');
    const box = runInNewContext(`${app.slice(at, app.indexOf('];', at) + 2)}\n({ BINDINGS })`, {}) as {
      BINDINGS: { key?: string; code?: string; shift?: boolean; mod?: boolean }[];
    };
    const own = box.BINDINGS.filter((b) => !b.mod).map(({ key, code, shift }) => ({ key, code, shift: !!shift }));
    expect(BOARD_KEYS.map(({ key, code, shift }) => ({ key, code, shift: !!shift }))).toEqual(own);
  });

  test('N, C and the other board keys are claimed for the board, as the canvas reads them', () => {
    expect(boardKey(press({ key: 'n', code: 'KeyN' }))).toEqual({ key: 'n', code: 'KeyN', shiftKey: false });
    expect(boardKey(press({ key: 'c', code: 'KeyC' }))).not.toBeNull();
    expect(boardKey(press({ key: '!', code: 'Digit1', shiftKey: true }))).toEqual({ key: '!', code: 'Digit1', shiftKey: true });
    expect(boardKey(press({ key: 'T', code: 'KeyT', shiftKey: true }))).not.toBeNull();
  });

  test('other keys, keys with a modifier, and keys typed into a field or a menu are left alone', () => {
    expect(boardKey(press({ key: 'x', code: 'KeyX' }))).toBeNull();
    expect(boardKey(press({ key: 'N', code: 'KeyN', shiftKey: true }))).toBeNull();
    expect(boardKey(press({ key: 'n', code: 'KeyN', metaKey: true }))).toBeNull();
    expect(boardKey(press({ key: 'n', code: 'KeyN', ctrlKey: true }))).toBeNull();
    expect(boardKey(press({ key: 'n', code: 'KeyN', altKey: true }))).toBeNull();
    expect(boardKey(press({ key: 'n', code: 'KeyN', repeat: true }))).toBeNull();
    const input = document.createElement('input');
    expect(boardKey(press({ key: 'n', code: 'KeyN' }, input))).toBeNull();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('div');
    menu.appendChild(item);
    expect(boardKey(press({ key: 'n', code: 'KeyN' }, item))).toBeNull();
    const claimed = press({ key: 'n', code: 'KeyN' });
    claimed.preventDefault();
    expect(boardKey(claimed)).toBeNull();
  });

  test('the canvas runs a key the page hands it as its own key, and only one without ⌘', () => {
    const at = app.indexOf("Bridge.on('key', (k) => {");
    expect(at).toBeGreaterThan(0);
    const handler = app.slice(at, app.indexOf('\n  });', at));
    expect(handler).toContain('bindingFor(');
    expect(handler).toContain('!bound.mod');
    expect(handler).toContain('Present.on');
    expect(handler).toContain('leaveText();');
  });

  test('a card being written in stops being written in when the page hands the keyboard back', () => {
    const at = app.indexOf('function leaveText() {');
    const leaveText = runInNewContext(`${app.slice(at, app.indexOf('\n}\n', at) + 2)}\nleaveText`, { document }) as () => void;
    const card = document.createElement('div');
    card.contentEditable = 'true';
    document.body.appendChild(card);
    card.focus();
    let blurred = 0;
    card.addEventListener('blur', () => blurred++);
    leaveText();
    expect(blurred).toBe(1);
    expect(document.activeElement).not.toBe(card);
    card.remove();
    // The name field's Enter sends the message after giving the frame the keyboard.
    const page = readFileSync(resolve(here, '../src/boards/BoardPage.tsx'), 'utf8');
    expect(page).toMatch(/frame\.current\?\.focus\(\);\s*push\('leaveText', true\);/);
    expect(app).toContain("Bridge.on('leaveText', leaveText);");
  });
});
