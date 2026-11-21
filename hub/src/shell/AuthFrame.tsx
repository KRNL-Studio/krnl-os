import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { Logo } from './Logo';
import { LegalLinks } from './LegalLinks';

/** The title on every screen around the app, as on Sign in: 28 px, its lines balanced so no word is left alone. */
export const authTitleClass = 'text-2xl leading-tight font-semibold tracking-[-0.035em] text-balance';

/**
 * How a screen around the app opens: the mark, the title, and a line under it. What the screen asks follows with mt-7.
 * The screen's own alignment applies; a long form (an MCP client's access review) leaves the mark out.
 */
export function AuthHeading({ title, children, mark = true }: { title: React.ReactNode; children?: React.ReactNode; mark?: boolean }) {
  return (
    <>
      {mark && <Logo className="mx-auto mb-6 size-11" />}
      <h1 className={authTitleClass}>{title}</h1>
      {children && <p className="mt-2 text-base text-balance text-muted-foreground">{children}</p>}
    </>
  );
}

/**
 * The screens around the app (sign in, welcome, join): the app's one inset panel on its chrome, with what the
 * screen asks in the middle of it, like a lock screen. No card inside: the panel is the box. A phone has no chrome,
 * as in the app.
 */
export function AuthFrame({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
      <main className="auth-frame relative flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 md:rounded-xl md:shadow-panel">
        <Link to="/" className="auth-home absolute top-5 left-5 flex items-center gap-2 text-md font-semibold tracking-[-0.02em] sm:top-6 sm:left-6">
          <Logo className="size-6" /> KRNL OS
        </Link>
        <div className={cn('animate-rise w-full max-w-sm', className)}>{children}</div>
        <LegalLinks className="mt-10 text-sm text-muted-foreground" />
      </main>
    </div>
  );
}
