import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { Logo } from './Logo';

/** The screens around the app (sign in, welcome, join): a card on a quiet grid. */
export function AuthFrame({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <main className="relative isolate flex min-h-dvh flex-col items-center justify-center overflow-hidden px-4 py-16">
      <div aria-hidden className="auth-bg pointer-events-none absolute inset-0 -z-10" />
      <Link to="/" className="absolute top-5 left-5 flex items-center gap-2 text-sm font-semibold tracking-tight sm:top-6 sm:left-6">
        <Logo className="size-6" /> Atlas
      </Link>
      <div className={cn('animate-rise w-full max-w-sm rounded-2xl border bg-card/85 p-7 shadow-raised backdrop-blur-xl sm:p-8', className)}>
        {children}
      </div>
    </main>
  );
}
