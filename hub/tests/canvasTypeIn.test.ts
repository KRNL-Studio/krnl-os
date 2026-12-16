import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* F36: double-click an empty board and type "New sticky" at once, and the board
   kept "ew sticky" in a second card. Chrome runs waiting input before waiting
   timers, so the N reached the canvas's shortcuts before typeIn's timeout put
   the caret in the new card. This runs typeIn and the canvas's first-key check,
   read out of public/canvas/app.js unchanged, with the timeout held back. */
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(here, '../public/canvas/app.js'), 'utf8');

function slice(from: string, to: string): string {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js no longer has ${from} ... ${to}`);
  return app.slice(a, b + to.length);
}

type Key = { key: string; keyCode?: number; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; isComposing?: boolean };

function board() {
  const timers: Array<() => void> = [];
  const focused: string[] = [];
  const editable = { focus: () => focused.push('c1/k1') };
  const sandbox: Record<string, unknown> = {
    Atlas: {
      sel: { cardId: null as string | null, cmpId: null as string | null },
      card: (id: string) => (id === 'c1' ? { id } : null),
      select(cardId: string, cmpId: string) { this.sel = { cardId, cmpId }; },
    },
    allCmps: () => [{ cmp: { id: 'k0', kind: 'image' } }, { cmp: { id: 'k1', kind: 'text' } }],
    isTextKind: (kind: string) => kind === 'text',
    CSS: { escape: (s: string) => s },
    document: {
      // The card is found by its data-c attribute (cardElement), then its part inside it.
      querySelector: (q: string) =>
        q === '#viewport [data-c="c1"]'
          ? { querySelector: (r: string) => (r === '[data-k="k1"] [contenteditable]' ? editable : null) }
          : null,
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    setTimeout: (f: () => void) => { timers.push(f); },
  };
  const at = app.indexOf('const cardElement =');
  runInNewContext(
    app.slice(at, app.indexOf('\n', at)) +
      '\n' +
      slice('let caretDue = null;', 'return placeCaret(caretDue);\n}') +
      '\nglobalThis.typeIn = typeIn; globalThis.caretFirst = caretFirst;',
    sandbox,
    { filename: 'app.js (typeIn)' },
  );
  const atlas = sandbox.Atlas as { sel: { cardId: string | null; cmpId: string | null } };
  return {
    typeIn: sandbox.typeIn as (id: string) => void,
    caretFirst: sandbox.caretFirst as (e: Key) => boolean,
    atlas,
    timers,
    focused,
  };
}

describe('the first letter typed into a card just made', () => {
  test('a letter before the timeout puts the caret in the card and is not a shortcut', () => {
    const b = board();
    b.typeIn('c1');
    expect(b.focused).toEqual([]);
    expect(b.caretFirst({ key: 'N' })).toBe(true);
    expect(b.focused).toEqual(['c1/k1']);
    // The timeout that follows does nothing more, and the next letter is ordinary.
    b.timers.forEach((f) => f());
    expect(b.focused).toEqual(['c1/k1']);
    expect(b.caretFirst({ key: 'e' })).toBe(false);
  });

  test('the timeout still places the caret when nothing is typed', () => {
    const b = board();
    b.typeIn('c1');
    b.timers.forEach((f) => f());
    expect(b.focused).toEqual(['c1/k1']);
    expect(b.caretFirst({ key: 'N' })).toBe(false);
  });

  test('keys that do not type a character stay with the canvas', () => {
    const b = board();
    b.typeIn('c1');
    for (const e of [
      { key: 'z', metaKey: true },
      { key: 'z', ctrlKey: true },
      { key: 'n', altKey: true },
      { key: 'Escape' },
      { key: 'Enter' },
      { key: 'ArrowLeft' },
      { key: 'n', isComposing: true },
      { key: 'n', keyCode: 229 },
      { key: ' ' },
    ]) expect(b.caretFirst(e)).toBe(false);
    expect(b.focused).toEqual([]);
  });

  test('a card that has lost the selection does not take the caret back', () => {
    const typed = board();
    typed.typeIn('c1');
    typed.atlas.sel = { cardId: 'c2', cmpId: null };
    expect(typed.caretFirst({ key: 'N' })).toBe(false);
    typed.timers.forEach((f) => f());
    expect(typed.focused).toEqual([]);

    const waited = board();
    waited.typeIn('c1');
    waited.atlas.sel = { cardId: 'c2', cmpId: null };
    waited.timers.forEach((f) => f());
    expect(waited.focused).toEqual([]);
  });

  test("the canvas asks before its shortcuts, after other fields have kept their keys", () => {
    const handler = slice("addEventListener('keydown', e => {\n    /* The canvas keyboard is the canvas's.", 'const bound = bindingFor(e);');
    const ask = handler.indexOf('if (caretFirst(e)) return;');
    expect(ask).toBeGreaterThan(handler.indexOf("e.target.tagName === 'INPUT'"));
    expect(ask).toBeLessThan(handler.indexOf('const bound = bindingFor(e);'));
    expect(ask).toBeLessThan(handler.indexOf("e.key.toLowerCase() === 'z'"));
  });
});
