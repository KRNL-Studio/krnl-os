import { afterEach, expect, it, vi } from 'vitest';
import { Recent } from '../src/lib/recent';

afterEach(() => vi.restoreAllMocks());
const keys = (kept: Recent) => kept.list().map(([key]) => key);

it('keeps the pictures shown last within the limit', () => {
  const kept = new Recent(30, [['a', 'x'.repeat(10)]]);
  for (const key of ['b', 'c', 'd', 'e']) kept.set(key, 'x'.repeat(10));
  expect(keys(kept)).toEqual(['c', 'd', 'e']);
  // Somebody comes back to one, so it is no longer the first to go.
  kept.show('c')!();
  kept.set('f', 'x'.repeat(10));
  expect(keys(kept)).toEqual(['e', 'c', 'f']);
});

it('never drops one that is on show, and lets go of its file when it goes', () => {
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const kept = new Recent(100);
  kept.set('a', 'blob:a', 60);
  const [hide, hideToo] = [kept.show('a')!, kept.show('a')!];
  kept.set('b', 'blob:b', 60);
  kept.set('c', 'blob:c', 60);
  hide();
  kept.set('d', 'blob:d', 60);
  expect(keys(kept)).toEqual(['a', 'd']);
  expect(revoke.mock.calls.flat()).toEqual(['blob:b', 'blob:c']);
  hideToo();
  kept.set('e', 'blob:e', 60);
  expect(keys(kept)).toEqual(['e']);
});
