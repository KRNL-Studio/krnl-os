import { useId } from 'react';
import { cn } from '@/lib/utils';

/**
 * The Atlas mark: KRNL's Atlas product icon, two yellow cards joined by an
 * arrow on the dark ink tile (the same art as the favicon and the Mac app).
 */
export function Logo({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 100 100" className={cn('shrink-0', className)} aria-hidden>
      <defs>
        <linearGradient id={`${id}-ink`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#26231f" />
          <stop offset="1" stopColor="#181614" />
        </linearGradient>
      </defs>
      <rect width="100" height="100" rx="22.5" fill={`url(#${id}-ink)`} />
      <rect x="0.75" y="0.75" width="98.5" height="98.5" rx="21.8" fill="none" stroke="#fff" strokeOpacity="0.08" strokeWidth="1.5" />
      <rect x="14" y="15" width="50" height="35" rx="7" fill="#ffe15e" />
      <rect x="22" y="23" width="22" height="5.5" rx="2.75" fill="#1f1c19" />
      <rect x="22" y="33.5" width="32" height="4.5" rx="2.25" fill="#1f1c19" />
      <path d="M28 50 V70 H43" fill="none" stroke="#ffe15e" strokeWidth="6.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M42 62.5 L51 70 L42 77.5 Z" fill="#ffe15e" stroke="#ffe15e" strokeWidth="2.5" strokeLinejoin="round" />
      <rect x="54" y="57" width="33" height="27" rx="7" fill="#ffe15e" />
    </svg>
  );
}
