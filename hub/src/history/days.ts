import { eachDayOfInterval, endOfMonth, format, parseISO, startOfMonth, subDays } from 'date-fns';
import type { TodayMoment } from '../../shared/api';

export const dateKey = (day: Date) => format(day, 'yyyy-MM-dd');

/** The core accepts the last 400 calendar days in the viewer's time zone. */
export function monthDays(month: string, today: string) {
  const day = parseISO(month + '-01');
  return eachDayOfInterval({
    start: Math.max(+startOfMonth(day), +subDays(parseISO(today), 399)),
    end: Math.min(+endOfMonth(day), +parseISO(today)),
  })
    .map(dateKey)
    .reverse();
}

export type Who = 'Everyone' | 'People' | 'AIs';
export const byAI = (actor: TodayMoment['actor']) => !!actor.app || actor.kind === 'agent';
export function visibleToFilter({ actor }: TodayMoment, who: Who) {
  if (who === 'Everyone') return true;
  return who === 'AIs' ? byAI(actor) : actor.kind === 'member' && !actor.app;
}

export function count(counts: number[]) {
  return counts.reduce((sum, n) => sum + n, 0);
}

/** Stagger columns by half a cell. Each ends on a whole dot, even for a single event. */
export function ridge(counts: number[], max: number, width: number, depth: number) {
  const n = counts.length;
  const profile = new Float32Array(n + 1);
  for (let i = 0; i < n; i++) {
    if (!counts[i]) continue;
    for (let k = Math.max(0, i - 10); k <= Math.min(n, i + 10); k++) {
      profile[k] += counts[i] * Math.exp(-((k - i - 0.5) ** 2) / 14);
    }
  }
  const cell = width < 360 ? 4 : 6;
  const half = cell / 2;
  const amount = count(counts);
  // Compress outliers so a bulk import leaves smaller days readable. Plain bars stay linear.
  const peak = amount ? Math.max(cell * 2, (width < 360 ? 76 : 136) * depth * (Math.log1p(amount) / Math.log1p(max))) : 0;
  const height = Math.ceil(peak) + cell;
  const scale = peak / (Math.max(...profile) || 1);
  let ground = 'M0 ' + height;
  const columns = ['', '', ''];
  for (let x = half, i = 0; x <= width - half; x += half, i++) {
    const offset = (i % 2) * half;
    const at = (n * x) / width;
    const k = Math.floor(at);
    const rise = ((1 - (at - k)) * profile[k] + (at - k) * (profile[k + 1] ?? 0)) * scale;
    if (rise < offset) continue;
    const top = Math.round((rise - offset) / cell);
    const bottom = height - half - offset;
    ground += `L${x} ${bottom - top * cell - cell}`;
    // A round zero-length dash paints one dot. End just beyond its centre.
    const tip = bottom - top * cell;
    columns[0] += `M${x} ${tip}v0.1`;
    if (top) columns[1] += `M${x} ${tip + cell}v${Math.min(1, top - 1) * cell + 0.1}`;
    if (top >= 3) columns[2] += `M${x} ${tip + 3 * cell}v${(top - 3) * cell + 0.1}`;
  }
  return { height, cell, columns, ground: ground + `L${width} ${height}Z` };
}

export function targetOf(base: string, { target, projectId }: TodayMoment) {
  const project = projectId ? '/p/' + projectId : '';
  if (target.type === 'issue' && project) return base + project + '/issues/' + target.id;
  if (target.type === 'doc') return base + project + '/docs/' + target.id;
  if (target.type === 'run') return base + '/agents?run=' + target.id;
  if (target.type === 'handoff') return base + '/inbox';
}
