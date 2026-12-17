// A bar that only just reached into view showed as a sliver with its name cut, and a tick at the right edge read
// "4 Ja". A bar out of view, or nearly, gets a chip at that edge, and a tick shows only when its label fits.
import { expect, test } from 'vitest';
import { barEdge, ticksInView } from './timelineEdges';

const view = { left: 488, right: 1200 };

test('a bar in view has no edge chip', () => {
  expect(barEdge({ left: 600, width: 200 }, view)).toBeUndefined();
  expect(barEdge({ left: 300, width: 1200 }, view)).toBeUndefined();
});

test('a bar out of view, or a sliver at an edge, has a chip on that side', () => {
  expect(barEdge({ left: 1180, width: 260 }, view)).toBe('after');
  expect(barEdge({ left: 1400, width: 96 }, view)).toBe('after');
  expect(barEdge({ left: 300, width: 200 }, view)).toBe('before');
  expect(barEdge({ left: 100, width: 96 }, view)).toBe('before');
});

test('a tick shows only when its whole label is in view', () => {
  const ticks = [
    { left: 470, label: '30 Nov' },
    { left: 610, label: '7 Dec' },
    { left: 1170, label: '4 Jan' },
  ];
  expect(ticksInView(ticks, view).map((t) => t.label)).toEqual(['7 Dec']);
});
