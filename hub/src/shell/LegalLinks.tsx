import { cn } from '@/lib/utils';
import { LEGAL_PAGES } from '../../shared/legal';
import { legalShown } from '@/lib/legal';

/** Footer links for the public pages. The landing page renders outside the router, so these are plain links. */
export function LegalLinks({ className, linkClassName }: { className?: string; linkClassName?: string }) {
  if (!legalShown) return null;
  return (
    <nav aria-label="Site links" className={cn('flex flex-wrap justify-center gap-x-5 gap-y-2', className)}>
      {LEGAL_PAGES.map((p) => (
        <a key={p.slug} href={`/${p.slug}`} className={cn('hover:text-foreground', linkClassName)}>
          {p.label}
        </a>
      ))}
    </nav>
  );
}
