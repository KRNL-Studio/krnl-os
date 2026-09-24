import { useId } from 'react';
import { cn } from '@/lib/utils';

/** The Atlas mark: a tile in every room's colour with a room in the middle. */
export function Logo({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 32 32" className={cn('shrink-0', className)} aria-hidden>
      <defs>
        <linearGradient id={`${id}-g`} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2e8bff" />
          <stop offset="0.36" stopColor="#8b6bff" />
          <stop offset="0.68" stopColor="#ff4f7b" />
          <stop offset="1" stopColor="#ffc02e" />
        </linearGradient>
        <linearGradient id={`${id}-h`} x1="16" y1="0" x2="16" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity="0.35" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#${id}-g)`} />
      <rect width="32" height="32" rx="9" fill={`url(#${id}-h)`} />
      <circle cx="16" cy="16" r="6.5" fill="#fffefc" />
    </svg>
  );
}
