import { ColdStart } from '@/components/texture/ColdStart';
import { Logo } from './Logo';

/** The full-window loading state is the cold-start screen (docs/design/kernel-ui-spec.md 5.7 b). */
export function Loading({ label = 'Loading' }: { label?: string }) {
  return <ColdStart label={label} />;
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
