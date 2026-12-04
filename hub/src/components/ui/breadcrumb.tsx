import type { ReactNode } from 'react';
import { ArrowLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import { Link } from 'react-router';
import { cn } from '@/lib/utils';

export type Crumb = {
  label: ReactNode;
  /** Where the crumb goes. The last crumb is the current page and is not a link. */
  to?: string;
  /** The spec's name for `to` (docs/design/kernel-ui-spec.md 3.3). Either works until wave 2a settles on one. */
  href?: string;
  /** A project crumb's 8 px mark (through markColour). Drawn from wave 2a. */
  markColour?: string;
  icon?: LucideIcon;
  /** A short last crumb read whole, such as an issue key: it is never cut short, and the crumb before it gives way. */
  whole?: boolean;
};

/**
 * `Project › Section › Item`: the one breadcrumb for every sub-page, at every width.
 * The last crumb is the page's heading (an h1), so a title is never shown twice.
 * On a phone only the parent and the heading remain, with the parent as a back arrow.
 * `headless` for pages whose heading is in the body: no h1 is made. Every crumb is a link, except a last one
 * with no `to`, which is the current page (the issue key) and is plain text.
 */
export function Breadcrumb({ items, className, headless }: { items: Crumb[]; className?: string; headless?: boolean }) {
  const last = items.length - 1;
  const whole = !!items[last]?.whole;
  return (
    <nav aria-label="Breadcrumb" className={cn('min-w-0', className)}>
      <ol className="flex min-w-0 items-center gap-1 text-sm">
        {items.map((crumb, i) => {
          const c = crumb.href && !crumb.to ? { ...crumb, to: crumb.href } : crumb;
          const current = i === last && !headless;
          const parent = i === last - 1;
          return (
            <li
              key={i}
              className={cn(
                'flex min-w-0 items-center gap-1',
                // The last crumb takes the room and truncates, headless or not, unless it is read whole.
                i === last ? (whole ? 'shrink-0' : 'flex-1') : !(whole && parent) && 'shrink-0',
                i < last - 1 && 'max-sm:hidden',
              )}
            >
              {i > 0 && (
                <ChevronRight className={cn('size-3.5 shrink-0 text-ink-400', parent && 'max-sm:hidden')} aria-hidden />
              )}
              {current ? (
                <h1
                  aria-current="page"
                  className={cn(
                    'min-w-0 text-sm font-semibold tracking-tight text-foreground max-sm:text-md',
                    whole ? 'whitespace-nowrap' : 'truncate',
                  )}
                >
                  {c.label}
                </h1>
              ) : c.to ? (
                <Link
                  to={c.to}
                  className="flex min-w-0 items-center gap-1 truncate text-muted-foreground transition-colors hover:text-foreground"
                >
                  {parent && <ArrowLeft className="hidden size-4 shrink-0 max-sm:block" aria-hidden />}
                  <span
                    className={cn('truncate', parent && 'max-sm:text-base max-sm:font-medium max-sm:text-foreground')}
                  >
                    {c.label}
                  </span>
                </Link>
              ) : i === last && headless ? (
                <span
                  aria-current="page"
                  className={cn(
                    'text-sm font-semibold tracking-tight text-foreground max-sm:text-md',
                    whole ? 'whitespace-nowrap' : 'truncate',
                  )}
                >
                  {c.label}
                </span>
              ) : (
                <span className="truncate text-muted-foreground">{c.label}</span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
