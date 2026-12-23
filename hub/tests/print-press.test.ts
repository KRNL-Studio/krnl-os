// @vitest-environment happy-dom
import { beforeEach, expect, test, vi } from 'vitest';
import type { Frame, Loop } from '../src/print/loop';

// How many shapes the app's print makes. Making one holds a slow machine for a frame or two, so it is only done for a shape
// that someone will see. This counts work, not time.
const made = vi.hoisted(() => [] as string[]);
vi.mock('../src/print/app/field', () => ({
  TEXELS: 4,
  HALF: 240,
  readyToDraw: async () => {},
  makeField: (shape: string) => (made.push(shape), { size: 4, data: new Float32Array(32) }),
}));
vi.mock('../src/print/print', () => ({
  // The graphics card takes each shape the first time it is drawn.
  createPlatePrint: (_: unknown, plate: { refresh: (gl: unknown) => void }) => ({
    state: 'live',
    width: 1440,
    height: 900,
    draw: () => (plate.refresh({ texSubImage3D: () => {} }), true),
    dispose: () => {},
  }),
}));
const { Press } = await import('../src/print/app/press');

const look = { bg: '#101010', deep: '#202020', ink: '#808080', hot: '#ff6600', figure: '#ffffff' };
const goal = (shape: string, hush = 0) => ({ shape, look, spot: { x: 400, y: 300, zoom: 2, hush } });
let press: InstanceType<typeof Press>;
let frame: Frame;
let now = 0;
/** Draw until it has arrived, and answer in how many frames. */
const settle = () => {
  for (let frames = 1; frames < 600; frames++) {
    now += 16;
    if (frame({ now, dt: 16 } as never) !== true) return frames;
  }
  throw new Error('It never settles');
};
beforeEach(() => {
  made.length = 0;
  const loop = { run: (_: Element, run: Frame) => ((frame = run), { wake: () => {}, stop: () => {} }) } as unknown as Loop;
  press = new Press(document.createElement('div'), { loop });
});

test('a print that is leaving the screen keeps its shape, and the next one is made when it is shown', async () => {
  press.set(goal('K'));
  await Promise.resolve();
  settle();
  expect(made).toEqual(['K']);
  // From a project to a page without the print: it sinks as it is.
  press.set(goal('mark', 1));
  expect(settle()).toBeGreaterThan(5);
  expect(made).toEqual(['K']);
  // Another project's letter is not made for it either, until its page has the print.
  press.set(goal('M', 1));
  await Promise.resolve();
  settle();
  expect(made).toEqual(['K']);
  press.set(goal('M'));
  await Promise.resolve();
  settle();
  expect(made).toEqual(['K', 'M']);
});
