import { useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveChart, type ChartData, type ChartPoint } from '../resolve';
import type { ChartBlock as ChartBlockSpec } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { barWidth, donutShares, drawable } from './chartMath';
import { RepairBindingCard } from './RepairBindingCard';

// The first series uses the project's contrast-checked accent.
const SERIES = ['var(--ring)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-2)'];
const OTHER = 'var(--ink-400)';
const colourFor = (p: ChartPoint, i: number) => (p.key === '__other' ? OTHER : SERIES[i % SERIES.length]);

/**
 * Horizontal bars: label, bar, value. Reads well at phone width and needs no axis. A negative bar is neutral.
 * Every row takes its columns from the list, so a long figure shortens all the bars alike and their lengths compare.
 */
function Bars({ data }: { data: ChartData }) {
  const max = data.series.reduce((m, p) => Math.max(m, Math.abs(drawable(p.value))), 0);
  return (
    <ul className="grid items-center gap-x-2 gap-y-1.5" style={{ gridTemplateColumns: 'fit-content(7rem) minmax(0, 1fr) auto' }} aria-hidden>
      {data.series.map((p) => (
        <li key={p.key} className="group contents" title={`${p.label}: ${p.formatted}`}>
          <span className="truncate text-xs text-muted-foreground">{p.label}</span>
          <span data-chart-bar className="h-4 min-w-0 rounded-r-xs bg-ink-50">
            <span
              data-negative={p.value < 0 || undefined}
              className="block h-full rounded-r-xs [[data-art=quiet]_&]:[mask-image:radial-gradient(circle,currentColor_2px,transparent_2.5px)] [[data-art=quiet]_&]:[mask-size:5px_5px] transition-opacity group-hover:opacity-80"
              style={{ width: `${barWidth(p.value, max)}%`, background: p.key === '__other' || p.value < 0 ? OTHER : SERIES[0] }}
            />
          </span>
          <span className="text-right font-mono text-xs text-foreground tabular-nums">{p.formatted}</span>
        </li>
      ))}
    </ul>
  );
}

/** One line over the groups (dates, usually) with a hover readout. One axis, no dual scales. */
function Line({ data }: { data: ChartData }) {
  const [hover, setHover] = useState<number | null>(null);
  const { low, high, lowText, highText } = data.scale;
  const n = data.series.length;
  // Dates stand where they fall in time, so a week with no entry shows as a week.
  const first = data.series[0]?.at;
  const last = data.series[n - 1]?.at;
  const x = (i: number) => {
    const at = data.series[i].at;
    if (n === 1) return 50;
    if (at === undefined || first === undefined || last === undefined || last === first) return (i / (n - 1)) * 100;
    return ((at - first) / (last - first)) * 100;
  };
  // Every value the same is one level line, in the middle.
  const y = (v: number) => (high === low ? 50 : 100 - ((drawable(v) - low) / (high - low)) * 92 - 4);
  const rules = high === low ? [high] : low < 0 && high > 0 ? [high, 0, low] : [high, low];
  const shown = hover ?? n - 1;
  const d = data.series.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.value)}`).join(' ');
  return (
    <div className="flex flex-1 flex-col gap-2" aria-hidden>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{data.series[shown]?.label}</span>
        <span className="font-mono text-foreground tabular-nums">{data.series[shown]?.formatted}</span>
      </div>
      {/* Beside a taller card the line takes the height there is. */}
      <div className="relative min-h-28 flex-1" onMouseLeave={() => setHover(null)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
          {rules.map((v) => (
            <line key={v} x1="0" x2="100" y1={y(v)} y2={y(v)} style={{ stroke: 'var(--border)' }} strokeWidth="1" vectorEffect="non-scaling-stroke" />
          ))}
          <path d={d} fill="none" style={{ stroke: SERIES[0] }} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {data.series.map((p, i) => (
          <div
            key={p.key}
            data-chart-point
            onMouseEnter={() => setHover(i)}
            className="absolute top-0 flex h-full -translate-x-1/2 justify-center"
            style={{ left: `${x(i)}%`, width: `${100 / Math.max(n, 1)}%` }}
          >
            <span
              className={cn('absolute size-2 -translate-y-1/2 rounded-full ring-2 ring-card transition-opacity', i === shown ? 'opacity-100' : 'opacity-0')}
              style={{ top: `${y(p.value)}%`, background: SERIES[0] }}
            />
          </div>
        ))}
      </div>
      <div className="flex justify-between gap-1 font-mono text-2xs text-muted-foreground">
        <span>{data.series[0]?.label}</span>
        {/* A scale that does not start at 0 says so: its two ends, between the dates. */}
        {high !== low && (
          <span data-chart-scale>
            {lowText} to {highText}
          </span>
        )}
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
    <BlockFrame
      blockId={block.id}
      kind="chart_block"
      title={data.title ?? `${data.valueName} by ${data.groupName.toLowerCase()}`}
      meta={
        <>
          {data.totalWord} <span className="font-mono">{data.formattedTotal}</span>
        </>
      }
    >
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
