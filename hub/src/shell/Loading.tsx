import { Logo } from './Logo';

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="flex h-dvh items-center justify-center" role="status" aria-live="polite">
      <Logo className="size-9 animate-pulse opacity-80" />
      <span className="sr-only">{label}…</span>
    </div>
  );
}

/** In-shell fallback while a page's code loads: the sidebar stays put. */
export function PageLoading() {
  return (
    <div className="flex h-(--shell-h) items-center justify-center" role="status" aria-live="polite">
      <Logo className="size-7 animate-pulse opacity-60" />
      <span className="sr-only">Loading…</span>
    </div>
  );
}
