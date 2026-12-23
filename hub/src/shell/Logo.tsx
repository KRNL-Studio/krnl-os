import { cn } from '@/lib/utils';
import { MARK } from './mark';

/** The KRNL fingerprint on its dark tile: the same art as the favicon and app icons (./mark.ts). */
export function Logo({ className }: { className?: string }) {
  return (
    // data-krnl-mark: scripts/hue-budget.mjs leaves the mark's orange out of its count.
    <svg data-krnl-mark viewBox="0 0 100 100" className={cn('shrink-0', className)} aria-hidden>
      <rect width="100" height="100" rx={MARK.radius} fill={MARK.tile} />
      <rect
        x="0.75"
        y="0.75"
        width="98.5"
        height="98.5"
        rx="21.8"
        fill="none"
        stroke="#fff"
        strokeOpacity="0.1"
        strokeWidth="1.5"
      />
      <g transform={MARK.place} fill="none" strokeWidth={MARK.stroke} strokeLinecap="round" strokeLinejoin="round">
        <g stroke={MARK.ridge}>
          {MARK.ridges.map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
        <path d={MARK.accentRidge} stroke={MARK.accent} />
        <circle {...MARK.dot} fill={MARK.accent} stroke="none" />
      </g>
    </svg>
  );
}

/** The fingerprint alone, in the colours of the frame it stands on. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg data-krnl-mark viewBox="0 20 196 194" className={cn('shrink-0', className)} aria-hidden>
      <g fill="none" strokeWidth={MARK.stroke} strokeLinecap="round" strokeLinejoin="round">
        <g stroke="currentColor">
          {MARK.ridges.map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
        <path d={MARK.accentRidge} stroke="var(--brand)" />
        <circle {...MARK.dot} fill="var(--brand)" stroke="none" />
      </g>
    </svg>
  );
}
