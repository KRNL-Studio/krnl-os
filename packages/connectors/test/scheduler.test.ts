// Acceptance 2: after a sleep (a clock jump), each overdue stream runs once — coalesced, not once
// per missed period — and each renewal alert that came due while asleep fires once.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler, type ScheduledStream } from '../src/runtime/scheduler.js';
import { dayOfCell } from '../src/runtime/dates.js';
import { alertKeysIn, messageFor, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, item, ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = '2026-11-10T03:30:00Z'; // 2026-11-10 09:00 IST
const connectors = {
  github: { config: { owner: 'acme', ownerType: 'user', usdToInrRate: 85 } },
  'burn-alerts': { config: { timeZone: 'Asia/Kolkata' } },
};

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;

beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_scheduler_test_token_000000' });
});

afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

const renewalKeys = (k: MockKrnl) => alertKeysIn(k.messages, k.rows('subscriptions').map((r) => `renewal:${r.id}:${dayOfCell(r.values['Renews on'])}`));

describe('wall-clock catch-up', () => {
  it('runs each overdue stream once after a 3-day jump, and fires each renewal that came due once', async () => {
    const subs = {
      soon: krnl.seed('subscriptions', { Name: 'Slack', 'Renews on': '2026-11-11', Status: 'Active' }), // in window at T0
      a: krnl.seed('subscriptions', { Name: 'Notion', 'Renews on': '2026-11-14', Status: 'Active' }), // enters while asleep
      b: krnl.seed('subscriptions', { Name: 'Linear', 'Renews on': '2026-11-15', Status: 'Active' }),
      c: krnl.seed('subscriptions', { Name: 'Figma', 'Renews on': '2026-11-16', Status: 'Active' }),
      later: krnl.seed('subscriptions', { Name: 'Zoom', 'Renews on': '2026-11-17', Status: 'Active' }),
      gone: krnl.seed('subscriptions', { Name: 'Old', 'Renews on': '2026-11-14', Status: 'Cancelled' }),
    };
    const gh = fakeGithub({ '2026-11': [item('2026-11-05', 'actions', 1)] });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    const runs = vi.spyOn(sidecar.runner, 'runStream');
    const count = (c: string) => runs.mock.calls.filter(([lc]) => lc.connector.id === c).length;

    await sidecar.scheduler.tick();
    expect(count('github')).toBe(1);
    expect(count('burn-alerts')).toBe(1);
    expect(renewalKeys(krnl)).toEqual([`renewal:${subs.soon.id}:2026-11-11`]);

    // Ticking on through the morning runs nothing: nothing is due yet.
    for (let i = 0; i < 10; i++) {
      clock.advance(30_000);
      await sidecar.scheduler.tick();
    }
    expect(runs).toHaveBeenCalledTimes(2);

    // The laptop sleeps for 3 days. 12 GitHub periods and 3 daily runs were missed.
    clock.advance(3 * DAY);
    await sidecar.scheduler.tick();
    expect(count('github')).toBe(2);
    expect(count('burn-alerts')).toBe(2);
    expect(renewalKeys(krnl)).toEqual(
      [`renewal:${subs.soon.id}:2026-11-11`, `renewal:${subs.a.id}:2026-11-14`, `renewal:${subs.b.id}:2026-11-15`, `renewal:${subs.c.id}:2026-11-16`].sort(),
    );

    // Ticks right after the wake, and through the day, do not rerun or refire anything.
    for (let i = 0; i < 20; i++) {
      clock.advance(30_000);
      await sidecar.scheduler.tick();
    }
    expect(count('github')).toBe(2);
    expect(count('burn-alerts')).toBe(2);
    const messagesAfterWake = krnl.messages.length;

    // The next day: one more daily run; only the newly due renewal is new.
    clock.advance(DAY);
    await sidecar.scheduler.tick();
    expect(count('burn-alerts')).toBe(3);
    expect(renewalKeys(krnl)).toContain(`renewal:${subs.later.id}:2026-11-17`);
    expect(renewalKeys(krnl).some((k) => k.startsWith(`renewal:${subs.gone.id}`))).toBe(false);
    expect(krnl.messages.length).toBe(messagesAfterWake + 1);
    expect(new Set(krnl.messages.map((m) => m.key)).size).toBe(krnl.messages.length);
    await sidecar.close();
  });

  it('tells about a renewal that came and went while the machine slept, once', async () => {
    const sub = krnl.seed('subscriptions', { Name: 'Notion', 'Renews on': '2026-11-15', Status: 'Active' });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { 'burn-alerts': connectors['burn-alerts'] } });
    await sidecar.scheduler.tick();
    expect(renewalKeys(krnl)).toEqual([]);
    clock.advance(7 * DAY); // wakes on the 17th: the 15th has passed
    await sidecar.scheduler.tick();
    await sidecar.scheduler.tick();
    clock.advance(DAY);
    await sidecar.scheduler.tick();
    expect(renewalKeys(krnl)).toEqual([`renewal:${sub.id}:2026-11-15`]);
    expect(messageFor(krnl.messages, `renewal:${sub.id}:2026-11-15`)!.text).toContain('renewed 2 days ago');
    await sidecar.close();
  });
});

describe('Scheduler', () => {
  const stream = (s: Partial<ScheduledStream> = {}): ScheduledStream => ({ connector: 'c', stream: 's', everyMs: HOUR, ...s });

  function harness(opts: { streams?: ScheduledStream[]; run?: (c: string, s: string) => Promise<unknown>; jitter?: number | [number, number] } = {}) {
    const clock = new ManualClock(T0);
    const last = new Map<string, { lastSuccessAt: Date | null; nextRetryAt: Date | null }>();
    const sleeps: number[] = [];
    const ran: string[] = [];
    const scheduler = new Scheduler({
      streams: opts.streams ?? [stream()],
      clock,
      wakeJitterMs: opts.jitter ?? 0,
      random: () => 0.5,
      sleep: async (ms) => void sleeps.push(ms),
      lastRun: (c, s) => last.get(`${c}/${s}`) ?? { lastSuccessAt: null, nextRetryAt: null },
      run:
        opts.run ??
        (async (c, s) => {
          ran.push(`${c}/${s}`);
          last.set(`${c}/${s}`, { lastSuccessAt: clock.now(), nextRetryAt: null });
        }),
    });
    return { clock, last, sleeps, ran, scheduler };
  }

  it('runs a stream once per period of wall-clock time', async () => {
    const h = harness();
    await h.scheduler.tick();
    h.clock.advance(HOUR - 1);
    await h.scheduler.tick();
    h.clock.advance(1);
    await h.scheduler.tick();
    expect(h.ran).toEqual(['c/s', 'c/s']);
  });

  it('runs each (connector, stream) at most once at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const h = harness({ run: async () => void (started++, await gate) });
    const first = h.scheduler.tick();
    await Promise.resolve();
    h.clock.advance(2 * HOUR);
    await h.scheduler.tick();
    await h.scheduler.tick();
    expect(started).toBe(1);
    expect(h.scheduler.running()).toEqual(['c/s']);
    release();
    await first;
    expect(h.scheduler.running()).toEqual([]);
  });

  it('waits a random 5–15s after a wake before running, and runs onWake streams even when not due', async () => {
    const h = harness({ streams: [stream({ connector: 'a', everyMs: DAY, onWake: true }), stream({ connector: 'b', everyMs: DAY })], jitter: [5_000, 15_000] });
    await h.scheduler.tick();
    expect(h.sleeps).toEqual([]);
    h.clock.advance(2 * HOUR); // asleep for 2 hours: neither is due by its period
    await h.scheduler.tick();
    expect(h.sleeps).toEqual([10_000]);
    expect(h.ran).toEqual(['a/s', 'b/s', 'a/s']);
  });

  it('respects the retry time after a failure', async () => {
    const h = harness();
    h.last.set('c/s', { lastSuccessAt: null, nextRetryAt: new Date(Date.parse(T0) + 10 * 60_000) });
    await h.scheduler.tick();
    expect(h.ran).toEqual([]);
    h.clock.advance(10 * 60_000);
    await h.scheduler.tick();
    expect(h.ran).toEqual(['c/s']);
  });
});

describe('failure backoff', () => {
  it('backs off exponentially with jitter, capped at an hour, and raises a health alert after 3 failures', async () => {
    const gh = fakeGithub();
    gh.override = () => new Response('down', { status: 503 });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { github: connectors.github }, egressFetch: gh.fetch });
    const delays: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await sidecar.runStream('github', 'billing');
      expect(r.ok).toBe(false);
      const run = sidecar.state.getRun('github', 'billing');
      delays.push(run.nextRetryAt!.getTime() - clock.now().getTime());
      clock.set(run.nextRetryAt!);
    }
    // random() = 0.5 → 75% of min(cap, 30s · 2^n).
    expect(delays.slice(0, 4)).toEqual([22_500, 45_000, 90_000, 180_000]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(HOUR);
    expect(delays.at(-1)).toBe(0.75 * HOUR);
    const health = krnl.messages.filter((m) => m.text.includes('Connector github is failing'));
    expect(health).toHaveLength(1);
    expect(sidecar.state.getRun('github', 'billing').consecutiveFailures).toBe(10);
    await sidecar.close();
  });
});
