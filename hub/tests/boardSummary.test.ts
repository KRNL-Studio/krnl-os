import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { boardSummary } from '../convex/lib/boardSummary';

/* The list of boards reads each board's snapshot, and any editor or agent can write one. These cases are
   shared with the Rust core's board_summary test (krnl-api boards/tests.rs), so the two lists agree. */
const here = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(resolve(here, 'fixtures/board-summary.json'), 'utf8')) as {
  name: string;
  board: string;
  want: ReturnType<typeof boardSummary>;
}[];

describe('the list of boards, from any snapshot', () => {
  test.each(cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    expect(boardSummary(JSON.parse(c.board))).toEqual(c.want);
  });

  test('what it returns has the types the list declares', () => {
    for (const c of cases) {
      const got = boardSummary(JSON.parse(c.board));
      expect(typeof got.key).toBe('string');
      expect(Number.isInteger(got.cards)).toBe(true);
      for (const box of got.preview) {
        for (const n of [box.x, box.y, box.w, box.h]) expect(Number.isFinite(n)).toBe(true);
        expect(typeof box.label).toBe('string');
      }
    }
  });
});
