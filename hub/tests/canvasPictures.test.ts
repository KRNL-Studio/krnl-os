// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/* A browser holds a picture at its own size however small it is shown, so the canvas asks for each picture as large as
   it is seen, and lets go of what is far off. This runs the canvas's own code, read out of public/canvas/app.js
   unchanged, and counts what it asks for and the pixels it holds. */
const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(resolve(here, '../public/canvas', name), 'utf8');
const app = read('app.js');

function slice(from: string, to: string): string {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js no longer has ${from} ... ${to}`);
  return app.slice(a, b + to.length);
}

const WINDOW = { innerWidth: 1000, innerHeight: 800, devicePixelRatio: 2 };
type Camera = { x: number; y: number; z: number };

/** A canvas of pictures 340 wide and 240 tall, one every 400 across, and what it loads. */
function canvas(count: number) {
  document.body.innerHTML = '<div id="viewport"></div>';
  const viewport = document.getElementById('viewport')!;
  const camera: Camera = { x: 0, y: 0, z: 1 };
  const asked: string[] = [];
  const broken = new Set<string>();
  let token = 1;
  const add = (i: number) => {
    const img = document.createElement('img');
    img.dataset.media = `photo${i}.jpg`;
    Object.defineProperty(img, 'offsetWidth', { get: () => (viewport.hidden ? 0 : 340) });
    img.getBoundingClientRect = () => {
      const x = camera.x + i * 400 * camera.z;
      return new DOMRect(x, camera.y, 340 * camera.z, 240 * camera.z);
    };
    viewport.append(img);
    return img;
  };
  const pictures = Array.from({ length: count }, (_, i) => add(i));
  class Loading {
    src = '';
    decode() {
      asked.push(this.src);
      return broken.has(this.src) ? Promise.reject(new Error('gone')) : Promise.resolve();
    }
  }
  const sandbox: Record<string, unknown> = {
    ...WINDOW,
    document,
    camera,
    exportWas: null,
    Atlas: { board: {} },
    Image: Loading,
    Store: { mediaSrc: (name: string, w?: number) => `/api/storage/${name}?token=${token}&w=${w}` },
    setTimeout,
    clearTimeout,
    addEventListener() {},
  };
  runInNewContext(
    slice('const shapes = new Map();', '}, PICTURE_REST);\n}') +
      '\nObject.assign(globalThis, { sizePictures, shapePictures, shapes });',
    sandbox,
    { filename: 'app.js (pictures)' },
  );
  const { sizePictures, shapePictures, shapes } = sandbox as {
    sizePictures: () => void;
    shapePictures: (root: ParentNode) => void;
    shapes: Map<string, string>;
  };
  return {
    pictures,
    asked,
    broken,
    viewport,
    shapes,
    shapePictures,
    renew: () => token++,
    /** Look at the canvas from here, and wait for what it asks for. */
    async look(to: Partial<Camera>) {
      Object.assign(camera, to);
      sizePictures();
      await new Promise((done) => setTimeout(done));
    },
    widths: () => pictures.map((img) => Number(img.dataset.w)),
  };
}

let c: ReturnType<typeof canvas>;
beforeEach(() => {
  c = canvas(40);
});

describe('the pictures on a canvas', () => {
  test('are as sharp as the screen at any zoom, and no larger than about 1.4 times that', async () => {
    for (const z of [0.1, 0.15, 0.31, 0.5, 0.7, 1, 1.5, 2, 4]) {
      c = canvas(1);
      await c.look({ z });
      const seen = 340 * 2 * z;
      expect(c.widths()[0], `${z}`).toBeGreaterThanOrEqual(Math.floor(seen));
      expect(c.widths()[0], `${z}`).toBeLessThanOrEqual(Math.ceil(seen * 1.45));
      expect(c.pictures[0].getAttribute('src')).toBe(c.asked[0]);
    }
    c = canvas(1);
    await c.look({ z: 1 });
    expect(c.widths()).toEqual([680]);
  });

  test('take a fiftieth of the memory of the photos when all of them are in view, and little more close up', async () => {
    const held = () => c.widths().reduce((sum, w) => sum + w * ((w * 1700) / 2400) * 4, 0) / 1024 / 1024;
    const photos = (40 * 2400 * 1700 * 4) / 1024 / 1024;
    await c.look({ z: 0.06 });
    expect(new Set(c.widths()).size).toBe(1);
    expect(held()).toBeLessThan(photos / 50);
    await c.look({ z: 1 });
    // Near the window they are sharp, and far from it held small.
    expect(c.widths().slice(0, 5)).toEqual(Array(5).fill(680));
    expect(Math.max(...c.widths().slice(8))).toBeLessThanOrEqual(170 * 2.1);
    expect(held()).toBeLessThan(photos / 40);
  });

  test('are made sharp before a pan reaches them, and let go of behind it', async () => {
    await c.look({ z: 1 });
    for (let x = 0; x >= -13_000; x -= 200) {
      await c.look({ x });
      const inView = c.pictures.filter((_, i) => i * 400 + x < WINDOW.innerWidth && i * 400 + 340 + x > 0);
      expect(inView.every((img) => img.dataset.w === '680')).toBe(true);
      expect(c.widths().filter((w) => w === 680).length).toBeLessThan(16);
    }
  });

  test('ask for nothing again when nothing they show has changed', async () => {
    await c.look({ z: 1 });
    const before = c.asked.length;
    await c.look({ x: -300 });
    await c.look({ x: 0 });
    const panned = c.asked.length;
    await c.look({ x: -300 });
    await c.look({ x: 0 });
    // Their links are renewed every few minutes.
    c.renew();
    await c.look({});
    expect(c.asked.length).toBe(panned);
    expect(panned).toBeLessThan(before + 4);
  });

  test('keep the one they have when another cannot be read, and try again with a new link', async () => {
    await c.look({ z: 0.2 });
    const had = c.pictures[0].getAttribute('src');
    c.broken.add('/api/storage/photo0.jpg?token=1&w=680');
    const asks = () => c.asked.filter((src) => src.includes('photo0.jpg')).length;
    await c.look({ z: 1 });
    await c.look({ x: -10 });
    expect(c.pictures[0].getAttribute('src')).toBe(had);
    expect(asks()).toBe(2);
    c.renew();
    await c.look({});
    expect(c.pictures[0].getAttribute('src')).toBe('/api/storage/photo0.jpg?token=2&w=680');
  });

  test('stay as they are while the canvas is not on the screen', async () => {
    await c.look({ z: 1 });
    const { length } = c.asked;
    c.viewport.hidden = true;
    await c.look({});
    expect(c.asked.length).toBe(length);
    expect(c.widths()[0]).toBe(680);
  });

  test('hold their shape in a card that is built again, before they are back', () => {
    c.shapes.set('photo1.jpg', '2400 / 1700');
    c.shapePictures(c.viewport);
    expect(c.pictures[1].style.aspectRatio).toBe('2400 / 1700');
    expect(c.pictures[0].style.aspectRatio).toBeFalsy();
  });
});

test('nothing on the canvas is a picture of its own for the browser to keep at the size of 100%', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector} \\{([^}]*)\\}`))![1];
  for (const selector of ['#pan, #viewport', '#dots', '#stage'])
    expect(rule(selector), selector).not.toMatch(/will-change|translateZ|translate3d/);
  expect(css.match(/[^}]*\{[^}]*will-change/g)).toEqual([expect.stringContaining('#stage[data-hand] > :is(#dots, #pan) {')]);
  // Held by the window, each `fixed` box is one, and brings the canvas and its frame with it.
  expect(rule('body')).toMatch(/contain: layout paint/);
});

/** The canvas's camera on a page of its own, before it has drawn anything. */
function cameraAlone() {
  document.body.innerHTML = '<div id="stage"><div id="dots"></div><div id="pan"><div id="viewport"></div></div></div>';
  const style = (id: string) => document.getElementById(id)!.style;
  const pictures = () => 'hand' in document.getElementById('stage')!.dataset;
  const nothing = () => {};
  const signs = new Map<string, () => void>();
  const sandbox: Record<string, unknown> = {
    document,
    performance,
    setTimeout,
    addEventListener: (sign: string, heard: () => void) => signs.set(sign, heard),
    swell: { hide: nothing },
    Overview: { schedule: nothing },
    Atlas: { board: null },
    unzoomed: nothing,
    queuePictures: nothing,
    exportWas: null,
    FAR_ZOOM: 0.2,
    MIN_ZOOM: 0.15,
    MAX_ZOOM: 4,
  };
  runInNewContext(
    `${slice('const camera = {', '\n};')}\n${slice('const LEFT_ALONE', 'inHand, { capture: true, passive: true });')}\nglobalThis.camera = camera;`,
    sandbox,
    { filename: 'app.js (camera)' },
  );
  const camera = sandbox.camera as Camera & { zooming: boolean; apply(): void };
  const at = (to: Partial<Camera> & { zooming?: boolean }) => Object.assign(camera, to).apply();
  /** The zoom the cards are drawn at, and what their picture is stretched by. */
  const drawn = () => Number(/^scale\((.*)\)$/.exec(style('viewport').transform)![1]);
  const stretched = () => Number(/ scale\((.*)\)$/.exec(style('pan').transform)![1]);
  return { camera, signs, style, pictures, at, drawn, stretched };
}

test('the canvas is a picture the browser moves while somebody is at it, and is painted with the page once it is left alone', () => {
  vi.useFakeTimers();
  const { camera, signs, style, pictures, at, drawn, stretched } = cameraAlone();

  // Opened, and moved by the app itself: painted at the zoom it is seen at.
  at({ x: 10, y: 20, z: 0.3 });
  at({ x: 30, z: 0.31 });
  expect(pictures()).toBe(false);
  expect([drawn(), stretched()]).toEqual([0.31, 1]);

  // A pointer over it is enough, so the pictures are there before anything moves.
  expect([...signs.keys()]).toEqual(['pointermove', 'pointerdown', 'wheel', 'keydown']);
  signs.get('pointermove')!();
  expect(pictures()).toBe(true);
  at({ x: 60 });
  expect(style('pan').transform).toBe('translate(60px, 20px) scale(1)');

  // In and out again in one zoom by hand, the cards are drawn again once, on the way in, and are never soft below 100%.
  let made = 0;
  let was = drawn();
  camera.zooming = true;
  const steps = 60;
  for (let i = 0; i < 2 * steps; i++) {
    at({ z: camera.z * (i < steps ? 1.03 : 1 / 1.03) });
    if (drawn() !== was) made++;
    was = drawn();
    if (camera.z <= 1) expect(stretched()).toBeLessThanOrEqual(1.6);
  }
  expect(made).toBe(1);
  // Very far out it does not wait for the zoom to rest: the picture of a close-up is as large as many windows from there.
  at({ z: 0.24 });
  expect([drawn(), stretched()]).toEqual([0.24, 1]);
  at({ zooming: false });
  at({ z: 0.9 });
  at({ z: 2 });
  expect([drawn(), stretched()]).toEqual([2, 1]);

  // Seen much smaller than it was drawn, it is drawn again as the zoom rests, or it would hold the picture of a close-up.
  at({ z: 0.8, zooming: true });
  expect([drawn(), stretched()]).toEqual([2, 0.4]);
  at({ zooming: false });
  expect([drawn(), stretched()]).toEqual([0.8, 1]);
  at({ z: 0.6 });
  expect(drawn()).toBe(0.8);

  // Fifteen seconds after the last sign of anybody, nothing is kept for it.
  vi.advanceTimersByTime(10_000);
  signs.get('wheel')!();
  vi.advanceTimersByTime(14_000);
  expect(pictures()).toBe(true);
  vi.advanceTimersByTime(2_000);
  expect(pictures()).toBe(false);
  expect([drawn(), stretched()]).toEqual([0.6, 1]);
  expect(vi.getTimerCount()).toBe(0);
  signs.get('keydown')!();
  expect(pictures()).toBe(true);
  vi.useRealTimers();
});

test('a canvas opened with the pointer already over it stands where the camera is', () => {
  vi.useFakeTimers();
  const { signs, style, at } = cameraAlone();
  signs.get('pointermove')!();
  for (const z of [0.3, 0.8, 1, 2]) {
    at({ x: 10, y: 20, z });
    const scale = (id: string) => Number(/scale\((.*)\)$/.exec(style(id).transform)?.[1] ?? 1);
    expect(style('pan').transform).toMatch(/^translate\(10px, 20px\)/);
    expect(scale('pan') * scale('viewport')).toBeCloseTo(z, 5);
  }
  vi.useRealTimers();
});
