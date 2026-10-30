import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BOARD_TEMPLATES, templatePreview } from '../src/boards/templates';

/* Boards to start from (KOB-106). Each template is a board the canvas opens as it is: these check it holds only
   what the canvas knows how to draw, and that every copy of it is a new set of cards. The verify journey
   board-templates.mjs opens them in the canvas. */

const app = readFileSync(new URL('../public/canvas/app.js', import.meta.url), 'utf8');
const fills = Object.keys(
  Object.fromEntries([...app.match(/const FILLS = \{([^}]*)\}/)![1].matchAll(/(\w+): '/g)].map((m) => [m[1], 1])),
);
const shapeSizes = JSON.parse(app.match(/const SHAPE_SIZE = (\{[^}]*\})/)![1].replace(/(\w+):/g, '"$1":')) as Record<
  string,
  [number, number]
>;
const kinds = [...app.match(/function newComponent\(kind\) \{[\s\S]*?\n\}/)![0].matchAll(/case '(\w+)':/g)].map(
  (m) => m[1],
);

type Card = ReturnType<(typeof BOARD_TEMPLATES)[number]['make']>['cards'][number];
const allCards = (cards: Card[]): Card[] => cards.flatMap((c) => [c, ...allCards(c.children)]);

describe.each(BOARD_TEMPLATES.map((t) => [t.name, t] as const))('the %s template', (_, t) => {
  const board = t.make('Launch');

  it('is cards and arrows the canvas draws, laid out as drawn', () => {
    expect(board.flow).toBe(false);
    expect(board.cards.length).toBeGreaterThan(3);
    for (const c of allCards(board.cards)) {
      if (c.chrome.fill) expect(fills).toContain(c.chrome.fill);
      for (const k of c.components) expect(kinds).toContain(k.kind);
      for (const k of c.components.filter((k) => k.kind === 'checklist'))
        expect((k.done as boolean[]).length).toBe((k.items as string[]).length);
      if (c.chrome.shape) {
        const [w, h] = shapeSizes[c.chrome.shape];
        expect([c.width, c.height]).toEqual([
          { mode: 'fixed', value: w },
          { mode: 'fixed', value: h },
        ]);
      }
    }
  });

  it('has an id for everything, used once, and arrows only between its own cards', () => {
    const cards = allCards(board.cards);
    const ids = [
      ...cards.map((c) => c.id),
      ...cards.flatMap((c) => c.components.map((k) => k.id)),
      ...board.arrows.map((a) => a.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    const cardIds = new Set(cards.map((c) => c.id));
    for (const a of board.arrows) expect([cardIds.has(a.from.cardId), cardIds.has(a.to.cardId)]).toEqual([true, true]);
  });

  it('is a new set of cards every time, so a board can hold it twice', () => {
    const again = t.make('Launch');
    const first = new Set(allCards(board.cards).map((c) => c.id));
    expect(allCards(again.cards).some((c) => first.has(c.id))).toBe(false);
    expect(again.cards.map((c) => [c.x, c.y])).toEqual(board.cards.map((c) => [c.x, c.y]));
  });

  it('shows in the picker as boxes with its first words', () => {
    const preview = templatePreview(t);
    expect(preview).toHaveLength(board.cards.length);
    expect(preview.every((p) => p.w > 0 && p.h > 0)).toBe(true);
  });
});

it('the retrospective is titled with the board name, and the plan and decision flow have arrows to follow', () => {
  const [retro, plan, decision] = BOARD_TEMPLATES;
  expect(retro.make('Sprint 14').cards[0].components[0]).toMatchObject({ kind: 'title', text: 'Sprint 14' });
  expect(plan.make('x').arrows).toHaveLength(6);
  expect(
    decision
      .make('x')
      .arrows.map((a) => a.label)
      .filter(Boolean),
  ).toEqual(['Yes', 'No']);
});
