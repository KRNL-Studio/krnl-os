import { cn } from '@/lib/utils';
import { LEGAL_LIVE, LEGAL_PAGES } from '../../shared/legal';

/** The pages are shown on production only once they are live; local development and verification show the drafts. */
export const legalShown = LEGAL_LIVE || import.meta.env.DEV;

/** Privacy, Terms, Security, Pricing and Contact, for a footer. Nothing while the pages are off. Plain links: the
 *  landing page renders outside the router. */
export function LegalLinks({ className, linkClassName }: { className?: string; linkClassName?: string }) {
  if (!legalShown) return null;
  return (
    <nav aria-label="Legal" className={cn('flex flex-wrap justify-center gap-x-5 gap-y-2', className)}>
      {LEGAL_PAGES.map((p) => (
        <a key={p.slug} href={`/${p.slug}`} className={cn('hover:text-foreground', linkClassName)}>
          {p.label}
        </a>
      ))}
    </nav>
  );
}
