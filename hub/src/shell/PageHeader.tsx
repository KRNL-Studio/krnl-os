import { useEffect, useRef, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { SidebarTrigger, useOptionalSidebar } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { Breadcrumb, type Crumb } from '@/components/ui/breadcrumb';
import { cn } from '@/lib/utils';
import { useTitleBar } from './desktopWindow';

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

/** Whether the page under the header has scrolled: a one-pixel mark above the header leaves the view. */
function useScrolled() {
  const mark = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const el = mark.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const seen = new IntersectionObserver(([entry]) => setScrolled(!entry.isIntersecting), { threshold: 0 });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return { mark, scrolled };
}

/**
 * The strip at the top of every page (docs/design/kernel-ui-spec.md 3.3). 44 px on the panel ground, with a
 * hairline under it only once the body has scrolled. Left: the trail, whose last crumb is the page's name. Right:
 * the actions. The chips row, when a filter is set, sits under it inside the same sticky block.
 *
 * In the desktop window on a Mac the header is the second drag region (4.1): empty space and plain text move the
 * window, and a double-click zooms it. With the sidebar hidden it also keeps the traffic lights' corner clear and
 * offers the way back to the sidebar. On a phone it is 52 px under the safe area, with the trail as a back arrow
 * and the title (mobile.css).
 */
export function PageHeader({ trail, title, headless, actions, chips, children }: PageHeaderProps) {
  const items: Crumb[] = trail?.length ? trail : [{ label: title }];
  const sidebar = useOptionalSidebar();
  const { platform, lights } = useTitleBar();
  const { mark, scrolled } = useScrolled();
  const mac = platform === 'macos';
  const collapsed = !!sidebar && !sidebar.isMobile && sidebar.state === 'collapsed';
  // A phone opens the sidebar from the top-level pages; a page with a parent shows the way back instead.
  const phoneMenu = !!sidebar && items.length === 1;
  return (
    <>
      <div ref={mark} aria-hidden data-slot="page-header-mark" className="-mb-px h-px shrink-0" />
      <div
        data-slot="page-header"
        data-scrolled={scrolled ? '' : undefined}
        className="sticky top-0 z-(--z-header) shrink-0 border-b border-transparent bg-background transition-colors duration-(--dur-fast) data-scrolled:border-border"
      >
        <header
          data-tauri-drag-region={mac ? 'deep' : undefined}
          className={cn(
            'atlas-header flex h-11 items-center gap-2 px-4 select-none',
            collapsed && mac && lights > 0 && 'pl-18',
          )}
        >
          {collapsed && (
            <Hint label="Show sidebar" shortcut="sidebar.toggle">
              <Button variant="ghost" size="icon-sm" aria-label="Show sidebar" onClick={() => sidebar?.setOpen(true)} className="-ml-1">
                <PanelLeft />
              </Button>
            </Hint>
          )}
          {phoneMenu && <SidebarTrigger className="hidden max-md:inline-flex" aria-label="Open navigation" />}
          <Breadcrumb items={items} headless={headless} />
          <div className="min-w-4 flex-1 self-stretch" />
          {(actions || children) && (
            <div data-header-actions className="flex shrink-0 items-center gap-1">
              {actions}
              {children}
            </div>
          )}
        </header>
        {chips && (
          <div data-header-chips className="flex h-9 items-center gap-2 overflow-x-auto px-4 no-scrollbar">
            {chips}
          </div>
        )}
      </div>
    </>
  );
}

/** Page body widths (spec 2.7): narrow 400, read 720, list 960, full edge to edge. */
export type PageWidth = 'narrow' | 'read' | 'list' | 'full';

const WIDTH: Record<PageWidth, string> = { narrow: 'max-w-100', read: 'max-w-180', list: 'max-w-240', full: '' };

/**
 * The one page body (spec 2.7, 3.4): 24 px sides (16 on a phone), 24 top, 64 bottom. A `narrow`, `read` or `list`
 * column starts at the panel's left padding, never centred with empty space both sides wider than itself; from
 * 1440 px it centres in what is left of a wide panel. `full` runs edge to edge.
 */
export function PageBody({ width = 'list', className, children }: { width?: PageWidth; className?: string; children?: React.ReactNode }) {
  return (
    <div
      data-slot="page-body"
      data-width={width}
      className={cn('w-full px-6 pt-6 pb-16 max-md:px-4', width !== 'full' && 'mx-auto', WIDTH[width], className)}
    >
      {children}
    </div>
  );
}

/**
 * A section of a page (spec 3.4): a 15/500 heading, an optional text-3 count and one right-aligned ghost action,
 * 32 px above and 12 px to its content. No description. A section with nothing in it is not rendered: pass
 * `empty` (or leave it out).
 */
export function PageSection({
  title,
  count,
  action,
  empty,
  className,
  children,
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  empty?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  if (empty) return null;
  return (
    <section data-slot="page-section" aria-label={title} className={cn('mt-8 first:mt-0', className)}>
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
      <p className="text-md font-medium">{title}</p>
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
