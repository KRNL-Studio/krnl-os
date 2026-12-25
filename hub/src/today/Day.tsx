import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import type { TodayDay } from '../../shared/api';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiName } from '@/lib/aiName';
import { clock } from '@/lib/dates';
import { subscribeTheme } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { countBy, heights, hoursOf, momentAt, quarterOf, spanOf, stepFrom } from './dayModel';
import { paint, shapeOf } from './paintDay';

/* The day under the page, and a hand to go back through it. While the hand moves only transforms change: the lit part of the day is a
   window that slides over one drawing, and the page is told only when its words change. */

/** Letting go this near to now goes back to now. */
const SNAP = 0.6 * 3_600_000;
/** Closer than this the hand is at now. */
const HERE = 3 * 60_000;

const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));

export function Day({ day, name, now, at, onMove, onTurn }: {
  day: TodayDay;
  /** The day in words, for a screen reader. */
  name: string;
  now: number;
  /** Where the hand is, or null for now. */
  at: number | null;
  /** Null goes back to now, from any day. */
  onMove: (at: number | null) => void;
  /** Go a day back or forward. */
  onTurn: (by: -1 | 1) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const plain = usePrintLevel() === 'off';
  const phone = useIsMobile();
  const { from, to } = spanOf(day, now);
  const span = useMemo(() => ({ from, to }), [from, to]);
  const over = now >= day.endsAt;
  // The page's clock ticks once a minute, and something may have happened since.
  const last = Math.min(over ? now : Math.max(now, day.moments[0]?.at ?? 0), span.to);
  const held = useRef(at);
  const drag = useRef<{ left: number; width: number; x: number; frame: number; moment?: string } | null>(null);

  const place = (time: number | null, glide: boolean) => {
    const el = box.current;
    if (!el) return;
    held.current = time;
    const width = el.clientWidth;
    const x = clamp(((time ?? last) - span.from) / (span.to - span.from), 0, 1) * width;
    const [window, lit, hand, said] = ['.day-past', '.day-past > canvas', '.day-hand', '.day-hand > b'].map((q) => el.querySelector<HTMLElement>(q)!);
    el.toggleAttribute('data-glide-hand', glide);
    window.style.transform = `translateX(${x - width}px)`;
    lit.style.transform = `translateX(${width - x}px)`;
    hand.style.transform = `translateX(${x}px)`;
    const words = time === null ? 'Now' : clock(time);
    if (said.textContent !== words) said.textContent = words;
    // The time stays on the strip at both ends of the day.
    const half = Number(el.dataset.said ?? 0) / 2;
    said.style.transform = `translateX(-50%) translateX(${clamp(x, half - 10, width - half + 10) - x}px)`;
  };
  const latest = useRef(place);
  useLayoutEffect(() => {
    latest.current = place;
  });

  // Drawn for a day, a width and a colour, and otherwise left alone.
  useLayoutEffect(() => {
    const el = box.current!;
    const [rest, lit] = el.querySelectorAll('canvas');
    let size = { width: 0, height: 0 };
    let shapes: [Path2D, Path2D];
    let colour = '';
    const fill = () => {
      const next = getComputedStyle(el).color;
      if (next === colour || !size.width || !size.height) return;
      colour = next;
      paint(rest, shapes[0], size, colour);
      paint(lit, shapes[1], size, colour);
    };
    const draw = () => {
      size = { width: el.clientWidth, height: rest.clientHeight };
      const length = span.to - span.from;
      const high = heights(day);
      const strip = { ...size, cell: phone ? 5.4 : 6.6, plain, high: (along: number) => high(span.from + along * length), now: (last - span.from) / length };
      shapes = [shapeOf(strip, true), shapeOf(strip, false)];
      colour = '';
      fill();
      el.dataset.said = String(el.querySelector<HTMLElement>('.day-hand > b')!.offsetWidth);
      if (!drag.current) latest.current(held.current, false);
    };
    // It says how large the strip is at once, in the frame that first shows it.
    const sizes = new ResizeObserver(draw);
    sizes.observe(el);
    const stop = subscribeTheme(fill);
    return () => {
      sizes.disconnect();
      stop();
    };
  }, [day, span, last, plain, phone]);

  // A key or a button moved the hand.
  useLayoutEffect(() => {
    if (!drag.current && held.current !== at) latest.current(at, true);
  }, [at]);
  useEffect(() => () => cancelAnimationFrame(drag.current?.frame ?? 0), []);

  const timeAt = ({ left, width, x }: { left: number; width: number; x: number }) => {
    const time = span.from + clamp((x - left) / width, 0, 1) * (span.to - span.from);
    return time > last - HERE && !over ? null : Math.min(time, last);
  };
  const follow = () => {
    const d = drag.current;
    if (!d) return;
    d.frame = 0;
    const time = timeAt(d);
    latest.current(time, false);
    // Before the first moment we have, the words say how much had happened by the quarter.
    const moment = time === null ? 'now' : (momentAt(day.moments, time)?.id ?? (countBy(day, time) ? `by ${quarterOf(day, time)}` : 'none'));
    if (moment === d.moment) return;
    d.moment = moment;
    onMove(time);
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.toggleAttribute('data-held', true);
    const { left, width } = e.currentTarget.getBoundingClientRect();
    drag.current = { left, width, x: e.clientX, frame: 0 };
    follow();
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    d.x = e.clientX;
    d.frame ||= requestAnimationFrame(follow);
  };
  const up = () => {
    const d = drag.current;
    if (!d) return;
    cancelAnimationFrame(d.frame);
    drag.current = null;
    box.current?.removeAttribute('data-held');
    const time = timeAt(d);
    const landed = !over && time !== null && last - time < SNAP ? null : time;
    latest.current(landed, true);
    onMove(landed);
  };

  const key = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const { moments } = day;
    const time = at ?? last + 2000;
    const go = (by: -1 | 1) => {
      const next = stepFrom(moments, time, by);
      if (next) onMove(next.at);
      else if (by < 0 || over) onTurn(by);
      else onMove(null);
    };
    const keys: Record<string, () => void> = {
      ArrowLeft: () => go(-1),
      ArrowDown: () => go(-1),
      ArrowRight: () => go(1),
      ArrowUp: () => go(1),
      PageDown: () => onTurn(-1),
      PageUp: () => onTurn(1),
      Home: () => onMove(moments[moments.length - 1]?.at ?? span.from),
      End: () => onMove(over ? (moments[0]?.at ?? last) : null),
      Escape: () => onMove(null),
    };
    if (!keys[e.key]) return;
    e.preventDefault();
    keys[e.key]();
  };

  const minutes = (time: number) => Math.round((time - day.startsAt) / 60_000);
  const moment = at === null ? undefined : momentAt(day.moments, at);
  return (
    <div
      ref={box}
      className="day"
      role="slider"
      tabIndex={0}
      aria-label={`Look back through ${name}`}
      aria-valuemin={minutes(span.from)}
      aria-valuemax={minutes(last)}
      aria-valuenow={minutes(at ?? last)}
      aria-valuetext={at === null ? 'Now' : [clock(at), moment && aiName(moment.title)].filter(Boolean).join(', ')}
      data-toast-clear
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    >
      <canvas />
      <div className="day-past">
        <canvas />
      </div>
      {hoursOf(span, phone ? 6 : 3).map((time) => (
        <span key={time} style={{ '--along': (time - span.from) / (span.to - span.from) } as React.CSSProperties}>
          {clock(time)}
        </span>
      ))}
      <div className="day-hand">
        <b />
      </div>
    </div>
  );
}
