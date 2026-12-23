import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PREVIEW_FILLS, fitPreview, previewCards, previewMarkup } from '../src/boards/previewLayout';

/*
 * The board page draws a board as boxes while the canvas starts (KOB-83), and the canvas then draws the
 * same cards in the same places. The preview keeps copies of the canvas's numbers; these fail when one
 * no longer matches the canvas's own files, before anyone sees the board jump when the canvas takes over.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../public/canvas/app.js');
const style = read('../public/canvas/style.css');
const chrome = read('../public/canvas/chrome.css');
const preview = read('../src/boards/previewLayout.ts');

const board = (cards: unknown[]) => JSON.stringify({ id: 'b', name: 'B', cards });
const card = (id: string, x: number, y: number, more: object = {}) => ({
  id,
  x,
  y,
  width: { mode: 'fixed', value: 380 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [],
  children: [],
  ...more,
});

describe('the cards a preview draws', () => {
  it('takes each size the canvas measured, then a fixed size, then the size a card starts at', () => {
    const cards = previewCards(
      board([
        card('a', 0, 0),
        card('b', 500, 0, { height: { mode: 'fixed', value: 220 } }),
        card('c', 1000, 0, { width: { mode: 'hug' } }),
      ]),
      JSON.stringify({ a: { key: 'k', w: 380, h: 97 } }),
    );
    expect(cards.map((c) => [c.w, c.h])).toEqual([
      [380, 97],
      [380, 220],
      [380, 160],
    ]);
  });

  it('leaves out a card with no place yet, and fills only a card with a background', () => {
    const cards = previewCards(
      board([
        card('a', 0, 0),
        { ...card('b', 0, 0), x: undefined },
        card('c', 10, 10, { chrome: { background: false, border: true } }),
      ]),
      null,
    );
    expect(cards).toHaveLength(2);
    expect(cards[1]).toMatchObject({ fill: null, border: true });
  });

  it('draws nothing from a board it cannot read, and ignores a size cache it cannot read', () => {
    expect(previewCards('not json', null)).toEqual([]);
    expect(previewCards(board([card('a', 0, 0)]), '{broken')).toHaveLength(1);
  });

  it('puts only numbers and its own colours in the markup, whatever a board holds', () => {
    const bad = '"/><script>alert(1)</script><rect x="';
    const cards = previewCards(
      board([
        card('a', 0, 0, {
          width: { mode: 'fixed', value: bad },
          height: { mode: 'fixed', value: bad },
          chrome: { background: true, border: true, fill: bad },
        }),
      ]),
      JSON.stringify({ a: { w: bad, h: -4 } }),
    );
    expect(cards).toEqual([{ x: 0, y: 0, w: 380, h: 160, fill: PREVIEW_FILLS.white, border: true }]);
    expect(previewMarkup(cards)).not.toContain('script');
    expect(previewMarkup(cards)).toBe(
      '<rect x="0.5" y="0.5" width="379" height="159" rx="var(--radius-lg)" fill="var(--card)" stroke="var(--input)"/>',
    );
  });

  it('draws a shape as its outline, and only a shape the canvas knows (KOB-104)', () => {
    const shaped = (id: string, x: number, shape: unknown) =>
      card(id, x, 0, {
        width: { mode: 'fixed', value: 200 },
        height: { mode: 'fixed', value: 100 },
        chrome: { background: true, border: true, fill: 'white', shape },
      });
    const cards = previewCards(
      board([shaped('e', 0, 'ellipse'), shaped('d', 300, 'diamond'), shaped('r', 600, 'rectangle'), shaped('x', 900, '"/><script>')]),
      null,
    );
    expect(cards.map((c) => c.shape)).toEqual(['ellipse', 'diamond', 'rectangle', undefined]);
    const markup = previewMarkup(cards);
    expect(markup).not.toContain('script');
    expect(markup).toContain('<ellipse cx="100" cy="50" rx="99.5" ry="49.5"');
    expect(markup).toContain('<path d="M400 0.5L499.5 50L400 99.5L300.5 50Z"');
    expect(markup).toContain('<rect x="600.5" y="0.5" width="199" height="99" rx="2"');
  });

  it("colours each note with the canvas's own colour for it", () => {
    const fills = Object.fromEntries(
      [...app.match(/const FILLS = \{([^}]*)\}/)![1].matchAll(/(\w+): '(--[\w-]+)'/g)].map((m) => [m[1], m[2]]),
    );
    const notes = Object.fromEntries(
      [...style.matchAll(/^\s*(--note-[\w-]+): var\((--[\w-]+)\);/gm)].map((m) => [m[1], m[2]]),
    );
    expect(Object.keys(PREVIEW_FILLS).sort()).toEqual(Object.keys(fills).sort());
    for (const [name, note] of Object.entries(fills)) expect(PREVIEW_FILLS[name], name).toBe(`var(${notes[note]})`);
  });
});

describe('a preview of a board with odd values', () => {
  it('draws a colour that is not a note colour as white, and leaves out cards that are not objects', () => {
    const odd = JSON.stringify({
      cards: [
        null,
        'card',
        { id: 'a', x: 0, y: 0, chrome: { background: true, fill: 'constructor' } },
        { id: '__proto__', x: 10, y: 0, chrome: { background: true, fill: '__proto__' } },
      ],
    });
    const cards = previewCards(odd, JSON.stringify({ a: { w: 'x' } }));
    expect(cards.map((c) => [c.x, c.fill, c.w])).toEqual([
      [0, PREVIEW_FILLS.white, 380],
      [10, PREVIEW_FILLS.white, 380],
    ]);
    expect(previewCards(odd, 'null')).toHaveLength(2);
    expect(previewCards(odd, '[1]')).toHaveLength(2);
  });
});

describe('where a preview puts the board', () => {
  const two = previewCards(board([card('a', 0, 0), card('b', 1000, 500)]), null);
  const view = { width: 1101, height: 836, readonly: false, sideOpen: false };

  it('keeps no rail on the left: the tool bar runs along the bottom, where railInset measures nothing', () => {
    const tools = chrome.match(/#tools \{([^}]*)\}/)![1];
    expect(tools).toMatch(/bottom: \d+px/);
    expect(tools).not.toMatch(/top: 50%/);
    expect(tools).toMatch(/height: auto/);
    expect(chrome).toMatch(/#tools button \{[^}]*width: 44px; height: 44px/);
    // railInset: a bar wider than it is tall is no inset at all.
    expect(app).toMatch(/return r\.height > r\.width \? r\.right \+ 12 : 0;/);
  });

  it("fits the board as the canvas's Fit does", () => {
    const at = fitPreview(two, view)!;
    const availW = 1101 - 80,
      availH = 836 - 70 - 144;
    const z = Math.min(availW / 1380, availH / 660);
    expect(at.z).toBeCloseTo(z);
    expect(at.x).toBeCloseTo(40 + (availW - 1380 * z) / 2);
    expect(at.y).toBeCloseTo(70 + (availH - 660 * z) / 2);
    // Never past 100%, however small the board.
    expect(fitPreview([two[0]], view)!.z).toBe(1);
  });

  it('puts a view-only board where an editable one goes across, and keeps room for an open panel', () => {
    const base = fitPreview(two, view)!;
    expect(fitPreview(two, { ...view, readonly: true })!.x).toBeCloseTo(base.x);
    expect(fitPreview(two, { ...view, sideOpen: true })!.z).toBeLessThan(base.z);
  });

  it('ends a tall board clear of the tool bar, which rises above the view bar where the two cannot share a line', () => {
    const tall = previewCards(board([card('a', 0, 0), card('b', 0, 5000)]), null);
    const foot = (over: Partial<typeof view>) => {
      const at = fitPreview(tall, { ...view, ...over })!;
      return Math.round((over.height ?? view.height) - (at.y + 5160 * at.z));
    };
    // 12px up, 56px tall and 16px clear; 60px more where it has risen.
    expect(foot({ width: 1500 })).toBe(84);
    expect(foot({ width: 1500, sideOpen: true })).toBe(144);
    expect(foot({ width: 1101 })).toBe(144);
    expect(foot({ width: 1000 })).toBe(84);
    expect(foot({ width: 390, height: 700 })).toBe(144);
    expect(foot({ width: 390, height: 700, readonly: true })).toBe(84);
    // The canvas goes by the same widths, and its bar is where these numbers say.
    const widths = /oneLine = (.*? 1224);/;
    expect(app.match(widths)![1].replaceAll('innerWidth', 'width')).toBe(preview.match(widths)![1]);
    expect(chrome).toMatch(/#tools \{[^}]*bottom: 12px;[^}]*padding: 6px;/);
    expect(chrome).toMatch(/body\.dock-raised #tools \{ bottom: 72px; \}/);
  });

  it('waits, as the canvas does, for a frame big enough to fit into', () => {
    expect(fitPreview(two, { ...view, width: 250 })).toBeNull();
    expect(fitPreview([], view)).toBeNull();
  });
});
