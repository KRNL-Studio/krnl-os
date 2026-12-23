import { cn } from '@/lib/utils';
import { visiblePages } from '@/lib/legal';

/**
 * Site links for the legal pages only. Never on first run, sign-in or anything inside the app
 * (docs/design/kernel-ui-spec.md 6.9). The legal pages render outside the router, so these are plain links.
 */
export function LegalLinks({ className }: { className?: string }) {
  return (
    <nav aria-label="Site links" className={cn('flex flex-wrap justify-center gap-x-5 gap-y-2', className)}>
      {visiblePages.map((p) => (
        <a key={p.slug} href={`/${p.slug}`} className="transition-colors hover:text-foreground hover:duration-0">
          {p.label}
        </a>
      ))}
    </nav>
  );
}
