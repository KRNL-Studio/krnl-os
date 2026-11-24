import { useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveChart, type ChartData, type ChartPoint } from '../resolve';
import type { ChartBlock as ChartBlockSpec } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { barWidth, donutShares, drawable } from './chartMath';
import { RepairBindingCard } from './RepairBindingCard';

/**
 * Series colours in a fixed order, never cycled. --chart-1 is the KRNL orange, kept last: orange means
 * "your move", so a lone series is blue. "Other" is always neutral.
 */
const SERIES = ['var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-1)'];
const OTHER = 'var(--ink-400)';
const colourFor = (p: ChartPoint, i: number) => (p.key === '__other' ? OTHER : SERIES[i % SERIES.length]);

/** Horizontal bars: label, bar, value. Reads well at phone width and needs no axis. A negative bar is neutral. */
function Bars({ data }: { data: ChartData }) {
  const max = data.series.reduce((m, p) => Math.max(m, Math.abs(drawable(p.value))), 0);
  return (
    <ul className="flex flex-col gap-1.5" aria-hidden>
      {data.series.map((p) => (
        <li key={p.key} className="group grid grid-cols-[minmax(0,7rem)_1fr_auto] items-center gap-2" title={`${p.label}: ${p.formatted}`}>
          <span className="truncate text-xs text-muted-foreground">{p.label}</span>
          <span className="h-3 min-w-0 rounded-r-xs bg-ink-50">
            <span
              data-negative={p.value < 0 || undefined}
              className="block h-full rounded-r-xs transition-opacity group-hover:opacity-80"
              style={{ width: `${barWidth(p.value, max)}%`, background: p.key === '__other' || p.value < 0 ? OTHER : SERIES[0] }}
            />
          </span>
          <span className="font-mono text-xs text-foreground tabular-nums">{p.formatted}</span>
        </li>
      ))}
    </ul>
  );
}

/** One line over the groups (months, usually) with a hover readout. One axis, no dual scales. */
function Line({ data }: { data: ChartData }) {
  const [hover, setHover] = useState<number | null>(null);
  const values = data.series.map((p) => drawable(p.value));
  // The scale always holds 0, so a series below zero draws below the baseline instead of off the chart.
  const hi = values.reduce((m, v) => Math.max(m, v), 0);
  const lo = values.reduce((m, v) => Math.min(m, v), 0);
  const span = hi - lo || 1;
  const n = data.series.length;
  const x = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
  const y = (v: number) => 100 - ((drawable(v) - lo) / span) * 92 - 4;
  const shown = hover ?? n - 1;
  const d = data.series.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.value)}`).join(' ');
  return (
    <div className="flex flex-col gap-2" aria-hidden>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{data.series[shown]?.label}</span>
        <span className="font-mono text-foreground tabular-nums">{data.series[shown]?.formatted}</span>
      </div>
      <div className="relative h-32" onMouseLeave={() => setHover(null)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
          <line x1="0" x2="100" y1={y(0)} y2={y(0)} style={{ stroke: 'var(--border)' }} strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <path d={d} fill="none" style={{ stroke: SERIES[0] }} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {data.series.map((p, i) => (
          <button
            key={p.key}
            type="button"
            tabIndex={-1}
            aria-label={`${p.label}: ${p.formatted}`}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            className="absolute top-0 flex h-full -translate-x-1/2 justify-center"
            style={{ left: `${x(i)}%`, width: `${Math.max(8, 100 / Math.max(n, 1))}%` }}
          >
            <span
              className={cn('absolute size-2 -translate-y-1/2 rounded-full ring-2 ring-card transition-opacity', i === shown ? 'opacity-100' : 'opacity-0')}
              style={{ top: `${y(p.value)}%`, background: SERIES[0] }}
            />
          </button>
        ))}
      </div>
      <div className="flex justify-between gap-1 font-mono text-2xs text-muted-foreground">
        <span>{data.series[0]?.label}</span>
        {n > 1 && <span>{data.series[n - 1]?.label}</span>}
      </div>
    </div>
  );
}

/** Shares of a whole, with a legend that carries every name and value. */
function Donut({ data }: { data: ChartData }) {
  const { total, shares } = donutShares(data.series);
  const r = 15.9155; // circumference of 100
  let offset = 0;
  const gap = data.series.length > 1 ? 0.8 : 0;
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center" aria-hidden>
      <svg viewBox="0 0 42 42" className="size-32 shrink-0 -rotate-90">
        <circle cx="21" cy="21" r={r} fill="none" style={{ stroke: 'var(--ink-50)' }} strokeWidth="6" />
        {total > 0 &&
          data.series.map((p, i) => {
            const share = shares[i];
            const seg = (
              <circle
                key={p.key}
                cx="21"
                cy="21"
                r={r}
                fill="none"
                style={{ stroke: colourFor(p, i) }}
                strokeWidth="6"
                strokeDasharray={`${Math.max(0, share - gap)} ${100 - Math.max(0, share - gap)}`}
                strokeDashoffset={-offset}
              >
                <title>{`${p.label}: ${p.formatted}`}</title>
              </circle>
            );
            offset += share;
            return seg;
          })}
      </svg>
      <ul className="flex w-full min-w-0 flex-col gap-1">
        {data.series.map((p, i) => (
          <li key={p.key} className="flex items-center gap-2 text-xs">
            <span className="size-2 shrink-0 rounded-full" style={{ background: colourFor(p, i) }} />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{p.label}</span>
            <span className="font-mono text-foreground tabular-nums">{p.formatted}</span>
            <span data-share className="w-10 text-right font-mono text-muted-foreground tabular-nums">
              {total > 0 && p.value > 0 ? `${Math.round(shares[i])}%` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A bar, line or donut chart of one value grouped by a property. A screen reader gets the same as a table. */
export function ChartBlock({ block }: { block: ChartBlockSpec }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveChart(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  const empty = data.series.length === 0 || data.series.every((p) => drawable(p.value) === 0);
  return (
    <BlockFrame blockId={block.id} kind="chart_block" title={data.title ?? `${data.valueName} by ${data.groupName.toLowerCase()}`} meta={data.formattedTotal}>
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
      {empty ? (
        <EmptyLine>Nothing to chart yet.</EmptyLine>
      ) : data.chartType === 'line' ? (
        <Line data={data} />
      ) : data.chartType === 'donut' ? (
        <Donut data={data} />
      ) : (
        <Bars data={data} />
      )}
      <table className="sr-only">
        <caption>{data.title ?? `${data.valueName} by ${data.groupName}`}</caption>
        <thead>
          <tr>
            <th scope="col">{data.groupName}</th>
            <th scope="col">{data.valueName}</th>
          </tr>
        </thead>
        <tbody>
          {data.series.map((p) => (
            <tr key={p.key}>
              <td>{p.label}</td>
              <td>{p.formatted}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </BlockFrame>
  );
}
