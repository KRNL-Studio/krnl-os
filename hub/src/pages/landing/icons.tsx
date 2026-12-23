import type { ReactNode } from 'react';
import { MARK } from '@/shell/mark';

const ICONS = {
  play: <path fill="currentColor" stroke="none" d="M7 4.5q0-1.3 1.2-.7l12 7.3q1 .9 0 1.8l-12 7.3Q7 20.8 7 19.5Z" />,
  pause: <path fill="currentColor" stroke="none" d="M6 4h4v16H6zm8 0h4v16h-4z" />,
  inbox: <path d="M3 13 6 5h12l3 8v6H3zm0 0h5l1.5 3h5l1.5-3h5" />,
  chat: <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />,
  issues: (
    <>
      <circle cx="12" cy="12" r="9.5" />
      <path d="m8 12.2 2.8 2.8L16 9.6" />
    </>
  ),
  docs: <path d="M5 2.5h9l5 5v14H5zM14 2.5v5h5M9 13h6M9 17h6" />,
  today: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
    </>
  ),
  ais: <path d="m4 4 6.5 17 2.4-7.6L20.5 11Z" />,
  tune: (
    <>
      <path d="M3 8h9M19 8h2M3 16h2M12 16h9" />
      <circle cx="15.5" cy="8" r="2.8" />
      <circle cx="8.5" cy="16" r="2.8" />
    </>
  ),
  send: <path d="M12 20V5M5.5 11 12 4.5 18.5 11" />,
  back: <path d="M15 5l-7 7 7 7" />,
  out: <path d="M5 19 19 5M6 5h13v13" />,
  check: <path d="m4 12.5 5 5L20 6.5" />,
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m16 16 5 5" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

const SYMBOL = 'landing-mark';

/** The mark's paths, once. Every `Mark` on the page points at them. */
export function MarkPaths() {
  return (
    <svg className="paths" aria-hidden="true">
      <symbol id={SYMBOL} viewBox="0 20 196 194">
        <g fill="none" strokeWidth={MARK.stroke} strokeLinecap="round" strokeLinejoin="round">
          <g stroke="currentColor">
            {MARK.ridges.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <path stroke="var(--print)" d={MARK.accentRidge} />
        </g>
        <circle {...MARK.dot} fill="var(--print)" />
      </symbol>
    </svg>
  );
}

export function Mark() {
  return (
    <svg className="mark" aria-hidden="true">
      <use href={`#${SYMBOL}`} />
    </svg>
  );
}
