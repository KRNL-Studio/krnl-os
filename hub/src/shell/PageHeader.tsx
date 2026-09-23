import { Search } from 'lucide-react';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { useShellActions } from './workspace';
import { Separator } from '@/components/ui/separator';

/** The strip at the top of every page: where you are, and what you can do here. */
export function PageHeader({ title, children, crumbs }: { title: React.ReactNode; crumbs?: React.ReactNode; children?: React.ReactNode }) {
  const { openPalette } = useShellActions();
  return (
    <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b bg-background/95 px-3 backdrop-blur supports-[backdrop-filter]:bg-background/80">
      <SidebarTrigger className="md:hidden" aria-label="Open navigation" />
      <Separator orientation="vertical" className="mr-1 h-4 md:hidden" />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        {crumbs && <span className="hidden shrink-0 items-center gap-1.5 text-muted-foreground sm:flex">{crumbs}<span aria-hidden>/</span></span>}
        <h1 className="truncate font-medium">{title}</h1>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {children}
        <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label="Search" onClick={openPalette}>
          <Search />
        </Button>
      </div>
    </header>
  );
}

export function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center px-4 py-20 text-center">
      <p className="font-medium">{title}</p>
      {children && <p className="mt-1.5 text-sm text-muted-foreground">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
