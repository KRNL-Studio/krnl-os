import type { ReactNode } from 'react';
import { ChevronLeft, type LucideIcon } from 'lucide-react';
import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { markColour as mapped } from '@/shell/projectColour';

export type Crumb = {
  label: ReactNode;
  /** Where the crumb goes. The last crumb is the current page and is not a link. */
  to?: string;
  /** The spec's name for `to` (docs/design/kernel-ui-spec.md 3.3). Either works. */
  href?: string;
  /** A project crumb's stored colour: it carries the project's 8 px mark, drawn through markColour. */
  markColour?: string;
  /** A 14 px icon before the label (text-4), for a crumb that is a kind of place rather than a project. */
  icon?: LucideIcon;
  /** A short last crumb read whole, such as an issue key: it is never cut short, and the crumb before it gives way. */
  whole?: boolean;
};

/** The 8 px project mark: a circle in the project's colour, mixed toward the panel so it never shouts (spec 2.5). */
export function CrumbMark({ colour, className }: { colour: string; className?: string }) {
  const shown = mapped(colour);
  return (
    <span
      aria-hidden
      data-slot="project-mark"
      data-colour={shown}
      className={cn('size-2 shrink-0 rounded-full', className)}
      style={{ background: `color-mix(in oklab, ${shown} 65%, var(--background))` }}
    />
  );
}

export function CrumbFace({ crumb }: { crumb: Crumb }) {
  const Icon = crumb.icon;
  return (
    <>
      {crumb.markColour && <CrumbMark colour={crumb.markColour} />}
      {Icon && <Icon className="size-3.5 shrink-0 text-faint-foreground" aria-hidden />}
      <span className={cn(crumb.whole ? 'whitespace-nowrap' : 'truncate')}>{crumb.label}</span>
    </>
  );
}

/**
 * The trail: `Project / Section / Item`, the one breadcrumb for every page at every width (spec 3.3, 4.4). Parents
 * are 13/400 text-3 links, separators a text-3 slash, and the last crumb is the page's name in 13/500 text-1 (an
 * h1, so a title is shown once). On a phone only a back arrow with the parent's name and the title (15/600) remain;
 * below 430 px the back arrow drops its name.
 *
 * `headless` is for pages whose heading is in the body. The current page and repeated tab names are plain text.
 *
 * On a project's tab page (`tabbed`) a phone shows the project as the title and no back arrow: the tabs under the
 * header reach the project's other pages, and the sidebar's button the rest.
 */
export function Breadcrumb({
  items,
  className,
  headless,
  tabbed,
}: {
  items: Crumb[];
  className?: string;
  headless?: boolean;
  /** The page has project tabs that name it. Only the project's crumb shows, as the title: the crumbs after it are
   *  said to a screen reader only. A last crumb that is a control (a channel switcher) is drawn after the tabs by the
   *  header from 768 px, so the tabs sit in the same place on every tab page, and after the project on a phone. */
  tabbed?: boolean;
}) {
  const last = items.length - 1;
  const whole = !!items[last]?.whole;
  const parent = last > 0 ? items[last - 1] : undefined;
  const parentTo = parent && (parent.to ?? parent.href);
  return (
    <nav aria-label="Breadcrumb" data-slot="breadcrumb" className={cn('flex min-w-0 items-center', className)}>
      {/* The phone's way back: the parent, as one 44 px target. */}
      {parent && parentTo && !tabbed && (
        <Link
          to={parentTo}
          data-slot="crumb-back"
          aria-label={typeof parent.label === 'string' ? `Back to ${parent.label}` : 'Back'}
          className="hidden h-11 min-w-11 shrink items-center gap-1 rounded-md pr-2 pl-1 text-muted-foreground max-md:flex"
        >
          <ChevronLeft className="size-5 shrink-0" aria-hidden />
          <span className="truncate text-sm max-[430px]:hidden">{parent.label}</span>
        </Link>
      )}
      <ol className="flex min-w-0 items-center text-sm">
        {items.map((raw, i) => {
          const c = raw.href && !raw.to ? { ...raw, to: raw.href } : raw;
          const isLast = i === last;
          const repeated = tabbed && i > 0 && (!isLast || typeof c.label === 'string');
          return (
            <li
              key={i}
              className={cn(
                'flex min-w-0 items-center',
                // The last crumb takes the room and truncates unless it is read whole; parents keep their width.
                // On a tab page the project is the one crumb in view, so it gives way to the tabs and actions.
                isLast
                  ? whole ? 'shrink-0' : 'min-w-0 shrink'
                  : whole && i === last - 1
                    ? 'min-w-0 shrink'
                    : tabbed && i === 0
                      ? 'shrink-0 max-md:min-w-0 max-md:shrink'
                      : 'shrink-0',
                // A phone keeps the title only: the back arrow above stands for the parents. A tab page keeps the project.
                !tabbed && !isLast && 'max-md:hidden',
                tabbed && i > 0 && (repeated ? 'sr-only' : 'md:hidden'),
              )}
            >
              {i > 0 && (
                <span
                  aria-hidden
                  className={cn('px-0.5 text-subtle-foreground select-none', !(tabbed && isLast) && 'max-md:hidden')}
                >
                  /
                </span>
              )}
              {isLast && !headless ? (
                <h1
                  aria-current="page"
                  className="flex h-7 min-w-0 items-center gap-2 px-2 text-sm font-medium text-foreground max-md:px-1 max-md:text-md max-md:font-semibold"
                >
                  <CrumbFace crumb={c} />
                </h1>
              ) : c.to && !isLast && !repeated ? (
                <Link
                  to={c.to}
                  className={cn(
                    'flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-subtle-foreground transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:text-foreground hover:duration-0',
                    tabbed && i === 0 && 'font-medium text-foreground max-md:px-1 max-md:text-md max-md:font-semibold',
                  )}
                >
                  <CrumbFace crumb={c} />
                </Link>
              ) : (
                <span
                  aria-current={isLast ? 'page' : undefined}
                  className={cn(
                    'flex h-7 min-w-0 items-center gap-2 px-2',
                    isLast ? 'font-medium text-foreground max-md:px-1 max-md:text-md max-md:font-semibold' : 'text-subtle-foreground',
                  )}
                >
                  <CrumbFace crumb={c} />
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
