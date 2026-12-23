// @vitest-environment happy-dom
/* The library's pictures wait their turn, and docs that look alike share one. A card that scrolls away gives up its own turn only. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { idle, paint } = vi.hoisted(() => ({ idle: [] as (() => void)[], paint: vi.fn() }));
vi.mock('../src/lib/idle', () => ({ whenIdle: (job: () => void) => (idle.push(job), () => {}) }));
vi.mock('../src/theme/useLook', () => ({ usePrintLevel: () => 'quiet' }));
vi.mock('../src/theme/resolver', () => ({
  subscribeTheme: () => () => {},
  activeTheme: () => ({ values: { page: { text: { fg: 'black' }, actions: { attention: 'orange' } } } }),
}));
vi.mock('../src/knowledge/picture', () => ({ HIGH: 74, blocksOf: () => [], paint }));
const { usePictureOf } = await import('../src/knowledge/pictures');

const Card = ({ shows }: { shows: string }) => createElement('i', null, usePictureOf(shows, () => []).src ?? 'empty');
let root: Root;
let host: HTMLDivElement;
const show = (...cards: [key: string, shows: string][]) =>
  act(async () => root.render(cards.map(([key, shows]) => createElement(Card, { key, shows }))));
const seen = () => [...host.children].map((card) => (card.textContent === 'empty' ? 'empty' : 'drawn'));
/** Lets the machine rest until no picture waits. */
const settle = () =>
  act(async () => {
    while (idle.length) {
      idle.shift()!();
      await new Promise((next) => setTimeout(next));
    }
  });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  idle.length = 0;
  paint.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ setTransform: () => {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['x'], { type: 'image/webp' })));
  // The browser reads the picture at once, so a test waits for the queue alone.
  class Reader {
    result = 'data:image/webp,x';
    onload?: () => void;
    readAsDataURL() {
      this.onload?.();
    }
  }
  vi.stubGlobal('FileReader', Reader);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('a card keeps its turn when one that looks the same scrolls away', async () => {
  await show(['a', 'untitled'], ['b', 'untitled']);
  await show(['b', 'untitled']);
  await settle();
  expect(seen()).toEqual(['drawn']);
  expect(paint).toHaveBeenCalledTimes(1);
});

test('a picture nobody waits for any more is not drawn', async () => {
  await show(['a', 'gone'], ['b', 'gone'], ['c', 'here']);
  await show(['c', 'here']);
  await settle();
  expect(seen()).toEqual(['drawn']);
  expect(paint).toHaveBeenCalledTimes(1);
});
