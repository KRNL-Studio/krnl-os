import { useMemo } from 'react';
import { clamp, dots, size, type Dot } from './dots';
import { slotAt, useGlide, usePlain, useSteps, useWidth, type Pick } from './hooks';
import { Goal, Key, Tag, type Parts } from './parts';
import { shareOut } from './Shares';

/**
 * Columns of dots. The last dot of each is as large as what is left over, so nothing is rounded away. For things that can
 * be counted there is a dot for each, `each` of them side by side. A column in parts has its dots shared out among their colours,
 * from the ground up.
 */
export function Columns({
  values,
  names,
  height = 150,
  target,
  quiet,
  each,
  parts,
  ...pick
}: Pick & {
  values: number[];
  names: string[];
  each?: number;
  height?: number;
  target?: { value: number; label: string };
  /** The ones still to come, or that fall short. They are drawn in grey. */
  quiet?: boolean[];
  parts?: Parts;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const plain = usePlain();
  const glide = useGlide(values);
  const n = values.length;
  const low = Math.min(0, ...values);
  const top = Math.max(...values, target?.value ?? 0, low + 1) * 1.08;
  const slot = width / Math.max(1, n);
  const fat = n > 9 ? 0.62 : 0.5;
  const floor = (top / (top - low)) * height;
  const { shown, props } = useSteps(pick, n, slotAt(n, width));
  const drawn = useMemo(() => {
    // One list of dots for each colour: the parts, or the app's own and grey.
    const inks: Dot[][] = Array.from({ length: parts?.colours.length ?? 2 }, () => []);
    if (!width || plain) return inks;
    /** The ink of each of a column's dots, the lowest first. */
    const inksOf = (i: number, count: number, falls: boolean) => {
      if (parts) return shareOut(parts.values[i], count).flatMap((n, part) => Array.from({ length: n }, () => inks[part]));
      return Array.from({ length: count }, () => inks[Number(!!quiet?.[i] || falls)]);
    };
    if (each) {
      const cell = Math.min((slot * 0.9) / each, height / Math.ceil(Math.max(...values, 1) / each), 26);
      glide.forEach((v, i) => {
        inksOf(i, Math.ceil(v), false).forEach((ink, k) => {
          const x = slot * (i + 0.5) + ((k % each) - (each - 1) / 2) * cell;
          ink.push([x, height - (Math.floor(k / each) + 0.5) * cell - 2, size(cell, v - k)]);
        });
      });
      return inks;
    }
    const across = clamp(Math.round((slot * fat) / 7), 1, 6);
    const cell = Math.min(9, (slot * fat) / across);
    glide.forEach((v, i) => {
      const rows = ((Math.abs(v) / (top - low)) * height) / cell;
      const left = slot * (i + 0.5) - (across * cell) / 2;
      const way = v < 0 ? 1 : -1;
      inksOf(i, Math.ceil(rows) * across, v < 0).forEach((ink, k) => {
        const row = Math.floor(k / across);
        const full = clamp(rows - row);
        if (full >= 0.06) ink.push([left + ((k % across) + 0.5) * cell, floor + way * (row + 0.5) * cell, size(cell, full)]);
      });
    });
    return inks;
  }, [width, plain, each, glide, slot, height, values, quiet, parts, fat, top, low, floor]);
  const goal = target && floor - (target.value / (top - low)) * height;
  // A name for each while they fit, and then only every so many.
  const step = Math.max(1, Math.ceil((Math.max(...names.map((name) => name.length), 1) * 7.2 + 6) / Math.max(1, slot)));
  return (
    <div className="ui-chart" ref={ref}>
      <div className="ui-plot" style={{ height }} {...props}>
        <svg width={width} height={height} aria-hidden>
          <path className="floor" d={`M0 ${floor - 0.5}H${width}`} />
          {plain ? (
            glide.map((v, i) => {
              const tall = (Math.abs(v) / (top - low)) * height;
              if (parts) {
                const sum = parts.values[i].reduce((a, b) => a + b, 0) || 1;
                let under = 0;
                return parts.values[i].map((part, k) => {
                  const own = (part / sum) * tall;
                  under += own;
                  // A hair of the page between one part and the next.
                  return own > 0 && <rect key={`${i} ${k}`} fill={parts.colours[k]} x={slot * (i + 0.5) - (slot * fat) / 2} width={slot * fat} y={floor - under} height={Math.max(0.5, own - 1.5)} />;
                });
              }
              return <rect key={i} className={quiet?.[i] || v < 0 ? 'ink-quiet' : 'ink-own'} x={slot * (i + 0.5) - (slot * fat) / 2} width={slot * fat} y={v < 0 ? floor : floor - tall} height={tall} rx={Math.min(3, slot * 0.2)} />;
            })
          ) : (
            <>
              {drawn.map((list, i) => (
                <path key={i} className={parts ? undefined : i ? 'ink-quiet' : 'ink-own'} fill={parts?.colours[i]} d={dots(list)} />
              ))}
            </>
          )}
          {goal !== undefined && <path className="thread-target" d={`M0 ${goal}H${width}`} />}
        </svg>
        {goal !== undefined && <Goal top={goal} label={target!.label} />}
        {shown !== null && width > 0 && (
          <Tag at={slot * (shown + 0.5)} width={width} line={false}>
            {pick.say(shown)}
          </Tag>
        )}
      </div>
      <div className="ui-names" aria-hidden>
        {names.map((name, i) => (
          <span key={i} data-on={pick.at === i || undefined}>
            {i % step ? '' : name}
          </span>
        ))}
      </div>
      {parts && <Key parts={parts} at={shown ?? undefined} />}
    </div>
  );
}
