import { clamp, ease } from './ink';
import { Governor } from './governor';

/* One frame loop for the page. A task runs only while its element is on the screen and only while it has something to do,
   so a page nobody is looking at, or one where everything has settled, asks for no frames at all. */

export type Tick = {
  /** Milliseconds since the page began, for anything timed against the clock. */
  now: number;
  /** Milliseconds since the last frame, never more than 64, so coming back to a page does not make it jump. */
  dt: number;
  /** Seconds of drifting so far. It slows to a stop when the page is left alone, and carries on from there. */
  time: number;
  /** Nobody has touched the page for a while, so nothing new should start by itself. */
  idle: boolean;
  /** How far down the page is, read once for the whole frame and before anything is written. */
  scroll: number;
  /** The size of the window, and where an element sits on the page. Both are remembered until the layout changes, so a frame
   *  never has to measure. */
  width: number;
  height: number;
  at: (element: Element) => Place;
};

/** Distances from the top of the page, not of the window. */
export type Place = { top: number; height: number };

/** What a task wants next: `true` for another frame, `'drift'` for one only while the page still drifts, `false` for none. */
export type Again = boolean | 'drift';
export type Frame = (tick: Tick) => Again;

export type Task = {
  /** Something changed: run on the next frame if the element is on the screen, or as soon as it is. */
  wake: () => void;
  stop(): void;
};

export type TaskOptions = {
  /** Wake on every scroll and whenever the page is laid out again. */
  follow?: boolean;
};

export type Loop = {
  /** Run `frame` while `element` is on or near the screen. It starts awake. */
  run(element: Element, frame: Frame, options?: TaskOptions): Task;
  /** The share of the full resolution to draw at. */
  readonly scale: number;
  /** Which of the governor's steps that is, to begin with next time. */
  readonly step: number;
  /** The device draws at half speed to save its battery. */
  readonly saving: boolean;
  /** Called once if this device cannot draw at all, or cannot keep up even at the lowest resolution. */
  onHopeless(give: () => void): () => void;
  /** This device cannot draw. */
  giveUp(): void;
  /** Queue something that can hold up the whole screen while it is made, such as a shader. `make` answers how long it did, in ms. */
  build(make: () => Promise<number>): Build;
  dispose(): void;
};

/** One thing to be made. They are made one at a time, and ahead of time when nobody is touching the page and nothing on it moves. */
export type Build = {
  /** It is about to be seen, so it may not wait for things to stop moving. Where making one holds up the screen it still waits for a
   *  pause in the scrolling. Answers whether it has begun. */
  hurry(): boolean;
  cancel(): void;
};

/** How long after the last touch, key or scroll the drifting comes to rest, and how long it takes to stop and to start. */
const IDLE = 60000;
const STOPPING = 1600;
const STARTING = 500;
/** How close to the screen counts as on it. */
const NEAR = '80px';
/** How long nothing has been touched or moved before something is made, and the same for something about to be seen. */
const QUIET = 400;
const PAUSE = 250;
/** A hold-up that someone scrolling would notice. */
const HITCH = 50;
/** A letter reaches the screen behind every picture the graphics card has still to finish. So nothing is drawn until the next one would
 *  have come, and where the typing is slower the pictures are so far apart that the card is done with one before the next. */
const LETTER = 250;
const TYPING = 500;
const SPARE = 30;
const TOUCHES = ['pointermove', 'pointerdown', 'keydown', 'scroll', 'wheel', 'touchstart'] as const;

/** Keys that change what is written, and where they do. */
const TYPES = /^(.|Backspace)$/u;
const FIELDS = 'input, textarea, [contenteditable="true"]';

type Job = { make: () => Promise<number>; soon: boolean };
type Entry = { frame: Frame; follow: boolean; seen: boolean; awake: boolean; drifting: boolean };

export function createLoop(page: Window = window, step = 0): Loop {
  const entries = new Map<Entry, () => void>();
  const givers = new Set<() => void>();
  const governor = new Governor(step);
  let request = 0;
  let last = 0;
  let touched = page.performance.now();
  /** When somebody last touched the page, when something on it last moved, and when something was last made. */
  let stirred = -Infinity;
  let moved = -Infinity;
  let made = -Infinity;
  let typed = -Infinity;
  let pace = 1;
  let time = 0;
  const places = new Map<Element, Place>();
  const view = { width: page.innerWidth, height: page.innerHeight };

  let hopeless = false;
  const giveUp = () => {
    if (hopeless) return;
    hopeless = true;
    for (const give of [...givers]) give();
    givers.clear();
  };

  const due = (e: Entry) => e.seen && (e.awake || (e.drifting && pace > 0));
  const schedule = () => {
    if (request || page.document.hidden) return;
    for (const e of entries.keys())
      if (due(e)) {
        request = page.requestAnimationFrame(run);
        return;
      }
  };

  function run(now: number) {
    request = 0;
    const gap = last ? now - last : 0;
    const typing = now - typed < TYPING;
    if (typing && (now - typed < LETTER || gap < SPARE)) {
      last ||= now;
      return schedule();
    }
    const dt = last ? clamp(gap, 0, 64) : 1000 / 60;
    // Fewer pictures were asked for, so how long they took says nothing about the device.
    if (typing) governor.rest();
    else if (last) governor.frame(gap);
    last = now;
    const scroll = page.scrollY;
    const idle = now - touched > IDLE;
    pace = clamp(pace + (idle ? -dt / STOPPING : dt / STARTING));
    time += (dt * ease(pace)) / 1000;
    const at = (element: Element) => {
      let place = places.get(element);
      if (!place) {
        const { top, height } = element.getBoundingClientRect();
        place = { top: top + scroll, height };
        places.set(element, place);
      }
      return place;
    };
    const tick: Tick = { now, dt, time, idle, scroll, ...view, at };
    for (const e of [...entries.keys()]) {
      if (!due(e)) continue;
      const again = e.frame(tick);
      e.awake = again === true;
      if (e.awake) moved = now;
      e.drifting = again === 'drift';
    }
    if (governor.hopeless) giveUp();
    schedule();
    // The next frame, whenever it is wanted, follows a pause.
    if (!request) {
      last = 0;
      governor.rest();
    }
  }

  const jobs = new Set<Job>();
  let timer = 0;
  let busy = false;
  /** The longest anything made so far has held up the screen. Until the first one has been timed, expect the worst. */
  let slowest: number | null = null;
  const wait = ({ soon }: Job) => {
    if (soon && slowest !== null && slowest <= HITCH) return 0;
    if (busy || page.document.hidden) return PAUSE;
    const since = soon ? stirred + PAUSE : Math.max(stirred, moved, made) + QUIET;
    return Math.max(0, since - page.performance.now());
  };
  const start = async (job: Job) => {
    jobs.delete(job);
    busy = true;
    slowest = Math.max(slowest ?? 0, await job.make());
    busy = false;
    made = page.performance.now();
    plan();
  };
  function plan() {
    if (timer || !jobs.size) return;
    timer = page.setTimeout(
      () => {
        timer = 0;
        const next = [...jobs].sort((a, b) => +b.soon - +a.soon).find((job) => !wait(job));
        if (next) void start(next);
        else plan();
      },
      Math.max(16, Math.min(...[...jobs].map(wait))),
    );
  }

  const touch = (e: Event) => {
    touched = stirred = page.performance.now();
    if (e.type === 'keydown')
      typed = TYPES.test((e as KeyboardEvent).key) && (e.target as Element).matches?.(FIELDS) ? touched : -Infinity;
    if (pace < 1) {
      pace = Math.max(pace, 0.001);
      schedule();
    }
  };
  const follow = () => {
    for (const e of entries.keys()) if (e.follow) e.awake = true;
    schedule();
  };
  const laidOut = () => {
    view.width = page.innerWidth;
    view.height = page.innerHeight;
    places.clear();
    follow();
  };
  // Anything that changes the layout above an element changes the height of the page.
  const layout = new ResizeObserver(laidOut);
  layout.observe(page.document.body);
  const visibility = () => {
    if (page.document.hidden) {
      page.cancelAnimationFrame(request);
      request = 0;
      last = 0;
      governor.rest();
    } else schedule();
  };
  for (const name of TOUCHES) page.addEventListener(name, touch, { passive: true, capture: true });
  page.addEventListener('scroll', follow, { passive: true });
  page.addEventListener('resize', laidOut);
  page.document.addEventListener('visibilitychange', visibility);

  return {
    get scale() {
      return governor.scale;
    },
    get step() {
      return governor.at;
    },
    get saving() {
      return governor.saving;
    },
    run(element, frame, { follow = false } = {}) {
      const entry: Entry = { frame, follow, seen: false, awake: true, drifting: false };
      const observer = new IntersectionObserver(
        (list) => {
          const seen = list[list.length - 1].isIntersecting;
          // Whatever happened while it was away, draw it once on the way in.
          if (seen && !entry.seen) entry.awake = true;
          entry.seen = seen;
          schedule();
        },
        { rootMargin: NEAR },
      );
      observer.observe(element);
      const stop = () => {
        observer.disconnect();
        entries.delete(entry);
      };
      entries.set(entry, stop);
      return {
        wake() {
          entry.awake = true;
          schedule();
        },
        stop,
      };
    },
    giveUp,
    onHopeless(give) {
      if (hopeless) give();
      else givers.add(give);
      return () => givers.delete(give);
    },
    build(make) {
      const job: Job = { make, soon: false };
      jobs.add(job);
      plan();
      return {
        hurry() {
          job.soon = true;
          if (jobs.has(job) && !wait(job)) void start(job);
          return !jobs.has(job);
        },
        cancel: () => void jobs.delete(job),
      };
    },
    dispose() {
      page.cancelAnimationFrame(request);
      request = 0;
      for (const stop of [...entries.values()]) stop();
      givers.clear();
      jobs.clear();
      page.clearTimeout(timer);
      for (const name of TOUCHES) page.removeEventListener(name, touch, { capture: true });
      page.removeEventListener('scroll', follow);
      page.removeEventListener('resize', laidOut);
      layout.disconnect();
      places.clear();
      page.document.removeEventListener('visibilitychange', visibility);
    },
  };
}
