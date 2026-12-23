import { expect, test } from 'vitest';
import { scrollToShow } from './tabsInView';

test('a tab already in sight leaves the strip where it is', () => {
  expect(scrollToShow({ scrollLeft: 40, clientWidth: 200 }, { left: 60, width: 50 })).toBe(40);
});

test('a tab cut off on the left brings the strip back to its start', () => {
  expect(scrollToShow({ scrollLeft: 120, clientWidth: 244 }, { left: 0, width: 54 })).toBe(0);
});

test('a tab cut off on the right moves the strip just far enough to show its end', () => {
  expect(scrollToShow({ scrollLeft: 0, clientWidth: 200 }, { left: 180, width: 60 })).toBe(40);
});
