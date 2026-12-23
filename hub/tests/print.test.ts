// The living print's sums (src/print): the field every print is drawn from, motion that does not depend on the frame rate, the
// governor that keeps it smooth, and a loop that asks for no frames when there is nothing to draw.
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildField } from '../scripts/print-field';
import { madeFrom } from '../scripts/print-stills';
import { FIELD, FIELD_BYTES, unpackField } from '../src/print/fieldFormat';
import { Governor, STEPS } from '../src/print/governor';
import { approach, ink, mix, turnInks } from '../src/print/ink';
import { createLoop, type Loop, type Tick } from '../src/print/loop';
import { hash, HILLS, hillOutlines, NOISE, noiseGrid } from '../src/print/noise';
import { ridge } from '../src/print/path';
import { hero, place, rest } from '../src/print/scenes';
import { MARK } from '../src/shell/mark';

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url));

describe('the noise', () => {
  test('is the same random numbers the shaders used to work out, and repeats without a seam', () => {
    const grid = noiseGrid();
    expect(grid.length).toBe(NOISE * NOISE);
    expect(grid[3 * NOISE + 5]).toBe(Math.round(hash(5, 3) * 255));
    expect(grid[NOISE * NOISE - 1]).toBe(Math.round(hash(-1, -1) * 255));
    const mean = grid.reduce((sum, n) => sum + n, 0) / grid.length;
    expect(mean).toBeGreaterThan(118);
    expect(mean).toBeLessThan(138);
  });

  test('five hills, each nearer one lower down and none with a gap in it', () => {
    const { count, points } = HILLS;
    const at = (hill: number, p: number) => hillOutlines()[hill < 4 ? p * 4 + hill : points * 4 + p * 4];
    const means = Array.from({ length: count }, (_, hill) => {
      let sum = 0;
      for (let p = 0; p < points; p++) {
        sum += at(hill, p);
        if (p) expect(Math.abs(at(hill, p) - at(hill, p - 1))).toBeLessThan(0.02);
        expect(at(hill, p)).toBeGreaterThan(0.4);
        expect(at(hill, p)).toBeLessThan(1.05);
      }
      return sum / points;
    });
    expect([...means].sort((a, b) => a - b)).toEqual(means);
  });
});

describe('the files made ahead of time', () => {
  test('the field is what the ridges give (npx tsx scripts/print-field.ts)', () => {
    const shipped = new Uint8Array(inflateRawSync(read('print/field.bin')));
    const made = buildField();
    expect(shipped.length).toBe(FIELD_BYTES);
    expect(Buffer.compare(shipped, made)).toBe(0);
  });

  test('the field says how far each point is from the nearest ridge', () => {
    const { distance, along } = unpackField(new Uint8Array(inflateRawSync(read('print/field.bin'))));
    const texel = (x: number, y: number) =>
      Math.round(((y - FIELD.origin[1]) / FIELD.size[1]) * FIELD.height - 0.5) * FIELD.width +
      Math.round(((x - FIELD.origin[0]) / FIELD.size[0]) * FIELD.width - 0.5);
    const you = ridge(MARK.accentRidge);
    const on = you.at(you.length / 2);
    const after = you.at(you.length / 2 + 1);
    expect(distance[texel(on.x, on.y)]).toBeLessThan(1);
    expect(along[2 * texel(on.x, on.y) + 1]).toBe(MARK.ridges.length * 20);
    // Six units to the side of it.
    const side = distance[texel(on.x - (after.y - on.y) * 6, on.y + (after.x - on.x) * 6)];
    expect(Math.abs(side - 6)).toBeLessThan(1);
  });

  test('the still pictures come from these shaders (npx tsx scripts/print-stills.ts)', () => {
    expect(read('pages/landing/stills/made-from.txt').toString().trim()).toBe(madeFrom());
  });
});

describe('ridges', () => {
  test('a line and a curve are measured along their length', () => {
    const line = ridge('M0 0L30 40');
    expect(line.length).toBeCloseTo(50);
    expect(line.at(25)).toEqual({ x: 15, y: 20 });
    expect(line.at(900)).toEqual({ x: 30, y: 40 });
    const arch = ridge('M0 0Q50 100 100 0');
    expect(arch.at(arch.length / 2).x).toBeCloseTo(50, 1);
    expect(arch.at(arch.length / 2).y).toBeCloseTo(50, 1);
  });
});

describe('motion and colour', () => {
  test('60, 120 and uneven frames end in the same place', () => {
    const after = (frames: number[]) => frames.reduce((v, dt) => mix(v, 1, approach(dt, 90)), 0);
    const at60 = after(Array<number>(12).fill(1000 / 60));
    expect(after(Array<number>(24).fill(1000 / 120))).toBeCloseTo(at60, 10);
    expect(after([50, 7, 43, 100])).toBeCloseTo(at60, 10);
  });

  test('a turn starts from what is showing, and ends exactly on the new inks', () => {
    const [black, white, red] = [ink('#000000'), ink('#ffffff'), ink('#ff0000')].map((i) => ({ ink: i }));
    const turn = turnInks(black, 700);
    expect(turn.at(0)).toEqual({ inks: black, turning: false });
    turn.to(white, 1000);
    const half = turn.at(1350);
    expect(half.turning).toBe(true);
    expect(half.inks.ink[0]).toBeCloseTo(0.5);
    // Another choice in the middle of a turn carries on from the colour on the screen.
    turn.to(red, 1350);
    expect(turn.at(1350).inks).toEqual(half.inks);
    expect(turn.at(2050)).toEqual({ inks: red, turning: false });
  });

  test('the mark is laid out for the screen, and the dive ends with the point filling it', () => {
    expect(place(1440, 900)).toMatchObject({ phone: false, cell: 9 });
    expect(place(390, 844)).toMatchObject({ phone: true, cell: 7 });
    const plain = {
      bg: ink('#000000'),
      deep: ink('#000000'),
      ink: ink('#000000'),
      hot: ink('#000000'),
      chalk: ink('#ffffff'),
      paper: ink('#ffffff'),
    };
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [834, 1112],
      [1440, 900],
      [1920, 1080],
      [3440, 1440],
    ]) {
      const pose = { width, height, time: 0, reveal: 1, press: 0, light: [0, 0], lens: 0 } as const;
      const start = hero(plain, { ...pose, dive: 0 });
      expect(start.zoom).toBeCloseTo(place(width, height).zoom);
      // The mark is about 200 units across, and fits.
      expect(start.zoom * 200).toBeLessThan(width * 1.23);
      const end = hero(plain, { ...pose, dive: 1 });
      expect(end.focus).toEqual([100, 85]);
      expect(end.center).toEqual([width / 2, height / 2]);
      // The point is 9 units across, and half of that has to reach the corner.
      expect(end.zoom * 9).toBeGreaterThan(Math.hypot(width, height) / 2);
      expect(rest(plain, { width, height, zoom: 1, spread: 1 }).grow).toBe(0);
    }
  });
});

describe('the governor', () => {
  /** Feed it frames until `ms` have gone by. `cost` answers what a frame takes at a scale. */
  const run = (governor: Governor, ms: number, cost: (scale: number) => number) => {
    const seen = new Set<number>();
    for (let t = 0; t < ms;) {
      const took = cost(governor.scale);
      governor.frame(took);
      seen.add(governor.scale);
      t += took;
    }
    return seen;
  };

  test.each([60, 120, 144])('leaves a display that keeps up at %i Hz alone', (hz) => {
    const governor = new Governor();
    expect([...run(governor, 20000, () => 1000 / hz)]).toEqual([1]);
    expect(governor.hopeless).toBe(false);
  });

  test('one long frame changes nothing', () => {
    const governor = new Governor();
    let n = 0;
    expect([...run(governor, 10000, () => (++n % 50 ? 1000 / 60 : 120))]).toEqual([1]);
  });

  test('steps down until the frames fit, and stays there', () => {
    const governor = new Governor();
    // 28 ms of drawing at full size on a 60 Hz screen: half the pixels fit.
    const cost = (scale: number) => Math.max(1, Math.ceil((28 * scale * scale) / (1000 / 60))) * (1000 / 60);
    run(governor, 3000, cost);
    expect(governor.scale).toBe(0.7);
    expect(cost(governor.scale)).toBeCloseTo(1000 / 60);
    // It tries the next step up now and then, less and less often, and comes straight back.
    let tries = 0;
    let before = governor.scale;
    for (let t = 0; t < 120000; t += cost(governor.scale)) {
      governor.frame(cost(governor.scale));
      if (governor.scale > before) tries++;
      before = governor.scale;
    }
    expect(tries).toBeGreaterThan(1);
    expect(tries).toBeLessThan(8);
  });

  test('goes back to full size when there is room again', () => {
    const governor = new Governor();
    run(governor, 4000, (scale) => 40 * scale * scale + 5);
    expect(governor.scale).toBeLessThan(1);
    run(governor, 60000, () => 1000 / 60);
    expect(governor.scale).toBe(1);
  });

  test('a phone saving its battery at 30 Hz keeps its resolution', () => {
    const governor = new Governor();
    run(governor, 10000, () => 1000 / 30);
    expect(governor.scale).toBe(1);
    expect(governor.hopeless).toBe(false);
  });

  test('gives up only when the smallest size still crawls', () => {
    const governor = new Governor();
    run(governor, 60000, (scale) => 300 * scale);
    expect(governor.scale).toBe(STEPS[STEPS.length - 1]);
    expect(governor.hopeless).toBe(true);
  });
});

describe('the loop', () => {
  type Callback = (entries: { isIntersecting: boolean }[]) => void;
  let page: Window & {
    frame(ms?: number): number;
    pass(ms: number): Promise<void>;
    listeners: () => number;
  };
  let sights: Map<object, Callback>;
  let layout: (() => void) | undefined;
  let loop: Loop;

  beforeEach(() => {
    sights = new Map();
    layout = undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private told: Callback) {}
        observe(element: object) {
          sights.set(element, this.told);
        }
        disconnect() {
          for (const [element, told] of sights) if (told === this.told) sights.delete(element);
        }
      },
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(told: () => void) {
          layout = told;
        }
        observe() {}
        disconnect() {
          layout = undefined;
        }
      },
    );
    let now = 1000;
    let next = 0;
    let listening = 0;
    const waiting = new Map<number, FrameRequestCallback>();
    const timers = new Map<number, { run: () => void; due: number }>();
    const target = () => {
      const events = new EventTarget();
      return {
        addEventListener: (...args: Parameters<EventTarget['addEventListener']>) => {
          listening++;
          events.addEventListener(...args);
        },
        removeEventListener: (...args: Parameters<EventTarget['removeEventListener']>) => {
          listening--;
          events.removeEventListener(...args);
        },
        dispatchEvent: (event: Event) => events.dispatchEvent(event),
      };
    };
    page = Object.assign(target(), {
      innerWidth: 1440,
      innerHeight: 900,
      scrollY: 0,
      performance: { now: () => now },
      document: Object.assign(target(), { hidden: false, body: {} }),
      requestAnimationFrame: (run: FrameRequestCallback) => {
        waiting.set(++next, run);
        return next;
      },
      cancelAnimationFrame: (id: number) => void waiting.delete(id),
      setTimeout: (run: () => void, ms: number) => {
        timers.set(++next, { run, due: now + ms });
        return next;
      },
      clearTimeout: (id: number) => void timers.delete(id),
      /** Let time pass, a frame at a time. */
      pass: async (ms: number) => {
        for (const until = now + ms; now < until;) {
          page.frame();
          for (const [id, { run, due }] of [...timers])
            if (due <= now) {
              timers.delete(id);
              run();
            }
          await Promise.resolve();
          await Promise.resolve();
        }
      },
      /** Let time pass and run whatever asked for a frame. Answers how many did. */
      frame: (ms = 1000 / 60) => {
        now += ms;
        const due = [...waiting.values()];
        waiting.clear();
        for (const run of due) run(now);
        return due.length;
      },
      listeners: () => listening,
    }) as never;
    loop = createLoop(page);
  });
  afterEach(() => vi.unstubAllGlobals());

  const element = (top = 0, height = 100) => {
    let measured = 0;
    return {
      getBoundingClientRect: () => (measured++, { top: top - page.scrollY, height }),
      measured: () => measured,
    } as unknown as Element & { measured(): number };
  };
  const see = (it: Element, isIntersecting = true) => sights.get(it)?.([{ isIntersecting }]);

  test('asks for nothing until its element is on the screen, and nothing once it is done', () => {
    const it = element();
    let drawn = 0;
    const task = loop.run(it, () => ++drawn < 3);
    expect(page.frame()).toBe(0);
    see(it);
    for (let i = 0; i < 5; i++) page.frame();
    expect(drawn).toBe(3);
    expect(page.frame()).toBe(0);
    task.wake();
    expect(page.frame()).toBe(1);
    see(it, false);
    task.wake();
    expect(page.frame()).toBe(0);
  });

  test('stops at once in a hidden tab, and carries on without a jump', () => {
    const it = element();
    const ticks: Tick[] = [];
    loop.run(it, (tick) => (ticks.push(tick), true));
    see(it);
    page.frame();
    page.frame();
    Object.assign(page.document, { hidden: true });
    page.document.dispatchEvent(new Event('visibilitychange'));
    expect(page.frame(60000)).toBe(0);
    Object.assign(page.document, { hidden: false });
    page.document.dispatchEvent(new Event('visibilitychange'));
    expect(page.frame()).toBe(1);
    expect(ticks.every(({ dt }) => dt <= 64)).toBe(true);
    expect(ticks[2].time - ticks[1].time).toBeLessThan(0.07);
  });

  test('drifting rests when nobody touches the page for a minute, and a touch starts it again', () => {
    const it = element();
    let time = 0;
    loop.run(it, (tick) => ((time = tick.time), 'drift'));
    see(it);
    let ran = 0;
    for (let i = 0; i < 70 * 60; i++) ran += page.frame();
    expect(ran).toBeGreaterThan(60 * 60);
    expect(ran).toBeLessThan(62 * 60);
    const rested = time;
    expect(page.frame()).toBe(0);
    page.dispatchEvent(new Event('pointermove'));
    expect(page.frame()).toBe(1);
    for (let i = 0; i < 60; i++) page.frame();
    expect(time).toBeGreaterThan(rested + 0.4);
  });

  test('a letter goes first: nothing is drawn while the next one may come, and half as often just after', async () => {
    const it = element();
    const ticks: Tick[] = [];
    loop.run(it, (tick) => (ticks.push(tick), true));
    see(it);
    const press = (key: string, writes = true) =>
      page.dispatchEvent(
        Object.defineProperties(new Event('keydown'), {
          key: { value: key },
          target: { value: { matches: () => writes } },
        }),
      );
    const drawn = async (ms: number) => {
      const before = ticks.length;
      await page.pass(ms);
      return ticks.length - before;
    };
    expect(await drawn(500)).toBeGreaterThan(28);
    press('Shift');
    expect(await drawn(80)).toBeGreaterThan(3);
    // A shortcut writes nothing either.
    press('g', false);
    expect(await drawn(80)).toBeGreaterThan(3);
    press('a');
    expect(await drawn(200)).toBe(0);
    press('b');
    expect(await drawn(200)).toBe(0);
    expect(await drawn(250)).toBeLessThan(8);
    // The time that passed is all in the next picture, so the motion keeps its pace, and the device is not blamed for the gap.
    const [a, b] = ticks.slice(-2);
    expect(b.time - a.time).toBeCloseTo(b.dt / 1000, 5);
    expect(b.dt).toBeGreaterThan(30);
    await page.pass(300);
    expect(await drawn(500)).toBeGreaterThan(28);
    // A key that writes nothing lets go of it at once: Return opens the next page.
    press('c');
    press('Enter');
    expect(await drawn(80)).toBeGreaterThan(3);
  });

  test('time adds up to the same at 60 and 120 Hz', () => {
    const drift = (hz: number) => {
      const it = element();
      let time = 0;
      let start: number | undefined;
      const task = loop.run(it, (tick) => ((start ??= tick.time), (time = tick.time), true));
      see(it);
      for (let i = 0; i <= hz * 2; i++) page.frame(1000 / hz);
      task.stop();
      return time - start!;
    };
    expect(drift(60)).toBeCloseTo(2, 5);
    expect(drift(120)).toBeCloseTo(2, 5);
  });

  test('measures an element once, and again only when the page is laid out again', () => {
    const it = element(2000, 500);
    const seen: { top: number; height: number }[] = [];
    loop.run(it, (tick) => (seen.push(tick.at(it)), false), { follow: true });
    see(it);
    for (let i = 0; i < 50; i++) {
      Object.assign(page, { scrollY: i * 30 });
      page.dispatchEvent(new Event('scroll'));
      page.frame();
    }
    expect(it.measured()).toBe(1);
    expect(seen.every(({ top }) => top === 2000)).toBe(true);
    layout!();
    page.frame();
    expect(it.measured()).toBe(2);
  });

  /** Something to make that is done when the test says so, and how long it says it held up the screen. */
  const thing = (made: string[], name: string) => {
    let done = (_held: number) => {};
    const build = loop.build(() => {
      made.push(name);
      return new Promise<number>((finish) => (done = finish));
    });
    return { build, done: (held = 0) => done(held) };
  };

  test('makes things one at a time, and only while nothing is touched and nothing moves', async () => {
    const it = element();
    let moving = true;
    loop.run(it, () => moving);
    see(it);
    const made: string[] = [];
    const one = thing(made, 'one');
    const two = thing(made, 'two');
    await page.pass(2000);
    expect(made).toEqual([]);
    moving = false;
    await page.pass(300);
    page.dispatchEvent(new Event('scroll'));
    await page.pass(300);
    expect(made).toEqual([]);
    await page.pass(200);
    expect(made).toEqual(['one']);
    await page.pass(2000);
    expect(made).toEqual(['one']);
    one.done();
    await page.pass(300);
    expect(made).toEqual(['one']);
    await page.pass(200);
    expect(made).toEqual(['one', 'two']);
    two.done();
  });

  const scrolling = async (ms: number) => {
    for (let i = 0; i < ms / 50; i++) {
      page.dispatchEvent(new Event('scroll'));
      await page.pass(50);
    }
  };

  test('where making something holds up the screen, what is about to be seen waits for a pause in the scrolling', async () => {
    const it = element();
    loop.run(it, () => true);
    see(it);
    const made: string[] = [];
    // Nobody has scrolled yet, so the first one starts at once.
    const first = thing(made, 'first');
    expect(first.build.hurry()).toBe(true);
    await page.pass(200);
    first.done(120);
    await scrolling(300);
    const second = thing(made, 'second');
    expect(second.build.hurry()).toBe(false);
    await scrolling(2000);
    expect(made).toEqual(['first']);
    await page.pass(300);
    expect(made).toEqual(['first', 'second']);
    // That one was quick. The next may not be, so it waits all the same.
    second.done(9);
    await scrolling(300);
    const third = thing(made, 'third');
    expect(third.build.hurry()).toBe(false);
    third.build.cancel();
    await page.pass(2000);
    expect(made).toEqual(['first', 'second']);
  });

  test('where making something holds nothing up, what is about to be seen is made during the scrolling', async () => {
    const made: string[] = [];
    const first = thing(made, 'first');
    first.build.hurry();
    first.done(9);
    await scrolling(300);
    expect(thing(made, 'second').build.hurry()).toBe(true);
    expect(made).toEqual(['first', 'second']);
  });

  test('once one print finds that this device cannot draw, the others do not have to', () => {
    const told: string[] = [];
    loop.onHopeless(() => told.push('one'));
    loop.onHopeless(() => told.push('two'))();
    loop.giveUp();
    loop.giveUp();
    loop.onHopeless(() => told.push('late'));
    expect(told).toEqual(['one', 'late']);
  });

  test('leaves nothing behind', () => {
    const it = element();
    loop.run(it, () => true, { follow: true });
    loop.build(async () => 0);
    expect(loop.build(() => new Promise(() => {})).hurry()).toBe(true);
    see(it);
    page.frame();
    loop.dispose();
    expect(page.frame()).toBe(0);
    expect(page.listeners()).toBe(0);
    expect(sights.size).toBe(0);
    expect(layout).toBeUndefined();
  });
});
