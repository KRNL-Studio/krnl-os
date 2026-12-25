// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
type Drawn = { across: number[]; center: number[]; time: number };
const print = vi.hoisted(() => ({ state: 'live', width: 1440, height: 900, drawn: {} as Drawn, count: 0, sent: 0 }));
vi.mock('../src/print/print', () => ({
  // The graphics card takes each shape the first time it is drawn.
  createPlatePrint: (_: unknown, plate: { refresh: (gl: unknown) => void }) =>
    Object.assign(print, {
      draw: (values: Drawn) => (plate.refresh({ texSubImage3D: () => {} }), (print.drawn = { ...print.drawn, ...values }), (print.sent = Object.keys(values).length), print.count++, true),
      dispose: () => {},
    }),
}));
vi.mock('../src/print/app/still', () => ({ strips: () => [].values() }));
const { Press } = await import('../src/print/app/press');
const { createLoop } = await import('../src/print/loop');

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

test('a print that has arrived is not drawn again for what changes nothing', () => {
  press.set(goal('mark'));
  settle();
  const before = print.count;
  press.set(goal('mark'));
  settle();
  expect(print.count).toBe(before);
  // One that sank left no picture, though it comes back to where it was.
  press.calm = true;
  press.set(goal('mark', 1));
  settle();
  press.set(goal('mark'));
  settle();
  expect(print.count).toBe(before + 1);
  // Nor does a canvas of another size have one.
  Object.assign(print, { width: 1200 });
  press.set(goal('mark'));
  settle();
  expect(print.count).toBe(before + 2);
  // And a screen with finer pixels wants a finer one.
  vi.stubGlobal('devicePixelRatio', devicePixelRatio + 1);
  press.set(goal('mark'));
  settle();
  expect(print.count).toBe(before + 3);
  vi.unstubAllGlobals();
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

describe('a living print, once it has arrived', () => {
  let loop: Loop;
  let asked = 0;
  /** How long the display takes for one frame. */
  let took = 1000 / 60;
  const living = { shape: 'mark', look, spot: { x: 400, y: 300, zoom: 2, living: true } };
  /** Let time pass. Answers how many pictures were drawn, and how many frames were asked for. */
  const pass = (ms: number) => {
    const before = { drawn: print.count, asked };
    vi.advanceTimersByTime(ms);
    return { drawn: print.count - before.drawn, asked: asked - before.asked };
  };
  const scroll = (panel: EventTarget) => panel.dispatchEvent(new Event('scroll'));
  let panel: HTMLElement;

  beforeEach(() => {
    press.dispose();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    took = 1000 / 60;
    // A display shows its frames on a beat of its own, whenever one is asked for.
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
      asked++;
      const at = (Math.floor(performance.now() / took + 1e-6) + 1) * took;
      return setTimeout(() => run(at), Math.ceil(at - performance.now()));
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private told: (list: { isIntersecting: boolean }[]) => void) {}
        observe = () => this.told([{ isIntersecting: true }]);
        disconnect() {}
      },
    );
    loop = createLoop(window);
    press = new Press(host, { loop });
    panel = document.body.appendChild(document.createElement('main'));
    press.set(living);
    pass(3000);
  });
  afterEach(() => {
    press.dispose();
    loop.dispose();
    panel.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test.each([60, 120])('is drawn 30 times a second at %s Hz, and most of the frames between are not asked for', (hz) => {
    took = 1000 / hz;
    pass(1000);
    const { drawn, asked } = pass(3000);
    expect(drawn).toBeGreaterThan(85);
    expect(drawn).toBeLessThan(92);
    expect(asked).toBeLessThan(drawn * 2.1);
    // Only the time is new in each.
    expect(print.sent).toBe(1);
    // Drawn half as often, it drifts as fast.
    const { time } = print.drawn;
    pass(1000);
    expect(print.drawn.time - time).toBeCloseTo(1, 1);
  });

  test('settles once nobody has looked at it for ten seconds, and a pointer over it starts it again', () => {
    expect(pass(5000).drawn).toBeGreaterThan(140);
    pass(4000);
    expect(pass(60_000)).toEqual({ drawn: 0, asked: 0 });
    // At work on the page beside it.
    window.dispatchEvent(new Event('pointermove'));
    expect(pass(1000)).toEqual({ drawn: 0, asked: 0 });
    press.touch({ x: 300, y: 200 });
    expect(pass(2000).drawn).toBeGreaterThan(60);
    pass(12_000);
    expect(pass(1000)).toEqual({ drawn: 0, asked: 0 });
  });

  test('goes on for as long as somebody is there to see an AI at work on it', () => {
    press.shine([{ id: 'a', ridge: 0, speed: 0.1, start: 0 }]);
    pass(30_000);
    expect(pass(1000).drawn).toBeGreaterThan(28);
    pass(40_000);
    expect(pass(1000)).toEqual({ drawn: 0, asked: 0 });
    window.dispatchEvent(new Event('pointermove'));
    pass(1000);
    expect(pass(1000).drawn).toBeGreaterThan(28);
  });

  test('is no more work under a pointer that stands still', () => {
    press.touch({ x: 300, y: 200 });
    expect(pass(300).drawn).toBeGreaterThan(15);
    pass(1000);
    expect(pass(1000).drawn).toBeLessThan(32);
  });

  test('is not drawn while a panel scrolls over it, whatever passes under the pointer, and goes on after', () => {
    press.touch({ x: 300, y: 200 });
    pass(1500);
    const { time } = print.drawn;
    const before = print.count;
    for (let i = 0; i < 60; i++) {
      scroll(panel);
      press.touch(i % 3 ? { x: 300, y: 200 } : null);
      pass(1000 / 60);
    }
    expect(print.count).toBe(before);
    expect(pass(600).drawn).toBeGreaterThan(12);
    // It goes on from where it was.
    expect(print.drawn.time - time).toBeLessThan(0.8);
    // The page's own scrolling is not over it.
    scroll(document);
    expect(pass(500).drawn).toBeGreaterThan(12);
  });

  test('still gets to where another page wants it while a panel scrolls', () => {
    scroll(panel);
    press.set({ ...living, spot: { ...living.spot, x: 900 } });
    for (let i = 0; i < 120; i++) {
      scroll(panel);
      pass(1000 / 60);
    }
    expect(print.drawn.center[0]).toBe(900);
  });

  test('is drawn once more when a panel scrolls over it for good, and not again when all is still: that would be the same picture', () => {
    scroll(panel);
    press.drifts = false;
    press.set(living);
    expect(pass(1000).drawn).toBe(1);
    expect(pass(2000)).toEqual({ drawn: 0, asked: 0 });
  });

  test('comes to rest when a page has covered it, or somebody has left the window', () => {
    press.drifts = false;
    press.set(living);
    expect(pass(2500).drawn).toBeLessThan(60);
    expect(pass(2000)).toEqual({ drawn: 0, asked: 0 });
    press.drifts = true;
    press.set(living);
    expect(pass(1000).drawn).toBeGreaterThan(25);
    window.dispatchEvent(new Event('blur'));
    pass(2500);
    expect(pass(2000)).toEqual({ drawn: 0, asked: 0 });
    window.dispatchEvent(new Event('focus'));
    expect(pass(1000).drawn).toBeGreaterThan(25);
  });

  test('is drawn smaller by a device that stops keeping up, and holds still on one that saves its battery', () => {
    expect(loop.scale).toBe(1);
    took = 70;
    pass(5000);
    expect(loop.scale).toBeLessThan(1);
    press.dispose();
    loop.dispose();
    took = 1000 / 30;
    loop = createLoop(window);
    press = new Press(host, { loop });
    press.set(living);
    pass(20_000);
    expect(loop.saving).toBe(true);
    expect(pass(2000).drawn).toBe(0);
  });
});
