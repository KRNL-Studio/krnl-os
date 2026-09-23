import { cn } from '@/lib/utils';

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('text-primary', className)} aria-hidden>
      <rect width="32" height="32" rx="8" fill="currentColor" />
      <path d="M16 7 25 25h-4.2L16 15.2 11.2 25H7L16 7Z" fill="white" />
      <path d="M12.8 21h6.4" stroke="white" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}
