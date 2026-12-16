import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* F05 and F36: double-click a board and type at once, and the first letters were lost or ran as
   board shortcuts. typeIn now puts the caret in the card while the press is handled, and the press
   is cancelled so the browser leaves the focus there. When the card is not drawn yet the first
   character typed places the caret itself. This runs typeIn and the first-key check, read out of
   public/canvas/app.js unchanged. */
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
  const focused: string[] = [];
  const drawn = { now: true };
  const parts = [
    { id: 'k0', kind: 'image' },
    { id: 'k1', kind: 'text' },
    { id: 'k2', kind: 'text' },
  ];
  const editable = (k: string) => ({ focus: () => focused.push(`c1/${k}`) });
  const cardEl = { querySelector: (q: string) => /^\[data-k="(k1|k2)"\] \[contenteditable\]$/.exec(q) && editable(q.slice(9, 11)) };
  const sandbox: Record<string, unknown> = {
    Atlas: {
      sel: { cardId: null as string | null, cmpId: null as string | null },
      card: (id: string) => (id === 'c1' || id === 'bare' ? { id } : null),
      select(cardId: string, cmpId: string) { this.sel = { cardId, cmpId }; },
    },
    allCmps: (card: { id: string }) => (card.id === 'c1' ? parts : [parts[0]]).map((cmp) => ({ cmp })),
    isTextKind: (kind: string) => kind === 'text',
    CSS: { escape: (s: string) => s },
    document: {
      querySelector: (q: string) => (drawn.now && q === '#viewport [data-c="c1"]' ? cardEl : null),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    setTimeout: () => { throw new Error('typeIn waits for nothing'); },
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
    typeIn: sandbox.typeIn as (id: string, cmpId?: string) => boolean,
    caretFirst: sandbox.caretFirst as (e: Key) => boolean,
    atlas,
    drawn,
    focused,
  };
}

describe('the caret in a card just made, or double-clicked', () => {
  test('it is placed at once, and the next letter is ordinary', () => {
    const b = board();
    expect(b.typeIn('c1')).toBe(true);
    expect(b.focused).toEqual(['c1/k1']);
    expect(b.atlas.sel).toEqual({ cardId: 'c1', cmpId: 'k1' });
    expect(b.caretFirst({ key: 'N' })).toBe(false);
    expect(b.focused).toEqual(['c1/k1']);
  });

  test('it goes to the piece of writing asked for, or else the first', () => {
    const asked = board();
    asked.typeIn('c1', 'k2');
    expect(asked.focused).toEqual(['c1/k2']);
    const picture = board();
    picture.typeIn('c1', 'k0');
    expect(picture.focused).toEqual(['c1/k1']);
    const gone = board();
    gone.typeIn('c1', 'nope');
    expect(gone.focused).toEqual(['c1/k1']);
  });

  test('a card with no writing, or no card, says so and selects nothing', () => {
    const b = board();
    expect(b.typeIn('bare')).toBe(false);
    expect(b.typeIn('missing')).toBe(false);
    expect(b.atlas.sel).toEqual({ cardId: null, cmpId: null });
    expect(b.caretFirst({ key: 'N' })).toBe(false);
    expect(b.focused).toEqual([]);
  });

  test('a card not drawn yet gets the caret from the first letter, which is not a shortcut', () => {
    const b = board();
    b.drawn.now = false;
    expect(b.typeIn('c1')).toBe(true);
    expect(b.focused).toEqual([]);
    b.drawn.now = true;
    expect(b.caretFirst({ key: 'N' })).toBe(true);
    expect(b.focused).toEqual(['c1/k1']);
    expect(b.caretFirst({ key: 'e' })).toBe(false);
  });

  test('keys that do not type a character stay with the canvas', () => {
    const b = board();
    b.drawn.now = false;
    b.typeIn('c1');
    b.drawn.now = true;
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
    const b = board();
    b.drawn.now = false;
    b.typeIn('c1');
    b.drawn.now = true;
    b.atlas.sel = { cardId: 'c2', cmpId: null };
    expect(b.caretFirst({ key: 'N' })).toBe(false);
    expect(b.focused).toEqual([]);
  });

  test('the canvas asks before its shortcuts, after other fields have kept their keys', () => {
    const handler = slice("addEventListener('keydown', e => {\n    /* The canvas keyboard is the canvas's.", 'const bound = bindingFor(e);');
    const ask = handler.indexOf('if (caretFirst(e)) return;');
    expect(ask).toBeGreaterThan(handler.indexOf("e.target.tagName === 'INPUT'"));
    expect(ask).toBeLessThan(handler.indexOf('const bound = bindingFor(e);'));
    expect(ask).toBeLessThan(handler.indexOf("e.key.toLowerCase() === 'z'"));
  });

  test('both double-clicks that put the caret in a card cancel their press, and nothing waits on a timer', () => {
    const typeIn = slice('function typeIn(cardId, cmpId) {', '\n}\n');
    expect(typeIn).not.toMatch(/setTimeout|requestAnimationFrame/);
    const press = slice("stage.addEventListener('pointerdown', e => {", '\n  });\n');
    expect(press.startsWith("stage.addEventListener('pointerdown', e => {\n    ownPress = false;\n    typeDue = null;")).toBe(true);
    // On a card the press is cancelled at once and can still drag the card; on empty canvas the card is made then.
    const onCard = press.indexOf('typeDue = { cardId,');
    const onCanvas = press.indexOf('typeIn(fresh.id);');
    for (const [at, end] of [[onCard, '}'], [onCanvas, 'return;']] as const) {
      expect(at).toBeGreaterThan(0);
      const after = press.slice(at, press.indexOf(end, press.indexOf('\n', at)));
      expect(after).toContain('e.preventDefault();');
      expect(after).toContain('ownPress = true;');
    }
    expect(press.slice(onCard, press.indexOf('// Pressing on one of several selected cards'))).not.toContain('return;');
    // The caret goes in as the press lifts, only when no card moved, and with no timer.
    const lift = slice("stage.addEventListener('pointerup', e => {", '\n  });\n');
    expect(lift).toContain('const writeIn = !!due && (!mode || lifting) && !(lifting && Atlas.board.cards.some(');
    expect(lift.trimEnd().endsWith('if (writeIn) typeIn(due.cardId, due.cmpId);\n  });')).toBe(true);
    expect(app).toContain("addEventListener('mousedown', e => { if (ownPress) { ownPress = false; e.preventDefault(); } }, true);");
    // With no mousedown after the cancelled press, the press still ends, so a later press elsewhere is not cancelled.
    expect(app).toContain("addEventListener('pointerup', () => { ownPress = false; }, true);");
  });
});
