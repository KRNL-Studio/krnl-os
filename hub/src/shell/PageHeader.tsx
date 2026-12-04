import { Search } from 'lucide-react';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { Breadcrumb, type Crumb } from '@/components/ui/breadcrumb';
import { useShellActions } from './workspace';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';

export type { Crumb };

export type PageHeaderProps = {
  trail?: Crumb[];
  /** Right-hand controls: at most Filter, Display, a view switch and one creation action (spec 3.5). */
  actions?: React.ReactNode;
  /** The chips row under the header, shown only while a filter is set. */
  chips?: React.ReactNode;
  /** Shim until wave 5: children are the actions. */
  children?: React.ReactNode;
  /** Old: a page with no trail shows `title` alone. New pages pass a one-crumb trail. */
  title?: React.ReactNode;
  /** The heading is in the page body: the header shows the crumbs only. */
  headless?: boolean;
};

/**
 * The strip at the top of every page (docs/design/kernel-ui-spec.md 3.3). `trail` is where you are
 * (`Project / Section / Item`), and its last crumb is the page's heading, so the title is shown once. On a phone
 * the trail collapses to a back arrow and the parent's name.
 *
 * The props are the wave 2.0 contract; wave 2a owns the look (44 px, the scrolled rule, drag regions).
 */
export function PageHeader({ trail, title, headless, actions, chips, children }: PageHeaderProps) {
  const { openPalette } = useShellActions();
  const items: Crumb[] = trail?.length ? trail : [{ label: title }];
  const top = items.length === 1;
  return (
    <>
      <header className="atlas-header sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b border-border/70 bg-background px-3 md:px-4">
        {top && (
          <>
            <SidebarTrigger className="md:hidden" aria-label="Open navigation" />
            <Separator orientation="vertical" className="mr-1 h-4! self-center md:hidden" />
          </>
        )}
        <div className="flex min-w-0 flex-1 items-center">
          <Breadcrumb items={items} headless={headless} />
        </div>
        <div data-header-actions className="flex shrink-0 items-center gap-1.5">
          {actions}
          {children}
          <Button data-header-search variant="ghost" size="icon-sm" className="md:hidden" aria-label="Search" aria-haspopup="dialog" onClick={openPalette}>
            <Search />
          </Button>
        </div>
      </header>
      {chips && (
        <div data-header-chips className="flex h-9 shrink-0 items-center gap-2 px-4">
          {chips}
        </div>
      )}
    </>
  );
}

/** Page body widths (spec 2.7): narrow 400, read 720, list 960, full edge to edge. */
export type PageWidth = 'narrow' | 'read' | 'list' | 'full';

const WIDTH: Record<PageWidth, string> = { narrow: 'max-w-100', read: 'max-w-180', list: 'max-w-240', full: '' };

/** The one page body: 24 px sides (16 on a phone), 24 top, 64 bottom. */
export function PageBody({ width = 'list', className, children }: { width?: PageWidth; className?: string; children?: React.ReactNode }) {
  return (
    <div data-slot="page-body" data-width={width} className={cn('w-full px-6 pt-6 pb-16 max-md:px-4', width !== 'full' && 'mx-auto', WIDTH[width], className)}>
      {children}
    </div>
  );
}

/**
 * A section of a page (spec 3.4): a 15/500 heading, an optional count and one ghost action. No description. A
 * section with nothing in it is not rendered, so pass `hidden` (or do not render it) when it is empty.
 */
export function PageSection({
  title,
  count,
  action,
  className,
  children,
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <section data-slot="page-section" className={cn('mt-8 first:mt-0', className)}>
      <div className="mb-3 flex h-7 items-center gap-2">
        <h2 className="type-section">{title}</h2>
        {count !== undefined && <span className="text-sm text-subtle-foreground tabular-nums">{count}</span>}
        {action && <div className="ml-auto flex items-center">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** A button under an empty state. It is an outline button unless `main` asks for the screen's one orange move. */
export type EmptyAction = Omit<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'children'> & {
  label: React.ReactNode;
  /** Only when nothing else on the screen is the main move: most screens already have it in the header. */
  main?: boolean;
};

/**
 * The old empty state, a title and a paragraph. New screens use `Empty` from @/components/ui/empty (one line). Kept,
 * and also exported as `Empty`, until wave 5 moves every caller.
 */
export function LegacyEmpty({ title, children, action }: { title: string; children?: React.ReactNode; action?: EmptyAction | (EmptyAction | false | null | undefined)[] | false | null }) {
  const actions = (Array.isArray(action) ? action : [action]).filter((a): a is EmptyAction => !!a);
  return (
    <div className="animate-rise mx-auto flex max-w-sm flex-col items-center px-4 py-20 text-center">
      <p className="text-lg font-semibold tracking-[-0.02em]">{title}</p>
      {children && <p className="mt-1.5 text-sm text-muted-foreground">{children}</p>}
      {actions.length > 0 && (
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          {actions.map(({ label, main, ...props }, i) => (
            <Button key={i} variant={main ? 'default' : 'outline'} {...props}>
              {label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** @deprecated The old name of LegacyEmpty, until wave 5. */
export const Empty = LegacyEmpty;
