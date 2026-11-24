// The wall-clock scheduler. Every tick (30s) it compares the clock with each stream's last success,
// so it is driven by elapsed real time, not by timers that stop while a laptop sleeps. A stream that
// fell behind runs once, however many periods it missed; after a wake (a gap much longer than a
// tick) runs start after a short random delay so a fleet of machines does not stampede. Each
// (connector, stream) runs at most once at a time; failures back off (see context.ts) up to 1h.

import { systemClock, type Clock } from './clock.js';
import { realSleep, type Sleep } from './retry.js';

export interface ScheduledStream {
  connector: string;
  stream: string;
  everyMs: number;
  onWake?: boolean;
}

export interface SchedulerOptions {
  streams: ScheduledStream[];
  run(connector: string, stream: string): Promise<unknown>;
  lastRun(connector: string, stream: string): { lastSuccessAt: Date | null; nextRetryAt: Date | null };
  clock?: Clock;
  tickMs?: number;
  /** A gap between ticks longer than this means the machine slept. Default: 3 ticks. */
  wakeThresholdMs?: number;
  /** Delay before post-wake runs: a fixed ms, or a [min, max] range. Default [5000, 15000]. */
  wakeJitterMs?: number | [number, number];
  random?: () => number;
  sleep?: Sleep;
  /** Called after a tick that ran something, with what it ran. */
  afterRuns?(ran: ScheduledStream[]): Promise<void> | void;
  /** Called at the start of every tick with the time, to repair timestamps a backward clock left in the future. */
  reconcile?(now: Date): void;
  /** Aborting it stops ticking and cuts short wake delays. */
  signal?: AbortSignal;
  onError?(e: unknown): void;
}

export class Scheduler {
  readonly tickMs: number;
  private readonly opts: SchedulerOptions;
  private readonly clock: Clock;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly ticks = new Set<Promise<unknown>>();
  private lastTickAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.tickMs = opts.tickMs ?? 30_000;
  }

  isDue(s: ScheduledStream, now: Date): boolean {
    const { lastSuccessAt, nextRetryAt } = this.opts.lastRun(s.connector, s.stream);
    if (nextRetryAt && now < nextRetryAt) return false;
    return !lastSuccessAt || now.getTime() - lastSuccessAt.getTime() >= s.everyMs;
  }

  private retryBlocked(s: ScheduledStream, now: Date): boolean {
    const { nextRetryAt } = this.opts.lastRun(s.connector, s.stream);
    return !!nextRetryAt && now < nextRetryAt;
  }

  private wakeDelay(): number {
    const j = this.opts.wakeJitterMs ?? [5_000, 15_000];
    if (typeof j === 'number') return j;
    const r = (this.opts.random ?? Math.random)();
    return Math.round(j[0] + r * (j[1] - j[0]));
  }

  /** One pass: runs every due stream once, and resolves when those runs (and afterRuns) finish. */
  tick(): Promise<ScheduledStream[]> {
    const p = this.tickOnce();
    this.ticks.add(p);
    const done = () => this.ticks.delete(p);
    p.then(done, done);
    return p;
  }

  private async tickOnce(): Promise<ScheduledStream[]> {
    if (this.opts.signal?.aborted) return [];
    const now = this.clock.now();
    try {
      this.opts.reconcile?.(now);
    } catch (e) {
      this.opts.onError?.(e);
    }
    const t = now.getTime();
    const woke = this.lastTickAt !== null && t - this.lastTickAt > (this.opts.wakeThresholdMs ?? this.tickMs * 3);
    this.lastTickAt = t;
    const due = this.opts.streams.filter((s) => {
      if (this.inFlight.has(keyOf(s))) return false;
      return this.isDue(s, now) || (woke && !!s.onWake && !this.retryBlocked(s, now));
    });
    if (due.length === 0) return [];
    // Claim them now, so a tick that fires during the wake delay does not run them again.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    for (const s of due) this.inFlight.set(keyOf(s), gate);
    try {
      if (woke) {
        const ms = this.wakeDelay();
        if (ms > 0) await (this.opts.sleep ?? realSleep)(ms, this.opts.signal);
      }
    } catch {
      // Shut down during the wake delay: run nothing.
      for (const s of due) if (this.inFlight.get(keyOf(s)) === gate) this.inFlight.delete(keyOf(s));
      release();
      return [];
    } finally {
      release();
    }
    if (this.opts.signal?.aborted) {
      for (const s of due) if (this.inFlight.get(keyOf(s)) === gate) this.inFlight.delete(keyOf(s));
      return [];
    }
    await Promise.all(due.map((s) => this.launch(s)));
    try {
      await this.opts.afterRuns?.(due);
    } catch (e) {
      this.opts.onError?.(e);
    }
    return due;
  }

  private launch(s: ScheduledStream): Promise<unknown> {
    const k = keyOf(s);
    const p = this.opts
      .run(s.connector, s.stream)
      .catch((e) => this.opts.onError?.(e))
      .finally(() => {
        if (this.inFlight.get(k) === p) this.inFlight.delete(k);
      });
    this.inFlight.set(k, p);
    return p;
  }

  running(): string[] {
    return [...this.inFlight.keys()];
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = () => {
      if (this.stopped) return;
      void this.tick().catch((e) => this.opts.onError?.(e));
      this.timer = setTimeout(loop, this.tickMs);
    };
    loop();
  }

  /** Stops ticking and waits for every tick already started — its runs and its afterRuns. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.ticks, ...this.inFlight.values()]);
  }
}

const keyOf = (s: { connector: string; stream: string }) => `${s.connector}/${s.stream}`;
