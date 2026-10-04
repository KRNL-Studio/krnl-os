import { ArrowLeft, ChevronRight, Search } from 'lucide-react';
import { Link } from 'react-router';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { useShellActions } from './workspace';
import { Separator } from '@/components/ui/separator';

/** The strip at the top of every page: where you are, and what you can do here. */
export function PageHeader({ title, children, crumbs, back }: { title: React.ReactNode; crumbs?: React.ReactNode; children?: React.ReactNode; back?: { to: string; label: string } }) {
  const { openPalette } = useShellActions();
  return (
    <header className="atlas-header sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b border-border/70 bg-background/85 px-3 backdrop-blur-xl backdrop-saturate-150 md:px-4">
      {back ? <Button data-mobile-only className="md:hidden" variant="ghost" size="icon-sm" aria-label={back.label} render={<Link to={back.to} />}><ArrowLeft /></Button> : <SidebarTrigger className="md:hidden" aria-label="Open navigation" />}
      <Separator orientation="vertical" className="mr-1 h-4! self-center md:hidden" />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        {crumbs && <span className="hidden shrink-0 items-center gap-1.5 text-muted-foreground sm:flex">{crumbs}<ChevronRight className="size-3.5 opacity-50" aria-hidden /></span>}
        <h1 className="min-w-0 truncate text-[13px] font-medium tracking-tight">{title}</h1>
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

export function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="animate-rise mx-auto flex max-w-sm flex-col items-center px-4 py-20 text-center">
      <span aria-hidden className="relative mb-6 h-12 w-16">
        <i className="absolute top-1 left-0 size-9 -rotate-12 rounded-xl bg-room-chat/20 ring-1 ring-room-chat/25" />
        <i className="absolute top-0 left-4 size-10 rounded-xl bg-card shadow-raised ring-1 ring-border" />
        <i className="absolute top-2 left-8 size-9 rotate-12 rounded-xl bg-room-boards/25 ring-1 ring-room-boards/30" />
      </span>
      <p className="font-display text-lg font-bold tracking-[-0.02em]">{title}</p>
      {children && <p className="mt-1.5 text-sm text-muted-foreground">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
