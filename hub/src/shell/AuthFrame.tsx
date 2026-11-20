import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { Logo } from './Logo';
import { LegalLinks } from './LegalLinks';

/**
 * The screens around the app (sign in, welcome, join): a card on a quiet grid. `plain` is the Kernel look (KOB-166):
 * no grid or glow behind, and a solid card with a hairline. The MCP screens take it; sign in, welcome and join keep the
 * glow until their own pass.
 */
export function AuthFrame({
  children,
  className,
  plain = false,
}: {
  children: React.ReactNode;
  className?: string;
  plain?: boolean;
}) {
  return (
    <main className="auth-frame relative isolate flex min-h-dvh flex-col items-center justify-center overflow-hidden px-4 py-16">
      {!plain && (
        <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
          <div className="auth-bg absolute inset-0" />
          <div className="absolute top-[8%] left-[12%] size-80 rounded-full bg-room-inbox/15 blur-3xl dark:bg-room-inbox/8" />
          <div className="absolute top-[14%] right-[10%] size-80 rounded-full bg-room-agents/15 blur-3xl dark:bg-room-agents/10" />
          <div className="absolute bottom-[6%] left-[35%] h-64 w-[28rem] rounded-full bg-room-docs/12 blur-3xl dark:bg-room-docs/8" />
        </div>
      )}
      <Link to="/" className="auth-home absolute top-5 left-5 flex items-center gap-2 font-display text-lg font-bold tracking-[-0.03em] sm:top-6 sm:left-6">
        <Logo className="size-6" /> KRNL OS
      </Link>
      <div
        className={cn(
          'animate-rise w-full max-w-sm rounded-2xl border p-7 sm:p-8',
          plain ? 'bg-card' : 'bg-card/85 backdrop-blur-xl',
          className,
        )}
      >
        {children}
      </div>
      <LegalLinks className="mt-6 text-sm text-muted-foreground" />
    </main>
  );
}
