import { useMemo } from 'react';
import { dots } from './dots';
import { pointAt, useSteps, useWidth, type Pick } from './hooks';
import { Goal, Marks, Tag } from './parts';

/** Every reading a dot, and the way they are going as a line through them. For numbers that are never near nothing, such as a weight. */
export function Trend({
  values,
  known,
  height = 170,
  target,
  marks,
  ...pick
}: Pick & {
  values: number[];
  /** Which of them were entered. The others lie between their neighbours and have no dot. */
  known: boolean[];
  height?: number;
  target?: { value: number; label: string };
  marks?: { at: number; label: string }[];
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = values.length;
  const low = Math.min(...values, target?.value ?? Infinity);
  const high = Math.max(...values, target?.value ?? -Infinity);
  const pad = (high - low) * 0.18 || 1;
  const y = (v: number) => height - ((v - low + pad) / (high - low + 2 * pad)) * height;
  const x = (i: number) => (i / Math.max(1, n - 1)) * width;
  const thread = useMemo(() => {
    const reach = Math.max(2, Math.round(n / 9));
    return values.map((_, i) => {
      const near = values.slice(Math.max(0, i - reach), i + reach + 1);
      return near.reduce((a, b) => a + b, 0) / near.length;
    });
  }, [values, n]);
  const { shown, props } = useSteps(pick, n, pointAt(n, width));
  return (
    <div className="ui-chart" ref={ref}>
      <div className="ui-plot" style={{ height }} {...props}>
        <svg width={width} height={height} aria-hidden>
          <path className="floor" d={`M0 ${height - 0.5}H${width}`} />
          <path className="ink-soft" d={dots(values.flatMap((v, i) => (known[i] ? [[x(i), y(v), 2.6] as const] : [])))} />
          <path className="thread" d={thread.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('')} />
          {target && <path className="thread-target" d={`M0 ${y(target.value)}H${width}`} />}
          {shown !== null && <circle className="thread-dot" cx={x(shown)} cy={y(values[shown])} r={5} />}
        </svg>
        {target && <Goal top={y(target.value)} label={target.label} />}
        {shown !== null && width > 0 && (
          <Tag at={x(shown)} width={width}>
            {pick.say(shown)}
          </Tag>
        )}
      </div>
      {marks && <Marks marks={marks} place={x} count={n} />}
    </div>
  );
}
