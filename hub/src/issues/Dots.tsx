import { usePrintLevel } from '@/theme/useLook';
import { cn } from '@/lib/utils';
import { STATUS, StatusIcon, type Status } from './meta';

/** Every dot inside the ring as one path, so a long list draws one shape a row and not thirty. */
function lattice(size: number) {
  const step = 3.05 * Math.SQRT1_2;
  let d = '';
  for (let a = -4; a <= 4; a++)
    for (let b = -4; b <= 4; b++) {
      const x = (a + b) * step;
      const y = (a - b) * step;
      if (Math.hypot(x, y) >= 7.9) continue;
      d += `M${(11 + x - size).toFixed(2)} ${(11 + y).toFixed(2)}a${size} ${size} 0 1 0 ${size * 2} 0a${size} ${size} 0 1 0 ${-size * 2} 0`;
    }
  return d;
}

/** How full a ring is, is how far along the issue is: empty, light, half, dense, then solid. */
const FILL: Partial<Record<Status, string>> = {
  todo: lattice(0.73),
  in_progress: lattice(1.28),
  in_review: lattice(1.61),
};

/**
 * A status drawn as dots, with its word as the label. Without art (Plain) it is the plain glyph. Hidden from a screen
 * reader with `decorative`, where the word stands beside it.
 */
export function Dots({ status, decorative, className }: { status: Status; decorative?: boolean; className?: string }) {
  const plain = usePrintLevel() === 'off';
  const label = decorative ? { 'aria-hidden': true } : { 'role': 'img', 'aria-label': STATUS[status].label };
  if (plain)
    return (
      <span className={cn('issue-dots', className)} aria-hidden={decorative}>
        <StatusIcon status={status} />
      </span>
    );
  const over = status === 'done' || status === 'canceled';
  return (
    <svg viewBox="0 0 22 22" className={cn('issue-dots', className)} data-status={status} {...label}>
      {over ? (
        <>
          <circle cx="11" cy="11" r="10" fill="currentColor" />
          <path d={status === 'done' ? 'm6.8 11.3 2.9 2.9 5.6-6' : 'M7.8 7.8l6.4 6.4M14.2 7.8l-6.4 6.4'} data-mark="" />
        </>
      ) : (
        <>
          <circle cx="11" cy="11" r="9.6" data-ring="" strokeDasharray={status === 'backlog' ? '2.6 2.6' : undefined} />
          {status === 'triage' ? <circle cx="11" cy="11" r="3.4" fill="currentColor" /> : FILL[status] && <path d={FILL[status]} fill="currentColor" />}
        </>
      )}
    </svg>
  );
}
