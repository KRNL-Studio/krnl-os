import { useMemo } from 'react';
import { dots, type Dot } from './dots';
import { useGlide, usePlain, useSteps, useWidth, type Pick } from './hooks';
import { Tag } from './parts';

const GUTTER = 34;
const HEAD = 20;
const NAMES = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];

/** A dot for each day, a week to a column, as large as the day was. */
export function Weeks({
  values,
  first,
  months,
  ...pick
}: Pick & {
  /** From 0 to 1 for each day, oldest first. 0 is a day with nothing in it. */
  values: number[];
  /** The weekday the first of them falls on, Monday being 0. */
  first: number;
  months: { at: number; label: string }[];
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const plain = usePlain();
  const glide = useGlide(values);
  const n = values.length;
  // On a phone the oldest weeks are left out before the dots are too small to tell apart.
  const all = Math.ceil((n + first) / 7);
  const weeks = width ? Math.min(all, Math.max(1, Math.floor((width - GUTTER) / 11))) : all;
  const cell = Math.min(27, Math.max(11, (width - GUTTER) / weeks));
  const skip = all - weeks;
  const spot = (i: number): [number, number] => [GUTTER + (Math.floor((i + first) / 7) - skip + 0.5) * cell, (((i + first) % 7) + 0.5) * cell + HEAD];
  const { shown, props } = useSteps(
    pick,
    n,
    (x, y) => {
      const row = Math.floor((y - HEAD) / cell);
      const i = (Math.floor((x - GUTTER) / cell) + skip) * 7 + row - first;
      return row >= 0 && row < 7 && x >= GUTTER && i >= 0 && i < n ? i : null;
    },
    7,
  );
  const drawn = useMemo(() => {
    const [own, faint]: Dot[][] = [[], []];
    if (width)
      glide.forEach((v, i) => {
        const column = Math.floor((i + first) / 7) - skip;
        if (column < 0) return;
        const [x, y] = [GUTTER + (column + 0.5) * cell, (((i + first) % 7) + 0.5) * cell + HEAD];
        if (v < 0.03) faint.push([x, y, 1.6]);
        else own.push([x, y, (cell / 2 - 1.2) * Math.sqrt(Math.min(1, v))]);
      });
    return [own, faint];
  }, [width, glide, first, skip, cell]);
  const ring = pick.at === undefined ? null : spot(pick.at);
  const height = cell * 7 + HEAD + 4;
  return (
    <div className="ui-chart ui-plot" ref={ref} style={{ height }} {...props}>
      <svg width={width} height={height} aria-hidden>
        {months.map((m, i) => {
          const x = spot(m.at)[0] - cell / 2 + 2;
          const next = months[i + 1];
          return x < GUTTER || (next && spot(next.at)[0] - cell / 2 - x < 26) ? null : (
            <text key={m.at} className="ui-mark" x={x} y={11}>
              {m.label}
            </text>
          );
        })}
        {NAMES.map((d, row) => (
          <text key={row} className="ui-mark" x={0} y={HEAD + (row + 0.5) * cell + 4}>
            {d}
          </text>
        ))}
        {plain ? drawn[0].map(([x, y, r], i) => <rect key={i} className="ink-own" x={x - r} y={y - r} width={2 * r} height={2 * r} rx={2} />) : <path className="ink-own" d={dots(drawn[0])} />}
        <path className="ink-quiet" d={dots(drawn[1])} />
        {ring && width > 0 && <circle className="ring" cx={ring[0]} cy={ring[1]} r={cell / 2 + 1} />}
      </svg>
      {shown !== null && width > 0 && (
        <Tag at={spot(shown)[0]} width={width} line={false} top={spot(shown)[1] - cell / 2 - 38}>
          {pick.say(shown)}
        </Tag>
      )}
    </div>
  );
}
