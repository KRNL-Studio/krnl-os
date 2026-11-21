import { Search } from 'lucide-react';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { Breadcrumb, type Crumb } from '@/components/ui/breadcrumb';
import { useShellActions } from './workspace';
import { Separator } from '@/components/ui/separator';

export type { Crumb };

/**
 * The strip at the top of every page. `trail` is where you are (`Project › Section › Item`),
 * and its last crumb is the page's heading, so the title is shown once. A page with no trail
 * shows `title` alone. On a phone the trail collapses to a back arrow and the parent's name.
 */
export function PageHeader({
  trail,
  title,
  headless,
  children,
}: {
  trail?: Crumb[];
  title?: React.ReactNode;
  /** The heading is in the page body: the header shows the crumbs only. */
  headless?: boolean;
  children?: React.ReactNode;
}) {
  const { openPalette } = useShellActions();
  const items: Crumb[] = trail?.length ? trail : [{ label: title }];
  const top = items.length === 1;
  return (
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
        {children}
        <Button data-header-search variant="ghost" size="icon-sm" className="md:hidden" aria-label="Search" aria-haspopup="dialog" onClick={openPalette}>
          <Search />
        </Button>
      </div>
    </header>
  );
}

/** A button under an empty state. It is an outline button unless `main` asks for the screen's one orange move. */
export type EmptyAction = Omit<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'children'> & {
  label: React.ReactNode;
  /** Only when nothing else on the screen is the main move: most screens already have it in the header. */
  main?: boolean;
};

export function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: EmptyAction | (EmptyAction | false | null | undefined)[] | false | null }) {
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
