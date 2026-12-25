import { useEffect, useRef, useSyncExternalStore } from 'react';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { paint, shapeOf } from '@/today/paintDay';
import { groundOf } from '../values';
import { clamp } from './dots';
import { pointAt, slotAt, useGlide, useOwn, usePlain, useSteps, useWidth, type Pick } from './hooks';
import { Goal, Marks, Tag } from './parts';

/** How high a number stands at each place along a hill, between the ones there are. */
function reader(values: readonly number[], high: (v: number) => number, centred: boolean) {
  const n = values.length;
  return (along: number) => {
    const x = clamp(centred ? along * n - 0.5 : along * (n - 1), 0, n - 1);
    const i = Math.floor(x);
    const t = x - i;
    const k = centred ? t * t * (3 - 2 * t) : t;
    return high(values[i] + ((values[i + 1] ?? values[i]) - values[i]) * k);
  };
}

type Hill = { values: readonly number[]; width: number; height: number; cell: number; until: number; centred: boolean; low: number; top: number };

/** A line of numbers as a hill of dots, thin at its edge and full at its foot. */
function Hillside({ values, width, height, cell, until, centred, low, top }: Hill) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const plain = usePlain();
  const own = useOwn();
  const world = useSyncExternalStore(subscribeTheme, activeWorld);
  useEffect(() => {
    const at = canvas.current;
    if (!at || !width || !values.length) return;
    const high = (v: number) => clamp((v - low) / (top - low || 1));
    const strip = { width, height, cell, plain, high: reader(values, high, centred), now: until };
    paint(at, shapeOf(strip, false), strip, getComputedStyle(at).color);
    const g = at.getContext('2d');
    if (until >= 1 || !g) return;
    // What is still to come is the same hill, faint.
    g.save();
    g.beginPath();
    g.rect(until * width + 2, 0, width, height);
    g.clip();
    g.globalAlpha = plain ? 0.3 : 1;
    g.fill(shapeOf({ ...strip, now: 1 }, true));
    g.restore();
  }, [width, height, cell, plain, own, world, values, until, centred, low, top]);
  return <canvas ref={canvas} aria-hidden style={{ width, height }} />;
}

/** A small hill beside a figure, with nothing to press. */
export function Spark({ values, height = 44 }: { values: readonly number[]; height?: number }) {
  const [ref, width] = useWidth<HTMLSpanElement>();
  const now = useGlide(values);
  const low = groundOf(now);
  const most = Math.max(...now);
  return (
    <span ref={ref} className="ui-spark" style={{ height }}>
      <Hillside values={now} width={width} height={height} cell={5} until={1} centred={false} low={low} top={most + (most - low) * 0.06 || 1} />
    </span>
  );
}

export type LandProps = Pick & {
  values: number[];
  height?: number;
  cell?: number;
  /** How far along the numbers are real. After it only a trace is drawn. */
  until?: number;
  /** One place for each number, as columns have, and not from edge to edge. */
  centred?: boolean;
  line?: boolean;
  /** The same time before, as a thin line. */
  before?: number[];
  target?: { value: number; label: string };
  low?: number;
  marks?: { at: number; label: string }[];
};

export function Land({ values, height = 160, cell = 7, until = 1, centred = false, line, before, target, low = 0, marks, ...pick }: LandProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const plain = usePlain();
  const glide = useGlide(values);
  const n = values.length;
  const most = Math.max(...values, ...(before ?? []), target?.value ?? low);
  const top = low + (most - low) * 1.12 || 1;
  const place = (i: number) => (centred ? (i + 0.5) / n : n > 1 ? i / (n - 1) : 0.5) * width;
  const { shown, props } = useSteps(pick, n, (centred ? slotAt : pointAt)(n, width));
  const y = (v: number) => height - clamp((v - low) / (top - low)) * height * (plain ? 1 : 0.88);
  const seen = Math.round((n - 1) * until);
  const thread = (list: readonly number[], from = 0) => list.slice(from).map((v, i) => `${i ? 'L' : 'M'}${place(i + from).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  return (
    <div className="ui-chart" ref={ref}>
      <div className="ui-plot" style={{ height }} {...props}>
        <Hillside values={glide} width={width} height={height} cell={cell} until={until} centred={centred} low={low} top={top} />
        <svg width={width} height={height} aria-hidden>
          {before && <path className="thread-before" d={thread(before)} />}
          {line && <path className="thread" d={thread(glide.slice(0, seen + 1))} />}
          {target && <path className="thread-target" d={`M0 ${y(target.value)}H${width}`} />}
          {shown !== null && <circle className="thread-dot" cx={place(shown)} cy={y(values[shown])} r={5} />}
        </svg>
        {target && <Goal top={y(target.value)} label={target.label} left={until < 1} />}
        {shown !== null && width > 0 && (
          <Tag at={place(shown)} width={width}>
            {pick.say(shown)}
          </Tag>
        )}
      </div>
      {marks && <Marks marks={marks} place={place} count={n} centred={centred} />}
    </div>
  );
}
