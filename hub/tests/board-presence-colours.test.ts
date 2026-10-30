// People on a board get a colour each (src/boards/useBoardPresence.ts): never the same as anyone else's there,
// and the same on everyone's screen, whatever order they were heard in.
import { expect, test } from 'vitest';
import { coloursOf } from '../src/boards/useBoardPresence';

test('people on a board never share a colour, and everyone sees the same ones', () => {
  const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
  const a = coloursOf(ids);
  expect(new Set(a.values()).size).toBe(ids.length);
  expect(coloursOf([...ids].reverse())).toEqual(a);
  // The same person twice (two tabs) is one person.
  expect(coloursOf(['m1', 'm1', 'm2']).size).toBe(2);
});
