import { useId, useMemo, type ReactNode } from 'react';
import type { Spell, TimeMark } from '../resolveRows';
import { clamp, dots, hoursOn, size, type Dot } from './dots';
import { slotAt, usePlain, useSteps, useWidth, type Pick } from './hooks';
import { Tag } from './parts';

const SIZE = 420;
const MID = SIZE / 2;
const RINGS = [142, 153, 164, 175, 186];
const SPOKES = 144;
const point = (minute: number, r: number): [number, number] => {
  const a = (minute / 1440) * 2 * Math.PI - Math.PI / 2;
  return [MID + Math.cos(a) * r, MID + Math.sin(a) * r];
};
const spot = (minute: number, r: number) => point(minute, r).join(' ');
const sector = ({ from, to }: Spell, inner = 137, outer = 191) => {
  const [a, b, c, d] = [spot(from, outer), spot(to, outer), spot(to, inner), spot(from, inner)];
  const wide = to - from > 720 ? 1 : 0;
  return `M${a}A${outer} ${outer} 0 ${wide} 1 ${b}L${c}A${inner} ${inner} 0 ${wide} 0 ${d}Z`;
};

/** The day as a clock: 24 hours round, midnight at the top. The first kind of thing is in the app's colour and the others in ink. */
export function Clock({ spells, marks, now, children, onAsk, onOpen }: { spells: Spell[]; marks: TimeMark[]; now?: number; children: ReactNode; onAsk: (what: Spell | TimeMark | null) => void; onOpen?: (what: Spell | TimeMark) => void }) {
  const plain = usePlain();
  const id = useId();
  const drawn = useMemo(() => {
    const [own, ink, idle]: Dot[][] = [[], [], []];
    for (let s = 0; s < SPOKES; s++) {
      const minute = ((s + 0.5) / SPOKES) * 1440;
      // A night began before midnight, on the other side of the top.
      const spell = spells.find((p) => (minute >= p.from && minute < p.to) || minute - 1440 >= p.from);
      if (!spell) {
        idle.push([...point(minute, RINGS[2]), now !== undefined && minute > now ? 0.9 : 1.5]);
        continue;
      }
      const inside = minute >= spell.to ? minute - 1440 : minute;
      const edge = clamp(Math.min(inside - spell.from + 5, spell.to - inside + 5) / 45);
      // Every other ring stands half a step on, as the dots of a print do.
      RINGS.forEach((r, k) => (spell.kind === 0 ? own : ink).push([...point(minute + (k % 2 ? 5 : 0), r), (3.1 + k * 0.28) * (spell.kind === 0 ? Math.sqrt(0.3 + 0.7 * edge) : 1)]));
    }
    return [own, ink, idle];
  }, [spells, now]);
  const hand = now === undefined ? undefined : [spot(now, 132), spot(now, 200)];
  return (
    <div className="ui-clock">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-labelledby={id} data-opens={!!onOpen || undefined} onPointerLeave={() => onAsk(null)}>
        <title id={id}>{[...spells, ...marks].map((s) => `${s.title}: ${s.says}`).join('. ') || 'Nothing yet'}</title>
        <path className="ink-quiet" d={dots(drawn[2])} />
        {plain ? (
          spells.map((s) => <path key={s.id} className={s.kind === 0 ? 'ink-own' : 'ink-fore'} d={sector(s, 146, 184)} />)
        ) : (
          <>
            <path className="ink-own" d={dots(drawn[0])} />
            <path className="ink-fore" d={dots(drawn[1])} />
          </>
        )}
        {hoursOn(now).map((m) => {
          const [x, y] = point(m, 118);
          return (
            <text key={m} className="ui-mark" x={x} y={y + 4} textAnchor="middle">
              {String(m / 60).padStart(2, '0')}
            </text>
          );
        })}
        {spells.map((s) => (
          <path key={s.id} className="ui-touch" d={sector(s)} onPointerEnter={() => onAsk(s)} onClick={() => onOpen?.(s)} />
        ))}
        {marks.map((m) => {
          const [x, y] = point(m.at, 202);
          return (
            <g key={m.id} onPointerEnter={() => onAsk(m)} onClick={() => onOpen?.(m)}>
              <circle className="ui-touch" cx={x} cy={y} r={13} />
              <circle className="ink-fore" cx={x} cy={y} r={4.5} />
            </g>
          );
        })}
        {hand && <path className="hand" d={`M${hand[0]}L${hand[1]}`} />}
      </svg>
      <div className="ui-clock-words">{children}</div>
      {now !== undefined && (
        <span className="ui-tag ui-clock-now" aria-hidden style={{ left: `${(point(now, 132)[0] / SIZE) * 100}%`, top: `${(point(now, 132)[1] / SIZE) * 100}%` }}>
          Now
        </span>
      )}
    </div>
  );
}

const GUTTER = 44;
const hourText = (m: number) => `${String((24 + Math.round(m / 60)) % 24).padStart(2, '0')}:00`;

/** From when to when, one day beside the other. The ones that end before the target has been slept are grey. */
export function Days({ days, target, height = 230, ...pick }: Pick & { days: Spell[][]; target?: { from: number; to: number }; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const plain = usePlain();
  const room = Math.max(0, width - GUTTER);
  const goal = target && [target.from > target.to ? target.from - 1440 : target.from, target.to];
  const all = days.flat();
  const from = Math.floor((Math.min(...all.map((s) => s.from), goal?.[0] ?? Infinity, 480) - 30) / 60) * 60;
  const to = Math.ceil((Math.max(...all.map((s) => s.to), goal?.[1] ?? -Infinity, from + 480) + 30) / 60) * 60;
  const y = (m: number) => ((m - from) / (to - from)) * height;
  const slot = room / Math.max(1, days.length);
  const { shown, props } = useSteps(pick, days.length, slotAt(days.length, room));
  const enough = goal ? (goal[1] - goal[0]) * 0.875 : 0;
  const drawn = useMemo(() => {
    const [good, short]: Dot[][] = [[], []];
    const cell = Math.min(8, slot / 2.6);
    const at = (m: number) => ((m - from) / (to - from)) * height;
    if (cell > 0)
      days.forEach((spells, i) => {
        const into = spells.reduce((t, s) => t + s.to - s.from, 0) >= enough ? good : short;
        for (const s of spells) {
          const rows = Math.round((at(s.to) - at(s.from)) / cell);
          for (let k = 0; k <= rows; k++)
            for (const side of [-0.5, 0.5]) into.push([slot * (i + 0.5) + side * cell, at(s.from) + (k + (side > 0 ? 0.5 : 0)) * cell, size(cell, Math.min(k, rows - k) / 3 + 0.35)]);
        }
      });
    return [good, short];
  }, [days, slot, from, to, height, enough]);
  const every = Math.ceil((to - from) / 240 / 60) * 60 || 240;
  const hours = Array.from({ length: Math.floor((to - from) / every) + 1 }, (_, i) => Math.ceil(from / every) * every + i * every).filter((m) => m >= from && m <= to);
  return (
    <div className="ui-chart ui-days" ref={ref}>
      <div className="ui-days-hours" aria-hidden style={{ width: GUTTER, height }}>
        {hours.map((m) => (
          <span key={m} style={{ top: y(m) }}>
            {hourText(m)}
          </span>
        ))}
      </div>
      <div className="ui-plot" style={{ height }} {...props}>
        <svg width={room} height={height} aria-hidden>
          {hours.map((m) => (
            <path key={m} className="floor" d={`M0 ${y(m)}H${room}`} />
          ))}
          {goal && <path className="thread-target" d={goal.map((m) => `M0 ${y(m)}H${room}`).join('')} />}
          {plain ? (
            days.flatMap((spells, i) => {
              const good = spells.reduce((t, s) => t + s.to - s.from, 0) >= enough;
              return spells.map((s) => <rect key={`${i}:${s.id}`} className={good ? 'ink-own' : 'ink-quiet'} x={slot * (i + 0.22)} width={slot * 0.56} y={y(s.from)} height={y(s.to) - y(s.from)} rx={Math.min(5, slot * 0.28)} />);
            })
          ) : (
            <>
              <path className="ink-own" d={dots(drawn[0])} />
              <path className="ink-quiet" d={dots(drawn[1])} />
            </>
          )}
        </svg>
        {shown !== null && room > 0 && (
          <Tag at={slot * (shown + 0.5)} width={room} line={false}>
            {pick.say(shown)}
          </Tag>
        )}
      </div>
    </div>
  );
}
