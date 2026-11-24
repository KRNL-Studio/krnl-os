import type { ChartPoint } from '../resolve';

/** A value safe to draw: finite, else 0. */
export const drawable = (v: number) => (Number.isFinite(v) ? v : 0);

/** The width of a bar, as a percentage of the largest magnitude: 0 stays 0, anything else shows at least 1%. */
export function barWidth(value: number, maxMagnitude: number): number {
  const v = Math.abs(drawable(value));
  if (v === 0 || maxMagnitude <= 0) return 0;
  return Math.min(100, Math.max(1, (v / maxMagnitude) * 100));
}

/** Each group's share of the donut, 0 to 100. Only positive values take part; rescaled so large values (e.g. 1e308) never overflow. */
export function donutShares(series: ChartPoint[]): { total: number; shares: number[] } {
  const positives = series.map((p) => Math.max(0, drawable(p.value)));
  const maxPos = positives.reduce((m, v) => (v > m ? v : m), 0);
  if (maxPos === 0) return { total: 0, shares: series.map(() => 0) };
  const scaled = positives.map((v) => v / maxPos);
  const scaledTotal = scaled.reduce((s, v) => s + v, 0);
  const rawTotal = positives.reduce((s, v) => s + v, 0);
  return {
    total: Number.isFinite(rawTotal) ? rawTotal : maxPos,
    shares: scaled.map((s) => (scaledTotal > 0 ? (s / scaledTotal) * 100 : 0)),
  };
}
