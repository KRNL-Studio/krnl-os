import { expect, test } from 'vitest';
import { gridLabels, gridRelationChips } from '../src/databases/gridLabels';
import type { DatabaseRow, Property } from '../shared/databases';

const relation: Property = { id: 'rel', name: 'Companies', type: 'relation' };
const row = {
  _id: 'source',
  values: { rel: ['visible', 'private'], score: null },
  relations: { rel: { rows: [{ id: 'visible', title: 'Acme', href: '/rows/visible' }], hidden: 1, available: true } },
  computedErrors: { score: 'Division by zero' },
} as unknown as DatabaseRow;

test('canvas and screen reader labels expose visible titles, restricted counts and computed errors without row IDs', () => {
  const label = gridLabels([]);
  expect(label(row, relation)).toBe('Acme, 1 restricted');
  expect(label(row, { id: 'score', name: 'Score', type: 'formula' })).toBe('Error: Division by zero');
  expect(label({ ...row, relations: undefined }, relation)).toBe('2 linked rows');
  expect(label({ ...row, relations: { rel: { rows: [], hidden: 2, available: false } } }, relation)).toBe(
    '2 restricted',
  );
});

test('painted relation chips have bounded matching hit areas and never link restricted rows', () => {
  const measure = (text: string) => text.length * 6;
  const chips = gridRelationChips(row, relation, 240, measure, true);
  expect(chips.find((chip) => chip.kind === 'link')).toMatchObject({ text: 'Acme', href: '/rows/visible' });
  expect(chips.find((chip) => chip.kind === 'restricted')?.text).toBe('1 restricted');
  expect(chips.at(-1)?.kind).toBe('edit');
  for (const width of [60, 120, 240, 500]) {
    const many = {
      ...row,
      relations: {
        rel: {
          ...row.relations!.rel,
          rows: Array.from({ length: 8 }, (_, i) => ({
            id: `${i}`,
            title: `Company ${i} with a long title`,
            href: `/rows/${i}`,
          })),
        },
      },
    };
    const layout = gridRelationChips(many, relation, width, measure, true);
    for (const chip of layout) {
      expect(chip.left).toBeGreaterThanOrEqual(0);
      expect(chip.left + chip.width).toBeLessThanOrEqual(width);
      if (chip.kind !== 'link') expect(chip.href).toBeUndefined();
    }
  }
  const denied = gridRelationChips(
    { ...row, relations: { rel: { rows: [], hidden: 2, available: false } } },
    relation,
    180,
    measure,
    true,
  );
  expect(denied).toEqual([expect.objectContaining({ kind: 'restricted', text: '2 restricted', href: undefined })]);
});
