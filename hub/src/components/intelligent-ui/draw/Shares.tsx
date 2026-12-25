import { useMemo, useState } from 'react';
import { usePlain, useSeries } from './hooks';

/** So many dots shared out by size. Largest remainders first, so they are always all there. */
export function shareOut(values: number[], among: number): number[] {
  // Measured against the largest first, so the sum of huge numbers does not run out of room.
  const most = Math.max(...values);
  if (!(most > 0)) return values.map(() => 0);
  const parts = values.map((v) => v / most);
  const sum = parts.reduce((a, b) => a + b, 0);
  const exact = parts.map((v) => (v / sum) * among);
  const whole = exact.map(Math.floor);
  exact
    .map((v, i) => ({ i, left: v - whole[i] }))
    .sort((a, b) => b.left - a.left)
    .slice(0, among - whole.reduce((a, b) => a + b, 0))
    .forEach(({ i }) => whole[i]++);
  return whole;
}

/** The parts of a whole, out of a hundred dots, with what each is beside them. */
export function Shares({ parts }: { parts: { key: string; name: string; value: number; says: string; rest?: boolean }[] }) {
  const named = parts.filter((p) => !p.rest).length;
  const series = useSeries(Math.max(1, named));
  const plain = usePlain();
  const [on, setOn] = useState<number | null>(null);
  const whole = useMemo(() => shareOut(parts.map((p) => Math.max(0, p.value)), 100), [parts]);
  const colour = (i: number) => (parts[i].rest ? 'var(--grey)' : series[i]);
  const cells = whole.flatMap((count, i) => Array.from({ length: count }, () => i));
  return (
    <div className="ui-shares" onPointerLeave={() => setOn(null)}>
      <div className="ui-shares-dots" data-plain={plain || undefined} aria-hidden>
        {cells.map((part, i) => (
          <i key={i} data-dim={(on !== null && on !== part) || undefined} style={{ background: colour(part) }} onPointerEnter={() => setOn(part)} />
        ))}
      </div>
      <ul>
        {parts.map((p, i) => (
          <li key={p.key} data-chart-share data-dim={(on !== null && on !== i) || undefined} onPointerEnter={() => setOn(i)}>
            <i aria-hidden style={{ background: colour(i) }} />
            <span>{p.name}</span>
            <small>{p.says}</small>
            <b>{p.value > 0 && (whole[i] ? `${whole[i]}%` : 'Under 1%')}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
