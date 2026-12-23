import type { Duration } from '../sdk.js';

const UNIT: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A Duration in milliseconds. Numbers are already milliseconds. */
export function durationMs(d: Duration): number {
  if (typeof d === 'number') {
    if (!Number.isFinite(d) || d <= 0) throw new Error(`Invalid duration: ${d}`);
    return d;
  }
  const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(d);
  if (!m) throw new Error(`Invalid duration: ${d}`);
  const ms = Number(m[1]) * UNIT[m[2]!]!;
  if (ms <= 0) throw new Error(`Invalid duration: ${d}`);
  return ms;
}
