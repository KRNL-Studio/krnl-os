import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { clamp } from './dots';
import { useGlide, usePlain } from './hooks';

/** What the hand is on: a tag with a line down to the place it speaks of. It never leaves the drawing. */
export function Tag({ at, width, children, line = true, top = 0 }: { at: number; width: number; children: ReactNode; line?: boolean; top?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [wide, setWide] = useState(0);
  useLayoutEffect(() => setWide(ref.current?.offsetWidth ?? 0), [children]);
  return (
    <div className="ui-tag-at" aria-hidden style={{ transform: `translateX(${at}px)` }}>
      {line && <i />}
      <span ref={ref} className="ui-tag" style={{ top, transform: `translateX(${clamp(-wide / 2, -at, Math.max(-at, width - at - wide))}px)` }}>
        {children}
      </span>
    </div>
  );
}

/** A number to reach, named at the end of its line. */
export function Goal({ top, label, left }: { top: number; label: string; left?: boolean }) {
  return (
    <span className="ui-goal" data-left={left || undefined} style={{ top }}>
      {label}
    </span>
  );
}

/** Dates and names under a drawing. */
export function Marks({ marks, place, count, centred }: { marks: { at: number; label: string }[]; place: (i: number) => number; count: number; centred?: boolean }) {
  return (
    <div className="ui-marks" aria-hidden>
      {marks.map((m) => (
        <span key={m.at} data-edge={centred ? undefined : m.at === 0 ? 'start' : m.at === count - 1 ? 'end' : undefined} style={{ left: place(m.at) }}>
          {m.label}
        </span>
      ))}
    </div>
  );
}

/** A row of dots that fills. With `onSet` it is filled in by hand. */
export function Meter({ value, of, label, dots = of, onSet, tone = 'own', says }: { value: number; of: number; label: string; dots?: number; onSet?: (v: number) => void; tone?: 'own' | 'ink'; says?: string }) {
  const plain = usePlain();
  const [full] = useGlide([clamp(value / of) * dots], 260);
  const [drawn, setDrawn] = useState<number | null>(null);
  const shown = drawn === null ? full : (drawn / of) * dots;
  const inside = Array.from({ length: dots }, (_, i) => <i key={i} style={{ '--full': clamp(shown - i) } as CSSProperties} />);
  const common = { 'className': 'ui-meter', 'data-plain': plain || undefined, 'data-tone': tone };
  if (!onSet)
    return (
      <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={of} aria-valuenow={clamp(value, 0, of)} aria-valuetext={says} {...common}>
        {inside}
      </span>
    );
  const under = (e: PointerEvent<HTMLElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    return clamp(Math.ceil(((e.clientX - left) / Math.max(1, width)) * dots) * (of / dots), 0, of);
  };
  return (
    <span
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={of}
      aria-valuenow={value}
      aria-valuetext={says}
      {...common}
      data-live
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrawn(under(e));
      }}
      onPointerMove={(e) => drawn !== null && setDrawn(under(e))}
      // Drawn along as the hand moves, and kept once, when it lets go.
      onPointerUp={() => {
        if (drawn !== null && drawn !== value) onSet(drawn);
        setDrawn(null);
      }}
      onPointerCancel={() => setDrawn(null)}
      onKeyDown={(e: KeyboardEvent) => {
        const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
        if (!by) return;
        e.preventDefault();
        const next = clamp(value + (by * of) / dots, 0, of);
        if (next !== value) onSet(next);
      }}
    >
      {inside}
    </span>
  );
}

/** What bars are split into: a colour and a name for each part, and how much of each bar it is. */
export type Parts = {
  names: string[];
  colours: string[];
  values: number[][];
  /** What a part comes to in one bar, or in all of them. */
  says: (part: number, bar?: number) => string;
};

/** Which colour is what, and how much of it there is: in all, or in the bar the hand is on. */
export function Key({ parts, at }: { parts: Parts; at?: number }) {
  return (
    <ul className="ui-key" aria-hidden>
      {parts.names.map((name, i) => (
        <li key={i}>
          <i style={{ background: parts.colours[i] }} />
          <span>{name}</span>
          <b>{parts.says(i, at)}</b>
        </li>
      ))}
    </ul>
  );
}

/** Where one part of a bar ends and the next begins, on the line between two dots. */
function inParts(values: number[], colours: string[]): string {
  const sum = values.reduce((a, b) => a + b, 0) || 1;
  let to = 0;
  return `linear-gradient(90deg, ${values
    .map((v, i) => {
      const from = to;
      to += v / sum;
      const place = (k: number) => (k <= 0 ? '0%' : k > 0.9999 ? '100%' : `round(${(k * 100).toFixed(2)}%, var(--cell))`);
      return `${colours[i]} ${place(from)} ${place(to)}`;
    })
    .join(', ')})`;
}

/** A bar of dots three high, to set one length beside another. In parts, it has a stretch of each colour. */
export function Bar({ share, tone = 'own', parts, falls }: { share: number; tone?: 'own' | 'ink' | 'quiet'; parts?: { values: number[]; colours: string[] }; falls?: boolean }) {
  const plain = usePlain();
  const [now] = useGlide([clamp(share)]);
  return <span data-chart-bar data-some={share > 0 || undefined} className="ui-bar" data-negative={falls || undefined} data-plain={plain || undefined} data-tone={tone} style={{ '--share': now, ...(parts && { background: inParts(parts.values, parts.colours) }) } as CSSProperties} />;
}
