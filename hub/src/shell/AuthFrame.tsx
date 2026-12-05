import type { ReactNode } from 'react';
import { TextureField } from '@/components/texture/TextureField';
import { cn } from '@/lib/utils';
import { inDesktopWindow } from './locality';
import { MARK } from './mark';

/** The title on every screen around the app: 28/600, its lines balanced so no word is left alone. */
export const authTitleClass = 'type-display text-balance text-foreground';

/**
 * The mark with no tile (spec 7, Terms gate): the ridges in text-1, so it reads on the light and the dark chrome alike,
 * and the one orange ridge the brand mark keeps (spec 2.4.4). Same art as the Logo (./mark.ts).
 */
export function AuthMark({ className }: { className?: string }) {
  return (
    // data-krnl-mark: scripts/hue-budget.mjs leaves the mark's orange out of its count.
    <svg
      data-krnl-mark
      data-slot="auth-mark"
      viewBox="12 12 76 76"
      className={cn('shrink-0 text-foreground', className)}
      aria-hidden
    >
      <g transform={MARK.place} fill="none" strokeWidth={MARK.stroke} strokeLinecap="round" strokeLinejoin="round">
        <g stroke="currentColor">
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

/**
 * How a screen around the app opens: the 32 px mark, the title, and at most one muted line under it
 * (docs/design/kernel-ui-spec.md 7, Welcome and first run). What the screen asks follows with mt-8.
 * A long form (an MCP client's access review) leaves the mark out.
 */
export function AuthHeading({
  title,
  children,
  mark = true,
}: {
  title: ReactNode;
  children?: ReactNode;
  mark?: boolean;
}) {
  return (
    <>
      {mark && <AuthMark className="mx-auto mb-6 size-8" />}
      <h1 className={authTitleClass}>{title}</h1>
      {children && <p className="mt-2 text-base text-balance text-muted-foreground">{children}</p>}
    </>
  );
}

/**
 * The screens around the app (first run, sign in, join, the terms, an account being deleted, an MCP review): the
 * chrome ground of the whole window with the texture round the edges, and what the screen asks in a 400 px column
 * at the centre, where the texture is clear. No panel, no card, no footer: it is the app starting, not a web page.
 * In the desktop window the top strip drags the window, as the title row does in the shell.
 */
export function AuthFrame({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div data-slot="auth-frame" className="auth-frame relative flex min-h-dvh flex-col bg-sidebar">
      <TextureField surface="chrome" className="fixed inset-0" />
      {inDesktopWindow() && <div data-tauri-drag-region aria-hidden className="absolute inset-x-0 top-0 z-1 h-13" />}
      <main className="relative z-1 flex flex-1 flex-col items-center justify-center px-4 py-16">
        <div className={cn('animate-rise w-full max-w-100', className)}>{children}</div>
      </main>
    </div>
  );
}

/** A quiet text link or text button under a form: 13 px text-3, text-1 on hover. */
export const authLinkClass =
  'text-base text-subtle-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline hover:duration-0';

/**
 * One slot of a code (sign-in, invite): 44 px, mono, on the card ground. The active slot shows the one focus ring,
 * not a second border colour (spec 2.10), and nothing tints it in dark.
 */
export const authCodeSlotClass =
  'size-11 bg-card font-mono text-lg dark:bg-card data-[active=true]:border-input data-[active=true]:ring-0 data-[active=true]:outline-2 data-[active=true]:outline-offset-2 data-[active=true]:outline-ring';
