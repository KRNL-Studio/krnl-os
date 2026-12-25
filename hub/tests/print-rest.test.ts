// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Frame, Loop } from '../src/print/loop';
import { Rest, type Part } from '../src/print/app/rest';
import { PRESS, REPEATS } from '../src/print/app/shader';
import { Surface } from '../src/print/surface';

vi.mock('../src/print/app/field', () => ({
  TEXELS: 4,
  HALF: 240,
  readyToDraw: async () => {},
  makeField: () => ({ size: 4, data: new Float32Array(32) }),
}));
const { Press } = await import('../src/print/app/press');

// What a print holds on to. A canvas that can draw takes three pictures of its own size, and one that only shows a picture takes one.
// This counts their pixels, not time.
const WIDTH = 1512;
const HEIGHT = 860;
const all = { left: 0, right: WIDTH, bottom: HEIGHT, grain: false };
let part: Part;
let host: HTMLElement;
let canvas: HTMLCanvasElement;
let rest: Rest;
/** What the loop was asked to do once nothing moves. */
let jobs: (() => Promise<number>)[];
let taken: { width: number; height: number; closed: boolean }[];
/** The window has changed size. */
let resized: () => void;
/** Whether the window can be seen. */
let hidden = false;

const contexts = new Map<HTMLCanvasElement, string>();
const size = ({ width, height }: { width: number; height: number }) => (width * height > 1 ? width * height : 0);
/** The pixels held, for one that draws and for those that only show. */
const held = () => ({
  draws: size(canvas),
  shows: [...host.querySelectorAll('canvas')].filter((c) => c !== canvas).reduce((sum, c) => sum + size(c), 0),
  seen: [...host.querySelectorAll('canvas')].filter((c) => c.style.display !== 'none').length,
});
/** One frame, as print.ts draws it. */
const frame = () => {
  canvas.width = WIDTH * 1.5;
  canvas.height = HEIGHT * 1.5;
  if (!canvas.isConnected) host.append(canvas);
  rest.drew(canvas);
};
const quiet = async () => {
  vi.advanceTimersByTime(5000);
  for (const make of jobs.splice(0)) await make();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  part = all;
  jobs = [];
  taken = [];
  hidden = false;
  contexts.clear();
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    contexts.set(this, kind);
    return { drawArrays: () => {}, clear: () => {}, transferFromImageBitmap: () => {} } as never;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
  HTMLImageElement.prototype.decode = async () => {};
  vi.stubGlobal('createImageBitmap', async (_: unknown, _x: number, _y: number, width: number, height: number) => {
    const picture = { width, height, closed: false, close: () => void (picture.closed = true) };
    taken.push(picture);
    return picture;
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly tell: (list: object[]) => void) {}
    observe() {
      resized = () => this.tell([{ contentRect: { width: WIDTH, height: HEIGHT } }]);
      resized();
    }
    disconnect() {}
  });
  host = document.createElement('div');
  Object.defineProperties(host, { clientWidth: { value: WIDTH, configurable: true }, clientHeight: { value: HEIGHT } });
  document.body.replaceChildren(host);
  canvas = document.createElement('canvas');
  const loop = { build: (make: () => Promise<number>) => (jobs.push(make), { cancel: () => void jobs.splice(0), hurry: () => true }) } as unknown as Loop;
  rest = new Rest(host, loop, () => part);
});
afterEach(() => {
  rest.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const canvasAt = (ratio: number) => ({ width: Math.round(WIDTH * ratio), height: Math.round(HEIGHT * ratio) });
const WHOLE = WIDTH * 1.5 * HEIGHT * 1.5;

test('a print at rest is one plain picture, and the canvas that draws holds nothing', async () => {
  frame();
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  await quiet();
  expect(held()).toEqual({ draws: 0, shows: WHOLE, seen: 1 });
  // It is still on the page: Safari lets go of the last large picture only when it is handed the next one.
  expect(canvas.isConnected).toBe(true);
  // The next frame takes its place there and then, and nothing of the picture is left.
  const still = [...host.querySelectorAll('canvas')].find((c) => c !== canvas)!;
  frame();
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  expect(size(still)).toBe(0);
});

test('no more is kept than the part with ink on it', async () => {
  // Beside the words of a page, on a ground too dark to show its grain.
  part = { ...all, left: 850 };
  frame();
  await quiet();
  expect(held().shows).toBe((WIDTH - 850) * 1.5 * HEIGHT * 1.5);
  // In a band over a page, on a ground with a grain: that is one small piece that repeats.
  part = { left: 300, right: 900, bottom: 108, grain: true };
  frame();
  taken = [];
  await quiet();
  expect(held().shows).toBe(600 * 1.5 * 108 * 1.5);
  expect(taken.map(size)).toEqual([600 * 1.5 * 108 * 1.5, (REPEATS * 1.5) ** 2]);
  expect(host.querySelector<HTMLElement>('.living-still')!.style.backgroundImage).toContain('data:image/png');
});

test('a picture begins and ends on whole pixels of the screen, so that its dots are stretched as they were', async () => {
  part = { left: 241, right: 901, bottom: 107, grain: false };
  frame();
  await quiet();
  const still = [...host.querySelectorAll('canvas')].find((c) => c !== canvas)!;
  expect([still.style.left, still.width, still.height]).toEqual([`${240 * 1.5}px`, (902 - 240) * 1.5, 108 * 1.5]);
});

test('a window that changes size has the last picture stretched over it until there is a new one, as the canvas was', async () => {
  frame();
  await quiet();
  const { style } = host.querySelector<HTMLElement>('.living-still')!;
  const over = () => {
    const [across, down] = style.transform.match(/[\d.]+/g)!.map(Number);
    return [across * Number.parseFloat(style.width), down * Number.parseFloat(style.height)].map(Math.round);
  };
  expect(over()).toEqual([WIDTH, HEIGHT]);
  Object.defineProperty(host, 'clientWidth', { value: 1800, configurable: true });
  resized();
  expect(over()).toEqual([1800, HEIGHT]);
});

test('a window of an odd width repeats its ground too', async () => {
  part = { left: 300, right: 900, bottom: 108, grain: true };
  Object.defineProperty(host, 'clientWidth', { value: WIDTH - 1 });
  frame();
  canvas.width = Math.round((WIDTH - 1) * 1.5);
  await quiet();
  expect(taken.map(size)).toContain((REPEATS * 1.5) ** 2);
});

test('a ground whose grain would not meet itself is kept whole', async () => {
  // A device that draws at fewer pixels.
  part = { left: 300, right: 900, bottom: 108, grain: true };
  frame();
  canvas.width = Math.round(WIDTH * 1.26);
  canvas.height = Math.round(HEIGHT * 1.26);
  await quiet();
  expect(held().shows).toBe(size(canvasAt(1.26)));
});

test('a frame drawn while the picture is taken makes it an old one', async () => {
  frame();
  vi.advanceTimersByTime(5000);
  const taking = jobs.splice(0).map((make) => make());
  frame();
  await Promise.all(taking);
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
});

test('a window that nobody can see has the print at rest at once', async () => {
  frame();
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(held()).toEqual({ draws: 0, shows: WHOLE, seen: 1 }));
});

test('a print that has sunk out of sight keeps nothing, unless the next page has it again', async () => {
  frame();
  rest.clear();
  // Nothing is made anew for somebody who only passes through a page without it.
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  frame();
  await quiet();
  expect(held()).toEqual({ draws: 0, shows: WHOLE, seen: 1 });
  frame();
  rest.clear();
  await quiet();
  expect(held()).toEqual({ draws: 0, shows: 0, seen: 0 });
  // The picture of one at rest goes there and then.
  frame();
  await quiet();
  rest.clear();
  expect(held()).toEqual({ draws: 0, shows: 0, seen: 0 });
});

test('a print that has drawn nothing yet has nothing to put away, and does not go before the shader', () => {
  rest.clear();
  vi.advanceTimersByTime(5000);
  expect(jobs.length).toBe(0);
});

/** A graphics card that does as it is told at once. */
const card = (more: Record<string, () => unknown> = {}) => {
  const answers: Record<string, () => unknown> = {
    getParameter: () => 'Apple GPU',
    createProgram: () => ({}),
    getProgramParameter: () => true,
    getSyncParameter: () => 'SIGNALED',
    ...more,
  };
  return new Proxy({}, { get: (_, name: string) => (name === name.toUpperCase() ? name : (answers[name] ?? (() => null))) });
};

/** The app's own print on such a card, with frames that are drawn when a test says so. */
const own = (gl: unknown) => {
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(((kind: string) => (kind === 'webgl2' ? gl : { transferFromImageBitmap: () => {} })) as never);
  vi.stubGlobal('devicePixelRatio', 2);
  let run: Frame;
  let now = 0;
  let awake = true;
  const loop = {
    scale: 1,
    build: (make: () => Promise<number>) => (jobs.push(make), { cancel: () => {}, hurry: () => true }),
    run: (_: Element, frame: Frame) => ((run = frame), { wake: () => void (awake = true), stop: () => {} }),
    onHopeless: () => () => {},
  } as unknown as Loop;
  const draw = () => ((awake = false), run({ now: (now += 16), dt: 16 } as never));
  const settle = () => {
    for (let frames = 0; frames < 2000; frames++) if (draw() !== true) return;
    throw new Error('It never settles');
  };
  return { press: new Press(host, { loop }), draw, settle, asked: () => awake };
};
const look = { bg: '#101010', deep: '#202020', ink: '#808080', hot: '#ff6600', figure: '#ffffff' };
const spot = { x: 1200, y: 300, zoom: 2, knock: 1, across: [840, 1000] as const };

test('a frame that comes before the shader has been tried out is drawn again after it, for that takes the canvas', async () => {
  let compiled = false;
  const { press, draw, asked } = own(card({ getExtension: () => ({ COMPLETION_STATUS_KHR: 'DONE', loseContext: () => {} }), getProgramParameter: () => compiled }));
  press.calm = true;
  press.set({ shape: 'mark', look, spot });
  const making = jobs.splice(0).map((make) => make());
  await vi.advanceTimersByTimeAsync(0);
  compiled = true;
  draw();
  canvas = host.querySelector('canvas')!;
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  expect(asked()).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all(making);
  // Nothing about the picture has changed, but it is gone.
  expect(held().draws).toBe(0);
  expect(asked()).toBe(true);
  draw();
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  press.dispose();
});

test("the app's own print does all of this: it moves, rests, moves again and sinks", async () => {
  const { press, draw, settle } = own(card());
  press.drifts = false;
  press.set({ shape: 'mark', look, spot });
  const making = jobs.splice(0).map((make) => make());
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all(making);
  settle();
  canvas = host.querySelector('canvas')!;
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  // Nothing is drawn left of the words' edge, so nothing is kept of that.
  await quiet();
  expect(held()).toEqual({ draws: 0, shows: (WIDTH - 840) * 1.5 * HEIGHT * 1.5, seen: 1 });
  press.set({ shape: 'mark', look, spot: { ...spot, y: 500 } });
  draw();
  expect(held()).toEqual({ draws: WHOLE, shows: 0, seen: 1 });
  settle();
  await quiet();
  press.set({ shape: 'mark', look, spot: { ...spot, hush: 1 } });
  settle();
  await quiet();
  expect(held()).toEqual({ draws: 0, shows: 0, seen: 0 });
  press.dispose();
  expect(host.querySelectorAll('canvas').length).toBe(0);
});

test('the grain of the ground begins again where the small piece of it does', () => {
  // The shader has one number for every two thirds of a CSS pixel, and draws at most that finely.
  expect(PRESS).toContain(`uBg*(.985+.03*hash(mod(floor(px*1.5),${REPEATS * 1.5}.)`);
  expect(Number.isInteger(REPEATS * 1.5)).toBe(true);
});

test('a surface that is given back is small before its context goes: after that a canvas cannot change its size', () => {
  let left = -1;
  const gl = card({ getExtension: () => ({ loseContext: () => (left = size(drawing.canvas)) }) });
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(gl as never);
  const drawing = Surface.create(document, { fragment: '' })!;
  drawing.canvas.width = 2268;
  drawing.canvas.height = 1290;
  drawing.dispose();
  expect(left).toBe(0);
});

describe('what stands still is painted with the page', () => {
  const rules = (sheet: string, name: string) => {
    const found: string[] = [];
    postcss.parse(readFileSync(sheet, 'utf8')).walkDecls(name, (decl) => void found.push(`${(decl.parent as Rule).selector} ${decl.value}`));
    return found;
  };
  test('the ground under a workspace is not fixed, which Safari takes for a picture of its own', () => {
    expect(rules('src/world/living.css', 'position')).toContain('.living:has(~ .workspace-shell) absolute');
  });
  test('the day has pictures of its own only while somebody holds the hand', () => {
    expect(rules('src/today/today-page.css', 'will-change').filter((rule) => !rule.startsWith('&[data-held]'))).toEqual([]);
  });
});
