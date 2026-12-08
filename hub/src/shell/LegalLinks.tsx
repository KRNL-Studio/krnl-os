import { cn } from '@/lib/utils';
import { LEGAL_PAGES } from '../../shared/legal';
import { legalShown } from '@/lib/legal';

/**
 * Site links for the public pages only: the landing page and the legal pages themselves. Never on first run, sign-in
 * or anything inside the app (docs/design/kernel-ui-spec.md 6.9). The landing page renders outside the router, so
 * these are plain links.
 */
export function LegalLinks({ className, linkClassName }: { className?: string; linkClassName?: string }) {
  if (!legalShown) return null;
  return (
    <nav aria-label="Site links" className={cn('flex flex-wrap justify-center gap-x-5 gap-y-2', className)}>
      {LEGAL_PAGES.map((p) => (
        <a
          key={p.slug}
          href={`/${p.slug}`}
          className={cn('transition-colors hover:text-foreground hover:duration-0', linkClassName)}
        >
          {p.label}
        </a>
      ))}
    </nav>
  );
}
