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
type Drawn = { across: number[]; center: number[] };
const print = vi.hoisted(() => ({ state: 'live', width: 1440, height: 900, drawn: {} as Drawn }));
vi.mock('../src/print/print', () => ({
  // The graphics card takes each shape the first time it is drawn.
  createPlatePrint: (_: unknown, plate: { refresh: (gl: unknown) => void }) =>
    Object.assign(print, {
      draw: (values: Drawn) => (plate.refresh({ texSubImage3D: () => {} }), (print.drawn = values), true),
      dispose: () => {},
    }),
}));
vi.mock('../src/print/app/still', () => ({ strips: () => [].values() }));
const { Press } = await import('../src/print/app/press');

const look = { bg: '#101010', deep: '#202020', ink: '#808080', hot: '#ff6600', figure: '#ffffff' };
const goal = (shape: string, hush = 0) => ({ shape, look, spot: { x: 400, y: 300, zoom: 2, hush } });
let press: InstanceType<typeof Press>;
let host: HTMLElement;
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
  Object.assign(print, { state: 'live', width: 1440, height: 900 });
  const loop = { run: (_: Element, run: Frame) => ((frame = run), { wake: () => {}, stop: () => {} }) } as unknown as Loop;
  host = document.createElement('div');
  press = new Press(host, { loop });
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

// A narrow window has its words under the print, and a wide one beside it. The words move at once as the window changes size.
const above = { x: 400, y: 200, zoom: 2, knock: 1, down: [300, 380] as const };
const beside = { x: 1100, y: 380, zoom: 3, knock: 1, across: [750, 900] as const };

test('a window that changes size never has the print under the words, though it still glides to its place', () => {
  Object.assign(print, { width: 760 });
  press.set({ shape: 'mark', look, spot: above });
  settle();
  Object.assign(print, { width: 1366 });
  press.set({ shape: 'mark', look, spot: beside });
  frame({ now: (now += 16), dt: 16 } as never);
  expect(print.drawn.across.slice(0, 2)).toEqual([750, 900]);
  expect(print.drawn.center[0]).toBeLessThan(500);
  settle();
  expect(print.drawn.center[0]).toBe(1100);
});

test('without a graphics card, the last picture is cut clear of the words until the next one is painted', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ scale: () => {} } as never);
  let painted: (() => void) | undefined;
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => void (painted = () => done(new Blob())));
  HTMLImageElement.prototype.decode = async () => {};
  const picture = () => host.querySelector('img');
  /** Finish the picture that is being painted, and hang it. */
  const paint = async () => {
    await vi.waitFor(() => expect(painted).toBeDefined());
    painted!();
    painted = undefined;
    const last = picture();
    await vi.waitFor(() => (draw(), expect(picture()).not.toBe(last)));
  };
  const draw = () => frame({ now, dt: 16 } as never);

  Object.assign(print, { state: 'still', width: 760 });
  press.set({ shape: 'mark', look, spot: above });
  draw();
  await paint();
  expect(picture()!.style.clipPath).toBe('');
  Object.assign(print, { width: 1366 });
  press.set({ shape: 'mark', look, spot: beside });
  draw();
  expect(picture()!.style.clipPath).toBe('inset(0 0px 0px 750px)');
  await paint();
  expect(picture()!.style.clipPath).toBe('');
  // Back again: that picture is still here, whole.
  Object.assign(print, { width: 760 });
  press.set({ shape: 'mark', look, spot: above });
  draw();
  expect(picture()!.style.clipPath).toBe('');
});
